import { samePayrollIdentity } from '../cloud/display-cache.js';
import { listCategories } from '../cloud/merchant-rules.js';
import { traceFinanceOperation, markFinanceStartup, measureFinancePhase } from '../cloud/performance-diagnostics.js';
import { fixedCostCalculationAssets } from '../fixed-costs/rule-fixed-costs.js';
import { bindModalDismiss, requestConfirmation, confirmationPending, cancelConfirmation } from './modal.js';
import { DATA_STATUS, formatYen as sharedYen, formatDate, formatDateTime } from './formatters.js';
import { ASSET_ACCOUNTS, latestBalance, validateRecurring, validateSnapshot, validateNisaCardRule, validateOneTime } from '../cloud/assets.js';
import { CloudWriteUncertainError } from '../cloud/live-vault.js';
import { CARDS } from '../models/types.js';
import { localDay } from '../cloud/asset-projection.js';
import { missingCachedPayrollForAccount } from '../cloud/salary-estimate.js';
import { forecastBankBalances, prepareBankForecast } from '../cloud/salary-projection.js';
import { reconcileBalance } from '../cloud/balance-reconciliation.js';
import { estimateMizuhoTransferAmount, manualMizuhoFundingEntries, mizuhoFundingWindow, mizuhoTransferForBill } from '../cloud/mizuho-transfer.js';
import { DEFAULT_MIZUHO_PLAN, BALANCE_WARNING_ACCOUNTS, validateBalanceWarningLimits } from '../cloud/assets.js'; /* finance-v148 */
import { GraphError, GraphReadTimeoutError } from '../cloud/onedrive-api.js';
import { classifyMicrosoftAuthError } from '../cloud/msal-auth.js';
import { PayrollReadSession, PayrollWriteBusyError, PayrollReadChangedError } from '../cloud/payroll-bridge.js';
import { recurringSalaryRole, payrollRole } from '../cloud/payroll-income.js';
import { simpleActivity } from './activity-feedback.js';
import { offerSettingsDraftRecovery } from '../cloud/cloud-settings.js';
const $ = (id) => {
    const value = document.getElementById(id);
    if (!value)
        throw new Error(`Missing assets UI #${id}`);
    return value;
};
const accountName = (id) => ASSET_ACCOUNTS.find(a => a.id === id)?.name ?? DATA_STATUS.unset;
const yen = (value) => sharedYen(value, 0, '—');
const localDate = (date = new Date()) => {
    const adjusted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return adjusted.toISOString().slice(0, 10);
};
function make(tag, className, content) {
    const node = document.createElement(tag);
    if (className)
        node.className = className;
    if (content !== undefined)
        node.textContent = content;
    return node;
}
export function status(node, message, error = false) {
    // A risk that affects financial projections must remain visible beside its form.
    const important = /二重計上|注意：|登録されています/.test(message);
    // Native modal validation must stay visible above the modal backdrop.
    // Outside dialogs, ordinary operation feedback belongs to the shared toast.
    const inline = important || error && !!node.closest('dialog[open]');
    node.textContent = inline ? message : '';
    node.classList.toggle('bad', error);
    if (error && inline)
        node.setAttribute('role', 'alert');
    else
        node.removeAttribute('role');
    if (message && (error || !important))
        simpleActivity(message, error);
}
/** An ambiguous Graph write must never be described as a definite save failure. */
function mutationError(error, action = '保存') {
    const message = error instanceof Error ? error.message : '通信エラー';
    return error instanceof CloudWriteUncertainError
        ? `${action}結果未確認：${message}`
        : `${action}失敗：${message}`;
}
function addButton(label, handler, remove = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.className = remove ? 'assets-item-button quiet-action' : 'assets-item-button';
    button.addEventListener('click', handler);
    return button;
}
const weekdayLabels = ['日', '月', '火', '水', '木', '金', '土'];
function frequencyLabel(e) {
    if (e.frequency === 'weekly')
        return `毎週${weekdayLabels[e.weekday ?? 0]}曜日`;
    const day = e.dayOfMonth === 0 ? '末日' : `${e.dayOfMonth}日`;
    return e.frequency === 'monthly' ? `毎月${day}` : `毎年${e.monthOfYear}月${day}`;
}
/** Snapshot the actual form values, not whether a field received an input event. */
export function recurringDraftSnapshot(fields) {
    return JSON.stringify(fields.map(field => [field.id, (field.type === 'checkbox' || field.type === 'radio') ? !!field.checked : field.value]));
}
/** Switching to a different item needs confirmation only when a draft really changed. */
export function recurringSwitchNeedsConfirmation(changed, editingId, nextId) {
    return editingId !== nextId && changed;
}
/** Credential updates persist for automatic refresh; empty input preserves saved credentials. */
export function payrollPassphraseUpdate(entered, saved) {
    return entered && entered !== saved ? entered : undefined;
}
export function initAssetsSettings(getVault, getCategories, onSaved, onPayrollChange = () => { }, openFixedCosts = () => { }, scopedSource, getDisplayCache = () => null, getCachedPayroll = () => null, onPayrollCacheChange = () => { }, beginFinanceCredentialRead = () => () => { }) {
    const displayAssets = () => { const vault = getVault(); return vault?.unlocked ? vault.assetSettings() : getDisplayCache()?.assets ?? null; };
    const displayCategories = () => { const cached = getDisplayCache(); return cached ? listCategories(cached.rules) : getCategories(); };
    let busy = false, nisaDirty = false, birthDirty = false, editingId = null;
    let recurringBaseline = '', recurringDraftId = null;
    let payrollSession = null;
    let payrollIncome = [];
    let payrollSynced = false, payrollAccountDirty = false, payrollAccountBaseline = '';
    let payrollBusy = false;
    let payrollStale = false;
    let payrollSyncedAt = 0, lastPayrollAttemptAt = 0;
    let payrollOwner = null;
    let payrollCredential, observedLocalCredential;
    let payrollEpoch = 0, payrollSessionGuard = null;
    function clearPayroll() {
        payrollSession = null;
        payrollSessionGuard = null;
        payrollIncome = [];
        payrollSynced = false;
        payrollOwner = null;
        payrollSyncedAt = 0;
        payrollStale = false;
        // Never retain a success message for a discarded session or revoked credential.
        status($('assets-payroll-status'), '');
    }
    function observeLocalPayroll(vault) {
        if (payrollOwner) {
            try {
                if (payrollOwner !== vault || !payrollSessionGuard)
                    throw new Error('保管庫が変更されました。');
                payrollSessionGuard();
            }
            catch {
                payrollEpoch++;
                payrollBusy = false;
                clearPayroll();
                payrollCredential = undefined;
                observedLocalCredential = undefined;
                lastPayrollAttemptAt = 0;
            }
        }
        const credential = vault.assetSettings().payrollAutoPassphrase;
        if (observedLocalCredential !== undefined && observedLocalCredential !== credential && payrollCredential !== credential) {
            void onPayrollCacheChange(vault, null, vault.payrollOperationGuard());
            payrollEpoch++;
            payrollBusy = false;
            clearPayroll();
            payrollCredential = undefined;
            lastPayrollAttemptAt = 0;
        }
        observedLocalCredential = credential;
    }
    function observeVerifiedPayroll(credential) {
        if (payrollCredential !== undefined && payrollCredential !== credential) {
            clearPayroll();
            lastPayrollAttemptAt = 0;
        }
        payrollCredential = credential;
    }
    function payrollSnapshot() {
        const vault = getVault();
        if (vault?.unlocked)
            observeLocalPayroll(vault);
        const ready = !!vault?.unlocked && payrollOwner === vault && (payrollSynced || payrollStale);
        const loading = payrollBusy === 'automatic' || payrollBusy === 'manual';
        const cached = ready ? null : getCachedPayroll();
        if (cached)
            return { ready: true, stale: true, syncedAt: cached.confirmedAt, entries: structuredClone(cached.entries), years: [...cached.years], ...(loading ? { loading: true } : {}) };
        return { ...(loading ? { loading: true } : {}), ...(ready ? { ready: true, ...(payrollStale ? { stale: true } : {}), syncedAt: payrollSyncedAt, entries: structuredClone(payrollIncome) } : { ready: false, syncedAt: null, entries: [] }) };
    }
    const amounts = new Map();
    const balanceDrafts = new Map();
    const recoveryBases = new Map();
    const cacheIntents = new Map();
    function intentValue(form, data) {
        switch (form) {
            case 'recurring': return JSON.stringify(data.recurring.find(x => x.id === editingId) ?? null);
            case 'once': return JSON.stringify(data.oneTime?.find(x => x.id === onceEditingId) ?? null);
            case 'warning': return JSON.stringify(data.balanceWarningLimits ?? {});
            case 'mizuho': return JSON.stringify([data.mizuhoTransferPlan ?? DEFAULT_MIZUHO_PLAN, data.cardDebitAccounts?.['rakuten-mizuho'], data.cardDebitAccountHistory?.['rakuten-mizuho']]);
            case 'birth': return JSON.stringify(data.birthMonth ?? null);
            case 'nisa': return JSON.stringify([data.nisaCardRule, data.nisaCardRuleHistory]);
            case 'payroll': return JSON.stringify([data.payrollDepositAccount, data.payrollDepositAccountHistory]);
            default: throw Error('不明な編集対象です。');
        }
    }
    function rememberIntent(form) {
        const cached = getDisplayCache();
        if (cached)
            cacheIntents.set(form, intentValue(form, cached.assets));
        else
            cacheIntents.delete(form);
    }
    function editBase(form) {
        const intent = cacheIntents.get(form);
        if (intent !== undefined) {
            const vault = requireVault();
            if (intent !== intentValue(form, vault.assetSettings()))
                throw Error('編集対象が更新されました。入力を保持しています。最新情報を確認して編集し直してください。');
            recoveryBases.set(form, vault.captureAssetEditBase());
            cacheIntents.delete(form);
        }
        return recoveryBases.get(form);
    }
    function preserveRecoveryDrafts() {
        const vault = getVault();
        if (!vault?.unlocked)
            return;
        const dirty = { once: onceHasChanges(), recurring: recurringHasChanges(), warning: balanceWarningDirty, mizuho: mizuhoPlanDirty, birth: birthDirty, nisa: nisaDirty, payroll: payrollAccountDirty };
        for (const [form, changed] of Object.entries(dirty)) {
            if (changed && !recoveryBases.has(form) && !cacheIntents.has(form))
                recoveryBases.set(form, vault.captureAssetEditBase());
            else if (!changed && !existingEditor(form))
                recoveryBases.delete(form);
        }
    }
    const latestTexts = new Map();
    const reconciliationViews = new Map();
    const histories = new Map();
    let historyAccount = null;
    const historyDialog = document.createElement('dialog');
    historyDialog.className = 'finance-modal assets-history-dialog';
    historyDialog.setAttribute('aria-labelledby', 'assets-history-dialog-title');
    const historyHead = make('div', 'finance-modal-head'), historyTitle = make('h2', '', '記録履歴');
    historyTitle.id = 'assets-history-dialog-title';
    const historyClose = document.createElement('button');
    historyClose.type = 'button';
    historyClose.className = 'finance-modal-x';
    historyClose.textContent = '×';
    historyClose.setAttribute('aria-label', '閉じる');
    const historyList = make('div', 'assets-history-full');
    historyHead.append(historyTitle, historyClose);
    historyDialog.append(historyHead, historyList);
    document.body.append(historyDialog);
    const closeHistory = () => { if (historyDialog.open)
        historyDialog.close(); };
    historyClose.addEventListener('click', closeHistory);
    bindModalDismiss(historyDialog, closeHistory);
    historyDialog.addEventListener('close', () => { const previous = historyAccount; historyAccount = null; historyList.replaceChildren(); if (previous)
        histories.get(previous)?.querySelector('.assets-history-all')?.focus(); });
    const accountDetails = new Map();
    let mizuhoPlanDirty = false, balanceWarningDirty = false;
    const simpleBaselines = new Map();
    const simpleSnapshot = (id) => recurringDraftSnapshot(Array.from($(id).querySelectorAll('input,select,textarea')));
    const captureBaseline = (id) => {
        simpleBaselines.set(id, simpleSnapshot(id));
        const form = { 'balance-warning-form': 'warning', 'mizuho-plan-form': 'mizuho', 'assets-birth-form': 'birth', 'assets-nisa-link-form': 'nisa', 'assets-payroll-deposit-form': 'payroll' }[id];
        if (form)
            rememberIntent(form);
    };
    const simpleChanged = (id) => simpleBaselines.has(id) && simpleBaselines.get(id) !== simpleSnapshot(id);
    let onceEditingId = null, onceShowAll = false;
    let onceBaseline = '', onceDraftId = null;
    let fundingDraft = null;
    // Clean existing editors can survive a cloud refresh; keep their original merge base.
    const existingEditor = (form) => form === 'recurring' ? editingId !== null : form === 'once' ? onceEditingId !== null && onceDialog.open : false;
    const confirmationOwner = {};
    let onceEpoch = 0;
    const confirming = () => confirmationPending(confirmationOwner);
    const value = (id) => $(id).value;
    const choices = (select, options) => {
        select.replaceChildren(...options.map(o => new Option(o.label, o.value)));
    };
    // Keep the chosen source, but require an explicit destination if it collides.
    function syncTransferDestination(fromId, toId, transfer, visible = true) {
        const from = $(fromId), to = $(toId);
        for (const option of to.options)
            option.disabled = option.value === '' || (transfer && option.value === from.value);
        if (transfer && to.value === from.value)
            to.value = '';
        to.required = visible;
    }
    const requireVault = () => {
        const vault = getVault();
        if (!vault?.unlocked)
            throw new Error('OneDrive保管庫を解除してください。');
        return vault;
    };
    function registerAssetRecovery(error, vault, node, valid, clear, settled) {
        if (!(error instanceof CloudWriteUncertainError) || !vault)
            return;
        let remove = () => { };
        const form = { 'assets-once-error': 'once', 'assets-recurring-status': 'recurring', 'balance-warning-status': 'warning', 'mizuho-plan-status': 'mizuho', 'assets-birth-status': 'birth', 'assets-nisa-status': 'nisa', 'assets-payroll-status': 'payroll' }[node.id];
        const identity = form === 'once' ? onceEditingId ?? onceDraftId : form === 'recurring' ? editingId ?? recurringDraftId : null;
        const epoch = onceEpoch;
        if (vault.registerSettingsDraftRecovery(error, 'assets', '口座設定', valid, () => {
            clear();
            status(node, '');
            render();
        }, (outcome, confirmedBase) => {
            remove();
            settled?.(outcome);
            if (confirmedBase && form && (form !== 'once' || epoch === onceEpoch) && getVault() === vault &&
                (form === 'once' ? onceDialog.open && (onceEditingId ?? onceDraftId) === identity : form === 'recurring' ? (editingId ?? recurringDraftId) === identity : true)) {
                recoveryBases.set(form, confirmedBase);
                // A confirmed new record becomes an edit of that ID, not a second registration.
                if (form === 'once' && identity) {
                    onceEditingId = identity;
                    onceDraftId = null;
                    fundingDraft = null;
                    $('assets-once-date').removeAttribute('min');
                    $('assets-once-date').removeAttribute('max');
                    $('assets-once-dialog-title').textContent = '入出金を編集';
                }
                if (form === 'recurring' && identity) {
                    editingId = identity;
                    recurringDraftId = null;
                    $('assets-recurring-form-title').textContent = '定期入金・振替を編集';
                }
            }
        }))
            remove = offerSettingsDraftRecovery(node);
    }
    // Capture only the submitted form; a separate dirty form is not authorized for rebasing.
    function captureSimpleDraft(formId, _kind) {
        const vault = getVault();
        const snapshot = () => recurringDraftSnapshot(Array.from($(formId).querySelectorAll('input,select,textarea')));
        const submitted = snapshot();
        const valid = () => getVault() === vault && !!vault?.unlocked && snapshot() === submitted;
        return { vault, valid };
    }
    let busyForm = null;
    const mutationButtons = '.assets-balance-form button[type="submit"],.assets-item-button,#assets-once-add,#assets-once-save,#assets-once-close,#assets-once-cancel,#assets-recurring-save,#assets-recurring-clear,#balance-warning-form button[type="submit"],#mizuho-plan-form button[type="submit"]';
    function syncMutationButtons() {
        const online = !!getVault()?.unlocked, readable = online || !!getDisplayCache();
        for (const button of document.querySelectorAll(mutationButtons)) {
            const local = button.dataset.localEdit === 'true' || ['assets-once-add', 'assets-once-close', 'assets-once-cancel', 'assets-recurring-clear'].includes(button.id);
            button.disabled = busy || !(local ? readable : online);
        }
        for (const button of document.querySelectorAll('#assets-payroll-connect button,#assets-payroll-deposit-form button'))
            button.disabled = busy || !!payrollBusy || !getVault()?.unlocked;
    }
    const mutationButton = (label, handler, remove = false, local = false) => { const button = addButton(label, handler, remove); if (local)
        button.dataset.localEdit = 'true'; button.disabled = busy || !(getVault()?.unlocked || local && getDisplayCache()); return button; };
    function toggleBusy(next, formId) {
        busy = next;
        if (busyForm)
            busyForm.inert = false;
        busyForm = next && formId ? $(formId) : null;
        if (busyForm)
            busyForm.inert = true;
        // Keep vault mutations serialized without disabling unrelated form inputs or read-only actions.
        syncMutationButtons();
        renderBirthMonth();
        $('assets-nisa-save').disabled = busy || !getVault()?.unlocked;
        $('assets-nisa-disable').disabled = busy || !getVault()?.unlocked || !getVault()?.assetSettings().nisaCardRule;
    }
    function recurringSnapshot() {
        const fields = $('assets-recurring-form')
            .querySelectorAll('input,select,textarea');
        return recurringDraftSnapshot(Array.from(fields));
    }
    const recurringSemanticSnapshot = () => recurringDraftSnapshot(Array.from($('assets-recurring-form').querySelectorAll('input,select,textarea')).filter(f => { const hidden = f.closest('.hidden'); return !hidden || !$('assets-recurring-form').contains(hidden); }));
    const recurringHasChanges = () => recurringSemanticSnapshot() !== recurringBaseline;
    function syncRecurringClear() { const dirty = recurringHasChanges(); const button = $('assets-recurring-clear'); button.hidden = !dirty && !editingId; button.textContent = dirty ? '変更を取り消す' : '編集を終了'; }
    function resetForm() {
        recoveryBases.delete('recurring');
        cacheIntents.delete('recurring');
        editingId = null;
        recurringDraftId = null;
        $('assets-recurring-form').reset();
        $('assets-recurring-start').value = localDate();
        $('assets-recurring-end').value = '';
        $('assets-recurring-frequency').value = 'monthly';
        $('assets-recurring-month').value = String(new Date().getMonth() + 1);
        $('assets-recurring-weekday').value = String(new Date().getDay());
        $('assets-recurring-day').value = String(new Date().getDate());
        $('assets-recurring-kind').value = 'income';
        $('assets-recurring-from').value = 'rakuten-bank';
        $('assets-recurring-to').value = 'rakuten-bank';
        $('assets-recurring-enabled').checked = true;
        $('assets-recurring-form-title').textContent = '定期入金・振替を追加';
        $('assets-recurring-save').textContent = '保存';
        updateFormFields();
        recurringBaseline = recurringSemanticSnapshot();
        syncRecurringClear();
    }
    function updateFormFields() {
        const frequency = value('assets-recurring-frequency');
        const kind = value('assets-recurring-kind');
        $('assets-month-wrap').classList.toggle('hidden', frequency !== 'yearly');
        $('assets-weekday-wrap').classList.toggle('hidden', frequency !== 'weekly');
        $('assets-recurring-day').closest('label').classList.toggle('hidden', frequency === 'weekly');
        $('assets-recurring-from').closest('label').classList.toggle('hidden', kind === 'income');
        $('assets-recurring-to').closest('label').classList.remove('hidden');
        syncTransferDestination('assets-recurring-from', 'assets-recurring-to', kind === 'transfer');
    }
    function readEntry() {
        const frequency = value('assets-recurring-frequency');
        const kind = value('assets-recurring-kind');
        const from = value('assets-recurring-from');
        const to = value('assets-recurring-to');
        if (kind !== 'income' && kind !== 'transfer')
            throw new Error('銀行引落は固定費管理で登録してください。');
        if (editingId && requireVault().assetSettings().recurring.find(x => x.id === editingId)?.kind === 'expense')
            throw new Error('銀行引落は固定費管理で編集してください。');
        const amount = Number(value('assets-recurring-amount'));
        const entry = {
            id: editingId ?? (recurringDraftId ??= crypto.randomUUID()), name: value('assets-recurring-name').trim(), amount, kind,
            fromAccountId: kind === 'income' ? null : from, toAccountId: to,
            frequency, dayOfMonth: frequency === 'weekly' ? null : Number(value('assets-recurring-day')),
            monthOfYear: frequency === 'yearly' ? Number(value('assets-recurring-month')) : null,
            weekday: frequency === 'weekly' ? Number(value('assets-recurring-weekday')) : null,
            startOn: value('assets-recurring-start'), endOn: value('assets-recurring-end') || null,
            categoryId: null,
            enabled: $('assets-recurring-enabled').checked,
        };
        return validateRecurring(entry);
    }
    async function openRecurringEditor(item) {
        const vault = getVault(), cache = getDisplayCache(), epoch = onceEpoch;
        if (busy || confirming() || !displayAssets())
            return false;
        const unchanged = () => onceEpoch === epoch && !busy && (cache ? getDisplayCache() === cache : getVault() === vault && vault?.unlocked) &&
            JSON.stringify(displayAssets()?.recurring.find(x => x.id === item.id)) === JSON.stringify(item);
        if (!unchanged())
            return false;
        if (item.kind === 'expense') {
            openFixedCosts(item.id);
            return true;
        }
        // Re-selecting the current entry must not overwrite its in-progress draft.
        if (editingId === item.id && recurringHasChanges()) {
            scrollRecurringEditor();
            return true;
        }
        const draft = recurringSnapshot(), previousId = editingId;
        if (recurringSwitchNeedsConfirmation(recurringHasChanges(), editingId, item.id)) {
            if (!await requestConfirmation({ owner: confirmationOwner, title: '未保存の変更を破棄しますか？',
                message: `編集中の入力を破棄して「${item.name}」を開きます。`, acceptLabel: '破棄して開く', cancelLabel: '編集を続ける', destructive: true }))
                return false;
            if (!unchanged() || editingId !== previousId || recurringSnapshot() !== draft)
                return false;
        }
        populateForm(item);
        scrollRecurringEditor();
        return true;
    }
    function scrollRecurringEditor() {
        if (window.matchMedia('(max-width: 800px)').matches)
            $('assets-recurring-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    function populateForm(item) {
        recoveryBases.delete('recurring');
        editingId = item.id;
        recurringDraftId = null;
        rememberIntent('recurring');
        if (getVault()?.unlocked)
            recoveryBases.set('recurring', requireVault().captureAssetEditBase());
        $('assets-recurring-name').value = item.name;
        $('assets-recurring-amount').value = String(item.amount);
        $('assets-recurring-kind').value = item.kind;
        $('assets-recurring-from').value = item.fromAccountId ?? 'rakuten-bank';
        $('assets-recurring-to').value = item.toAccountId ?? 'cash-savings';
        $('assets-recurring-frequency').value = item.frequency;
        $('assets-recurring-day').value = String(item.dayOfMonth ?? 27);
        $('assets-recurring-month').value = String(item.monthOfYear ?? 1);
        $('assets-recurring-weekday').value = String(item.weekday ?? 1);
        $('assets-recurring-start').value = item.startOn;
        $('assets-recurring-end').value = item.endOn ?? '';
        $('assets-recurring-enabled').checked = item.enabled;
        $('assets-recurring-form-title').textContent = `「${item.name}」を編集`;
        $('assets-recurring-save').textContent = '保存';
        updateFormFields();
        recurringBaseline = recurringSemanticSnapshot();
        syncRecurringClear();
    }
    async function saveSnapshot(accountId) {
        if (busy || confirming())
            return;
        const node = $('assets-balances-status');
        const amount = amounts.get(accountId);
        if (!amount.reportValidity())
            return;
        const entered = amount.value, vault = getVault();
        if (!vault?.unlocked)
            return;
        // Clear only the exact submitted balance; independent inputs survive reconciliation.
        const draftValid = () => getVault() === vault && vault.unlocked && amount.value === entered;
        try {
            const prior = balanceDrafts.get(accountId);
            if (vault.hasUnconfirmedSettings)
                throw new Error('先に設定の保存結果を確認してください。');
            const sameObservation = prior?.balance === Number(entered);
            const snapshot = validateSnapshot({ id: sameObservation ? prior.id : crypto.randomUUID(), accountId, balance: Number(entered), observedAt: sameObservation ? prior.observedAt : new Date().toISOString() });
            balanceDrafts.set(accountId, snapshot);
            toggleBusy(true);
            status(node, `${accountName(accountId)}の残高を保存中…`);
            await vault.addBalanceSnapshots([snapshot]);
            balanceDrafts.delete(accountId);
            if (amount.value === entered)
                amount.value = '';
            onSaved(`${accountName(accountId)}の残高を保存しました。`);
            render();
        }
        catch (error) {
            registerAssetRecovery(error, vault, node, draftValid, () => { balanceDrafts.delete(accountId); amount.value = ''; }, outcome => { if (outcome === 'committed' || outcome === 'retried' || outcome === 'remote')
                balanceDrafts.delete(accountId); });
            status(node, mutationError(error), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    async function acceptReconciliation(report) {
        const vault = getVault(), node = $('assets-balances-status');
        if (busy || confirming() || !vault?.unlocked || report.accepted || report.difference === 0)
            return;
        toggleBusy(true);
        status(node, '残高照合の確認状態を保存中…');
        try {
            await vault.acceptBalanceReconciliation(report.latest, report.previous, report.predicted);
            if (getVault() === vault && vault.unlocked) {
                onSaved('残高照合を確認済みにしました。');
                render();
            }
        }
        catch (error) {
            if (getVault() === vault && vault.unlocked)
                status(node, mutationError(error), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    async function deleteSnapshot(item) {
        const vault = getVault(), epoch = onceEpoch, { id, accountId } = item;
        if (busy || confirming() || !vault?.unlocked)
            return;
        const unchanged = () => JSON.stringify(vault.assetSettings().snapshots.find(x => x.id === id)) === JSON.stringify(item);
        if (!unchanged())
            return;
        if (!await requestConfirmation({ owner: confirmationOwner, title: '残高記録を削除しますか？',
            message: `${accountName(accountId)}：${formatDateTime(item.observedAt, true)} ${yen(item.balance)}\n最新残高の基準が変わる場合があります。`, acceptLabel: '削除する', destructive: true }))
            return;
        if (epoch !== onceEpoch || busy || getVault() !== vault || !vault.unlocked)
            return;
        if (!unchanged()) {
            status($('assets-balances-status'), '残高記録が更新されました。最新情報から確認してください。', true);
            return;
        }
        const node = $('assets-balances-status');
        toggleBusy(true);
        status(node, `${accountName(accountId)}の残高記録を削除しています…`);
        try {
            await vault.deleteBalanceSnapshot(id);
            onSaved('残高記録を削除しました。');
            render();
        }
        catch (error) {
            status(node, mutationError(error, '削除'), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    const onceKinds = { expense: '支出', income: '入金', transfer: '振替', withdrawal: '現金引出' };
    const onceDialog = $('assets-once-dialog');
    let previousBodyPosition = '';
    let previousBodyTop = '';
    let previousBodyWidth = '';
    let previousBodyOverflow = '';
    let modalScrollY = 0;
    function lockOncePage() {
        // Fixed-body scroll lock also works in iOS Safari while the dialog itself scrolls.
        if (document.documentElement.classList.contains('assets-once-page-locked'))
            return;
        modalScrollY = window.scrollY;
        previousBodyPosition = document.body.style.position;
        previousBodyTop = document.body.style.top;
        previousBodyWidth = document.body.style.width;
        previousBodyOverflow = document.body.style.overflow;
        document.documentElement.classList.add('assets-once-page-locked');
        document.body.style.position = 'fixed';
        document.body.style.top = `-${modalScrollY}px`;
        document.body.style.width = '100%';
        document.body.style.overflow = 'hidden';
    }
    function unlockOncePage() {
        if (onceDialog.open || !document.documentElement.classList.contains('assets-once-page-locked'))
            return;
        document.documentElement.classList.remove('assets-once-page-locked');
        document.body.style.position = previousBodyPosition;
        document.body.style.top = previousBodyTop;
        document.body.style.width = previousBodyWidth;
        document.body.style.overflow = previousBodyOverflow;
        window.scrollTo(0, modalScrollY);
    }
    onceDialog.addEventListener('close', unlockOncePage);
    const onceKind = () => (document.querySelector('input[name="assets-once-kind"]:checked')?.value ?? 'transfer');
    const onceStatus = () => (document.querySelector('input[name="assets-once-status"]:checked')?.value ?? 'done');
    function onceFormFields() {
        const kind = onceKind(), from = value('assets-once-from');
        syncTransferDestination('assets-once-from', 'assets-once-to', kind === 'transfer', kind === 'transfer' || kind === 'income');
        const to = value('assets-once-to');
        $('assets-once-category-wrap').classList.toggle('hidden', kind !== 'expense');
        $('assets-once-from-wrap').classList.toggle('hidden', kind === 'income');
        $('assets-once-to-wrap').classList.toggle('hidden', kind === 'expense' || kind === 'withdrawal');
        const label = $('assets-once-to-wrap');
        if (kind === 'income')
            label.firstChild.textContent = '入金先口座';
        else
            label.firstChild.textContent = '振替先口座';
        const funding = kind === 'transfer' && from === 'rakuten-bank' && to === 'mizuho-bank';
        $('assets-once-funding-wrap').classList.toggle('hidden', !funding);
        if (!funding)
            $('assets-once-funding').checked = false;
    }
    function onceSnapshot() {
        const fields = $('assets-once-form')
            .querySelectorAll('input,select,textarea');
        return recurringDraftSnapshot(Array.from(fields));
    }
    const onceSemanticSnapshot = () => recurringDraftSnapshot(Array.from($('assets-once-form').querySelectorAll('input,select,textarea')).filter(f => { const hidden = f.closest('.hidden'); return !hidden || !$('assets-once-form').contains(hidden); }));
    const onceHasChanges = () => onceDialog.open && onceSemanticSnapshot() !== onceBaseline;
    function populateOnceCategories(selected = null) {
        const select = $('assets-once-category');
        select.replaceChildren(new Option('未分類', ''));
        for (const category of displayCategories())
            select.add(new Option(category.name, category.id));
        select.value = selected && [...select.options].some(o => o.value === selected) ? selected : '';
    }
    function resetOnceForm() {
        recoveryBases.delete('once');
        cacheIntents.delete('once');
        fundingDraft = null;
        $('assets-once-amount').placeholder = '10000';
        $('assets-once-date').removeAttribute('min');
        $('assets-once-date').removeAttribute('max');
        onceEditingId = null;
        onceDraftId = null;
        $('assets-once-form').reset();
        populateOnceCategories();
        $('assets-once-date').value = localDate();
        $('assets-once-from').value = 'rakuten-bank';
        $('assets-once-to').value = 'cash-savings';
        $('assets-once-funding').checked = false;
        $('assets-once-dialog-title').textContent = '入出金を登録';
        $('assets-once-save').textContent = '保存';
        status($('assets-once-error'), '');
        onceFormFields();
        onceBaseline = onceSemanticSnapshot();
    }
    function openOnce(entry) {
        const vault = getVault();
        const data = displayAssets();
        if (busy || confirming() || onceDialog.open || !data)
            return;
        if (entry && JSON.stringify(data.oneTime?.find(x => x.id === entry.id)) !== JSON.stringify(entry))
            return;
        onceEpoch++;
        resetOnceForm();
        if (entry) {
            onceEditingId = entry.id;
            rememberIntent('once');
            if (vault?.unlocked)
                recoveryBases.set('once', vault.captureAssetEditBase());
            $('assets-once-date').value = entry.date;
            $('assets-once-name').value = entry.name;
            $('assets-once-amount').value = String(entry.amount);
            populateOnceCategories(entry.categoryId);
            $('assets-once-from').value = entry.fromAccountId ?? 'rakuten-bank';
            $('assets-once-to').value = entry.toAccountId ?? 'cash-savings';
            $('assets-once-funding').checked = !!entry.cardFunding;
            $('assets-once-form').querySelector(`input[name="assets-once-kind"][value="${entry.kind}"]`).checked = true;
            $('assets-once-form').querySelector(`input[name="assets-once-status"][value="${entry.status}"]`).checked = true;
            $('assets-once-dialog-title').textContent = '入出金を編集';
            $('assets-once-save').textContent = '保存';
            onceFormFields();
        }
        onceBaseline = onceSemanticSnapshot();
        onceDialog.showModal();
        lockOncePage();
        syncMutationButtons();
    }
    function openFundingMovement(snapshot) {
        const vault = getVault();
        if (!vault?.unlocked || busy || confirming() || onceDialog.open)
            return;
        const data = vault.assetSettings();
        const bill = { cardId: 'rakuten-mizuho', paymentDate: snapshot.paymentDate, amount: snapshot.billAmount };
        const matches = manualMizuhoFundingEntries(bill, data);
        if (matches.length === 1) {
            openOnce(matches[0]);
            return;
        }
        if (matches.length > 1 || !mizuhoTransferForBill(bill, data)) {
            onceShowAll = true;
            renderOnce();
            $('assets-once-title').scrollIntoView({ block: 'start' });
            simpleActivity('登録済みの振替・定期入出金を確認してください。新しい振替は自動登録しません。', true);
            return;
        }
        const window = mizuhoFundingWindow(snapshot.paymentDate, (data.mizuhoTransferPlan ?? DEFAULT_MIZUHO_PLAN).leadDays);
        if (!window)
            return;
        openOnce();
        if (!onceDialog.open)
            return;
        fundingDraft = snapshot;
        const date = $('assets-once-date');
        date.min = window.first;
        date.max = window.last < localDate() ? window.last : localDate();
        // Never silently substitute the forecast date or amount for the real transfer.
        date.value = localDate() >= window.first && localDate() <= window.last ? localDate() : '';
        $('assets-once-amount').value = '';
        $('assets-once-amount').placeholder = String(snapshot.transferAmount);
        $('assets-once-name').value = 'みずほ楽天カードの代金送金';
        $('assets-once-to').value = 'mizuho-bank';
        $('assets-once-funding').checked = true;
        onceFormFields();
        $('assets-once-dialog-title').textContent = '実際の送金を記録';
        onceBaseline = onceSemanticSnapshot();
    }
    async function closeOnce() {
        if (busy || confirming() || !onceDialog.open)
            return;
        const epoch = onceEpoch, snapshot = onceSnapshot();
        if (onceHasChanges()) {
            if (!await requestConfirmation({ owner: confirmationOwner, parent: onceDialog, title: '未保存の変更を破棄しますか？',
                message: '入力した内容は保存されません。', acceptLabel: '破棄する', cancelLabel: '編集を続ける', destructive: true }))
                return;
            if (epoch !== onceEpoch || busy || !onceDialog.open || onceSnapshot() !== snapshot)
                return;
        }
        onceDialog.close();
        resetOnceForm();
    }
    function readOnce() {
        const kind = onceKind(), from = value('assets-once-from'), to = value('assets-once-to');
        return validateOneTime({ id: onceEditingId ?? (onceDraftId ??= crypto.randomUUID()), date: value('assets-once-date'),
            name: value('assets-once-name'), amount: Number(value('assets-once-amount')), kind, status: onceStatus(),
            categoryId: kind === 'expense' ? value('assets-once-category') || null : null,
            fromAccountId: kind === 'income' ? null : from, toAccountId: kind === 'transfer' || kind === 'income' ? to : null,
            ...(kind === 'transfer' && from === 'rakuten-bank' && to === 'mizuho-bank' && $('assets-once-funding').checked ? { cardFunding: true } : {}) });
    }
    function renderOnce() {
        const data = displayAssets();
        const list = $('assets-once-list');
        list.replaceChildren();
        if (!data)
            return;
        const entries = [...(data.oneTime ?? [])].sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
        $('assets-once-count').textContent = `${entries.length}件`;
        if (!entries.length)
            list.append(make('p', 'assets-once-empty', 'まだ入出金の記録はありません。'));
        for (const entry of (onceShowAll ? entries : entries.slice(0, 6))) {
            const row = make('div', 'assets-once-item'), detail = make('div', 'assets-once-item-detail');
            detail.append(make('strong', '', entry.name));
            const from = accountName(entry.fromAccountId), to = accountName(entry.toAccountId);
            const route = entry.kind === 'transfer' ? `${from} → ${to}` : entry.kind === 'income' ? to : from;
            detail.append(make('small', '', `${formatDate(entry.date)} · ${onceKinds[entry.kind]} · ${route} · ${entry.status === 'done' ? '実行済み' : '予定'}${entry.kind === 'expense' ? ' · ' + (displayCategories().find(c => c.id === entry.categoryId)?.name ?? '未分類') : ''}`));
            const right = make('div', 'assets-once-item-action');
            right.append(make('b', '', `${entry.kind === 'income' ? '+' : entry.kind === 'expense' || entry.kind === 'withdrawal' ? '−' : ''}${yen(entry.amount)}`));
            if (entry.status === 'planned') {
                const complete = mutationButton('実行済みにする', () => { void completeOnce(entry); });
                complete.classList.add('assets-once-complete');
                complete.disabled = busy || !getVault()?.unlocked;
                right.append(complete);
            }
            right.append(mutationButton('編集', () => openOnce(entry), false, true), mutationButton('削除', () => { void deleteOnce(entry); }, true));
            row.append(detail, right);
            list.append(row);
        }
        const more = $('assets-once-toggle');
        more.classList.toggle('hidden', entries.length <= 6);
        more.textContent = onceShowAll ? '閉じる' : `すべて表示（${entries.length}件）`;
    }
    async function saveOnce() {
        if (busy || confirming() || !onceDialog.open)
            return;
        const node = $('assets-once-error'), vault = getVault(), epoch = onceEpoch, submitted = onceSnapshot();
        if (!vault?.unlocked)
            return;
        try {
            const entry = readOnce();
            if (fundingDraft) {
                const data = requireVault().assetSettings();
                const bill = { cardId: 'rakuten-mizuho', paymentDate: fundingDraft.paymentDate, amount: fundingDraft.billAmount };
                const window = mizuhoFundingWindow(bill.paymentDate, (data.mizuhoTransferPlan ?? DEFAULT_MIZUHO_PLAN).leadDays);
                if (!window || entry.date < window.first || entry.date > window.last || entry.date > localDate() || entry.status !== 'done' || !entry.cardFunding)
                    throw new Error('実際の送金日・金額・振替先・実行済み状態を確認してください。');
                if (!mizuhoTransferForBill(bill, data))
                    throw new Error('振替が登録されています。最新情報を取得して既存の記録を確認してください。');
            }
            toggleBusy(true, 'assets-once-form');
            status(node, '入出金を保存中…');
            await requireVault().upsertOneTime(entry, fundingDraft ?? undefined, editBase('once'));
            onceDialog.close();
            resetOnceForm();
            onSaved('入出金を保存しました。');
            render();
            onPayrollChange();
        }
        catch (error) {
            const valid = () => epoch === onceEpoch && getVault() === vault && vault.unlocked && onceDialog.open && onceSnapshot() === submitted;
            registerAssetRecovery(error, vault, node, valid, () => { onceDialog.close(); resetOnceForm(); });
            status(node, mutationError(error), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    async function completeOnce(entry) {
        const vault = getVault();
        if (busy || confirming() || onceDialog.open || !vault?.unlocked || entry.status !== 'planned')
            return;
        const node = $('assets-once-status');
        toggleBusy(true);
        status(node, '入出金を実行済みに変更中…');
        try {
            await vault.completeOneTime(entry);
            onSaved('入出金を実行済みにしました。');
            render();
            onPayrollChange();
        }
        catch (error) {
            registerAssetRecovery(error, vault, node, () => getVault() === vault && vault.unlocked, () => { onPayrollChange(); });
            status(node, mutationError(error), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    async function deleteOnce(entry) {
        const vault = getVault();
        if (busy || confirming() || !vault?.unlocked)
            return;
        const id = entry.id, epoch = onceEpoch;
        const unchanged = () => JSON.stringify(vault.assetSettings().oneTime?.find(x => x.id === id)) === JSON.stringify(entry);
        if (!unchanged())
            return;
        if (!await requestConfirmation({ owner: confirmationOwner, title: '入出金記録を削除しますか？',
            message: `「${entry.name}」（${formatDate(entry.date)}）の記録を削除します。`, acceptLabel: '削除する', destructive: true }))
            return;
        if (epoch !== onceEpoch || busy || getVault() !== vault || !vault.unlocked)
            return;
        if (!unchanged()) {
            status($('assets-once-status'), '記録が更新されました。最新情報から確認してください。', true);
            return;
        }
        toggleBusy(true);
        try {
            await vault.deleteOneTime(id);
            onSaved('入出金記録を削除しました。');
            render();
            onPayrollChange();
        }
        catch (error) {
            status($('assets-once-status'), mutationError(error, '削除'), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    function renderAccounts() {
        const vault = getVault();
        const cached = vault?.unlocked ? null : getDisplayCache();
        if (!vault?.unlocked && !cached)
            return;
        if (vault?.unlocked && vault.hasCompleteRecords === false && $('assets-page').classList.contains('hidden'))
            return;
        const scoped = cached || vault?.hasCompleteRecords === false ? scopedSource?.() : undefined;
        const settings = cached?.assets ?? vault.assetSettings();
        if ((cached || vault?.hasCompleteRecords === false) && !scoped?.source) {
            for (const account of ASSET_ACCOUNTS) {
                const label = latestTexts.get(account.id), latest = latestBalance(settings, account.id, new Date().toISOString());
                label.replaceChildren(make('small', 'assets-balance-caption', '現在の推定残高'), make('strong', 'assets-balance data-status-muted', DATA_STATUS.missing));
                label.append(make('small', 'assets-balance-date', latest ? `最終確認：${yen(latest.balance)}（${formatDateTime(latest.observedAt, true)}）` : 'まず残高を登録してください。'));
                reconciliationViews.get(account.id).replaceChildren();
                accountDetails.get(account.id).replaceChildren();
                renderBalanceHistory(account.id, settings);
            }
            const notice = $('assets-scope-status');
            notice.replaceChildren();
            if (scoped?.retry && scoped.status !== '年度明細を取得中…')
                notice.append(make('span', '', scoped.status), addButton('再試行', scoped.retry));
            else if (cached)
                notice.textContent = '推定残高に必要な明細は未取得です。最終確認残高を表示しています。';
            return;
        }
        const notice = $('assets-scope-status');
        notice.replaceChildren();
        if (scoped?.reconciliationAvailable === false)
            notice.textContent = '残高照合に必要な過去の明細は未取得です。';
        const records = scoped?.source?.records ?? vault.readonlyRecords(), today = new Date();
        const payroll = scoped?.source?.payroll ?? payrollSnapshot();
        const data = fixedCostCalculationAssets({ records, assets: settings, rules: cached?.rules.rules ?? vault.merchantRules(), categories: [], fixedCostMigrations: cached ? cached.rules.fixedCostMigrations ?? [] : vault.fixedCostMigrations(), payroll }, localDay(today));
        const work = prepareBankForecast(records, data);
        const available = payroll.ready ? [...payroll.entries] : [];
        // A cached Finance view without its configured Payroll projection has no
        // verified salary years. Only affected balances must be hidden.
        const cachedYears = payroll.ready ? payroll.years : cached?.payrollConfigured ? [] : undefined;
        const currentReport = forecastBankBalances(data, localDay(today), records, available, data.payrollDepositAccount, localDay(today), work);
        const now = currentReport.accounts;
        for (const account of ASSET_ACCOUNTS) {
            const current = now[account.id], latest = current.baseline;
            if (latest && missingCachedPayrollForAccount(cachedYears, data, localDay(new Date(latest.observedAt)), localDay(today), account.id)) {
                current.balance = null;
                current.warning = '給与データに未取得の年度があります。';
            }
            const label = latestTexts.get(account.id);
            label.replaceChildren();
            label.append(make('small', 'assets-balance-caption', '現在の推定残高'), make('strong', `assets-balance ${current.balance === null ? 'data-status-muted' : ''}`, current.balance !== null ? yen(current.balance) : current.baseline ? DATA_STATUS.unavailable : DATA_STATUS.unregistered));
            const details = accountDetails.get(account.id);
            details.replaceChildren();
            if (latest) {
                const line = (name, amount) => { const row = make('div', 'assets-calculation-line'); row.append(make('span', '', name), make('span', '', amount)); details.append(row); };
                line(`確認残高（${formatDateTime(latest.observedAt, true)}）`, yen(latest.balance));
                const signed = (n) => `${n > 0 ? '+' : '−'}${yen(Math.abs(n))}`;
                if (current.recurringDelta)
                    line('定期入出金', signed(current.recurringDelta));
                if (current.oneTimeDelta)
                    line('単発入出金', signed(current.oneTimeDelta));
                if (current.cardNisaDelta)
                    line('カード積立', signed(current.cardNisaDelta));
                if (current.payrollDelta)
                    line('Payroll給与', signed(current.payrollDelta));
                const cardDebits = currentReport.cardDebitByAccount[account.id] ?? 0;
                if (cardDebits)
                    line('カード引落', signed(-cardDebits));
                const autoTransfer = currentReport.autoTransferByAccount[account.id] ?? 0;
                if (autoTransfer)
                    line('みずほ送金予測', signed(autoTransfer));
                const estimatedCardDebits = currentReport.fixedCostCardEstimatesByAccount[account.id] ?? 0;
                if (estimatedCardDebits)
                    line('カード固定費（見込み）', signed(-estimatedCardDebits));
                const estimatedTransfer = currentReport.estimatedTransferByAccount[account.id] ?? 0;
                if (estimatedTransfer)
                    line('みずほ送金（見込み）', signed(estimatedTransfer));
                const expected = currentReport.estimatedByAccount[account.id] ?? 0;
                if (expected)
                    line('給与（見込み）', signed(expected));
                // Calculation details belong to this account.
                if (current.warning)
                    details.append(make('p', '', current.warning));
                if (current.nisaOverlap?.scheduledDelta && current.balance !== null)
                    details.append(make('p', '', `重複候補の未確認予定を除いた場合の参考値：${yen(current.balance - current.nisaOverlap.scheduledDelta)}`));
                if (current.overdue && current.balance !== null)
                    details.append(make('p', '', `期限経過・未確認 ${current.overdue.count}件：すべて実行された場合 ${yen(current.balance + current.overdue.delta)}（差額 ${yen(current.overdue.delta)}、参考値）`));
                if (data.payrollDepositAccount === account.id) {
                    if (payroll.ready && payroll.stale)
                        details.append(make('p', '', 'Payrollの前回取得分を使用中（最新未確認）。'));
                    else if (!payroll.ready)
                        details.append(make('p', '', 'Payrollの給与は未取得です。'));
                }
                if (account.id === 'rakuten-bank' && !data.payrollDepositAccount)
                    details.append(make('p', '', '給与の振込先は「設定」で登録できます。'));
            }
            else {
                label.append(make('small', 'assets-balance-date', 'まず残高を登録してください。'));
            }
            const reconciliation = reconciliationViews.get(account.id);
            const breakdownWasOpen = reconciliation.querySelector('details.assets-reconcile-breakdown')?.open ?? false;
            reconciliation.replaceChildren();
            let match = null;
            // NISA valuations fluctuate independently of recorded cash movements.
            if (account.id !== 'nisa' && scoped?.reconciliationAvailable !== false) {
                try {
                    match = reconcileBalance(data, account.id, records, available, data.payrollDepositAccount, payroll.ready, localDay(today));
                }
                catch {
                    reconciliation.append(make('p', 'assets-reconcile-unavailable', '過去の残高を照合できませんでした。設定と記録を確認してください。'));
                }
            }
            if (match && missingCachedPayrollForAccount(cachedYears, data, match.previousDay, match.latestDay, account.id)) {
                reconciliation.append(make('p', 'assets-reconcile-unavailable', '給与データに未取得の年度があるため、残高照合は最新データ取得後に確認できます。'));
                match = null;
            }
            if (match && match.difference !== 0 && !match.accepted) {
                const report = match;
                const gap = report.difference;
                const block = make('section', 'assets-reconcile-card');
                const summary = make('div', 'assets-reconcile-summary');
                const heading = make('span', 'assets-reconcile-title', '残高差額');
                const text = make('strong', 'assets-reconcile-difference', `${gap > 0 ? '+' : '−'}${yen(Math.abs(gap))}`);
                summary.append(heading, text);
                block.append(summary);
                const body = make('div', 'assets-reconcile-body');
                const pair = make('div', 'assets-reconcile-figures');
                for (const [name, value] of [['再計算残高', report.predicted], ['確認残高', report.actual]]) {
                    const cell = make('div', 'assets-reconcile-figure');
                    cell.append(make('span', '', name), make('strong', '', yen(value)));
                    pair.append(cell);
                }
                body.append(make('p', 'assets-reconcile-period', `${report.previousDay} → ${report.latestDay} の入出金を現在の設定で再計算`), pair);
                const signed = (amount) => `${amount < 0 ? '−' : amount > 0 ? '+' : ''}${yen(Math.abs(amount))}`;
                const breakdown = document.createElement('details');
                breakdown.className = 'assets-reconcile-breakdown';
                breakdown.open = breakdownWasOpen;
                const included = report.movements.filter(e => e.included), pending = report.movements.filter(e => !e.included);
                breakdown.append(make('summary', '', `計算内訳（${included.length}件）`));
                const ledger = make('div', 'assets-reconcile-ledger');
                const addLine = (name, amount, description = '', className = '') => {
                    const row = make('div', `assets-reconcile-line ${className}`.trim()), label = make('div', 'assets-reconcile-line-label');
                    label.append(make('span', '', name));
                    if (description)
                        label.append(make('small', '', description));
                    row.append(label, make('strong', '', amount));
                    ledger.append(row);
                };
                addLine('前回の確認残高', yen(report.previous.balance), report.previousDay, 'is-total');
                for (const movement of included)
                    addLine(movement.name, signed(movement.delta), `${movement.date} · ${movement.source}`);
                if (!included.length)
                    ledger.append(make('p', 'assets-reconcile-advice', '期間内に計算へ反映された入出金はありません。'));
                if (pending.length) {
                    ledger.append(make('p', 'assets-reconcile-advice', '以下の未確認予定は再計算残高に含まれていません。'));
                    for (const movement of pending)
                        addLine(movement.name, signed(movement.delta), `${movement.date} · ${movement.source}`, 'is-excluded');
                }
                breakdown.append(ledger);
                body.append(breakdown);
                if (report.oneTimeOverlap)
                    body.append(make('p', 'assets-reconcile-advice', '単発入出金と定期予定・給与の対応が確認できないため、照合結果は参考値です。'));
                if (report.nisaOverlap)
                    body.append(make('p', 'assets-reconcile-advice', 'NISA積立の対応が確認できないため、照合結果は参考値です。'));
                const findings = [];
                if (report.provisionalEntries)
                    findings.push(`予定のままの単発入出金：${report.provisionalEntries}件（実行時の差額 ${yen(report.provisionalDelta)}）`);
                if (report.unmappedCard)
                    findings.push('引落口座が未設定のカード明細があります');
                if (report.payrollNotReady)
                    findings.push('給与データを取得できていません');
                if (findings.length) {
                    const hints = make('ul', 'assets-reconcile-findings');
                    for (const item of findings)
                        hints.append(make('li', '', item));
                    body.append(hints);
                }
                const accept = mutationButton('確認済みとする', () => { void acceptReconciliation(report); });
                accept.classList.add('quiet-action');
                body.append(accept);
                block.append(body);
                reconciliation.append(block);
            }
            renderBalanceHistory(account.id, data);
        }
    }
    function renderBalanceHistory(accountId, data) {
        const history = histories.get(accountId);
        history.replaceChildren();
        const items = data.snapshots.filter(x => x.accountId === accountId).sort((a, b) => b.observedAt.localeCompare(a.observedAt) || b.id.localeCompare(a.id));
        history.hidden = !items.length;
        const rowFor = (item) => { const row = make('div', 'assets-history-row'); row.append(make('span', '', formatDateTime(item.observedAt, true)), make('span', 'assets-history-amount', yen(item.balance)), mutationButton('削除', () => { void deleteSnapshot(item); }, true)); return row; };
        if (items.length) {
            const heading = make('div', 'assets-history-heading');
            heading.append(make('span', '', '記録履歴'));
            if (items.length > 3) {
                const all = addButton('すべて見る', () => { historyAccount = accountId; historyTitle.textContent = `${accountName(accountId)}の記録履歴`; renderBalanceHistory(accountId, displayAssets()); historyDialog.showModal(); });
                all.className = 'quiet-action assets-history-all';
                heading.append(all);
            }
            history.append(heading, ...items.slice(0, 3).map(rowFor));
        }
        if (historyAccount === accountId) {
            historyList.replaceChildren(...items.map(rowFor));
            if (!items.length)
                historyList.append(make('p', 'assets-help', '記録履歴はありません。'));
        }
    }
    function renderBalanceWarnings() {
        const data = displayAssets();
        if (!data || balanceWarningDirty)
            return;
        const limits = data.balanceWarningLimits;
        for (const id of BALANCE_WARNING_ACCOUNTS)
            $(`balance-warning-${id}`).value = String(limits?.[id] ?? 0);
        captureBaseline('balance-warning-form');
    }
    async function saveBalanceWarnings() {
        if (busy || confirming())
            return;
        const recovery = captureSimpleDraft('balance-warning-form', 'warning');
        const node = $('balance-warning-status');
        try {
            const limits = validateBalanceWarningLimits(Object.fromEntries(BALANCE_WARNING_ACCOUNTS.map(id => [id, Number(value(`balance-warning-${id}`))])));
            toggleBusy(true, 'balance-warning-form');
            status(node, '保存中…');
            await requireVault().setBalanceWarningLimits(limits, editBase('warning'));
            balanceWarningDirty = false;
            onSaved('残高警告の設定を保存しました。');
            render();
        }
        catch (error) {
            registerAssetRecovery(error, recovery.vault, node, recovery.valid, () => { balanceWarningDirty = false; });
            status(node, mutationError(error), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    function renderMizuhoPlan() {
        const data = displayAssets();
        if (!data)
            return;
        const plan = data.mizuhoTransferPlan ?? DEFAULT_MIZUHO_PLAN;
        if (!mizuhoPlanDirty) {
            $('mizuho-plan-enabled').checked = plan.enabled;
            $('mizuho-plan-lead').value = String(plan.leadDays);
            $('mizuho-plan-extra').checked = plan.extraForSmallBills;
            captureBaseline('mizuho-plan-form');
        }
        const update = () => {
            const extra = $('mizuho-plan-extra').checked;
            $('mizuho-plan-example').textContent = `例：24,245円 → ${yen(estimateMizuhoTransferAmount(24245, extra))}、160,500円 → ${yen(estimateMizuhoTransferAmount(160500, extra))}（請求額から自動試算）`;
        };
        update();
    }
    async function saveMizuhoPlan() {
        if (busy)
            return;
        const plan = { enabled: $('mizuho-plan-enabled').checked, leadDays: Number(value('mizuho-plan-lead')), extraForSmallBills: $('mizuho-plan-extra').checked };
        const recovery = captureSimpleDraft('mizuho-plan-form', 'mizuho');
        const node = $('mizuho-plan-status');
        toggleBusy(true, 'mizuho-plan-form');
        status(node, '保存中…');
        try {
            await requireVault().setMizuhoTransferPlan(plan, editBase('mizuho'));
            mizuhoPlanDirty = false;
            onSaved('みずほへの送金予測を保存しました。');
            render();
        }
        catch (err) {
            registerAssetRecovery(err, recovery.vault, node, recovery.valid, () => { mizuhoPlanDirty = false; });
            status(node, mutationError(err), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    function renderBirthMonth() {
        const vault = getVault();
        const input = $('assets-birth-month');
        input.disabled = !displayAssets();
        $('assets-birth-save').disabled = !vault?.unlocked || busy;
        if (!birthDirty) {
            input.value = displayAssets()?.birthMonth ?? '';
            captureBaseline('assets-birth-form');
        }
    }
    async function saveBirthMonth() {
        if (busy)
            return;
        const input = $('assets-birth-month');
        const month = input.value;
        const recovery = captureSimpleDraft('assets-birth-form', 'birth');
        const node = $('assets-birth-status');
        if (!/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(month) || month > localDate().slice(0, 7)) {
            status(node, '生年月を確認してください。', true);
            return;
        }
        toggleBusy(true, 'assets-birth-form');
        status(node, '保存中…');
        try {
            await requireVault().setBirthMonth(month, editBase('birth'));
            birthDirty = false;
            onSaved('生年月を保存しました。');
            render();
        }
        catch (error) {
            registerAssetRecovery(error, recovery.vault, node, recovery.valid, () => { birthDirty = false; });
            status(node, mutationError(error), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    function renderNisaLink() {
        const assets = displayAssets();
        if (!assets)
            return;
        const rule = assets.nisaCardRule;
        // Same saved card preference used by the fixed-cost and rule screens.
        for (const option of $('assets-nisa-card').options) {
            const card = CARDS.find(c => c.id === option.value);
            if (card)
                option.textContent = assets.cardPreferences?.[card.id]?.name ?? card.name;
        }
        if (!nisaDirty) {
            const select = $('assets-nisa-funding');
            const options = [{ value: '', label: '未確認' }, { value: 'independent', label: '銀行積立とは別の積立' }, ...assets.recurring.filter(r => r.toAccountId === 'nisa' && r.fromAccountId !== null && r.fromAccountId !== 'nisa' && r.kind === 'transfer').map(r => ({ value: `same:${r.id}`, label: `同じ積立：${r.name}` }))];
            const selected = rule?.bankFunding?.kind === 'same' ? `same:${rule.bankFunding.recurringId}` : rule?.bankFunding?.kind === 'independent' ? 'independent' : '';
            if (!options.some(o => o.value === selected))
                options.push({ value: selected, label: '同じ積立：登録済み予定（現在は未登録）' });
            choices(select, options);
            select.value = selected;
            $('assets-nisa-card').value = rule?.cardId ?? CARDS[0].id;
            $('assets-nisa-merchant').value = rule?.merchantContains ?? '';
            captureBaseline('assets-nisa-link-form');
        }
        $('assets-nisa-match-count').textContent = '';
        $('assets-nisa-disable').disabled = !getVault()?.unlocked || busy || !rule;
    }
    async function updateNisaLink(clear = false) {
        if (busy)
            return;
        const recovery = captureSimpleDraft('assets-nisa-link-form', 'nisa');
        const node = $('assets-nisa-status');
        try {
            const cardId = value('assets-nisa-card'), merchant = value('assets-nisa-merchant').trim();
            const funding = value('assets-nisa-funding');
            const bankFunding = funding === 'independent' ? { kind: 'independent' } : funding.startsWith('same:') ? { kind: 'same', recurringId: funding.slice(5) } : undefined;
            const link = clear ? null : validateNisaCardRule({ cardId, merchantContains: merchant, enabled: true, ...(bankFunding ? { bankFunding } : {}) });
            // Invalid or empty matching text must not silently match every card row.
            if (!clear && !CARDS.some(c => c.id === cardId))
                throw new Error('対象カードを選択してください。');
            toggleBusy(true, 'assets-nisa-link-form');
            status(node, '連携条件を保存中…');
            await requireVault().setNisaCardRule(link, undefined, editBase('nisa'));
            nisaDirty = false;
            onSaved(clear ? 'NISAカード連携を解除しました。' : 'NISAカード連携を保存しました。');
            render();
        }
        catch (error) {
            registerAssetRecovery(error, recovery.vault, node, recovery.valid, () => { nisaDirty = false; });
            status(node, mutationError(error), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    function renderRecurring() {
        const data = displayAssets();
        if (!data)
            return;
        const all = [...data.recurring].sort((a, b) => a.name.localeCompare(b.name, 'ja'));
        const entries = all.filter(item => item.kind !== 'expense');
        const today = localDate();
        $('assets-recurring-count').textContent = `${entries.length}件`;
        const list = $('assets-recurring-list');
        list.replaceChildren();
        if (!entries.length) {
            list.append(make('p', 'assets-empty', '登録済みの設定はありません。'));
            return;
        }
        for (const item of entries) {
            const card = make('div', `assets-recurring-item${item.enabled ? '' : ' is-disabled'}`);
            const top = make('div', 'assets-recurring-top');
            const title = make('strong', '', item.name), sum = make('b', '', `${item.kind === 'expense' ? '−' : item.kind === 'income' ? '+' : '⇄'} ${yen(item.amount)}`);
            top.append(title, sum);
            const path = item.kind === 'expense' ? `${accountName(item.fromAccountId)}から引落` :
                item.kind === 'income' ? `${accountName(item.toAccountId)}へ入金` : `${accountName(item.fromAccountId)} → ${accountName(item.toAccountId)}`;
            const category = item.categoryId ? displayCategories().find(c => c.id === item.categoryId)?.name : '';
            const tags = make('div', 'assets-recurring-tags');
            tags.append(make('span', 'assets-recurring-tag', frequencyLabel(item)));
            if (category)
                tags.append(make('span', 'assets-recurring-tag', category));
            if (!item.enabled)
                tags.append(make('span', 'assets-recurring-tag is-paused', '停止中'));
            const route = make('p', 'assets-recurring-route', path);
            if (item.endOn && item.endOn < today)
                tags.append(make('span', 'assets-recurring-tag', '終了済み'));
            else if (item.startOn > today)
                tags.append(make('span', 'assets-recurring-tag', `開始予定 ${formatDate(item.startOn)}`));
            else if (item.endOn)
                tags.append(make('span', 'assets-recurring-tag', `終了予定 ${formatDate(item.endOn)}`));
            const actions = make('div', 'assets-recurring-actions');
            actions.append(mutationButton('編集', () => { void openRecurringEditor(item); }, false, true), mutationButton('削除', () => { void removeRecurring(item); }, true));
            card.append(top, route, tags, actions);
            list.append(card);
        }
    }
    async function removeRecurring(item) {
        const vault = getVault(), epoch = onceEpoch;
        if (busy || confirming() || item.kind === 'expense' || !vault?.unlocked)
            return;
        const unchanged = () => JSON.stringify(vault.assetSettings().recurring.find(x => x.id === item.id)) === JSON.stringify(item);
        if (!unchanged())
            return;
        const draft = recurringSnapshot(), previousId = editingId;
        if (!await requestConfirmation({ owner: confirmationOwner, title: '定期入出金を削除しますか？',
            message: `「${item.name}」の定期入出金を削除します。${editingId === item.id && recurringHasChanges() ? '\n編集中の入力も破棄されます。' : ''}`,
            acceptLabel: '削除する', destructive: true }))
            return;
        if (epoch !== onceEpoch || busy || getVault() !== vault || !vault.unlocked)
            return;
        if (!unchanged() || editingId !== previousId || recurringSnapshot() !== draft) {
            status($('assets-recurring-status'), '記録または入力が更新されました。再確認してください。', true);
            return;
        }
        const node = $('assets-recurring-status');
        toggleBusy(true, editingId === item.id ? 'assets-recurring-form' : undefined);
        status(node, '定期入出金を削除中…');
        try {
            await vault.deleteRecurring(item.id);
            if (editingId === item.id)
                resetForm();
            onSaved('定期入出金を削除しました。');
            render();
        }
        catch (error) {
            status(node, mutationError(error, '削除'), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    function renderPayroll() {
        const vault = getVault();
        if (!vault?.unlocked)
            return;
        observeLocalPayroll(vault);
        if (!payrollAccountDirty) {
            const data = vault.assetSettings();
            $('assets-payroll-deposit').value = data.payrollDepositAccount ?? '';
            payrollAccountBaseline = JSON.stringify([data.payrollDepositAccount, data.payrollDepositAccountHistory]);
            captureBaseline('assets-payroll-deposit-form');
        }
        for (const element of document.querySelectorAll('#assets-payroll-connect input, #assets-payroll-connect button, #assets-payroll-deposit-form select, #assets-payroll-deposit-form button'))
            element.disabled = !!payrollBusy || (busy && element instanceof HTMLButtonElement);
        const haveLast = payrollOwner === vault && payrollSyncedAt > 0;
        const cachedIncome = getCachedPayroll();
        $('assets-payroll-count').textContent = !haveLast && cachedIncome ? `${cachedIncome.entries.length}件` : haveLast ? `${payrollIncome.length}件` : payrollBusy ? '—' : '0件';
        $('assets-payroll-last').textContent = !haveLast && cachedIncome ? `${formatDateTime(cachedIncome.confirmedAt)}（最新未確認）` : haveLast ? `${formatDateTime(payrollSyncedAt)}${payrollStale ? '（更新失敗・古いデータ）' : payrollBusy === 'automatic' || payrollBusy === 'manual' ? '（更新中）' : ''}` : payrollBusy ? '読み込み中…' : '未同期';
        const recurring = vault.assetSettings().recurring.filter(e => e.enabled && e.startOn <= localDate() && (!e.endOn || e.endOn >= localDate()) && recurringSalaryRole(e) !== null);
        if (payrollStale && haveLast) {
            const note = $('assets-payroll-status');
            note.textContent = `Payrollの最新同期に失敗しました。最終成功：${formatDateTime(payrollSyncedAt, true)}。前回取得分を使用中です。`;
            note.classList.add('bad');
            note.setAttribute('role', 'alert');
        }
        const warning = $('assets-payroll-mapping-warning');
        const deposit = vault.assetSettings().payrollDepositAccount;
        const unknown = payrollIncome.some(e => e.kind === 'salary' && payrollRole(e) === null);
        const mismatch = !!deposit && recurring.some(e => e.toAccountId !== deposit && payrollIncome.some(p => p.kind === 'salary' && payrollRole(p) === recurringSalaryRole(e) && p.paidOn.slice(0, 7) === localDate().slice(0, 7)));
        warning.textContent = haveLast && !payrollStale && payrollIncome.length && (!deposit || unknown || mismatch) ?
            [!deposit ? '給与の入金先が未設定です。' : '', unknown ? '勤務区分不明の給与があります。Payrollの勤務先設定を確認してください。' : '', mismatch ? '給与の定期入金と入金先設定が一致していません。重複計上にご注意ください。' : ''].filter(Boolean).join(' ') : '';
    }
    /** Manual registration is explicit; automatic reads use only the encrypted settings document. */
    async function syncPayroll(automatic = false, hint, prefetched) {
        return traceFinanceOperation('payroll-sync', async () => {
            if (busy || payrollBusy)
                return;
            const vault = getVault();
            if (!vault?.unlocked || vault.recoveryOnly) {
                if (!automatic)
                    status($('assets-payroll-status'), 'Financeの保管庫を解除してから連携してください。', true);
                return;
            }
            observeLocalPayroll(vault);
            const pass = $('assets-payroll-secret');
            const entered = automatic ? '' : pass.value;
            if (!automatic)
                pass.value = '';
            const epoch = ++payrollEpoch, vaultGuard = vault.payrollOperationGuard();
            const current = () => { try {
                vaultGuard();
                return getVault() === vault && epoch === payrollEpoch;
            }
            catch {
                return false;
            } };
            const guard = () => { if (!current())
                throw new Error('Payroll連携の操作が変更されました。'); };
            const projection = () => {
                const ready = payrollOwner === vault && (payrollSynced || payrollStale), cached = ready ? null : getCachedPayroll();
                return { ready: ready || !!cached, key: JSON.stringify([ready || !!cached, ready ? payrollStale : !!cached, ready ? null : cached?.years ?? null, ready ? payrollIncome : cached?.entries ?? []]) };
            };
            const prior = projection();
            const readFinanceCredential = async (verifiedHint) => {
                const onFailure = beginFinanceCredentialRead(vault);
                try {
                    return await measureFinancePhase('payroll.credential', () => vault.readPayrollCredential(verifiedHint));
                }
                catch (error) {
                    if (current())
                        await onFailure(error);
                    throw error;
                }
            };
            payrollBusy = automatic ? 'automatic' : 'manual';
            lastPayrollAttemptAt = Date.now();
            let notify = !prior.ready, projectionInvalidated = false;
            if (entered && payrollCredential !== undefined && entered !== payrollCredential) {
                clearPayroll();
                notify = true;
                projectionInvalidated = true;
            }
            try {
                renderPayroll();
                onPayrollChange(true, !prior.ready);
                const saved = await readFinanceCredential(automatic ? hint : undefined);
                guard();
                const changed = payrollCredential !== undefined && payrollCredential !== saved;
                if (changed || !saved || saved !== vault.assetSettings().payrollAutoPassphrase) {
                    clearPayroll();
                    const invalidation = onPayrollCacheChange(vault, null, guard);
                    notify = true;
                    projectionInvalidated = true;
                    onPayrollChange(true);
                    await invalidation;
                }
                guard();
                observeVerifiedPayroll(saved);
                if (changed) {
                    notify = true;
                    projectionInvalidated = true;
                    renderAccounts();
                    renderPayroll();
                    onPayrollChange(true);
                }
                if (!entered && !saved) {
                    if (!automatic)
                        status($('assets-payroll-status'), '初回連携にはPayrollのパスフレーズを入力してください。', true);
                    return;
                }
                // Even before the usual synchronization interval, observe credential revocation.
                if (automatic && payrollOwner === vault && payrollSession && payrollSynced && Date.now() - payrollSyncedAt < 10 * 60 * 1000)
                    return;
                if (!payrollOwner || payrollOwner !== vault || entered && entered !== saved)
                    clearPayroll();
                const secret = entered || saved;
                status($('assets-payroll-status'), automatic ? 'Payrollの収入を自動同期しています…' : 'Payrollの給与明細から収入を取得・検証しています…');
                const existing = !entered && payrollOwner === vault ? payrollSession : null;
                const read = async (index) => existing ? { session: existing, items: await existing.refresh() } : PayrollReadSession.connectAndRefresh(vault.payrollReadClient(), secret, guard, async (identity) => { const old = getCachedPayroll(); if (old && !samePayrollIdentity(old.identity, identity)) {
                    const invalidation = onPayrollCacheChange(vault, null, guard);
                    projectionInvalidated = true;
                    onPayrollChange(true);
                    await invalidation;
                } }, !entered && saved === vault.assetSettings().payrollAutoPassphrase ? getCachedPayroll() : null, index);
                const { session, items } = await (async () => {
                    // Only a confirmed Payroll writer is retryable here. Keep the last
                    // verified projection until this bounded read succeeds or finally fails.
                    const delays = [5000, 10000];
                    for (let attempt = 0;; attempt++) {
                        guard();
                        try {
                            return await read(attempt === 0 ? prefetched : undefined);
                        }
                        catch (error) {
                            guard();
                            const delay = delays[attempt];
                            if (!(error instanceof PayrollWriteBusyError) || delay === undefined)
                                throw error;
                            if (attempt === 0)
                                status($('assets-payroll-status'), 'Payrollの保存完了を待っています。自動で再取得します。');
                            await new Promise(resolve => window.setTimeout(resolve, delay));
                            guard();
                            const latest = await readFinanceCredential();
                            guard();
                            if (latest !== saved) {
                                await onPayrollCacheChange(vault, null, guard);
                                guard();
                                observeVerifiedPayroll(latest);
                                throw new Error('Payroll連携設定が変更されました。最新の設定で再同期してください。');
                            }
                        }
                    }
                })();
                guard();
                const verified = await readFinanceCredential();
                guard();
                if (verified !== saved) {
                    await onPayrollCacheChange(vault, null, guard);
                    guard();
                    observeVerifiedPayroll(verified);
                    throw new Error('Payroll連携設定が変更されました。最新の設定で再同期してください。');
                }
                let credentialError;
                if (!automatic) {
                    try {
                        const action = payrollPassphraseUpdate(entered, saved);
                        if (action !== undefined) {
                            await vault.setPayrollAutoPassphrase(action, saved);
                            guard();
                            observedLocalCredential = vault.assetSettings().payrollAutoPassphrase;
                            payrollCredential = action;
                        }
                    }
                    catch (error) {
                        guard();
                        credentialError = error;
                        let latest;
                        try {
                            latest = await readFinanceCredential();
                        }
                        catch (readError) {
                            guard();
                            if (saved !== null)
                                throw readError;
                            latest = null;
                        }
                        guard();
                        if (latest !== saved) {
                            await onPayrollCacheChange(vault, null, guard);
                            guard();
                            observeVerifiedPayroll(latest);
                            throw error;
                        }
                    }
                }
                guard();
                // A manually entered but not persisted credential may be used in this tab only.
                // Never keep it as a reusable automatic session.
                payrollSession = credentialError === undefined ? session : null;
                payrollOwner = vault;
                payrollIncome = items;
                payrollSynced = true;
                payrollSyncedAt = Date.now();
                payrollSessionGuard = vaultGuard;
                payrollStale = false;
                markFinanceStartup('payrollVerified');
                // Only a successful, configured read may become a persistent projection.
                const assetsRef = vault.payrollCacheRef?.();
                if (credentialError === undefined && assetsRef && secret === vault.assetSettings().payrollAutoPassphrase && session.cacheIdentity && session.verifiedIncomeYears) {
                    void measureFinancePhase('payroll.cache-save', async () => onPayrollCacheChange(vault, { confirmedAt: payrollSyncedAt, assetsRef, identity: session.cacheIdentity(), years: session.verifiedIncomeYears(items), entries: items, shards: session.verifiedAnnualCache() }, guard)).catch(() => { }); // Optional cache must not fail an online read.
                }
                guard();
                notify = true;
                const message = `Payrollから${items.length}件の給与実績を${automatic ? '自動取得' : '取得'}しました。`;
                status($('assets-payroll-status'), credentialError === undefined ? message :
                    `${message} ただし自動連携設定の${mutationError(credentialError)}。取得済みの給与情報は維持しています。`, credentialError !== undefined);
            }
            catch (error) {
                if (!current())
                    return;
                notify = true;
                const lastVerified = payrollOwner === vault && payrollSyncedAt > 0;
                const cause = error instanceof Error && error.cause ? error.cause : error;
                const temporary = error instanceof PayrollWriteBusyError || error instanceof PayrollReadChangedError || error instanceof GraphReadTimeoutError ||
                    (error instanceof GraphError ? [401, 408, 429, 500, 502, 503, 504].includes(error.status) : ['network', 'timeout', 'server', 'interaction'].includes(classifyMicrosoftAuthError(cause)));
                const retained = lastVerified && temporary;
                if (retained) {
                    payrollSynced = false;
                    payrollStale = true;
                }
                else
                    clearPayroll();
                if (!temporary)
                    await onPayrollCacheChange(vault, null, guard);
                if (!current())
                    return;
                status($('assets-payroll-status'), `給与を取得できませんでした：${error instanceof Error ? error.message : '通信エラー'}。${retained || getCachedPayroll() ? '前回取得分を使用しています。' : '設定から再接続できます。'}`, true);
            }
            finally {
                if (epoch === payrollEpoch) {
                    payrollBusy = false;
                    syncMutationButtons();
                    if (current()) {
                        const changed = projectionInvalidated || notify && (!prior.ready || projection().key !== prior.key);
                        if (changed && !$('assets-page').classList.contains('hidden'))
                            renderAccounts();
                        renderPayroll();
                        onPayrollChange(true, changed);
                    }
                }
            }
        });
    }
    async function refreshPayroll(hint, prefetched) {
        const vault = getVault();
        if (!vault?.unlocked || vault.recoveryOnly)
            return;
        observeLocalPayroll(vault);
        if (payrollBusy || busy)
            return;
        if (Date.now() - lastPayrollAttemptAt < 60 * 1000)
            return;
        // A freshly verified Finance credential is sufficient to skip a redundant
        // automatic sync. Timer-only calls still observe remote revocation.
        if (hint?.vault === vault && ((payrollCredential === null && observedLocalCredential === null) ||
            (payrollOwner === vault && payrollSession && payrollSynced && Date.now() - payrollSyncedAt < 10 * 60 * 1000))) {
            try {
                const verified = hint.consume();
                if (verified?.value === payrollCredential)
                    return;
            }
            catch { /* Use the ordinary guarded credential read. */ }
        }
        await syncPayroll(true, hint, prefetched);
    }
    async function forgetPayroll() {
        if (busy || payrollBusy)
            return;
        const vault = getVault();
        if (!vault?.unlocked || confirming())
            return;
        const credential = vault.assetSettings().payrollAutoPassphrase, epoch = payrollEpoch, lockGuard = vault.payrollOperationGuard();
        if (!await requestConfirmation({ owner: confirmationOwner, title: 'Payroll連携を解除しますか？', message: '保存済みのパスフレーズと、このタブの給与情報を破棄します。給与の原本は変更しません。', acceptLabel: '連携を解除する', destructive: true }))
            return;
        const current = () => { try {
            lockGuard();
            return getVault() === vault && payrollEpoch === epoch;
        }
        catch {
            return false;
        } };
        if (!current() || busy || payrollBusy || vault.assetSettings().payrollAutoPassphrase !== credential)
            return;
        payrollBusy = 'disconnect';
        let changed = false;
        $('assets-payroll-forget').disabled = true;
        try {
            await vault.setPayrollAutoPassphrase(null, credential);
            if (!current())
                return;
            await onPayrollCacheChange(vault, null, lockGuard);
            if (!current())
                return;
            clearPayroll();
            payrollCredential = null;
            observedLocalCredential = null;
            $('assets-payroll-secret').value = '';
            status($('assets-payroll-status'), 'Payroll連携を解除し、Financeの暗号化設定からパスフレーズを削除しました。');
            changed = true;
            renderAccounts();
        }
        catch (error) {
            if (current())
                status($('assets-payroll-status'), mutationError(error, '解除'), true);
        }
        finally {
            if (epoch === payrollEpoch) {
                payrollBusy = false;
                if (current()) {
                    renderPayroll();
                    if (changed)
                        onPayrollChange(true);
                }
                else
                    syncMutationButtons();
            }
        }
    }
    async function savePayrollDeposit() {
        if (busy || payrollBusy)
            return;
        if (!getVault()?.unlocked) {
            status($('assets-payroll-status'), 'Financeの保管庫を解除してください。', true);
            return;
        }
        const id = value('assets-payroll-deposit');
        if (!['', 'rakuten-bank', 'cash-savings'].includes(id))
            throw new Error('給与の振込先が不正です。');
        const recovery = captureSimpleDraft('assets-payroll-deposit-form', 'payroll');
        const node = $('assets-payroll-status');
        toggleBusy(true, 'assets-payroll-deposit-form');
        status(node, '給与の入金先設定を保存中…');
        try {
            const vault = requireVault(), settings = vault.assetSettings();
            if (payrollAccountBaseline !== JSON.stringify([settings.payrollDepositAccount, settings.payrollDepositAccountHistory]))
                throw Error('給与振込先が更新されました。最新情報を確認して編集し直してください。');
            await vault.setPayrollDepositAccount(id === '' ? null : id, editBase('payroll'));
            payrollAccountDirty = false;
            onSaved('給与の入金先を保存しました。');
            render();
        }
        catch (error) {
            registerAssetRecovery(error, recovery.vault, node, recovery.valid, () => { payrollAccountDirty = false; });
            status(node, mutationError(error), true);
        }
        finally {
            toggleBusy(false);
        }
    }
    function render() {
        const dirtyForms = { once: onceHasChanges(), recurring: recurringHasChanges(), warning: balanceWarningDirty, mizuho: mizuhoPlanDirty, birth: birthDirty, nisa: nisaDirty, payroll: payrollAccountDirty };
        for (const [form, dirty] of Object.entries(dirtyForms))
            if (!dirty && !existingEditor(form))
                recoveryBases.delete(form);
        const unlocked = !!getVault()?.unlocked, cached = !unlocked && !!getDisplayCache();
        for (const element of document.querySelectorAll('#assets-payroll-connect input, #assets-payroll-connect button, #assets-payroll-deposit-form select, #assets-payroll-deposit-form button'))
            element.disabled = !(element.id === 'assets-payroll-deposit' ? unlocked || cached : unlocked) || !!payrollBusy || (busy && element instanceof HTMLButtonElement);
        for (const element of document.querySelectorAll('#assets-nisa-link-form input, #assets-nisa-link-form select, #assets-nisa-link-form button'))
            element.disabled = element instanceof HTMLButtonElement ? !unlocked || busy : !unlocked && !cached;
        renderBirthMonth();
        $('assets-lock-message').classList.toggle('hidden', unlocked || cached);
        $('assets-workspace').classList.toggle('hidden', !unlocked && !cached);
        if (cached) {
            renderAccounts();
            renderOnce();
            renderNisaLink();
            renderMizuhoPlan();
            renderBalanceWarnings();
            renderRecurring();
            const snapshot = getDisplayCache();
            if (!payrollAccountDirty) {
                $('assets-payroll-deposit').value = snapshot.assets.payrollDepositAccount ?? '';
                payrollAccountBaseline = JSON.stringify([snapshot.assets.payrollDepositAccount, snapshot.assets.payrollDepositAccountHistory]);
                captureBaseline('assets-payroll-deposit-form');
            }
            const income = getCachedPayroll();
            $('assets-payroll-count').textContent = income ? `${income.entries.length}件` : '—';
            $('assets-payroll-last').textContent = income ? `${formatDateTime(income.confirmedAt)}（最新未確認）` : snapshot.payrollConfigured ? '連携設定済み・最新未確認' : '未取得';
            syncMutationButtons();
            return;
        }
        if (!unlocked)
            return;
        if (cacheIntents.size) {
            const vault = requireVault(), data = vault.assetSettings();
            let verifiedBase;
            for (const [form, original] of cacheIntents) {
                if (!dirtyForms[form] && !existingEditor(form)) {
                    cacheIntents.delete(form);
                    continue;
                }
                if (original === intentValue(form, data)) {
                    recoveryBases.set(form, verifiedBase ??= vault.captureAssetEditBase());
                    cacheIntents.delete(form);
                }
            }
        }
        renderAccounts();
        renderOnce();
        renderNisaLink();
        renderMizuhoPlan();
        renderBalanceWarnings();
        renderPayroll();
        renderRecurring();
        syncMutationButtons();
    }
    // Group the everyday bank account separately from the two savings assets.
    for (const account of ASSET_ACCOUNTS) {
        const article = make('section', 'panel assets-account-card');
        article.setAttribute('aria-label', `${account.name}の残高設定`);
        article.dataset.balanceAccount = account.id;
        const header = make('div', 'assets-account-heading'), icon = make('div', 'assets-account-icon', account.icon), title = make('div');
        title.append(make('h3', '', account.name), make('p', '', account.detail));
        header.append(icon, title);
        const balance = make('div', 'assets-latest');
        latestTexts.set(account.id, balance);
        const fields = document.createElement('form');
        fields.className = 'assets-balance-form';
        fields.autocomplete = 'off';
        const amountLabel = make('label', 'rules-field', '確認した残高（円）');
        const amount = document.createElement('input');
        amount.type = 'number';
        amount.required = true;
        amount.min = '0';
        amount.step = '1';
        amount.inputMode = 'numeric';
        amount.placeholder = '金額を入力';
        amount.setAttribute('aria-label', `${account.name}の残高`);
        amountLabel.append(amount);
        amounts.set(account.id, amount);
        const save = document.createElement('button');
        save.type = 'submit';
        save.className = 'save-action';
        save.textContent = '保存';
        save.setAttribute('aria-label', `${account.name}の残高を保存`);
        save.disabled = busy;
        fields.append(amountLabel, save);
        fields.addEventListener('submit', event => { event.preventDefault(); void saveSnapshot(account.id); });
        const history = make('div', 'assets-history');
        history.hidden = true;
        histories.set(account.id, history);
        const reconciliation = make('div', 'assets-reconciliation');
        reconciliationViews.set(account.id, reconciliation);
        const detail = make('div', 'assets-account-calculation assets-info-text');
        accountDetails.set(account.id, detail);
        article.append(header, balance, detail, reconciliation, fields, history);
        $(account.id === 'rakuten-bank' || account.id === 'mizuho-bank' ? 'assets-account-main' : 'assets-account-savings').append(article);
    }
    choices($('assets-once-from'), ASSET_ACCOUNTS.map(x => ({ value: x.id, label: x.name })));
    choices($('assets-once-to'), [{ value: '', label: '選択してください' }, ...ASSET_ACCOUNTS.map(x => ({ value: x.id, label: x.name }))]);
    resetOnceForm();
    $('assets-once-add').addEventListener('click', () => openOnce());
    $('assets-once-toggle').addEventListener('click', () => { onceShowAll = !onceShowAll; renderOnce(); });
    $('assets-once-close').addEventListener('click', closeOnce);
    $('assets-once-cancel').addEventListener('click', closeOnce);
    bindModalDismiss(onceDialog, () => { void closeOnce(); });
    $('assets-once-form').addEventListener('change', event => {
        if (onceEditingId === null && event.target instanceof HTMLInputElement && event.target.name === 'assets-once-kind' && event.target.checked) {
            $('assets-once-from').value = 'rakuten-bank';
            $('assets-once-to').value = onceKind() === 'transfer' ? 'cash-savings' : 'rakuten-bank';
        }
        onceFormFields();
    });
    $('assets-once-form').addEventListener('submit', event => { event.preventDefault(); void saveOnce(); });
    choices($('assets-nisa-card'), CARDS.map(c => ({ value: c.id, label: c.name })));
    $('assets-nisa-link-form').addEventListener('input', () => { nisaDirty = simpleChanged('assets-nisa-link-form'); });
    $('assets-birth-month').addEventListener('input', () => { birthDirty = simpleChanged('assets-birth-form'); });
    $('assets-birth-form').addEventListener('submit', event => { event.preventDefault(); void saveBirthMonth(); });
    $('assets-nisa-link-form').addEventListener('change', () => { nisaDirty = simpleChanged('assets-nisa-link-form'); });
    $('assets-nisa-link-form').addEventListener('submit', event => { event.preventDefault(); void updateNisaLink(); });
    $('assets-nisa-disable').addEventListener('click', () => { void updateNisaLink(true); });
    $('balance-warning-form').addEventListener('input', () => { balanceWarningDirty = simpleChanged('balance-warning-form'); });
    $('balance-warning-form').addEventListener('submit', event => { event.preventDefault(); void saveBalanceWarnings(); });
    $('mizuho-plan-form').addEventListener('input', () => { mizuhoPlanDirty = simpleChanged('mizuho-plan-form'); });
    $('mizuho-plan-form').addEventListener('change', () => { mizuhoPlanDirty = simpleChanged('mizuho-plan-form'); });
    $('mizuho-plan-form').addEventListener('submit', event => { event.preventDefault(); void saveMizuhoPlan(); });
    $('mizuho-plan-extra').addEventListener('change', () => { $('mizuho-plan-example').textContent = `例：24,245円 → ${yen(estimateMizuhoTransferAmount(24245, $('mizuho-plan-extra').checked))}、160,500円 → ${yen(estimateMizuhoTransferAmount(160500, $('mizuho-plan-extra').checked))}`; });
    $('assets-payroll-connect').addEventListener('submit', event => { event.preventDefault(); void syncPayroll(); });
    $('assets-payroll-deposit-form').addEventListener('submit', event => { event.preventDefault(); void savePayrollDeposit(); });
    $('assets-payroll-deposit').addEventListener('change', () => { payrollAccountDirty = simpleChanged('assets-payroll-deposit-form'); });
    $('assets-payroll-forget').addEventListener('click', () => { void forgetPayroll(); });
    choices($('assets-recurring-from'), ASSET_ACCOUNTS.map(x => ({ value: x.id, label: x.name })));
    choices($('assets-recurring-to'), [{ value: '', label: '選択してください' }, ...ASSET_ACCOUNTS.map(x => ({ value: x.id, label: x.name }))]);
    choices($('assets-recurring-day'), [{ value: '0', label: '末日' }, ...Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: `${i + 1}日` }))]);
    choices($('assets-recurring-month'), Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: `${i + 1}月` })));
    choices($('assets-recurring-weekday'), weekdayLabels.map((label, i) => ({ value: String(i), label: `${label}曜日` })));
    $('assets-recurring-kind').addEventListener('change', () => {
        if (editingId === null) {
            $('assets-recurring-from').value = 'rakuten-bank';
            $('assets-recurring-to').value = value('assets-recurring-kind') === 'transfer' ? 'cash-savings' : 'rakuten-bank';
        }
        updateFormFields();
    });
    $('assets-recurring-frequency').addEventListener('change', updateFormFields);
    $('assets-recurring-from').addEventListener('change', updateFormFields);
    $('assets-recurring-form').addEventListener('input', syncRecurringClear);
    $('assets-recurring-form').addEventListener('change', syncRecurringClear);
    $('assets-recurring-clear').addEventListener('click', () => {
        if (busy || confirming() || !displayAssets())
            return;
        resetForm();
        status($('assets-recurring-status'), '入力をクリアしました。');
    });
    $('assets-recurring-form').addEventListener('submit', event => {
        event.preventDefault();
        if (busy || confirming())
            return;
        void (async () => {
            const node = $('assets-recurring-status'), vault = getVault(), submitted = recurringSnapshot(), editor = editingId;
            if (!vault?.unlocked)
                return;
            try {
                const entry = readEntry();
                toggleBusy(true, 'assets-recurring-form');
                status(node, '定期入出金を保存中…');
                await requireVault().upsertRecurring(entry, editBase('recurring'));
                resetForm();
                onSaved('定期入出金を保存しました。');
                render();
            }
            catch (error) {
                const id = editingId ?? recurringDraftId;
                registerAssetRecovery(error, vault, node, () => getVault() === vault && vault.unlocked && editingId === editor && (editingId ?? recurringDraftId) === id && recurringSnapshot() === submitted, resetForm);
                status(node, mutationError(error), true);
            }
            finally {
                toggleBusy(false);
            }
        })();
    });
    resetForm();
    // Refresh the read-only calculation when the calendar day changes, even when
    // the page stays open across midnight. Never refresh or write OneDrive here.
    let lastProjectionDay = localDay(new Date());
    const refreshForNewDay = () => {
        const next = localDay(new Date());
        if (next === lastProjectionDay)
            return;
        lastProjectionDay = next;
        if (!$('assets-page').classList.contains('hidden') && (getVault()?.unlocked || getDisplayCache()))
            renderAccounts();
    };
    document.addEventListener('visibilitychange', () => { if (!document.hidden)
        refreshForNewDay(); });
    window.setInterval(refreshForNewDay, 120000);
    window.setInterval(() => { if (!document.hidden)
        void refreshPayroll(); }, 10 * 60 * 1000);
    return { render, preserveRecoveryDrafts, openFundingMovement, openOneTime: id => {
            if (!displayAssets() || busy || confirming() || onceDialog.open)
                return false;
            const entry = displayAssets()?.oneTime?.find(item => item.id === id);
            if (!entry)
                return false;
            openOnce(entry);
            return onceDialog.open;
        }, openRecurring: async (id) => {
            if (!displayAssets() || busy)
                return false;
            const match = displayAssets()?.recurring.find(entry => entry.id === id);
            if (!match)
                return false;
            return openRecurringEditor(match);
        }, refreshPayroll, payrollSnapshot, reset: () => {
            onceEpoch++;
            cancelConfirmation(confirmationOwner);
            closeHistory();
            historyAccount = null;
            historyList.replaceChildren();
            if (onceDialog.open)
                onceDialog.close();
            unlockOncePage();
            recoveryBases.clear();
            cacheIntents.clear();
            simpleBaselines.clear();
            balanceDrafts.clear();
            resetForm();
            resetOnceForm();
            onceShowAll = false;
            nisaDirty = false;
            birthDirty = false;
            payrollAccountDirty = false;
            mizuhoPlanDirty = false;
            balanceWarningDirty = false;
            for (const id of BALANCE_WARNING_ACCOUNTS)
                $(`balance-warning-${id}`).value = '';
            status($('balance-warning-status'), '');
            $('assets-scope-status').replaceChildren();
            payrollEpoch++;
            payrollBusy = false;
            clearPayroll();
            payrollCredential = undefined;
            observedLocalCredential = undefined;
            lastPayrollAttemptAt = 0;
            $('assets-payroll-secret').value = '';
            $('assets-payroll-count').textContent = '0件';
            $('assets-payroll-last').textContent = '未同期';
            status($('assets-payroll-status'), '');
            for (const account of ASSET_ACCOUNTS) {
                amounts.get(account.id).value = '';
                latestTexts.get(account.id).replaceChildren();
                histories.get(account.id).replaceChildren();
                reconciliationViews.get(account.id).replaceChildren();
                accountDetails.get(account.id).replaceChildren();
                histories.get(account.id).hidden = true;
            }
            for (const id of ['assets-once-list', 'assets-recurring-list', 'assets-nisa-match-count', 'assets-payroll-stale-note', 'assets-payroll-mapping-warning'])
                document.getElementById(id)?.replaceChildren();
            $('assets-once-count').textContent = '0件';
            $('assets-recurring-count').textContent = '0件';
            $('assets-once-toggle').textContent = 'すべて表示';
            $('assets-once-toggle').classList.add('hidden');
            $('assets-nisa-funding').replaceChildren();
            $('assets-nisa-merchant').value = '';
            $('assets-nisa-card').value = CARDS[0].id;
            $('assets-payroll-deposit').value = '';
            $('mizuho-plan-enabled').checked = false;
            $('mizuho-plan-extra').checked = false;
            $('mizuho-plan-lead').value = '';
            status($('assets-nisa-status'), '');
            status($('mizuho-plan-status'), '');
            status($('assets-birth-status'), '');
            status($('assets-balances-status'), '');
            status($('assets-recurring-status'), '');
            status($('assets-once-status'), '');
            render();
            onPayrollChange();
        }, isBusy: () => busy || payrollBusy === 'manual' || payrollBusy === 'disconnect' || confirming(), isDirty: () => onceHasChanges() || recurringHasChanges() || nisaDirty || birthDirty || payrollAccountDirty || mizuhoPlanDirty || balanceWarningDirty || [...amounts.values()].some(input => input.value.trim() !== '') };
}
