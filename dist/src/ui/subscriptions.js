import { fixedCostRuleViews, migratedCardCostIds, migratableCardCost, latestFixedEvidence, ruleOverlapsContract } from '../fixed-costs/rule-fixed-costs.js';
import { PALETTE } from '../cloud/merchant-rules.js';
import { bindModalDismiss, modalHeader, requestConfirmation, confirmationPending, cancelConfirmation } from './modal.js';
import { formatYen as sharedYen, formatDate, formatMonth, categoryChip } from './formatters.js';
/** One management screen for card subscriptions, bank standing orders, and cash commitments. */
import { CARDS } from '../models/types.js';
import { ASSET_ACCOUNTS, cardRecurringKey } from '../cloud/assets.js';
import { CloudWriteUncertainError } from '../cloud/live-vault.js';
import { detectCardSubscriptions, fixedCostEvidence, fixedRuleRegisteredKeys, pendingCardSubscriptions, latestRegisteredCardCharges, contractCardEvidence, latestContractCardCharge, matchedCardRecurringDecision, subscriptionDecision } from '../subscriptions/detect.js';
import { contractMerchantKeys, contractPaymentHistory, nextContractPayment, paymentTermsOn, validatePaymentTerms } from '../fixed-costs/payment-history.js';
import { fixedCostState, monthlyEquivalent, priceOnDay } from '../fixed-costs/contracts.js';
import { showActivity } from './activity-feedback.js';
import { offerSettingsDraftRecovery } from '../cloud/cloud-settings.js';
const nextPayment = (item, day, source) => {
    const contract = item.contract ?? item.bank;
    const next = contract ? nextContractPayment(contract, day) : null;
    if (!contract || !next)
        return contract ? '予定なし' : '未設定';
    const amount = priceOnDay(contract.pricing ?? [], next, contract.amount), terms = paymentTermsOn(contract, next);
    const current = paymentTermsOn(contract, day);
    const changedRoute = terms.payment !== current.payment || terms.cardId !== current.cardId || terms.accountId !== current.accountId;
    const changedSchedule = scheduleLabel(terms) !== scheduleLabel(current);
    const changes = [amount !== (item.currentAmount ?? item.amount) ? yen(amount) : '', source && changedRoute ? paymentLabel(terms, source) : '', changedSchedule ? scheduleLabel(terms) : ''].filter(Boolean);
    return `${formatDate(next)}${changes.length ? `
変更予定：${changes.join(' · ')}` : ''}`;
};
const priceLabel = (item) => item.decision && !item.contract ? '登録済みの推定額' : item.priceKind === 'variable' ? (item.status === 'scheduled' ? '開始時の登録予算' : '登録予算') : item.status === 'scheduled' ? '開始時の契約額' : '現在の契約額';
const yen = (value) => sharedYen(value, 0, '—');
const localDate = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
function el(name, cls = '', text) { const node = document.createElement(name); if (cls)
    node.className = cls; if (text !== undefined)
    node.textContent = text; return node; }
