import { traceFinanceOperation } from '../cloud/performance-diagnostics.js';
import { requestConfirmation, confirmationPending, cancelConfirmation } from './modal.js';
import { localDay } from '../cloud/asset-projection.js';
import { DATA_STATUS, financialStatusClass, formatYen as sharedYen, formatMonth, formatDateTime, formatDate } from './formatters.js';
import { showActivity, finishActivity } from './activity-feedback.js';
/** P1-B monthly report archive. Nothing is written without pressing Save. */
import { reportSnapshot, snapshotHash } from '../reports/monthly-report.js';
import { PAYROLL_STALE_NOTICE, payrollPeriodReady } from '../summary/monthly-summary.js';
import { CloudWriteUncertainError } from '../cloud/live-vault.js';
import { monthNavigator, localMonth } from './period-navigator.js';
import { pointBenefitsSection, archivedPointCoverage } from './point-benefits.js';
const today = localMonth;
const yen = (value) => sharedYen(value, 0, DATA_STATUS.missing);
const month = formatMonth;
const metricValue = (label, value, snapshot) => label === '収支' ? sharedYen(value, 0, DATA_STATUS.unavailable) : label === '支出' && snapshot.cardOutflow === null ? DATA_STATUS.unavailable : yen(value);
function reportMetrics(snapshot) {
    const metrics = el('div', 'reports-metrics');
    for (const [label, value] of [['収入', snapshot.income], ['支出', snapshot.expense], ['収支', snapshot.balance]]) {
        const tone = label === '収支' && value !== null ? (value < 0 ? ' cashflow-negative' : ' cashflow-positive') : '';
        const item = el('div', `reports-metric${tone}`), text = metricValue(label, value, snapshot);
        item.append(el('span', '', label), el('strong', financialStatusClass(text), text));
        if (label === '支出' && snapshot.cardOutflow === null && value !== null)
            item.append(el('small', 'reports-muted', `判明分 ${yen(value)}`));
        metrics.append(item);
    }
    return metrics;
}
function el(tag, cls = '', content) {
    const node = document.createElement(tag);
    node.className = cls;
    if (content !== undefined)
        node.textContent = content;
    return node;
}
function button(text, action, cls = 'secondary-action') {
    const node = el('button', cls, text);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
}
function section(title) {
    const root = el('section', 'panel reports-panel'), body = el('div', 'reports-panel-body');
    root.append(el('h2', '', title), body);
    return { root, body };
}
function row(parent, label, value) {
    const root = el('div', 'reports-row');
    root.append(el('span', '', label), el('strong', financialStatusClass(value), value));
    parent.append(root);
}
function renderSnapshot(root, snapshot, showMetrics = true) {
    if (showMetrics)
        root.append(reportMetrics(snapshot));
    if (showMetrics && snapshot.quality.length) {
        const note = el('p', 'reports-quality', snapshot.quality.join(' · '));
        root.append(note);
    }
    if (snapshot.reasons.length) {
        const block = section('この月の特徴');
        for (const text of snapshot.reasons)
            block.body.append(el('p', 'reports-insight', text));
        root.append(block.root);
    }
    const cards = section('カード請求');
    if (!snapshot.cards.length)
        cards.body.append(el('p', 'reports-muted', snapshot.cardOutflow === 0 ? '利用なし確認済み' : '明細未取得'));
    else
        for (const item of snapshot.cards)
            row(cards.body, item.name, yen(item.amount));
    root.append(cards.root);
    const cats = section('カテゴリー別支出');
    for (const item of snapshot.categories)
        row(cats.body, item.name, yen(item.amount));
    // NISA is already a row of snapshot.categories; do not append it twice.
    if (!cats.body.childNodes.length)
        cats.body.append(el('p', 'reports-muted', '登録済みの内訳はありません。'));
    root.append(cats.root);
    const merchants = section('主な利用先');
    for (const item of snapshot.merchants.slice(0, 8))
        row(merchants.body, item.name, yen(item.amount));
    if (!merchants.body.childNodes.length)
        merchants.body.append(el('p', 'reports-muted', '登録済みの利用先はありません。'));
    root.append(merchants.root);
    const assets = section('口座・資産の確認記録');
    if (!snapshot.balances.length)
        assets.body.append(el('p', 'reports-muted', '対象月までの残高記録はありません。'));
    for (const item of snapshot.balances)
        row(assets.body, `${item.name} · ${formatDate(localDay(new Date(item.observedAt)))}`, yen(item.balance));
    root.append(assets.root);
}
export function initMonthlyReports(deps) {
    const root = document.getElementById('reports-content');
    if (!root)
        throw new Error('月次レポート画面がありません。');
    const container = root;
    let selected = today();
    let loadedPeriod = '';
    let archive = null;
    let periods = [];
    let listValid = false;
    let listRevision = 0;
    let archiveYear = today().slice(0, 4);
    let busy = false;
    let saving = false;
    let message = '';
    let draft = '';
    let chosenRevision = null;
    let request = 0;
    let comparisonRequest = 0;
    let comparison = 'unchecked';
    let loadFailed = false;
    let draftConflict = false;
    const confirmationOwner = {};
    const drafts = new Map();
    const active = () => deps.vault()?.unlocked === true;
    function reset() { ++request; cancelConfirmation(confirmationOwner); selected = today(); archiveYear = selected.slice(0, 4); loadedPeriod = ''; archive = null; periods = []; listValid = false; ++listRevision; busy = false; saving = false; message = ''; draft = ''; comparison = 'unchecked'; ++comparisonRequest; loadFailed = false; draftConflict = false; chosenRevision = null; drafts.clear(); container.replaceChildren(); }
    async function fetch() {
        return traceFinanceOperation('report-read', async () => {
            const vault = deps.vault();
            if (!vault?.unlocked || busy)
                return;
            const period = selected, id = ++request, revision = listRevision, needList = !listValid;
            busy = true;
            message = '';
            loadFailed = false;
            showActivity('月次レポートを読み込み中…', 'working');
            render();
            try {
                const [list, document] = needList ? await vault.loadArchivedReports(period) : [null, await vault.loadArchivedReport(period)];
                if (id !== request || vault !== deps.vault() || !vault.unlocked)
                    return;
                if (list) {
                    periods = list;
                    listValid = revision === listRevision;
                }
                if (document && !periods.includes(period))
                    periods = [period, ...periods].sort().reverse();
                if (!document)
                    periods = periods.filter(item => item !== period);
                archive = document;
                loadedPeriod = selected;
                if (drafts.get(selected)?.note === (document?.current.note ?? ''))
                    drafts.delete(selected);
                const held = drafts.get(selected);
                const remoteNote = document?.current.note ?? '';
                draftConflict = !!held && held.revision !== (document?.current.id ?? null) && held.baseNote !== remoteNote;
                if (held && !draftConflict) {
                    held.revision = document?.current.id ?? null;
                    held.baseNote = remoteNote;
                }
                draft = held?.note ?? document?.current.note ?? '';
                comparison = 'unchecked';
                ++comparisonRequest;
                loadFailed = false;
                chosenRevision = null;
                // Only decrypted in the unlocked session. Do not cache report bodies in browser storage.
                message = '';
            }
            catch (error) {
                if (id !== request || vault !== deps.vault() || !vault.unlocked)
                    return;
                loadFailed = true;
                message = `取得失敗：${error instanceof Error ? error.message : 'レポートを取得できませんでした。'}`;
            }
            finally {
                if (id === request) {
                    if (vault !== deps.vault() || !vault.unlocked) {
                        reset();
                        finishActivity('月次レポート');
                        return;
                    }
                    busy = false;
                    finishActivity('月次レポート');
                    if (loadFailed)
                        showActivity(message, 'bad');
                    render();
                    if (!loadFailed && archive)
                        void compareSource();
                }
            }
        });
    }
    async function save(noteOnly = false) {
        return traceFinanceOperation('report-save', async () => {
            const vault = deps.vault();
            if (!vault?.unlocked || busy || loadFailed || draftConflict || chosenRevision || loadedPeriod !== selected || (noteOnly && (!archive || draft === archive.current.note)))
                return;
            const id = ++request;
            let saved = false;
            busy = true;
            saving = true;
            message = '';
            showActivity('月次レポートを保存中…', 'working');
            render();
            try {
                let result;
                if (noteOnly) {
                    if (!archive)
                        throw new Error('保存済みレポートがありません。');
                    result = await vault.saveArchivedReportNote(selected, draft, archive.current.id);
                }
                else {
                    const source = deps.source(selected).source;
                    if (!source)
                        throw new Error('現在の集計データを確認できません。');
                    // Check again at the write boundary, even if an older button was enabled.
                    if (source.payroll.loading || source.settingsUnconfirmed) {
                        finishActivity('月次レポート');
                        return;
                    }
                    const snapshot = reportSnapshot(selected, source);
                    result = await vault.saveArchivedReport(snapshot, draft, archive?.current.id ?? null);
                }
                if (id !== request || vault !== deps.vault() || !vault.unlocked)
                    return;
                archive = result;
                loadedPeriod = selected;
                draft = result.current.note;
                drafts.delete(selected);
                comparison = 'unchecked';
                ++comparisonRequest;
                draftConflict = false;
                chosenRevision = null;
                if (!periods.includes(selected))
                    periods = [selected, ...periods].sort().reverse();
                saved = true;
                message = '';
                showActivity(noteOnly ? 'メモを保存しました。' : '月次レポートを保存しました。', 'good');
            }
            catch (error) {
                if (id !== request || vault !== deps.vault() || !vault.unlocked)
                    return;
                if (!noteOnly && archive)
                    comparison = 'unavailable';
                message = `${error instanceof CloudWriteUncertainError ? '保存結果未確認' : '保存失敗'}：${error instanceof Error ? error.message : '保存できませんでした。'}`;
                showActivity(message, 'bad');
            }
            finally {
                if (id === request) {
                    if (vault !== deps.vault() || !vault.unlocked) {
                        reset();
                        finishActivity('月次レポート');
                        return;
                    }
                    busy = false;
                    saving = false;
                    render();
                    if (saved && archive)
                        void compareSource();
                }
            }
        });
    }
    async function compareSource() {
        const id = request, job = ++comparisonRequest, vault = deps.vault(), revision = archive?.current, period = selected;
        if (!revision || chosenRevision || !vault?.unlocked)
            return;
        const valid = () => id === request && job === comparisonRequest && vault === deps.vault() && vault.unlocked &&
            revision === archive?.current && period === selected && !chosenRevision;
        comparison = 'checking';
        syncSourceNotice();
        try {
            const result = deps.source(period), source = result.source;
            if (!source) {
                if (valid()) {
                    comparison = result.status && !result.retry ? 'checking' : 'unavailable';
                    syncSourceNotice();
                }
                return;
            }
            const { records, ...inputs } = source;
            // Vault read views are deeply frozen. Other sources retain the existing
            // snapshot comparison; mutable settings and Payroll are compared by value.
            const inputsBefore = Object.isFrozen(records) ? JSON.stringify(inputs) : null;
            const snapshot = reportSnapshot(period, source);
            const hash = await snapshotHash(snapshot);
            if (!valid())
                return;
            // Source updates normally start a new comparison through render(). Also
            // reject a changed snapshot when a source update has not rendered yet.
            const latest = deps.source(period).source;
            const unchanged = latest && inputsBefore !== null && latest.records === records && (() => {
                const { records: _, ...next } = latest;
                return JSON.stringify(next) === inputsBefore;
            })();
            if (!latest || !unchanged && JSON.stringify(reportSnapshot(period, latest)) !== JSON.stringify(snapshot)) {
                comparison = 'unavailable';
                syncSourceNotice();
                return;
            }
            comparison = hash === revision.sourceHash ? 'unchanged' : 'changed';
            syncSourceNotice();
        }
        catch {
            if (valid()) {
                comparison = 'unavailable';
                syncSourceNotice();
            }
        }
    }
    function syncSourceNotice() {
        const notice = container.querySelector('.reports-source-changed');
        if (!notice)
            return;
        notice.hidden = comparison !== 'changed' && comparison !== 'unavailable' && comparison !== 'checking';
        notice.textContent = comparison === 'changed' ? '明細や設定に変更があります。レポートを更新できます。' :
            comparison === 'checking' ? '現在の集計結果を確認中…' : comparison === 'unavailable' ? '現在のデータとの一致を確認できません。' : '';
    }
    function selectPeriod(period) {
        // A cloud save must finish against its original month. Loading requests may
        // be superseded; revoke their busy state before starting the next request.
        if (saving)
            return false;
        ++request;
        if (busy) {
            busy = false;
            finishActivity('月次レポート');
        }
        selected = period;
        archiveYear = period.slice(0, 4);
        loadedPeriod = '';
        archive = null;
        draft = '';
        chosenRevision = null;
        message = '';
        loadFailed = false;
        draftConflict = false;
        comparison = 'unchecked';
        ++comparisonRequest;
        return true;
    }
    let renderedPeriod = '';
    function liveSource() {
        // A failed source read must not hide a stored report or its memo.
        try {
            return deps.source(selected);
        }
        catch {
            return { source: null };
        }
    }
    function livePreview(source) {
        try {
            return { snapshot: source ? reportSnapshot(selected, source) : null, error: false };
        }
        catch {
            return { snapshot: null, error: true };
        }
    }
    function updateLiveControls(submit, status, error, result, preview) {
        const source = result.source;
        const loading = source?.payroll.loading === true;
        status.textContent = !source ? (result.status ?? '集計データを取得できません。') : [source.payroll.ready && source.payroll.stale ? PAYROLL_STALE_NOTICE : '', source.settingsUnconfirmed ? '設定の保存結果未確認：確認前の設定を使用しています。' : loading ? '給与を読み込み中…' : !payrollPeriodReady(source.payroll, selected) ? 'Payroll未同期' : !source.payroll.entries.some(entry => entry.paidOn.slice(0, 7) === selected) ? '給与実績なし' : ''].filter(Boolean).join(' · ');
        status.hidden = !status.textContent;
        error.textContent = preview.error ? 'プレビューを算出できません。集計データを確認してください。' : '';
        error.hidden = !preview.error;
        error.className = preview.error ? 'reports-preview-error reports-feedback-error' : 'reports-preview-error';
        submit.disabled = busy || loadFailed || draftConflict || loading || !source || !!source.settingsUnconfirmed || preview.error || (!archive && !preview.snapshot);
    }
    function reportParts(snapshot, revision) {
        const before = [], after = [];
        if (snapshot) {
            const heading = el('div', 'reports-revision-bar');
            heading.append(el('strong', '', `${month(selected)} · ${chosenRevision ? '過去の版' : revision ? '保存済み' : '未保存プレビュー'}`));
            if (revision)
                heading.append(el('span', 'reports-muted', `保存：${formatDateTime(revision.savedAt, true)}`));
            if (chosenRevision) {
                const latest = button('最新版へ戻る', () => { if (busy)
                    return; chosenRevision = null; comparison = 'unchecked'; render(); void compareSource(); });
                latest.disabled = busy;
                heading.append(latest);
            }
            before.push(heading, reportMetrics(snapshot));
            // Stored quality belongs to the saved version, not the live Payroll state.
            const quality = revision ? snapshot.quality : snapshot.quality.filter(item => item !== 'Payroll未同期' && item !== PAYROLL_STALE_NOTICE);
            if (quality.length)
                before.push(el('p', 'reports-quality', (revision && (quality.includes('Payroll未同期') || quality.includes(PAYROLL_STALE_NOTICE)) ? '保存時：' : '') + quality.join(' · ')));
            const detail = el('details', 'reports-detail');
            detail.append(el('summary', '', '収支・口座の内訳'));
            const body = el('div', 'reports-detail-body');
            renderSnapshot(body, snapshot, false);
            detail.append(body);
            after.push(detail);
            if (snapshot.points)
                after.push(pointBenefitsSection('推定ポイント', snapshot.points, archivedPointCoverage(snapshot)));
        }
        else
            before.push(el('p', 'reports-muted', '未保存・集計データ未取得'));
        if (!revision)
            for (const node of [...before, ...after])
                node.classList.add('reports-live-preview');
        return { before, after };
    }
    // Only the live preview and save controls depend on Payroll. Do not detach
    // the existing textarea or its ancestors (IME, caret and focus stay intact).
    function refreshSource() {
        const memo = container.querySelector('#reports-memo');
        const control = memo?.closest('.reports-panel');
        if (!memo || !control || !active() || busy || loadedPeriod !== selected || renderedPeriod !== selected) {
            render();
            return;
        }
        const submit = control.querySelector('.save-action');
        const status = control.querySelector('.reports-payroll-status');
        const error = control.querySelector('.reports-preview-error');
        if (!submit || !status || !error) {
            render();
            return;
        }
        const result = liveSource(), preview = livePreview(result.source);
        updateLiveControls(submit, status, error, result, preview);
        if (!archive) {
            const wasOpen = container.querySelector('details.reports-live-preview')?.open ?? false;
            const parts = reportParts(preview.snapshot, null);
            for (const node of container.querySelectorAll(':scope > .reports-live-preview'))
                node.remove();
            control.before(...parts.before);
            control.after(...parts.after);
            const details = container.querySelector('details.reports-live-preview');
            if (details)
                details.open = wasOpen;
        }
    }
    function refreshArchive() {
        listValid = false;
        ++listRevision;
        if (active() && !busy && !document.getElementById('reports-view')?.classList.contains('hidden'))
            void fetch();
    }
    function render() {
        const openDetails = renderedPeriod === selected ? Array.from(container.querySelectorAll('details.reports-detail')).map(node => node.open) : [];
        renderedPeriod = selected;
        container.replaceChildren();
        if (!active()) {
            container.append(el('div', 'panel reports-locked', 'OneDrive保管庫を解除してください。'));
            return;
        }
        const top = el('div', 'reports-controls');
        const choosePeriod = (period) => { if (selectPeriod(period))
            void fetch(); };
        const nav = monthNavigator(selected, choosePeriod, { label: 'レポート対象年月', min: '1900-02', max: '2199-12', today: today() });
        const refresh = button(busy && !saving && loadedPeriod !== selected ? '取得中…' : '最新を取得', () => { if (!refresh.isConnected || busy)
            return; const result = loadedPeriod === selected && !loadFailed ? liveSource() : null; if (result?.retry) {
            result.retry();
            return;
        } refreshArchive(); });
        refresh.disabled = busy;
        if (saving)
            for (const control of nav.querySelectorAll('button,input'))
                control.disabled = true;
        top.append(nav, refresh);
        container.append(top, el('p', 'reports-purpose', '保存時点の収支・メモを記録'));
        // Suggest preserving the previous month's point-in-time view after rollover;
        // never create an archive without a deliberate Save action.
        const current = today(), previous = (() => { const [y, m] = current.split('-').map(Number); const d = new Date(Date.UTC(y, m - 2, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; })();
        if (!loadFailed && loadedPeriod === selected && selected === current && !periods.includes(previous)) {
            const reminder = el('div', 'reports-previous-reminder');
            const openPrevious = button(`${month(previous)}を開く`, () => choosePeriod(previous), 'monthly-link');
            openPrevious.disabled = saving;
            reminder.append(el('span', 'reports-muted', '前月：未保存'), openPrevious);
            container.append(reminder);
        }
        // Keep failures beside the operation, even after the activity card expires.
        if (loadedPeriod !== selected) {
            if (loadFailed) {
                const error = el('p', 'reports-feedback-error', message);
                error.setAttribute('role', 'alert');
                container.append(error);
            }
            else if (!busy)
                void fetch();
            return;
        }
        if (!listValid && !busy && !loadFailed) {
            void fetch();
            return;
        }
        if (periods.length) {
            const years = [...new Set(periods.map(period => period.slice(0, 4)))].sort().reverse();
            if (!years.includes(archiveYear))
                archiveYear = years.includes(selected.slice(0, 4)) ? selected.slice(0, 4) : years[0];
            const list = el('div', 'reports-period-list');
            list.append(el('span', 'reports-muted', '保存済み'));
            const yearSelect = el('select', 'reports-year-select');
            yearSelect.setAttribute('aria-label', '保存済みレポートの年');
            for (const year of years) {
                const count = periods.filter(period => period.startsWith(year + '-')).length;
                yearSelect.append(new Option(`${year}年（${count}か月）`, year));
            }
            yearSelect.value = archiveYear;
            yearSelect.disabled = saving;
            yearSelect.addEventListener('change', () => {
                archiveYear = yearSelect.value;
                render();
                container.querySelector('.reports-year-select')?.focus();
            });
            list.append(yearSelect);
            const months = el('div', 'reports-year-months');
            for (const period of periods.filter(period => period.startsWith(archiveYear + '-'))) {
                const item = button(`${Number(period.slice(5))}月`, () => { if (selectPeriod(period))
                    void fetch(); }, 'reports-period-button' + (period === selected ? ' selected' : ''));
                item.setAttribute('aria-pressed', String(period === selected));
                item.disabled = saving;
                months.append(item);
            }
            list.append(months);
            container.append(list);
        }
        const control = section('メモ・保存');
        if (message) {
            const error = el('p', 'reports-feedback-error', message);
            error.setAttribute('role', 'alert');
            container.append(error);
        }
        const state = archive?.current;
        if (state) {
            const notice = el('p', 'reports-quality reports-source-changed');
            notice.setAttribute('role', 'status');
            control.body.append(notice);
        }
        if (draftConflict) {
            control.body.append(el('p', 'reports-quality', '別の端末でメモが更新されました。使用する内容を選んでください。'));
            const latest = el('div', 'reports-row');
            latest.append(el('span', '', '保存済みのメモ'), el('p', 'reports-insight', state?.note || '（空欄）'));
            control.body.append(latest);
            const keep = button('編集中のメモを採用', () => {
                if (busy || !active() || !draftConflict || chosenRevision || loadedPeriod !== selected || archive?.current.id !== state?.id)
                    return;
                drafts.set(selected, { note: draft, revision: state?.id ?? null, baseNote: state?.note ?? '' });
                draftConflict = false;
                render();
            });
            keep.disabled = busy || !!chosenRevision;
            control.body.append(keep);
            const discard = button('保存済みのメモを採用', async () => {
                const id = request, period = selected, vault = deps.vault(), note = draft, revision = archive?.current.id;
                if (!await requestConfirmation({ owner: confirmationOwner, title: '編集中のメモを破棄しますか？', message: '保存済みの最新レポートを表示します。', acceptLabel: '破棄する', destructive: true }))
                    return;
                if (id !== request || period !== selected || vault !== deps.vault() || !vault?.unlocked || busy || !draftConflict || draft !== note || archive?.current.id !== revision)
                    return;
                drafts.delete(selected);
                draftConflict = false;
                draft = archive?.current.note ?? '';
                render();
            });
            discard.disabled = busy;
            control.body.append(discard);
        }
        const noteLabel = el('label', 'reports-memo-label', 'メモ');
        noteLabel.htmlFor = 'reports-memo';
        control.body.append(noteLabel);
        const memo = el('textarea', 'reports-memo');
        memo.id = 'reports-memo';
        memo.rows = 3;
        memo.maxLength = 2000;
        memo.value = draft;
        memo.disabled = busy;
        memo.placeholder = '今月の振り返り';
        memo.addEventListener('input', () => {
            if (!memo.isConnected || busy || !active() || loadedPeriod !== selected)
                return;
            draft = memo.value;
            // Keep the original revision during a conflict; typing cannot approve a remote overwrite.
            if (!draftConflict && draft === (archive?.current.note ?? ''))
                drafts.delete(selected);
            else {
                const held = drafts.get(selected);
                drafts.set(selected, { note: draft, revision: held ? held.revision : archive?.current.id ?? null, baseNote: held ? held.baseNote : archive?.current.note ?? '' });
            }
            const noteOnly = container.querySelector('.reports-note-only');
            if (noteOnly)
                noteOnly.disabled = busy || loadFailed || draftConflict || draft === archive?.current.note;
        });
        control.body.append(memo);
        const result = liveSource();
        const revision = chosenRevision ? archive?.history.find(item => item.id === chosenRevision) ?? state : state;
        const preview = livePreview(result.source);
        const submit = button(state ? 'レポートを更新' : 'レポートを作成', () => { void save(); }, 'save-action');
        control.body.append(submit);
        const status = el('p', 'reports-muted reports-payroll-status');
        control.body.append(status);
        const previewError = el('p', 'reports-preview-error');
        control.body.append(previewError);
        updateLiveControls(submit, status, previewError, result, preview);
        if (state) {
            const noteOnly = button('メモのみ保存', () => { void save(true); }, 'secondary-action reports-note-only');
            noteOnly.disabled = busy || loadFailed || draftConflict || draft === state.note;
            control.body.append(noteOnly);
        }
        const parts = reportParts(revision?.snapshot ?? preview.snapshot, revision ?? null);
        container.append(...parts.before);
        if (chosenRevision && revision)
            container.append(el('p', 'reports-insight', revision.note || 'この版のメモはありません。'));
        else
            container.append(control.root);
        container.append(...parts.after);
        if (archive?.history.length) {
            const history = el('details', 'reports-detail reports-history');
            history.append(el('summary', '', `保存履歴（${archive.history.length}件）`));
            const inner = el('div', 'reports-history-body');
            for (const version of archive.history) {
                const item = button(formatDateTime(version.savedAt, true), () => { if (busy)
                    return; chosenRevision = version.id; ++comparisonRequest; comparison = 'unchecked'; render(); }, 'reports-history-button');
                item.disabled = busy;
                inner.append(item);
            }
            history.append(inner);
            container.append(history);
        }
        Array.from(container.querySelectorAll('details.reports-detail')).forEach((node, index) => { node.open = openDetails[index] ?? false; });
        syncSourceNotice();
    }
    function openPeriod(period) {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period))
            return;
        selectPeriod(period);
    }
    return { render: () => { render(); if (archive && !busy)
            void compareSource(); }, refreshSource: () => { refreshSource(); if (archive && !busy)
            void compareSource(); }, refreshArchive, openPeriod, reset,
        isBusy: () => busy || confirmationPending(confirmationOwner), isDirty: () => drafts.size > 0 };
}
