import { formatRate, formatDate } from './formatters.js';
import { requestConfirmation, cancelConfirmation, confirmationPending } from './modal.js';
/** Flat card settings: select one card, edit only its actual properties.
 * Card preference writes remain a single encrypted OneDrive assets update. */
import { CARDS } from '../models/types.js';
import { DEFAULT_POINT_RATES, editPointRate } from '../summary/point-benefits.js';
import { validateCardPreferences } from '../cloud/assets.js';
import { editCardPaymentTiming, paymentTimingForMonth } from '../importers/payment-date.js';
import { CloudWriteUncertainError } from '../cloud/live-vault.js';
import { showActivity, simpleActivity } from './activity-feedback.js';
import { offerSettingsDraftRecovery } from '../cloud/cloud-settings.js';
const CSV_CARDS = new Set(['smbc-nl', 'amazon', 'goldpoint']);
function make(tag, cls = '', text) {
    const node = document.createElement(tag);
    node.className = cls;
    if (text !== undefined)
        node.textContent = text;
    return node;
}
function field(text, input) {
    const label = make('label', 'card-setting-field');
    label.append(make('span', '', text), input);
    return label;
}
function select(options, value) {
    const el = document.createElement('select');
    for (const [key, label] of options)
        el.add(new Option(label, key));
    el.value = value;
    return el;
}
function dayInput(value) {
    const el = document.createElement('input');
    el.type = 'number';
    el.min = '1';
    el.max = '31';
    el.step = '1';
    el.inputMode = 'numeric';
    el.value = value;
    return el;
}
export function initCardSettings(getVault, onSaved, getDisplayAssets = () => null) {
    const form = document.getElementById('settings-card-form');
    const list = document.getElementById('settings-card-list');
    const save = document.getElementById('settings-card-save');
    const status = document.getElementById('settings-card-status');
    if (!form || !list || !save || !status)
        throw new Error('カード設定画面を表示できません。');
    let owner = null, busy = false, dirty = false, selectedCardId = CARDS[0].id;
    let configurationBaseline = '', draftBaseline = '', epoch = 0, recoveryBase;
    let draftFromCache = false;
    const confirmationOwner = {};
    const discard = make('button', 'secondary-action', '編集内容を破棄');
    discard.type = 'button';
    discard.hidden = true;
    save.after(discard);
    const fields = (row) => ({ publication: row.publication, name: row.name, debit: row.debit, mode: row.mode, month: row.month, day: row.day, paymentMonth: row.paymentMonth, paymentDay: row.paymentDay, paymentEffective: row.paymentEffective, paymentMode: row.paymentMode, rate: row.rate, effectiveOn: row.effectiveOn, rateMode: row.rateMode });
    const values = () => Object.fromEntries([...rows].map(([id, row]) => [id, Object.fromEntries(Object.entries(fields(row)).flatMap(([key, control]) => control ? [[key, control.value]] : []))]));
    const fingerprint = () => JSON.stringify(values());
    const draftSnapshot = () => JSON.stringify([...rows].map(([id, row]) => [id, row.name.value.trim(), row.debit.value, row.mode.value, row.publication.value,
        row.mode.value === 'custom' ? [row.month.value, row.day.value] : null,
        row.paymentMode?.value ?? 'change', row.paymentMode?.value === 'cancel' ? null : [row.paymentMonth.value, row.paymentDay.value, row.paymentEffective.value],
        row.rateMode?.value ?? 'change', row.rateMode?.value === 'cancel' ? null : [row.rate.value, row.effectiveOn.value]]));
    const updateDirty = () => { dirty = draftSnapshot() !== draftBaseline; discard.hidden = !dirty; };
    discard.addEventListener('click', async () => {
        const vault = getVault(), revision = epoch, draft = fingerprint();
        if ((!vault?.unlocked && !getDisplayAssets()) || busy || !dirty || confirmationPending())
            return;
        if (!await requestConfirmation({ owner: confirmationOwner, title: 'カード設定の編集を破棄しますか？', message: '未保存のカード設定を破棄し、最新の設定を表示します。', acceptLabel: '破棄する', cancelLabel: '編集を続ける', destructive: true }))
            return;
        if (revision !== epoch || getVault() !== vault || (!vault?.unlocked && !getDisplayAssets()) || busy || !dirty || fingerprint() !== draft)
            return;
        dirty = false;
        status.textContent = '';
        render();
    });
    const rows = new Map();
    function render(base) {
        const vault = getVault(), cached = vault?.unlocked ? null : getDisplayAssets();
        // Retain the actual form and its original comparison baseline across startup.
        if (dirty && (vault?.unlocked || cached) && (owner === vault || draftFromCache)) {
            owner = vault;
            save.disabled = !vault?.unlocked || busy;
            return;
        }
        owner = vault;
        dirty = false;
        recoveryBase = base;
        discard.hidden = true;
        draftFromCache = !!cached;
        const settings = vault?.unlocked ? (base?.document ?? vault.assetSettings()) : cached ?? undefined;
        const prefs = settings?.cardPreferences ?? {}, debitAccounts = settings?.cardDebitAccounts ?? {};
        configurationBaseline = JSON.stringify([prefs, debitAccounts, settings?.cardDebitAccountHistory ?? {}]);
        list.replaceChildren();
        rows.clear();
        const picker = make('div', 'settings-card-picker');
        picker.setAttribute('role', 'radiogroup');
        picker.setAttribute('aria-label', '設定するカード');
        const panels = make('div', 'settings-card-panels');
        const tabs = new Map();
        const activate = (id) => {
            selectedCardId = id;
            for (const [key, row] of rows)
                row.panel.hidden = key !== id;
            for (const [key, radio] of tabs)
                radio.checked = key === id;
        };
        for (const card of CARDS) {
            const pref = prefs[card.id];
            const option = make('label', 'card-setting-choice');
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = 'card-setting-selected';
            radio.value = card.id;
            radio.checked = card.id === selectedCardId;
            const optionLabel = make('span', 'card-setting-choice-name', pref?.name ?? card.name);
            option.append(radio, optionLabel);
            picker.append(option);
            tabs.set(card.id, radio);
            radio.addEventListener('change', () => { if (radio.checked)
                activate(card.id); });
            const panel = make('section', 'card-setting-item');
            panel.hidden = card.id !== selectedCardId;
            panel.setAttribute('aria-label', `${card.name}の設定`);
            const general = make('div', 'card-setting-flat-section');
            general.append(make('h3', 'card-setting-section-heading', '基本設定'));
            const basicFields = make('div', 'card-setting-basic-fields');
            const name = document.createElement('input');
            name.type = 'text';
            name.maxLength = 60;
            name.autocomplete = 'off';
            name.value = pref?.name ?? '';
            name.placeholder = card.name;
            name.addEventListener('input', () => { optionLabel.textContent = name.value.trim() || card.name; });
            const debit = select([['', '未設定'], ['rakuten-bank', '楽天銀行'], ['mizuho-bank', 'みずほ銀行'], ['cash-savings', '現金貯金専用口座']], debitAccounts[card.id] ?? '');
            basicFields.append(field('表示名', name), field('引落口座', debit));
            general.append(basicFields);
            panel.append(general);
            const payment = make('div', 'card-setting-flat-section');
            payment.append(make('h3', 'card-setting-section-heading', CSV_CARDS.has(card.id) ? 'CSV明細の引落日' : '引落日（請求予測）'));
            const paymentFields = make('div', 'card-setting-payment-fields');
            const currentMonth = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 7);
            const latestPayment = pref?.paymentHistory?.at(-1);
            const paymentEffective = document.createElement('input');
            paymentEffective.type = 'month';
            paymentEffective.min = '2024-01';
            paymentEffective.max = '2099-12';
            paymentEffective.value = latestPayment && latestPayment.effectiveMonth > currentMonth ? latestPayment.effectiveMonth : currentMonth;
            const timing = paymentTimingForMonth(pref, paymentEffective.value);
            const paymentMonth = select([['0', '請求月'], ['1', '請求翌月']], String(timing?.monthOffset ?? 0));
            const paymentDay = dayInput(timing ? String(timing.day) : '');
            paymentDay.placeholder = '27';
            paymentMonth.setAttribute('aria-label', '引落月');
            paymentDay.setAttribute('aria-label', '毎月の引落日');
            paymentEffective.setAttribute('aria-label', '適用開始（請求月）');
            paymentFields.append(field('引落月', paymentMonth), field('毎月の引落日', paymentDay), field('適用開始（請求月）', paymentEffective));
            payment.append(paymentFields);
            let paymentMode, expectedPaymentFuture;
            if (latestPayment && latestPayment.effectiveMonth > currentMonth) {
                expectedPaymentFuture = latestPayment.effectiveMonth;
                const operation = paymentMode = select([['replace', '最新の変更予定を修正'], ['cancel', '変更予定を取り消す'], ['append', '次の変更予定を追加'], ['change', '指定月の設定を修正']], 'replace');
                const adjustPayment = () => {
                    const cancel = operation.value === 'cancel';
                    paymentMonth.disabled = cancel;
                    paymentDay.disabled = cancel;
                    paymentEffective.disabled = cancel;
                    paymentEffective.min = '2024-01';
                    if (operation.value === 'append') {
                        const next = new Date(`${latestPayment.effectiveMonth}-01T00:00:00Z`);
                        next.setUTCMonth(next.getUTCMonth() + 1);
                        paymentEffective.min = next.toISOString().slice(0, 7);
                        paymentEffective.value = paymentEffective.min;
                    }
                    else if (operation.value === 'replace' || cancel) {
                        paymentEffective.min = currentMonth;
                        paymentEffective.value = latestPayment.effectiveMonth;
                        paymentMonth.value = String(latestPayment.timing?.monthOffset ?? 0);
                        paymentDay.value = latestPayment.timing ? String(latestPayment.timing.day) : '';
                    }
                };
                operation.addEventListener('change', adjustPayment);
                paymentFields.append(field('引落日の変更予定の操作', operation));
                adjustPayment();
            }
            if (pref?.paymentHistory?.length) {
                const history = make('details', 'card-setting-payment-history');
                history.append(make('summary', '', '引落日の変更履歴'));
                for (const change of pref.paymentHistory) {
                    const label = change.timing ? `${change.timing.monthOffset ? '請求翌月' : '請求月'} ${change.timing.day}日` : '未設定';
                    const entry = make('button', 'secondary-action', `${change.effectiveMonth}〜 ${label}`);
                    entry.type = 'button';
                    entry.disabled = !settings;
                    entry.addEventListener('click', () => { if (!getVault()?.unlocked && !getDisplayAssets())
                        return; if (paymentMode) {
                        paymentMode.value = change.effectiveMonth === expectedPaymentFuture ? 'replace' : 'change';
                        paymentMode.dispatchEvent(new Event('change'));
                    } paymentEffective.value = change.effectiveMonth; paymentMonth.value = String(change.timing?.monthOffset ?? 0); paymentDay.value = change.timing ? String(change.timing.day) : ''; updateDirty(); });
                    history.append(entry);
                }
                payment.append(history);
            }
            panel.append(payment);
            const initialPayment = JSON.stringify([paymentMode?.value ?? 'change', paymentMonth.value, paymentDay.value, paymentEffective.value]);
            // Both optional settings share a single compact two-column row.
            const extras = make('div', 'card-setting-secondary-fields');
            const points = make('div', 'card-setting-extra card-setting-points');
            const rate = document.createElement('input');
            rate.type = 'number';
            rate.min = '0';
            rate.max = '100';
            rate.step = '0.01';
            rate.inputMode = 'decimal';
            rate.placeholder = String(DEFAULT_POINT_RATES[card.id] ?? 0);
            rate.value = pref?.pointRatePercent === undefined ? '' : String(pref.pointRatePercent);
            const rateEdit = make('div', 'card-setting-rate-edit');
            rateEdit.append(field('還元率（%）', rate));
            const effectiveOn = document.createElement('input');
            effectiveOn.type = 'date';
            const today = new Date();
            effectiveOn.value = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
            effectiveOn.setAttribute('aria-label', `${card.name}の還元率の適用開始日`);
            effectiveOn.min = effectiveOn.value;
            rateEdit.append(field('適用日', effectiveOn));
            let rateMode, expectedFuture;
            if (settings) {
                const day = effectiveOn.value, history = pref?.pointRateHistory ?? [];
                const disclosure = make('details', 'card-setting-rate-history-list');
                disclosure.append(make('summary', '', '還元率の変更履歴'));
                const active = history.length ? Math.max(0, history.reduce((last, x, i) => x.effectiveOn <= day ? i : last, -1)) : -1;
                for (const [index, entry] of [...history.entries()].reverse()) {
                    const line = make('div', 'card-setting-rate-history-line');
                    const label = make('div', '');
                    label.append(make('span', '', entry.effectiveOn === '1900-01-01' ? '従来の還元率' : `${formatDate(entry.effectiveOn)}から`), make('small', '', index === active ? '現在適用中' : index > active ? '適用予定' : '過去の還元率'));
                    line.append(label, make('b', '', formatRate(entry.ratePercent)));
                    disclosure.append(line);
                }
                const latest = history.at(-1);
                if (latest && latest.effectiveOn > day && history.length > 1) {
                    expectedFuture = latest.effectiveOn;
                    effectiveOn.value = latest.effectiveOn;
                    rate.value = String(latest.ratePercent);
                    rateEdit.querySelector('.card-setting-field>span').textContent = '変更予定の還元率（%）';
                    rateMode = select([['replace', '最新の変更予定を修正'], ['cancel', '変更予定を取り消す'], ['append', '次の変更予定を追加']], 'replace');
                    const operation = rateMode;
                    const adjustRate = () => {
                        const cancel = operation.value === 'cancel';
                        rate.disabled = cancel;
                        effectiveOn.disabled = cancel;
                        const append = operation.value === 'append';
                        if (append) {
                            const next = new Date(`${latest.effectiveOn}T00:00:00Z`);
                            next.setUTCDate(next.getUTCDate() + 1);
                            effectiveOn.min = next.toISOString().slice(0, 10);
                            effectiveOn.value = effectiveOn.min;
                        }
                        else {
                            effectiveOn.min = day;
                            effectiveOn.value = latest.effectiveOn;
                            rate.value = String(latest.ratePercent);
                        }
                    };
                    operation.addEventListener('change', adjustRate);
                    rateEdit.append(field('変更予定の操作', operation));
                }
                else if (latest && latest.effectiveOn >= day)
                    effectiveOn.min = latest.effectiveOn;
                points.append(rateEdit);
                if (history.length > 1 || history.some(x => x.effectiveOn > day))
                    points.append(disclosure);
            }
            else
                points.append(rateEdit);
            const reminder = make('div', 'card-setting-extra card-setting-reminder');
            const mode = select([['auto', '自動で案内'], ['custom', '案内日を指定'], ['none', '案内しない']], pref?.review === null ? 'none' : pref?.review ? 'custom' : 'auto');
            reminder.append(field('ホームの明細確定案内', mode));
            const dates = make('div', 'card-setting-review');
            const month = select([['0', '引落月'], ['-1', '引落前月']], String(pref?.review?.monthOffset ?? 0));
            const day = dayInput(String(pref?.review?.day ?? 11));
            dates.append(field('案内する月', month), field('案内する日', day));
            const adjust = () => { const custom = mode.value === 'custom'; dates.hidden = !custom; month.disabled = !custom; day.disabled = !custom; };
            mode.addEventListener('change', adjust);
            adjust();
            reminder.append(dates);
            const publication = select([['off', 'OFF'], ['on', 'ON']], pref?.confirmAfterPublication ? 'on' : 'off');
            reminder.append(field('明細公開日以降は確定扱いで登録する', publication));
            extras.append(points, reminder);
            panel.append(extras);
            panels.append(panel);
            rows.set(card.id, { publication, name, mode, month, day, paymentMonth, paymentDay, paymentEffective, initialPayment, paymentMode, expectedPaymentFuture, rate, effectiveOn, debit, panel, rateMode, expectedFuture, initialRate: rate.value, initialDay: effectiveOn.value });
        }
        list.append(picker, panels);
        if (!CARDS.some(c => c.id === selectedCardId))
            selectedCardId = CARDS[0].id;
        activate(selectedCardId);
        for (const control of panels.querySelectorAll('input,select')) {
            if (!settings)
                control.disabled = true;
        }
        draftBaseline = draftSnapshot();
        save.disabled = !vault?.unlocked || busy;
    }
    const markDirty = (event) => {
        if (!getVault()?.unlocked && !getDisplayAssets())
            return;
        if (event.target instanceof HTMLInputElement && event.target.matches('.card-setting-choice input[type="radio"]'))
            return;
        updateDirty();
        status.textContent = '';
    };
    form.addEventListener('input', markDirty);
    form.addEventListener('change', markDirty);
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (busy || confirmationPending())
            return;
        void (async () => {
            const vault = getVault(), revision = epoch;
            if (!vault?.unlocked) {
                simpleActivity('保管庫を解除してください。', true);
                return;
            }
            const submittedValues = values(), submitted = JSON.stringify(submittedValues);
            try {
                const settings = recoveryBase?.document ?? vault.assetSettings(), prior = settings.cardPreferences ?? {};
                if (JSON.stringify([prior, settings.cardDebitAccounts ?? {}, settings.cardDebitAccountHistory ?? {}]) !== configurationBaseline)
                    throw new Error('カード設定が更新されました。最新情報を確認して編集し直してください。');
                if (draftFromCache) {
                    recoveryBase = vault.captureAssetEditBase();
                    draftFromCache = false;
                }
                // An untouched local draft is not a request to confirm remote state.
                // Recovery and explicit schedule changes must still use the save path.
                if (draftSnapshot() === draftBaseline && !recoveryBase && !vault.hasUnconfirmedSettings) {
                    simpleActivity('変更はありません。');
                    return;
                }
                const next = {};
                const nextDebit = {};
                for (const card of CARDS) {
                    const row = rows.get(card.id);
                    const name = row.name.value.trim();
                    if (row.debit.value)
                        nextDebit[card.id] = row.debit.value;
                    const pref = {};
                    if (name && name !== card.name)
                        pref.name = name;
                    if (prior[card.id]?.issuer)
                        pref.issuer = prior[card.id].issuer;
                    if (row.mode.value === 'none')
                        pref.review = null;
                    else if (row.mode.value === 'custom') {
                        const n = Number(row.day.value);
                        if (!/^\d{1,2}$/.test(row.day.value) || n < 1 || n > 31)
                            throw new Error(`${card.name}の案内日を確認してください。`);
                        pref.review = { monthOffset: Number(row.month.value), day: n };
                    }
                    if (row.publication.value === 'on')
                        pref.confirmAfterPublication = true;
                    const old = prior[card.id];
                    const paymentMode = (row.paymentMode?.value ?? 'change');
                    if (JSON.stringify([paymentMode, row.paymentMonth.value, row.paymentDay.value, row.paymentEffective.value]) !== row.initialPayment) {
                        let timing = null;
                        if (paymentMode !== 'cancel' && row.paymentDay.value.trim()) {
                            const n = Number(row.paymentDay.value);
                            if (!/^\d{1,2}$/.test(row.paymentDay.value) || n < 1 || n > 31)
                                throw new Error(`${card.name}の引落日を1〜31日で入力してください。`);
                            timing = { monthOffset: Number(row.paymentMonth.value), day: n };
                        }
                        const history = editCardPaymentTiming(old, row.paymentEffective.value, timing, new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 7), paymentMode, row.expectedPaymentFuture);
                        if (history.length)
                            pref.paymentHistory = history;
                    }
                    else {
                        if (old?.payment)
                            pref.payment = structuredClone(old.payment);
                        if (old?.paymentHistory)
                            pref.paymentHistory = structuredClone(old.paymentHistory);
                    }
                    const mode = (row.rateMode?.value ?? 'change');
                    const rateChanged = row.rate.value !== row.initialRate || row.effectiveOn.value !== row.initialDay || mode === 'cancel' || mode === 'append';
                    if (rateChanged) {
                        const rate = row.rate.value.trim() ? Number(row.rate.value) : (DEFAULT_POINT_RATES[card.id] ?? 0);
                        Object.assign(pref, editPointRate(card.id, old, mode, rate, row.effectiveOn.value, new Date().toLocaleDateString('sv-SE'), row.expectedFuture));
                    }
                    else {
                        if (old?.pointRateHistory)
                            pref.pointRateHistory = structuredClone(old.pointRateHistory);
                        if (old?.pointRatePercent !== undefined)
                            pref.pointRatePercent = old.pointRatePercent;
                    }
                    if (Object.keys(pref).length)
                        next[card.id] = pref;
                }
                validateCardPreferences(next);
                busy = true;
                form.inert = true;
                save.disabled = true;
                status.textContent = '';
                showActivity('カード設定を保存中…', 'working');
                await vault.setCardConfiguration(next, nextDebit, recoveryBase);
                if (revision !== epoch || getVault() !== vault || !vault.unlocked)
                    return;
                dirty = false;
                status.textContent = '';
                showActivity('カード設定を保存しました。', 'good');
                render();
                onSaved();
            }
            catch (error) {
                if (revision !== epoch || getVault() !== vault || !vault.unlocked)
                    return;
                const valid = () => revision === epoch && getVault() === vault && vault.unlocked && dirty && fingerprint() === submitted;
                let removeRecovery = () => { };
                if (error instanceof CloudWriteUncertainError && vault.registerSettingsDraftRecovery(error, 'assets', 'カード設定', valid, () => {
                    dirty = false;
                    status.textContent = '';
                    render();
                }, (_outcome, confirmedBase) => {
                    removeRecovery();
                    if (confirmedBase && revision === epoch && getVault() === vault && dirty) {
                        const latestInput = values();
                        dirty = false;
                        render(confirmedBase);
                        // Rebuild the history controls from the acknowledged submission, then restore only later edits.
                        for (const [id, row] of rows) {
                            const before = submittedValues[id] ?? {}, after = latestInput[id] ?? {}, controls = fields(row);
                            for (const key of ['mode', 'rateMode', 'paymentMode']) {
                                const control = controls[key];
                                if (control && after[key] !== before[key] && after[key] !== undefined && Array.from(control.options).some(o => o.value === after[key])) {
                                    control.value = after[key];
                                    control.dispatchEvent(new Event('change'));
                                }
                            }
                            for (const [key, control] of Object.entries(controls)) {
                                if (!control || key === 'mode' || key === 'rateMode' || key === 'paymentMode' || after[key] === before[key] || after[key] === undefined)
                                    continue;
                                control.value = after[key];
                            }
                            // Editing the newly confirmed future rate defaults to revising it, not appending it twice.
                            if (row.rateMode && after.rateMode === before.rateMode && after.rate !== before.rate && after.effectiveOn === before.effectiveOn && row.expectedFuture)
                                row.effectiveOn.value = row.expectedFuture;
                        }
                        updateDirty();
                        status.textContent = '';
                    }
                }))
                    removeRecovery = offerSettingsDraftRecovery(status);
                status.textContent = '';
                simpleActivity(error instanceof CloudWriteUncertainError ? '保存結果を確認できません。最新データを取得してください。' : error instanceof Error ? error.message : '保存できませんでした。', true);
            }
            finally {
                busy = false;
                form.inert = false;
                save.disabled = !getVault()?.unlocked;
            }
        })();
    });
    render();
    return { render, preserveRecoveryDrafts: () => { const vault = getVault(); if (dirty && vault?.unlocked && !recoveryBase && !draftFromCache)
            recoveryBase = vault.captureAssetEditBase(); }, reset: () => { epoch++; cancelConfirmation(confirmationOwner); dirty = false; status.textContent = ''; render(); }, isDirty: () => dirty, isBusy: () => busy || confirmationPending(confirmationOwner) };
}