function btn(text, click, cls = 'secondary-action') { const x = el('button', cls, text); x.type = 'button'; x.addEventListener('click', click); return x; }
function stateName(state) { return state === 'active' ? '利用中' : state === 'paused' ? '一時停止' : state === 'scheduled' ? '開始予定' : '終了済み'; }
function freqName(freq) { return freq === 'yearly' ? '毎年' : freq === 'weekly' ? '毎週' : '毎月'; }
function paymentLabel(terms, source) {
    return terms.payment === 'cash' ? '現金' : terms.payment === 'bank' ? (ASSET_ACCOUNTS.find(x => x.id === terms.accountId)?.name ?? '銀行口座') :
        source.assets.cardPreferences?.[terms.cardId ?? '']?.name ?? CARDS.find(x => x.id === terms.cardId)?.name ?? 'クレジットカード';
}
function scheduleLabel(terms) {
    return terms.frequency === 'weekly' ? `毎週${['日', '月', '火', '水', '木', '金', '土'][terms.weekday ?? 0]}曜日` :
        `${terms.frequency === 'yearly' ? `毎年${terms.monthOfYear}月` : '毎月'}${terms.dayOfMonth === 0 ? '末日' : `${terms.dayOfMonth}日`}`;
}
export function initSubscriptions(deps) {
    const root = document.getElementById('subscriptions-content');
    if (!root)
        throw new Error('固定費管理画面が見つかりません。');
    const currentSource = () => deps.scopedSource ? deps.scopedSource().source : deps.source();
    let pendingFixedCost = null;
    let tab = 'registered', busy = false, notice = '';
    let editing = null;
    let baseline = '', rawBaseline = '', initialAmount = '', initialTerms = null;
    let newContractId = null;
    let futurePaymentDate = null, futurePriceDate = null;
    const confirmationOwner = {};
    let epoch = 0;
    const confirming = () => confirmationPending(confirmationOwner);
    const dialog = el('dialog', 'fixed-cost-dialog finance-modal');
    dialog.setAttribute('aria-label', '固定支出の登録と編集');
    const form = el('form', 'fixed-cost-form');
    form.noValidate = true;
    const title = el('h2', '', '固定支出を追加');
    const header = modalHeader(title, () => { void closeDialog(); });
    form.append(header);
    const field = (name, label, kind, options) => {
        const box = el('label', 'fixed-cost-field');
        box.append(el('span', '', label));
        let input;
        if (kind === 'select') {
            const x = el('select', 'card-select');
            for (const [value, name] of options ?? [])
                x.add(new Option(name, value));
            input = x;
        }
        else if (kind === 'textarea') {
            const x = el('textarea');
            x.rows = 2;
            x.maxLength = 500;
            input = x;
        }
        else {
            const x = el('input');
            x.type = kind;
            if (kind === 'number') {
                x.min = '1';
                x.step = '1';
                x.inputMode = 'numeric';
            }
            input = x;
        }
        input.name = name;
        box.append(input);
        form.append(box);
        return box;
    };
    field('name', '名称', 'text');
    field('category', 'カテゴリー', 'select');
    field('amount', '契約額・予算', 'number');
    field('method', '支払方法', 'select', [['card', 'カード払い'], ['bank', '銀行口座'], ['cash', '現金']]);
    field('cardId', '支払カード', 'select');
    field('merchant', '明細の利用先（請求照合・任意）', 'text');
    field('accountId', '引落口座', 'select', ASSET_ACCOUNTS.filter(a => a.id !== 'nisa').map(a => [a.id, a.name]));
    const priceKindField = field('priceKind', '金額の種類', 'select', [['fixed', '固定額'], ['variable', '変動額（登録額は予算）']]);
    const priceChoices = el('fieldset', 'fixed-cost-price-choices');
    priceChoices.append(el('legend', '', '金額の種類'));
    for (const [value, label] of [['fixed', '固定額'], ['variable', '変動額']]) {
        const option = el('label', 'fixed-cost-price-choice');
        const radio = el('input');
        radio.type = 'radio';
        radio.name = 'priceKindChoice';
        radio.value = value;
        radio.addEventListener('change', () => { if (radio.checked) {
            set('priceKind', value);
            updateConditional();
        } });
        option.append(radio, el('span', '', label));
        priceChoices.append(option);
    }
    form.append(priceChoices);
    field('frequency', '支払周期', 'select', [['monthly', '毎月'], ['yearly', '毎年'], ['weekly', '毎週']]);
    field('startOn', '契約開始日', 'date');
    field('paymentDate', '適用日', 'date');
    field('priceDate', '料金の適用日', 'date');
    field('priceAction', '将来の料金変更予定', 'select', [['append', '新しい変更を追加'], ['revise', '最新の変更予定を修正'], ['cancel', '変更予定を取り消す']]);
    field('paymentAction', '将来の支払条件の変更予定', 'select', [['append', '新しい変更を追加'], ['revise', '最新の変更予定を修正'], ['cancel', '変更予定を取り消す']]);
    field('month', '支払月（毎年の場合）', 'select', Array.from({ length: 12 }, (_, i) => [String(i + 1), `${i + 1}月`]));
    field('day', '支払日', 'select', [['0', '末日'], ...Array.from({ length: 31 }, (_, i) => [String(i + 1), `${i + 1}日`])]);
    field('weekday', '支払曜日', 'select', [['0', '日曜日'], ['1', '月曜日'], ['2', '火曜日'], ['3', '水曜日'], ['4', '木曜日'], ['5', '金曜日'], ['6', '土曜日']]);
    field('status', '契約状態の変更', 'select', [['', '変更しない'], ['active', '再開'], ['paused', '一時停止'], ['ended', '契約終了']]);
    const statusDateField = field('statusDate', '適用日', 'date');
    field('note', 'メモ', 'textarea');
    const context = el('p', 'fixed-cost-equivalent');
    header.after(context);
    const equivalent = el('p', 'fixed-cost-equivalent');
    form.append(equivalent);
    const error = el('p', 'fixed-cost-form-error');
    error.setAttribute('role', 'alert');
    form.append(error);
    const histories = el('div', 'fixed-cost-histories');
    form.append(histories);
    const buttons = el('div', 'fixed-cost-form-actions finance-modal-actions');
    const remove = btn('削除', () => { void deleteCurrent(); }, 'danger-action');
    const clear = btn('変更をクリア', clearDraft);
    const cancel = btn('キャンセル', () => closeDialog());
    const save = el('button', 'save-action', '保存');
    save.type = 'submit';
    buttons.append(remove, clear, cancel, save);
    form.append(buttons);
    dialog.append(form);
    document.body.append(dialog);
    function openDetails(item) { const source = currentSource(); if (!source)
        return; if (deps.openCardRule && item.rule) {
        deps.openCardRule({ rule: item.rule });
        return;
    } if (deps.openCardRule && item.contract && migratableCardCost(item.contract)) {
        deps.openCardRule({ legacy: item.contract });
        return;
    } startEdit(item, source); }
    const editorOpen = () => dialog.open;
    function renderHistories(item) {
        histories.replaceChildren();
        histories.hidden = !item;
        if (!item)
            return;
        const origin = item.contract ?? item.bank, source = currentSource(), today = localDate();
        const section = (label) => { const d = el('details', 'fixed-cost-history'); d.append(el('summary', '', label)); histories.append(d); return d; };
        const line = (parent, left, right, cls = '') => { const row = el('div', `fixed-cost-detail-line ${cls}`); row.append(el('span', '', left), el('strong', '', right)); parent.append(row); };
        if (item.lastAmount !== undefined)
            line(histories, '最新の請求実績', `${yen(item.lastAmount)}（${formatMonth(item.lastMonth, '年月不明')}）`);
        if (origin) {
            const prices = origin.pricing ?? [];
            if (prices.length > 1) {
                const d = section('料金変更履歴');
                for (const p of [...prices].reverse())
                    line(d, `${formatDate(p.effectiveOn)}${p.effectiveOn > today ? '（適用予定）' : ''}`, yen(p.amount));
            }
            const routes = contractPaymentHistory(origin);
            if (source && routes.length > 1) {
                const d = section('支払条件の変更履歴');
                const active = routes.reduce((last, x, i) => x.effectiveOn <= today ? i : last, -1);
                for (const [i, t] of [...routes.entries()].reverse())
                    line(d, `${formatDate(t.effectiveOn)} · ${i === active ? '現在適用中' : i > active ? '適用予定' : '過去の条件'}`, `${paymentLabel(t, source)} · ${scheduleLabel(t)}${t.merchantKey ? ' · ' + t.merchantKey.slice(t.merchantKey.indexOf('|') + 1) : ''}`, 'fixed-cost-payment-history');
            }
            if (origin.endOn || origin.pauses?.length) {
                const d = section('契約状態の履歴');
                d.classList.add('fixed-cost-status-history');
                if (origin.endOn)
                    line(d, '契約終了日', formatDate(origin.endOn));
                for (const pause of [...(origin.pauses ?? [])].reverse())
                    line(d, '停止期間', `${formatDate(pause.startOn)} ～ ${formatDate(pause.endOn, '再開日未設定')}`);
            }
        }
        histories.hidden = !histories.childElementCount;
    }
    async function deleteCurrent() {
        const item = editing, vault = deps.vault();
        if (!item || !vault?.unlocked || busy || confirming() || !dialog.open)
            return;
        const expected = item.bank ?? item.contract;
        if (!expected)
            return;
        const current = () => { const doc = vault.assetSettings(); return item.bank ? doc.recurring.find(x => x.id === item.id) : doc.fixedCosts?.find(x => x.id === item.id); };
        const revision = epoch, snapshot = formSnapshot();
        if (JSON.stringify(current()) !== JSON.stringify(expected)) {
            error.textContent = '契約が更新されました。閉じて最新情報から編集してください。';
            render();
            return;
        }
        if (!await requestConfirmation({ owner: confirmationOwner, parent: dialog, title: '固定費を削除しますか？', message: `「${item.name}」の固定費登録と料金・支払条件の履歴を削除します。カードの請求明細は削除されません。`, acceptLabel: '削除する', destructive: true }))
            return;
        if (revision !== epoch || busy || !dialog.open || deps.vault() !== vault || !vault.unlocked || editing !== item || formSnapshot() !== snapshot)
            return;
        if (JSON.stringify(current()) !== JSON.stringify(expected)) {
            error.textContent = '契約が更新されました。閉じて最新情報から編集してください。';
            render();
            return;
        }
        busy = true;
        form.inert = true;
        showActivity('固定費を削除中…', 'working');
        try {
            if (item.contract)
                await vault.deleteFixedCost(item.contract.id);
            else if (item.bank)
                await vault.deleteRecurring(item.bank.id);
            if (revision !== epoch || deps.vault() !== vault || !vault.unlocked)
                return;
            busy = false;
            form.inert = false;
            void closeDialog(true);
            deps.onSaved();
            render();
            showActivity('固定費を削除しました。', 'good');
        }
        catch (e) {
            if (revision === epoch && deps.vault() === vault && vault.unlocked) {
                busy = false;
                form.inert = false;
                updateConditional();
                error.textContent = e instanceof Error ? e.message : '削除できませんでした。';
                showActivity(error.textContent, 'bad');
            }
        }
    }
    const input = (name) => form.elements.namedItem(name);
    const set = (name, value) => { input(name).value = value; };
    const get = (name) => input(name).value;
    const formSnapshot = () => JSON.stringify([...form.elements].filter(e => (e instanceof HTMLInputElement || e instanceof HTMLSelectElement || e instanceof HTMLTextAreaElement) && e.name !== 'priceKindChoice').map(e => [e.name, e.value]));
    // Hidden controls are retained for switching modes, not part of the saved draft.
    const semanticSnapshot = () => JSON.stringify([...form.elements].filter(e => (e instanceof HTMLInputElement || e instanceof HTMLSelectElement || e instanceof HTMLTextAreaElement) && e.name !== 'priceKindChoice' && (e.name === 'priceKind' || !e.closest('.fixed-cost-field')?.hasAttribute('hidden'))).map(e => [e.name, e.value]));
    const isDirty = () => editorOpen() && semanticSnapshot() !== baseline;
    const resetDirty = () => { baseline = semanticSnapshot(); rawBaseline = formSnapshot(); };
    const origin = () => editing?.contract ?? editing?.bank;
    const readTerms = () => ({ payment: get('method'), cardId: get('method') === 'card' ? get('cardId') : null,
        merchantKey: get('method') === 'card' && get('merchant').trim() ? cardRecurringKey(get('cardId'), get('merchant').trim()) : null,
        accountId: get('method') === 'bank' ? get('accountId') : null, frequency: get('frequency'),
        dayOfMonth: get('frequency') === 'weekly' ? null : Number(get('day')), monthOfYear: get('frequency') === 'yearly' ? Number(get('month')) : null, weekday: get('frequency') === 'weekly' ? Number(get('weekday')) : null });
    const termsChanged = () => !!initialTerms && JSON.stringify(readTerms()) !== JSON.stringify(initialTerms);
    const amountChanged = () => !!origin() && Number(get('amount')) !== Number(initialAmount);
    const nextDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    function updateConditional() {
        const method = get('method'), frequency = get('frequency'), existing = origin(), creating = !existing;
        form.dataset.method = method;
        form.dataset.frequency = frequency;
        const shown = new Set(['name', 'method', 'priceKind', 'amount', 'frequency', 'startOn', 'note']);
        if (method !== 'card')
            shown.add('category');
        if (method === 'card') {
            shown.add('cardId');
            shown.add('merchant');
        }
        if (method === 'bank')
            shown.add('accountId');
        if (frequency === 'yearly')
            shown.add('month');
        shown.add(frequency === 'weekly' ? 'weekday' : 'day');
        if (existing) {
            shown.add('status');
            if (get('status'))
                shown.add('statusDate');
            statusDateField.querySelector('span').textContent = get('status') === 'active' ? '再開日' : '最終有効日';
            if (futurePaymentDate)
                shown.add('paymentAction');
            if (futurePriceDate)
                shown.add('priceAction');
            const route = get('paymentAction'), price = get('priceAction');
            const editPrice = price !== 'cancel' && (amountChanged() || price === 'revise' || !!futurePriceDate && price === 'append');
            const editRoute = route !== 'cancel' && (termsChanged() || route === 'revise' || !!futurePaymentDate && route === 'append');
            const split = !!futurePaymentDate || editRoute && !!futurePriceDate;
            const today = localDate(), dates = [today, existing.startOn];
            const priceMin = () => { const prices = existing.pricing ?? []; return [...dates, price === 'revise' ? nextDay(today) : futurePriceDate ? nextDay(futurePriceDate) : prices.at(-1)?.effectiveOn ?? existing.startOn, ...(price === 'revise' ? [nextDay(prices.at(-2).effectiveOn)] : [])].sort().at(-1); };
            const routeMin = () => { const history = contractPaymentHistory(existing); return [...dates, route === 'revise' ? nextDay(today) : history.length === 1 && today < existing.startOn ? existing.startOn : nextDay(history.at(-1).effectiveOn), ...(route === 'revise' ? [nextDay(history.at(-2).effectiveOn)] : [])].sort().at(-1); };
            const configure = (name, min, preferred, role) => {
                const control = input(name), previous = control.dataset.defaultDate;
                const next = preferred && preferred >= min ? preferred : min;
                if (!control.value || control.dataset.dateRole !== role || control.value === previous)
                    control.value = next;
                control.min = min;
                control.dataset.defaultDate = next;
                control.dataset.dateRole = role;
                shown.add(name);
            };
            if (split) {
                if (editPrice) {
                    const shared = input('paymentDate'), priceControl = input('priceDate');
                    if (shared.dataset.dateRole === 'price' && shared.value !== shared.dataset.defaultDate) {
                        priceControl.value = shared.value;
                        priceControl.dataset.dateRole = 'price';
                    }
                    configure('priceDate', priceMin(), price === 'revise' ? futurePriceDate : null, 'price');
                }
                if (editRoute)
                    configure('paymentDate', routeMin(), route === 'revise' ? futurePaymentDate : null, 'route');
            }
            else if (editPrice || editRoute) {
                const priceControl = input('priceDate'), shared = input('paymentDate');
                if (editPrice && !editRoute && priceControl.value && priceControl.value !== priceControl.dataset.defaultDate) {
                    shared.value = priceControl.value;
                    shared.dataset.dateRole = 'price';
                }
                const min = [...(editPrice ? [priceMin()] : []), ...(editRoute ? [routeMin()] : [])].sort().at(-1);
                const preferred = editPrice && price === 'revise' ? futurePriceDate : editRoute && route === 'revise' ? futurePaymentDate : null;
                configure('paymentDate', min, preferred, editPrice && editRoute ? 'both' : editPrice ? 'price' : 'route');
            }
            else
                set('paymentDate', '');
            if (!split || !editPrice)
                set('priceDate', '');
            input('paymentDate').closest('label').querySelector('span').textContent = split ? '支払条件の適用日' : '適用日';
        }
        for (const box of form.querySelectorAll('.fixed-cost-field')) {
            const control = box.querySelector('[name]');
            box.hidden = !shown.has(control.name);
            control.disabled = box.hidden;
        }
        priceKindField.hidden = true;
        priceChoices.hidden = false;
        for (const radio of priceChoices.querySelectorAll('input'))
            radio.checked = radio.value === get('priceKind');
        if (creating && (editing?.candidate || editing?.decision)) {
            input('method').disabled = true;
            input('cardId').disabled = !!editing.decision;
            const changedCard = !!editing.candidate && !editing.decision && get('cardId') !== editing.candidate.cardId;
            context.hidden = !changedCard;
            context.textContent = changedCard ? '検出元のカードの候補は対象外になります。' : '';
        }
        // Cancellation affects only the last future route; no hidden edits may be submitted.
        if (existing && get('paymentAction') === 'cancel' && !termsChanged())
            for (const n of ['method', 'cardId', 'merchant', 'accountId', 'frequency', 'month', 'day', 'weekday'])
                input(n).disabled = true;
        if (existing && get('priceAction') === 'cancel' && !amountChanged())
            input('amount').disabled = true;
        equivalent.hidden = false;
        const amount = get('priceAction') === 'cancel' && futurePriceDate && !amountChanged() ? existing.pricing.at(-2).amount : Number(get('amount'));
        const effectiveFrequency = existing && get('paymentAction') === 'cancel' && futurePaymentDate && !termsChanged() ? contractPaymentHistory(existing).at(-2).frequency : frequency;
        equivalent.textContent = Number.isSafeInteger(amount) && amount > 0 ? `月額換算：${yen(monthlyEquivalent({ amount, frequency: effectiveFrequency }))}` : '';
        clear.hidden = creating;
        remove.hidden = creating;
        clear.disabled = !isDirty();
        remove.disabled = busy || !deps.vault()?.unlocked;
        save.disabled = busy || !deps.vault()?.unlocked || (!creating && !isDirty());
    }
    form.addEventListener('input', event => { const target = event.target; if (target instanceof HTMLInputElement && target.name === 'priceKindChoice' && target.checked)
        set('priceKind', target.value); updateConditional(); });
    form.addEventListener('change', updateConditional);
    async function closeDialog(force = false) {
        if (busy || confirming() || !editorOpen())
            return;
        const revision = epoch, draft = editing;
        if (!force && isDirty()) {
            const snapshot = formSnapshot();
            if (!await requestConfirmation({ owner: confirmationOwner, parent: dialog, title: '未保存の変更を破棄しますか？', message: '入力した内容は保存されません。', acceptLabel: '破棄する', cancelLabel: '編集を続ける', destructive: true }))
                return;
            if (revision !== epoch || busy || !editorOpen() || editing !== draft || formSnapshot() !== snapshot)
                return;
        }
        dialog.close();
        editing = null;
        initialTerms = null;
        initialAmount = '';
        futurePaymentDate = null;
        futurePriceDate = null;
        baseline = rawBaseline = '';
        error.textContent = '';
        form.reset();
        context.textContent = '';
        equivalent.textContent = '';
        histories.replaceChildren();
    }
    bindModalDismiss(dialog, () => { void closeDialog(); });
    function clearDraft() {
        if (busy || confirming() || !editing || !dialog.open || !isDirty())
            return;
        for (const [name, value] of JSON.parse(rawBaseline))
            set(name, value);
        error.textContent = '';
        updateConditional();
    }
    function startEdit(item, source = currentSource()) {
        if (busy || confirming() || !source || editorOpen())
            return;
        epoch++;
        newContractId = null;
        editing = item;
        error.textContent = '';
        const existing = origin(), today = localDate();
        form.classList.add('fixed-cost-create-mode');
        const order = ['name', 'amount', 'method', 'cardId', 'accountId', 'merchant', 'choices', 'category', 'priceKind', 'frequency', 'startOn', 'month', 'day', 'weekday', 'priceAction', 'paymentAction', 'priceDate', 'paymentDate', 'status', 'statusDate', 'note'];
        for (const name of order)
            form.insertBefore(name === 'choices' ? priceChoices : input(name).closest('.fixed-cost-field'), equivalent);
        title.textContent = existing ? '固定費を編集' : item?.candidate ? '検出候補の内容を確認して登録' : '固定費を登録';
        context.hidden = !existing;
        const last = existing ? contractPaymentHistory(existing).at(-1) : null;
        futurePaymentDate = existing && last && last.effectiveOn > today && contractPaymentHistory(existing).length > 1 ? last.effectiveOn : null;
        const lastPrice = existing?.pricing?.at(-1);
        futurePriceDate = existing && lastPrice && lastPrice.effectiveOn > today && (existing.pricing?.length ?? 0) > 1 ? lastPrice.effectiveOn : null;
        context.textContent = existing && item ? `${stateName(item.status)} · ${priceLabel(item)} ${yen(item.currentAmount ?? item.amount)} · ${item.payment}\n次回支払予定：${nextPayment(item, today, source)}${futurePaymentDate || (existing.pricing?.at(-1)?.effectiveOn ?? '') > today ? `\n編集欄は登録済みの最新条件（適用予定を含む）です。${(existing.pricing?.at(-1)?.effectiveOn ?? '') > today ? '\n料金：' + formatDate(existing.pricing.at(-1).effectiveOn) + 'から ' + yen(existing.amount) : ''}${futurePaymentDate ? '\n支払条件：' + formatDate(futurePaymentDate) + 'から ' + paymentLabel(last, source) + ' · ' + scheduleLabel(last) : ''}` : ''}` : '';
        if (existing && today < existing.startOn && !existing.paymentHistory)
            context.textContent += '\n開始日前は、契約開始日を適用日に指定すると初期の支払条件を訂正できます。';
        const terms = last ? validatePaymentTerms(last) : null;
        const legacy = item?.decision, originalCard = item?.candidate?.cardId ?? legacy?.cardId ?? null;
        const cards = CARDS.map(c => [c.id, source.assets.cardPreferences?.[c.id]?.name ?? c.name]);
        const c = input('cardId');
        c.replaceChildren();
        for (const [id, name] of cards)
            c.add(new Option(name, id));
        const cats = input('category');
        cats.replaceChildren();
        cats.add(new Option('未分類', ''));
        for (const category of source.categories)
            cats.add(new Option(category.name, category.id));
        const categoryId = existing?.categoryId ?? '';
        if (categoryId && !Array.from(cats.options).some(o => o.value === categoryId))
            cats.add(new Option('未登録のカテゴリー', categoryId));
        set('name', item?.name ?? '');
        set('category', categoryId);
        const methodSelect = input('method');
        const cardOption = Array.from(methodSelect.options).find(o => o.value === 'card');
        if (cardOption)
            cardOption.disabled = !!deps.openCardRule && !item;
        set('method', terms?.payment ?? item?.kind ?? (deps.openCardRule ? 'bank' : 'card'));
        set('cardId', terms?.cardId ?? originalCard ?? cards[0]?.[0] ?? '');
        const knownKey = terms ? terms.merchantKey : item?.candidate?.key ?? item?.decisionKey ?? null;
        set('merchant', knownKey ? knownKey.slice(knownKey.indexOf('|') + 1) : '');
        set('accountId', terms?.accountId ?? 'rakuten-bank');
        set('priceKind', existing?.priceKind ?? 'fixed');
        set('amount', item ? String(item.amount) : '');
        set('paymentDate', '');
        set('priceDate', '');
        set('paymentAction', futurePaymentDate ? 'revise' : 'append');
        set('priceAction', futurePriceDate ? 'revise' : 'append');
        set('frequency', terms?.frequency ?? item?.frequency ?? 'monthly');
        set('startOn', existing?.startOn ?? (legacy && item?.candidate?.months[0] ? `${item.candidate.months[0]}-01` : today));
        set('month', String(terms?.monthOfYear ?? new Date().getMonth() + 1));
        set('day', String(terms?.dayOfMonth ?? new Date().getDate()));
        set('weekday', String(terms?.weekday ?? new Date().getDay()));
        set('status', '');
        set('statusDate', today);
        input('statusDate').min = get('statusDate');
        set('note', existing?.note ?? '');
        input('startOn').readOnly = !!existing || !!legacy;
        input('merchant').readOnly = !existing && !!knownKey;
        initialAmount = get('amount');
        initialTerms = existing ? readTerms() : null;
        updateConditional();
        resetDirty();
        renderHistories(item);
        dialog.showModal();
        updateConditional();
        input('name').focus();
    }
    function latestEvidence(origin, observations) {
        const last = latestContractCardCharge(observations);
        const observation = last ? observations.find(o => o.period === last.month) : undefined;
        // Legacy or incomplete history cannot prove the amount on the charge date.
        return { lastAmount: last?.amount, lastMonth: last?.month, lastDifference: observation && last && origin.pricing?.length && origin.pricing[0].effectiveOn <= observation.usedOn ? last.amount - priceOnDay(origin.pricing ?? [], observation.usedOn, origin.amount) : undefined };
    }
    function itemsFromSource(source, candidates = detectCardSubscriptions(source), latest = latestRegisteredCardCharges(source)) {
        const today = localDate();
        const contracts = source.assets.fixedCosts ?? [];
        const list = [];
        const registeredKeys = contractMerchantKeys(source.assets);
        for (const key of fixedRuleRegisteredKeys(source))
            registeredKeys.add(key);
        const migrated = migratedCardCostIds(source);
        const evidence = fixedCostEvidence(source, today);
        const historyEvidence = contractCardEvidence(source, today);
        for (const bank of source.assets.recurring) {
            if (bank.kind !== 'expense')
                continue;
            const status = bank.endOn !== null && (bank.endOn < today || bank.endOn < bank.startOn && bank.endOn === today) ? 'ended' : bank.startOn > today ? 'scheduled' : !bank.enabled ||
                (bank.pauses ?? []).some(p => today >= p.startOn && (p.endOn === null || today <= p.endOn)) ? 'paused' : 'active';
            const terms = paymentTermsOn(bank, today), last = latestEvidence(bank, historyEvidence(bank));
            list.push({ kind: terms.payment, id: bank.id, name: bank.name, amount: bank.amount, currentAmount: priceOnDay(bank.pricing ?? [], today, bank.amount), frequency: terms.frequency, payment: paymentLabel(terms, source),
                status, priceKind: bank.priceKind ?? 'fixed', bank, categoryId: bank.categoryId, ...last });
        }
        const decisions = source.assets.cardRecurringDecisions ?? {};
        for (const contract of contracts) {
            const automatic = migratableCardCost(contract);
            if (automatic && (migrated.has(contract.id) || source.rules.some(rule => ruleOverlapsContract(rule, contract))))
                continue;
            const charge = automatic && contract.merchantKey ? latestFixedEvidence(evidence.get(contract.merchantKey) ?? [], contract.frequency) : null;
            const terms = paymentTermsOn(contract, today);
            const found = terms.merchantKey ? candidates.find(c => c.key === terms.merchantKey) : undefined;
            const last = latestEvidence(contract, historyEvidence(contract));
            list.push({ kind: terms.payment, id: contract.id, name: contract.name, amount: contract.amount, currentAmount: priceOnDay(contract.pricing, today, contract.amount), frequency: terms.frequency,
                payment: paymentLabel(terms, source),
                status: fixedCostState(contract, today), priceKind: contract.priceKind, contract, categoryId: contract.categoryId, candidate: found, ...last,
                ...(automatic && deps.openCardRule ? { automatic: true, unknownAmount: false, currentAmount: charge?.amount ?? priceOnDay(contract.pricing, today, contract.amount), usedOn: charge?.usedOn, lastDifference: undefined, ...(!charge ? { legacyAmountNote: '旧登録額（明細未取得・照合不可）' } : {}) } : {}) });
        }
        for (const { rule, charge, usage, categoryId, status } of fixedCostRuleViews(source, today)) {
            list.push({ kind: 'card', id: rule.fixedCost.legacyId ?? rule.id, name: rule.displayName || rule.pattern, amount: usage ? usage.average ?? 0 : charge?.amount ?? 0, frequency: rule.fixedCost.frequency,
                payment: usage && usage.cards.length > 1 ? '複数カード' : source.assets.cardPreferences?.[rule.cardId ?? usage?.cards[0]?.cardId ?? charge?.cardId ?? '']?.name ?? CARDS.find(c => c.id === (rule.cardId ?? usage?.cards[0]?.cardId ?? charge?.cardId))?.name ?? (usage ? 'カード払い' : 'カード未取得'), status, priceKind: 'fixed', rule, automatic: true, unknownAmount: usage ? usage.average === null : !charge, usedOn: charge?.usedOn, previousRoute: charge?.previousRoute, categoryId, ...(usage ? { usage } : {}) });
        }
        for (const [key, decision] of Object.entries(decisions)) {
            if (decision.state !== 'registered' || registeredKeys.has(key) || candidates.some(c => matchedCardRecurringDecision(decisions, c) === key && registeredKeys.has(c.key)))
                continue;
            const found = candidates.find(c => matchedCardRecurringDecision(decisions, c) === key);
            const last = latest.get(found?.key ?? key);
            list.push({ kind: 'card', id: `legacy:${key}`, name: decision.label, amount: decision.amount, frequency: decision.frequency,
                payment: source.assets.cardPreferences?.[decision.cardId]?.name ?? CARDS.find(c => c.id === decision.cardId)?.name ?? 'クレジットカード',
                status: 'active', priceKind: 'fixed', decision, decisionKey: key, candidate: found, lastAmount: last?.amount, lastMonth: last?.month });
        }
        return list.sort((a, b) => a.status.localeCompare(b.status) || a.name.localeCompare(b.name, 'ja'));
    }
    const legacyContract = (item) => {
        if (!item.decision)
            return null;
        const d = item.decision;
        const startOn = get('startOn');
        const match = item.decisionKey ?? cardRecurringKey(d.cardId, d.merchant);
        return { id: crypto.randomUUID(), name: d.label, payment: 'card', cardId: d.cardId, merchantKey: match, categoryId: null,
            frequency: d.frequency, dayOfMonth: 1, monthOfYear: d.frequency === 'yearly' ? Number(startOn.slice(5, 7)) : null, weekday: null,
            startOn, endOn: null, amount: d.amount, priceKind: 'fixed', pricing: [{ effectiveOn: startOn, amount: d.amount }], pauses: [], note: '', updatedAt: new Date().toISOString() };
    };
    async function persist(event) {
        event.preventDefault();
        if (busy || confirming() || !editorOpen())
            return;
        const vault = deps.vault();
        if (!vault?.unlocked) {
            error.textContent = '保管庫の解除が必要です。';
            return;
        }
        const revision = epoch, submitted = formSnapshot();
        try {
            const amount = Number(get('amount')), name = get('name').trim(), startOn = get('startOn');
            const frequency = get('frequency'), method = get('method');
            const existing = editing?.bank ?? editing?.contract;
            const categoryId = method === 'card' ? existing?.categoryId ?? null : get('category') || null;
            const priceKind = get('priceKind'), note = get('note').trim();
            if (existing) {
                const doc = vault.assetSettings(), current = editing?.bank ? doc.recurring.find(x => x.id === editing.id) : doc.fixedCosts?.find(x => x.id === editing.id);
                if (JSON.stringify(current) !== JSON.stringify(existing))
                    throw new Error('契約が更新されました。閉じて最新情報から編集してください。');
            }
            if (editing?.decision && JSON.stringify(vault.assetSettings().cardRecurringDecisions?.[editing.decisionKey]) !== JSON.stringify(editing.decision))
                throw new Error('登録元が更新されました。閉じて最新情報から編集してください。');
            if (!name || name.length > 80)
                throw new Error('名称を正しく入力してください。');
            if (!Number.isSafeInteger(amount) || amount <= 0)
                throw new Error('金額を正しく入力してください。');
            if (existing && (get('paymentAction') === 'cancel' || get('priceAction') === 'cancel')) {
                const snapshot = formSnapshot();
                if (!await requestConfirmation({ owner: confirmationOwner, parent: dialog, title: '変更予定を取り消しますか？', message: '選択した最新の変更予定を取り消し、それ以前の設定を維持します。その他の未保存の変更もまとめて保存します。', acceptLabel: '保存する', destructive: true }))
                    return;
                if (revision !== epoch || !dialog.open || busy || deps.vault() !== vault || !vault.unlocked || formSnapshot() !== snapshot)
                    return;
            }
            busy = true;
            form.inert = true;
            save.disabled = true;
            showActivity('固定費を保存中…', 'working');
            if (existing) {
                const edit = { name, categoryId, priceKind, note };
                const priceAction = get('priceAction');
                if (priceAction === 'cancel' && futurePriceDate) {
                    if (amountChanged())
                        throw new Error('金額を元に戻してから料金変更予定を取り消してください。');
                    edit.price = { cancelDate: futurePriceDate };
                }
                else if (amountChanged() || !!futurePriceDate && (priceAction === 'append' || priceAction === 'revise' && get(input('priceDate').disabled ? 'paymentDate' : 'priceDate') !== futurePriceDate))
                    edit.price = { amount, effectiveOn: get(input('priceDate').disabled ? 'paymentDate' : 'priceDate'), ...(priceAction === 'revise' && futurePriceDate ? { replaceDate: futurePriceDate } : {}) };
                const action = get('paymentAction');
                if (action === 'cancel' && futurePaymentDate) {
                    if (termsChanged())
                        throw new Error('支払条件を元に戻してから変更予定を取り消してください。');
                    edit.payment = { cancelDate: futurePaymentDate };
                }
                else if (termsChanged() || !!futurePaymentDate && (action === 'append' || action === 'revise' && get('paymentDate') !== futurePaymentDate)) {
                    const terms = validatePaymentTerms(readTerms());
                    if (terms.payment === 'bank' && terms.accountId === 'nisa')
                        throw new Error('銀行引落の口座を指定してください。');
                    edit.payment = { terms, effectiveOn: get('paymentDate'), ...(action === 'revise' && futurePaymentDate ? { replaceDate: futurePaymentDate } : {}) };
                }
                if (get('status'))
                    edit.state = { action: get('status'), effectiveOn: get('statusDate') };
                if (!edit.price && !edit.payment && !edit.state && name === existing.name && categoryId === existing.categoryId && priceKind === (existing.priceKind ?? 'fixed') && note === (existing.note ?? ''))
                    throw new Error('保存する変更がありません。');
                await vault.editContract(existing, edit);
            }
            else {
                if (!startOn)
                    throw new Error('契約開始日を入力してください。');
                if (editing && editing.kind !== method)
                    throw new Error('候補の支払方法を変更できません。');
                const schedule = { frequency, dayOfMonth: frequency === 'weekly' ? null : Number(get('day')),
                    monthOfYear: frequency === 'yearly' ? Number(get('month')) : null, weekday: frequency === 'weekly' ? Number(get('weekday')) : null };
                const shared = { name, categoryId, amount, priceKind, note, ...schedule, startOn, endOn: null,
                    pricing: [{ effectiveOn: startOn, amount }], pauses: [] };
                if (method === 'bank') {
                    const entry = { ...shared, id: (newContractId ??= crypto.randomUUID()), kind: 'expense', fromAccountId: get('accountId'), toAccountId: null, enabled: true };
                    await vault.upsertRecurring(entry);
                }
                else if (method === 'card' || method === 'cash') {
                    const original = editing?.decision ? legacyContract(editing) : null;
                    const candidate = editing?.candidate;
                    const merchantKey = method === 'card' ? ((original && candidate ? candidate.key : original?.merchantKey) ?? (get('merchant').trim() ? cardRecurringKey(get('cardId'), get('merchant').trim()) : null)) : null;
                    const contract = { ...shared, id: (newContractId ??= original?.id ?? crypto.randomUUID()), payment: method, cardId: method === 'card' ? get('cardId') : null,
                        merchantKey, updatedAt: new Date().toISOString() };
                    const decision = contract.payment === 'card' && contract.merchantKey && candidate ? subscriptionDecision(candidate, contract.cardId === candidate.cardId ? 'registered' : 'ignored') : undefined;
                    await vault.upsertFixedCost(contract, decision, editing?.decision ? { key: editing.decisionKey, decision: editing.decision } : undefined);
                }
                else
                    throw new Error('支払方法が不正です。');
            }
            if (revision !== epoch || deps.vault() !== vault || !vault.unlocked)
                return;
            busy = false;
            form.inert = false;
            save.disabled = false;
            void closeDialog(true);
            notice = '';
            deps.onSaved();
            render();
            showActivity('固定費の設定を保存しました。', 'good');
        }
        catch (e) {
            if (revision !== epoch || deps.vault() !== vault || !vault.unlocked)
                return;
            busy = false;
            form.inert = false;
            updateConditional();
            const msg = e instanceof Error ? e.message : '保存できませんでした。';
            const valid = () => revision === epoch && dialog.open && deps.vault() === vault && vault.unlocked && formSnapshot() === submitted;
            let removeRecovery = () => { };
            if (e instanceof CloudWriteUncertainError && vault.registerSettingsDraftRecovery(e, 'assets', '固定費の編集', valid, () => {
                void closeDialog(true);
                notice = '';
                render();
            }, (_outcome, confirmedBase) => {
                removeRecovery();
                if (!confirmedBase || revision !== epoch || !dialog.open || deps.vault() !== vault)
                    return;
                const source = currentSource(), id = editing?.bank?.id ?? editing?.contract?.id ?? newContractId;
                if (!source || !id)
                    return;
                const acknowledged = { ...source, assets: confirmedBase.document };
                const item = itemsFromSource(acknowledged).find(x => x.id === id);
                if (!item)
                    return;
                const sent = new Map(JSON.parse(submitted)), later = new Map(JSON.parse(formSnapshot()));
                // The submitted record is now an existing contract. Do not register its ID again or reapply a submitted history action.
                dialog.close();
                startEdit(item, acknowledged);
                for (const [name, value] of later) {
                    if (value !== sent.get(name) && !['startOn', 'priceAction', 'paymentAction', 'priceDate', 'paymentDate'].includes(name))
                        set(name, value);
                }
                if (amountChanged() && futurePriceDate)
                    set('priceAction', 'revise');
                if (termsChanged() && futurePaymentDate)
                    set('paymentAction', 'revise');
                for (const name of ['priceAction', 'paymentAction', 'priceDate', 'paymentDate']) {
                    const value = later.get(name);
                    if (value !== undefined && value !== sent.get(name))
                        set(name, value);
                }
                updateConditional();
            }))
                removeRecovery = offerSettingsDraftRecovery(error);
            error.textContent = e instanceof CloudWriteUncertainError ? '保存結果未確認です。入力を保持したまま保存結果を確認してください。' : msg;
            showActivity(error.textContent, 'bad');
        }
    }
    form.addEventListener('submit', event => { void persist(event); });
    async function markCandidate(candidate, ignore) {
        if (busy)
            return;
        if (!ignore) {
            if (deps.openCardRule) {
                deps.openCardRule({ candidate });
                return;
            }
            // A detection hint is not a registered contract. Review the estimated
            // amount, recurrence and start date before an encrypted cloud write.
            startEdit({ kind: 'card', id: `candidate:${candidate.key}`, name: candidate.merchant, amount: candidate.amount,
                frequency: candidate.frequency, payment: candidate.cardName, status: 'active', priceKind: 'fixed', candidate });
            return;
        }
        if (!deps.vault()?.unlocked)
            return;
        await changeCandidateDecision(candidate.key, subscriptionDecision(candidate, 'ignored'));
    }
    async function changeCandidateDecision(key, decision) {
        const vault = deps.vault();
        if (!vault?.unlocked || busy)
            return;
        const revision = epoch, ignoring = decision !== null;
        const current = () => revision === epoch && deps.vault() === vault && vault.unlocked;
        busy = true;
        render();
        showActivity(ignoring ? '候補から除外しています…' : '候補に戻しています…', 'working');
        try {
            await vault.setCardRecurringDecision(key, decision);
            if (!current())
                return;
            notice = '';
            deps.onSaved();
            showActivity(ignoring ? '候補から除外しました。' : '候補に戻しました。', 'good');
        }
        catch (e) {
            if (!current())
                return;
            const unknown = e instanceof CloudWriteUncertainError;
            notice = unknown ? '保存結果未確認です。最新データを取得してから確認してください。' : e instanceof Error ? e.message : '保存できませんでした。';
            showActivity(notice, unknown ? 'warn' : 'bad');
        }
        finally {
            if (current()) {
                busy = false;
                render();
            }
        }
    }
    function render() {
        const online = !!deps.vault()?.unlocked;
        if (editorOpen()) {
            save.disabled = busy || !online || !!origin() && !isDirty();
            remove.disabled = busy || !online;
        }
        root.replaceChildren();
        const scoped = deps.scopedSource?.(), source = scoped ? scoped.source : deps.source();
        if (!source && scoped?.status) {
            root.append(el('p', 'subscriptions-muted', scoped.status));
            if (scoped.retry && scoped.status !== '年度明細を取得中…')
                root.append(btn('再試行', scoped.retry));
            return;
        }
        if (!source) {
            root.append(el('p', 'subscriptions-muted', 'OneDriveに接続してください。'));
            return;
        }
        const candidates = detectCardSubscriptions(source);
        const latest = latestRegisteredCardCharges(source);
        const items = itemsFromSource(source, candidates, latest), today = localDate(), active = items.filter(x => x.status !== 'ended');
        if (pendingFixedCost) {
            const id = pendingFixedCost;
            pendingFixedCost = null;
            const item = items.find(x => x.id === id);
            if (item)
                openDetails(item);
        }
        const groups = [{ label: 'カード払い', items: active.filter(x => x.kind === 'card') }, { label: '銀行・現金払い', items: active.filter(x => x.kind !== 'card') }];
        const subtotals = groups.map(group => {
            const activeItems = group.items.filter(x => x.status === 'active');
            return { label: group.label, unknown: activeItems.filter(x => x.unknownAmount).length,
                total: activeItems.filter(x => !x.unknownAmount).reduce((sum, x) => sum + monthlyEquivalent({ ...x, amount: x.currentAmount ?? x.amount }), 0) };
        });
        const unknown = subtotals.reduce((sum, x) => sum + x.unknown, 0), total = subtotals.reduce((sum, x) => sum + x.total, 0);
        const metrics = el('div', 'panel fixed-cost-metrics');
        const table = el('table', 'fixed-cost-conversion');
        table.setAttribute('aria-label', '固定費の月額・年額換算');
        const head = el('thead'), header = el('tr');
        for (const label of ['支払方法', '利用中の月額換算', '利用中の年額換算']) {
            const cell = el('th', '', label);
            cell.scope = 'col';
            header.append(cell);
        }
        head.append(header);
        table.append(head);
        const body = el('tbody');
        for (const subtotal of [...subtotals, { label: '全体', total, unknown }]) {
            const row = el('tr', subtotal.label === '全体' ? 'fixed-cost-total' : '');
            const label = el('th', '', subtotal.label);
            label.scope = 'row';
            if (subtotal.unknown)
                label.append(el('small', '', '判明分'));
            row.append(label, el('td', '', yen(subtotal.total)), el('td', '', yen(subtotal.total * 12)));
            body.append(row);
        }
        table.append(body);
        metrics.append(table);
        root.append(metrics);
        if (unknown)
            root.append(el('p', 'subscriptions-muted', `金額未取得・照合不可の固定費 ${unknown}件は換算額と残高予測に含まれません。`));
        const toolbar = el('div', 'fixed-cost-toolbar');
        const tabs = el('div', 'subscriptions-tabs');
        const decisions = source.assets.cardRecurringDecisions ?? {};
        const pending = pendingCardSubscriptions(source);
        const ignored = Object.entries(decisions).filter(([, d]) => d.state === 'ignored');
        for (const [value, label, count] of [['registered', '登録済み', items.filter(x => x.status !== 'ended').length], ['candidate', '検出候補', pending.length], ['ended', '終了済み', items.filter(x => x.status === 'ended').length], ['ignored', '対象外', ignored.length]]) {
            const button = btn(`${label} ${count}`, () => { tab = value; render(); }, 'subscriptions-tab' + (tab === value ? ' selected' : ''));
            button.setAttribute('aria-pressed', String(tab === value));
            tabs.append(button);
        }
        toolbar.append(tabs);
        const registration = el('div', 'fixed-cost-registration-actions');
        if (deps.openCardRule)
            registration.append(btn('＋ カード払いを登録', () => { if (!busy)
                deps.openCardRule(); }, 'secondary-action'));
        registration.append(btn(deps.openCardRule ? '＋ 銀行・現金を登録' : '＋ 新規登録', () => { if (!busy)
            startEdit(null); }, 'secondary-action'));
        toolbar.append(registration);
        root.append(toolbar);
        if (notice)
            root.append(el('p', 'subscriptions-notice error', notice));
        const list = el('div', tab === 'registered' ? 'fixed-cost-groups' : 'subscriptions-list');
        if (tab === 'candidate') {
            for (const candidate of pending) {
                const card = el('article', 'panel fixed-cost-item');
                const left = el('div', 'fixed-cost-item-info');
                left.append(el('strong', '', candidate.merchant), el('small', '', `${candidate.cardName} · ${freqName(candidate.frequency)}の候補 · ${candidate.months.length}回の請求`));
                const right = el('div', 'fixed-cost-item-price');
                right.append(el('strong', '', yen(candidate.amount)));
                const actions = el('div', 'fixed-cost-item-actions');
                actions.append(btn('登録', () => { void markCandidate(candidate, false); }, 'save-action'), btn('候補から除外', () => { void markCandidate(candidate, true); }));
                actions.querySelector('button').dataset.localEdit = 'true';
                card.append(left, right, actions);
                list.append(card);
            }
            if (!pending.length)
                list.append(el('p', 'subscriptions-empty', '未確認の候補はありません。'));
        }
        else if (tab === 'ignored') {
            for (const [key, decision] of ignored) {
                const card = el('article', 'panel fixed-cost-item');
                const info = el('div', 'fixed-cost-item-info');
                info.append(el('strong', '', decision.label), el('small', '', `${source.assets.cardPreferences?.[decision.cardId]?.name ?? CARDS.find(c => c.id === decision.cardId)?.name ?? 'カード'} · ${freqName(decision.frequency)}`));
                const actions = el('div', 'fixed-cost-item-actions');
                actions.append(btn('候補に戻す', () => { void changeCandidateDecision(key, null); }));
                card.append(info, actions);
                list.append(card);
            }
            if (!ignored.length)
                list.append(el('p', 'subscriptions-empty', '対象外にした候補はありません。'));
        }
        else {
            const renderItem = (item) => {
                const card = el('article', 'panel fixed-cost-item fixed-cost-registered-item');
                const origin = item.contract ?? item.bank;
                const terms = origin ? paymentTermsOn(origin, today) : null;
                const info = el('div', 'fixed-cost-item-info');
                info.append(el('strong', '', item.name), el('small', '', [item.payment, item.usage ? '利用実績' : terms ? scheduleLabel(terms) : freqName(item.frequency), item.status === 'active' ? '' : stateName(item.status)].filter(Boolean).join(' · ')));
                const price = el('div', 'fixed-cost-item-price');
                price.append(el('strong', '', item.unknownAmount ? '未取得' : `${yen(item.currentAmount ?? item.amount)}／${item.frequency === 'yearly' ? '年' : item.frequency === 'weekly' ? '週' : '月'}`));
                const category = source.categories.find(c => c.id === item.categoryId);
                if (category)
                    info.append(categoryChip({ name: category.name, hex: PALETTE.find(color => color.id === category.color)?.hex ?? '#718096' }));
                else if (item.rule)
                    info.append(el('small', '', '未分類'));
                if (item.usage) {
                    price.append(el('small', '', '月額見込み'));
                    for (const m of [...item.usage.months, ...(item.usage.currentMonth.amount !== null || item.usage.currentMonth.count ? [item.usage.currentMonth] : [])])
                        info.append(el('small', '', `${formatMonth(m.period)}引落分：${m.amount === null ? m.count ? `${yen(m.confirmedAmount)}（${m.count}件・確認済み分）` : '未取得・照合不可' : `${yen(m.amount)}（${m.count}件）`}`));
                    info.append(el('small', '', `直近3か月の平均（確認済み${item.usage.sampleCount}か月）`));
                }
                else if (item.automatic) {
                    if (item.legacyAmountNote)
                        info.append(el('small', '', item.legacyAmountNote));
                    if (item.usedOn)
                        info.append(el('small', '', `${item.previousRoute ? '変更前の利用（見込みの根拠）' : '直近の利用'}：${formatDate(item.usedOn)}`));
                }
                else if (item.priceKind === 'variable' || item.status === 'scheduled' || !origin)
                    price.append(el('small', '', priceLabel(item)));
                if (item.frequency !== 'monthly' && !item.unknownAmount)
                    info.append(el('small', '', `月額換算：${yen(monthlyEquivalent({ ...item, amount: item.currentAmount ?? item.amount }))}`));
                if (origin && !item.automatic && item.status !== 'ended') {
                    const next = nextPayment(item, today, source);
                    if (next !== '予定なし' && (item.frequency !== 'monthly' || item.status !== 'active' || next.includes('変更予定：')))
                        info.append(el('small', 'fixed-cost-next', `次回支払予定：${next}`));
                    const nextDay = nextContractPayment(origin, today);
                    // Changes beyond the next payment still matter, without repeating the next-payment notice.
                    const futurePrice = origin.pricing?.find(p => p.effectiveOn > today && (!nextDay || p.effectiveOn > nextDay));
                    const futureTerms = contractPaymentHistory(origin).find(t => t.effectiveOn > today && (!nextDay || t.effectiveOn > nextDay));
                    if (futurePrice)
                        info.append(el('small', 'fixed-cost-next', `変更予定：${yen(futurePrice.amount)}（${formatDate(futurePrice.effectiveOn)}）`));
                    if (futureTerms)
                        info.append(el('small', 'fixed-cost-next', `支払条件変更：${paymentLabel(futureTerms, source)} · ${scheduleLabel(futureTerms)}（${formatDate(futureTerms.effectiveOn)}）`));
                    if (origin.endOn && origin.endOn >= today)
                        info.append(el('small', '', `終了予定：${formatDate(origin.endOn)}`));
                    const pause = origin.pauses?.find(p => p.startOn > today);
                    if (pause)
                        info.append(el('small', '', `停止予定：${formatDate(pause.startOn)}`));
                }
                const actions = el('div', 'fixed-cost-item-actions');
                const edit = btn('', () => openDetails(item), 'fixed-cost-edit-icon');
                const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
                svg.setAttribute('viewBox', '0 0 24 24');
                svg.setAttribute('width', '18');
                svg.setAttribute('height', '18');
                svg.setAttribute('fill', 'none');
                svg.setAttribute('stroke', 'currentColor');
                svg.setAttribute('stroke-width', '1.8');
                svg.setAttribute('stroke-linecap', 'round');
                svg.setAttribute('stroke-linejoin', 'round');
                svg.setAttribute('aria-hidden', 'true');
                const path = document.createElementNS(svg.namespaceURI, 'path');
                path.setAttribute('d', 'M13.5 6.5l4 4M4 20l4.5-1 12-12a2.8 2.8 0 0 0-4-4l-12 12L4 20z');
                svg.append(path);
                edit.append(svg);
                edit.setAttribute('aria-label', item.automatic ? 'ルールを編集' : '詳細・編集');
                edit.title = item.automatic ? 'ルールを編集' : '詳細・編集';
                edit.disabled = busy;
                actions.append(edit);
                if (item.lastDifference !== undefined && item.lastDifference !== 0)
                    info.append(el('small', '', `${item.priceKind === 'variable' ? '請求時の予算' : '請求時の契約額'}との差額 ${item.lastDifference > 0 ? '+' : ''}${yen(item.lastDifference)}`));
                if (item.decision && !item.contract)
                    info.append(el('small', '', '旧形式の簡易登録です。詳細・編集から正式な契約情報を保存してください。'));
                if (item.bank && !item.bank.enabled)
                    info.append(el('small', '', `旧形式で停止中の予定です。再開は契約状態の変更から行えます。`));
                card.append(info, price, actions);
                return card;
            };
            if (tab === 'registered') {
                for (const group of groups) {
                    const section = el('section', 'fixed-cost-group');
                    section.append(el('h2', 'fixed-cost-group-heading', `${group.label}（${group.items.length}件）`));
                    const entries = el('div', 'subscriptions-list');
                    for (const item of group.items)
                        entries.append(renderItem(item));
                    if (!group.items.length)
                        entries.append(el('p', 'subscriptions-empty', '登録済みの固定費はありません。'));
                    section.append(entries);
                    list.append(section);
                }
            }
            else {
                const selected = items.filter(x => x.status === 'ended');
                for (const item of selected)
                    list.append(renderItem(item));
                if (!selected.length)
                    list.append(el('p', 'subscriptions-empty', 'この状態の固定支出はありません。'));
            }
        }
        root.append(list);
        for (const button of root.querySelectorAll('.fixed-cost-registration-actions button,.fixed-cost-item-actions button:not(.fixed-cost-edit-icon)'))
            button.disabled = busy || (!online && !button.closest('.fixed-cost-registration-actions') && !button.dataset.localEdit);
    }
    function reset() { pendingFixedCost = null; epoch++; newContractId = null; cancelConfirmation(confirmationOwner); tab = 'registered'; busy = false; form.inert = false; notice = ''; if (dialog.open)
        dialog.close(); editing = null; initialTerms = null; initialAmount = ''; futurePaymentDate = null; futurePriceDate = null; baseline = rawBaseline = ''; save.disabled = false; form.reset(); input('category').replaceChildren(); input('cardId').replaceChildren(); input('paymentDate').removeAttribute('min'); input('statusDate').removeAttribute('min'); context.textContent = ''; equivalent.textContent = ''; error.textContent = ''; histories.replaceChildren(); root.replaceChildren(); }
    const openFixedCost = (id) => { const source = currentSource(); if (!source) {
        pendingFixedCost = id;
        return;
    } const item = source ? itemsFromSource(source).find(x => x.id === id) : undefined; if (item)
        openDetails(item); };
    const selectCandidates = () => { tab = 'candidate'; };
    return { render, reset, isBusy: () => busy || confirming(), isDirty, openFixedCost, selectCandidates };
}
