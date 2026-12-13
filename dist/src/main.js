import { originalDigest } from './cloud/cloud-crypto.js';
import { recordedMizuhoFundingAmount } from './cloud/mizuho-transfer.js';
import { formatSettingsConflictValue, settingsConflictLabels } from './cloud/assets.js';
import { ruleUsageSummary, ruleFixedCharge, prepareCardFixedRule, editRuleFixedDraft, ruleFixedState } from './fixed-costs/rule-fixed-costs.js';
import { pendingCardSubscriptions } from './subscriptions/detect.js';
import { bindModalDismiss, requestConfirmation, confirmationPending, cancelAllConfirmations } from './ui/modal.js';
import { formatYen, formatDate, formatMonth, formatPoints, formatNumber, categoryChip } from './ui/formatters.js';
import { bindMonthNavigator, localMonth, monthInRange } from './ui/period-navigator.js';
import { CARDS, calculatedTotal, debitTotal, getCard, isZeroUsage, statementPeriod, createManualZeroStatement } from './models/types.js';
import { applyPublicationConfirmation } from './importers/publication-confirmation.js';
import { parseStatementText } from './importers/statement-parser.js';
import { parsePdfFile, assertPdfLimits } from './importers/pdf-reader.js';
import { decodeCardCsv, identifyCardCsv, parseCardCsv } from './importers/card-csv.js';
import { cardPaymentDate, paymentTimingForMonth } from './importers/payment-date.js';
import { prepareStatementRevision, isConfirmationOnlyRevision } from './importers/revision-review.js';
import { planStatementImport, statementSignature, statementMonthsConflict } from './importers/import-policy.js';
import { graphClientWithoutRedirect, initCloudSettings, offerSettingsDraftRecovery, cloudConnectPrompt, activeMicrosoftAccountId, localDisplayAccountContext, cloudConnectionNotice, cloudConnectionPending, MICROSOFT_AUTH_TIMEOUT_MESSAGE, recordCloudConnectionFailure, invalidateMicrosoftTokens, tryStartupMicrosoftReconnect, completeStartupMicrosoftReconnect } from './cloud/cloud-settings.js';
import { syncFinanceCloudGates } from './ui/cloud-gate.js';
import { LiveVault, CloudWriteUncertainError, CloudEditCancelledError, VaultScopeInvalidatedError, VaultIndexMissingError } from './cloud/live-vault.js';
import { GraphError } from './cloud/onedrive-api.js';
import { classifyMicrosoftAuthError } from './cloud/msal-auth.js';
import { analysisYearSelection, monthlyYearSelection, archivedReportYearSelection, homeYearSelection, accountYearSelection, reportYearSelection, statementBucket } from './cloud/layout.js';
import { readBrowserKey, readRememberedPayrollCache, writeRememberedPayrollCache, invalidateRememberedPayrollCache, readRememberedDisplayCache, readRememberedEncryptedFiles, writeRememberedEncryptedFiles, rememberBrowserKey, forgetBrowserKey, writeRememberedDisplayCache, invalidateRememberedDisplayCache, forgetDisplayCache, applyBrowserRetentionChoice, isBrowserRemembered, InvalidRememberedBrowserKeyError, isManuallyLocked, setManualLock, notifyOtherFinanceTabs, beginBrowserRetention, browserLockEpoch, CROSS_TAB_LOCK_KEY } from './cloud/remembered-browser.js';
import { cachedDisplayRecords, displayRevision, payrollCacheMatches } from './cloud/display-cache.js';
import { displayMerchant, listCategories, matchingSortedRule, sortedRules, normalizeMerchant, fixedRuleEligible, fixedRuleKey, fixedRulesOverlap, PALETTE } from './cloud/merchant-rules.js';
import { importErrors, importDisplayErrors, cardSelectionPending, duplicateMonths, redundantImportDrafts } from './importers/batch-policy.js';
import { prioritizedIndices, orderedPreviewRows } from './ui/preview-order.js';
import { calendarBillingPeriod, filteredStatementIndices } from './ui/manage-filter.js';
import { recentMerchants } from './ui/recent-merchants.js';
import { planCategoryBatch, categoryBatchChanged } from './ui/category-draft.js';
import { initAssetsSettings } from './ui/assets-settings.js';
import { traceFinanceOperation, measureFinancePhase, markFinanceStartup, countFinanceCacheState } from './cloud/performance-diagnostics.js';
import { suggestedNisaMonthly } from './cloud/future-projection.js';
import { initFutureProjection } from './ui/future-projection.js'; /* finance-v143 */
import { canonicalStatementFilename } from './ui/statement-filename.js';
import { initMonthlySummary } from './ui/monthly-summary.js'; /* finance-monthly-v140 */
import { initPasswordFields, hidePasswordField, clearPasswordField } from './ui/password-fields.js';
import { saveLastView } from './ui/view-preference.js';
import { initHome } from './ui/home.js';
import { initAnalysis } from './ui/analysis.js';
import { analysisDrilldownMatches, drilldownPeriodLabel } from './ui/analysis-drilldown.js';
import { monthlyReport, prepareMonthlyReports } from './summary/monthly-summary.js';
import { initMonthlyReports } from './ui/monthly-reports.js';
import { initSubscriptions } from './ui/subscriptions.js';
import { initCardSettings } from './ui/card-settings.js';
import { showActivity, simpleActivity, finishActivity, clearActivity, initActivityLog } from './ui/activity-feedback.js';
import { initReleaseHistory } from './ui/release-history.js';
import { statementPoints } from './summary/point-benefits.js';
import { hasInterruptionRisk, shouldRefreshOnFocus } from './ui/safety-policy.js';
const $ = (id) => {
    const node = document.getElementById(id);
    if (!node)
        throw new Error(`Missing element #${id}`);
    return node;
};
const yen = (n) => formatYen(n, 0, '未取得');
const statements = [];
const failedImports = [];
// Errors attached to the active uploader attempt only. Historical failures stay
// in the import queue until explicitly dismissed, not in a newly opened dialog.
const currentUploadFailures = [];
// Keep the original import fingerprint so editing a row does not change duplicate detection.
const importedSignatures = new WeakMap();
const savedIds = new WeakMap();
const conflictStorageYears = new WeakMap();
function rememberStorageConflict(record) { if (record.storageYear !== undefined)
    conflictStorageYears.set(record.statement, record.storageYear); }
// Keep the same remote identity across retries after a partially completed multi-year batch.
const pendingCloudIds = new WeakMap();
// Import is a temporary staging area, independent of all cloud-loaded records.
const importStaged = new WeakSet();
const savedFingerprints = new WeakMap();
// Exact displayed record, independent of the mutable editor draft.
const scopedStatementBases = new WeakMap();
const pendingSources = new WeakMap();
const originalSaved = new WeakSet();
// A replacement or unresolved recovery may require saving even if the fields match.
const dirty = new WeakSet();
const approvedConfirmationRegressions = new WeakSet();
let liveVault = null;
let startupDisplay = null;
let displayEpoch = 0;
let payrollCacheEpoch = 0;
let startupPayroll = null;
function cachedPayroll() {
    if (!startupPayroll)
        return null;
    try {
        startupPayroll.guard();
        const assetsRef = canWriteOnline() ? liveVault?.payrollCacheRef() ?? null : displayCache()?.payrollConfigured ? displayCache()?.assetsRef ?? null : null;
        if (payrollCacheMatches(startupPayroll.snapshot, assetsRef))
            return startupPayroll.snapshot;
        // An unchanged credential proven within the same live vault permits the
        // cached projection to follow an unrelated assets revision immediately.
        const rebind = canWriteOnline() ? liveVault?.displayCacheCandidate()?.payrollRebind : undefined;
        if (rebind && payrollCacheMatches(startupPayroll.snapshot, rebind.from) && assetsRef?.id === rebind.to.id && assetsRef.etag === rebind.to.etag) {
            startupPayroll = { ...startupPayroll, snapshot: { ...startupPayroll.snapshot, assetsRef: rebind.to } };
            return startupPayroll.snapshot;
        }
        return null;
    }
    catch {
        return null;
    }
}
async function restorePayrollDisplay(context, shared, lock) {
    const epoch = payrollCacheEpoch;
    const guard = () => { shared(); if (lock !== lockSequence || epoch !== payrollCacheEpoch || !sameDisplayContext(localDisplayAccountContext(), context))
        throw new CloudEditCancelledError('給与キャッシュの接続先が変更されました。'); };
    try {
        const snapshot = await readRememberedPayrollCache(context, guard);
        guard();
        if (!snapshot)
            return;
        startupPayroll = { snapshot, context, guard };
        if (cachedPayroll()) {
            if (!$('settings-view').classList.contains('hidden'))
                assetsUi?.render();
            else if (['home-view', 'assets-page', 'summary-view', 'analysis-view'].some(id => !$(id).classList.contains('hidden')))
                render();
        }
    }
    catch { /* Payroll cache must not block Finance. */ }
}
async function updatePayrollDisplay(vault, snapshot, operationGuard) {
    const epoch = ++payrollCacheEpoch;
    startupPayroll = null;
    try {
        const context = browserKeyContext(), local = localStorageSafe(), lock = lockSequence;
        if (!context || !local || isManuallyLocked(local) || vault !== liveVault || !vault.unlocked)
            return;
        const shared = browserLockEpoch(local), record = vault.verifiedBrowserKey();
        const guard = () => { shared(); operationGuard(); if (epoch !== payrollCacheEpoch || lock !== lockSequence || vault !== liveVault || !sameDisplayContext(browserKeyContext(), context))
            throw new CloudEditCancelledError('給与キャッシュの操作が変更されました。'); };
        guard();
        if (snapshot) {
            if (!payrollCacheMatches(snapshot, vault.payrollCacheRef()))
                return;
            await writeRememberedPayrollCache(context, record, snapshot, guard);
        }
        else
            await invalidateRememberedPayrollCache(context, record, guard);
    }
    catch { /* The verified online result is independent of browser storage. */ }
}
const sameDisplayContext = (a, b) => a?.clientId === b.clientId && a?.homeAccountId === b.homeAccountId;
const cachedViews = ['home-view', 'summary-view', 'analysis-view', 'assets-page', 'future-view', 'subscriptions-view', 'manage-view', 'rules-view', 'settings-view', 'import-view'];
function displayCache() {
    if (!startupDisplay)
        return null;
    try {
        startupDisplay.guard();
        return startupDisplay.snapshot;
    }
    catch {
        return null;
    }
}
function discardStartupDisplay(reset) {
    if (reset) {
        startupPayroll = null;
        payrollCacheEpoch++;
    }
    const old = startupDisplay;
    if (reset) {
        if (cachedManagerDraft && !old)
            clearCachedManagerDom();
        cachedManagerDraft = null;
    }
    else if (old && canWriteOnline()) {
        try {
            old.guard();
            flushCachedManagerInput();
        }
        catch {
            cachedManagerDraft = null;
        }
    }
    if (!cachedManagerDirty())
        cachedManagerDraft = null;
    if (old && !reset && canWriteOnline() && cachedManagerSelection) {
        try {
            old.guard();
            managerRequestedId = JSON.parse(cachedManagerSelection)[0];
        }
        catch { /* The old selection is not valid after a lock. */ }
    }
    startupDisplay = null;
    displayEpoch++;
    if (old) {
        cachedManagerSelection = null;
        if (reset) {
            clearCachedManagerDom();
            $('rules-list').replaceChildren();
            $('rules-list-count').textContent = '';
        }
        if (reset) {
            resetRuleEditor();
            clearCategoryAndHistoryDialogs();
            homeUi?.reset();
            summaryUi?.reset();
            analysisUi?.reset();
            futureUi?.reset();
            subscriptionsUi?.reset();
            assetsUi?.reset();
            cardSettingsUi?.reset();
            refreshCardOptionLabels();
            activeAnalysisDrilldown = null;
            analysisDrilldownSeed = null;
            drilldownRows.clear();
        }
    }
}
async function restoreStartupDisplay() {
    const local = localStorageSafe(), context = localDisplayAccountContext(), epoch = displayEpoch, lock = lockSequence;
    if (!local || !context) {
        countFinanceCacheState('restore-no-context');
        return;
    }
    if (isManuallyLocked(local)) {
        countFinanceCacheState('restore-locked');
        return;
    }
    try {
        const shared = browserLockEpoch(local);
        const guard = () => { shared(); if (epoch !== displayEpoch || lock !== lockSequence || !sameDisplayContext(localDisplayAccountContext(), context))
            throw new Error('表示キャッシュの接続先が変更されました。'); };
        void restorePayrollDisplay(context, shared, lock);
        const snapshot = await measureFinancePhase('startup.cache', () => readRememberedDisplayCache(context, guard));
        guard();
        if (!snapshot) {
            countFinanceCacheState('restore-miss');
            return;
        }
        if (liveVault?.unlocked && !liveVault.recoveryOnly) {
            countFinanceCacheState('restore-superseded');
            return;
        }
        countFinanceCacheState('restore-hit');
        startupDisplay = { snapshot, context, guard };
        refreshCardOptionLabels();
        render();
        void updateBrowserRememberStatus();
    }
    catch {
        countFinanceCacheState('restore-error'); /* Fall through to online. */
    }
}
const cacheOnly = () => !!displayCache() && (!liveVault?.unlocked || liveVault.recoveryOnly);
const canWriteOnline = () => !!liveVault?.unlocked && !liveVault.recoveryOnly;
let liveVaultRememberContext = null;
let assetsUi = null;
let futureUi = null;
let summaryUi = null;
let homeUi = null;
let analysisUi = null;
let reportsUi = null;
let subscriptionsUi = null;
let cardSettingsUi = null;
let currentModal = null;
let cloudStartupRunning = false;
let initialCloudStartup = true;
let lockSequence = 0;
let cleanupBusy = false;
let vaultDiscoveryCompleted = false;
let modalResolve = null;
let activeIndex = -1;
let batchBusy = false;
let filesBusy = false;
let importAbort = null;
let importUploadFeedback = '';
let revisionBusy = false;
let previewSort = null;
let manageSort = null; /* finance-v145 */
const initialCalendar = calendarBillingPeriod();
let manageYear = initialCalendar.year;
let manageMonth = initialCalendar.month;
let manageProvisionalOnly = false;
let managerRequestedId = null;
let cachedManagerSelection = null;
let managerRowDialog = null;
function closeManagerRowDialog() { managerRowDialog?.close(); }
// A single local editing intent, separate from the authenticated statement store.
// It is promoted into the ordinary editor only after exact remote record comparison.
let cachedManagerDraft = null;
const cachedManagerDirty = () => !!cachedManagerDraft && statementWorkingFingerprint(cachedManagerDraft.statement) !== statementWorkingFingerprint(cachedManagerDraft.base.statement);
function flushCachedManagerInput() {
    const field = document.activeElement;
    if (cachedManagerDraft && field instanceof HTMLInputElement && ($('manage-rows').contains(field) || $('manage-debit-adjustment').contains(field)) && field.value !== field.defaultValue)
        field.dispatchEvent(new Event('change'));
}
function managerWorkingStatement() {
    if (cacheOnly())
        return cachedManagerDraft?.statement;
    if (cachedManagerDirty())
        return undefined; // not an authenticated edit yet
    return active();
}
let manageReturnToSummary = false;
let activeAnalysisDrilldown = null;
let analysisDrilldownSeed = null;
let drilldownRows = new Map();
let analysisSourceProvider = null;
let analysisReturnPageY = 0;
let analysisReturnContentY = 0;
let returnToHome = null;
let homeNavigationPending = false;
let summaryReturnPageY = 0;
let summaryReturnContentY = 0;
let editingRuleId = null;
let rulesBusy = false;
let categoryDraft = null;
let categoryBaseline = [];
let ruleRecoveryBase, categoryRecoveryBase;
// A cached rule is only an editing intent, not an authoritative merge base.
let cachedRuleOriginal = null;
let cachedFixedRuleTarget = null;
let categorySaving = false;
const ordinaryConfirmationOwner = {};
let cloudRefreshing = false;
let renderDuringCloudRefresh = false;
let lastCloudCheckAt = 0;
let openingCompletion = null;
let navigationRequest = 0;
const homeVisible = () => !$('home-view').classList.contains('hidden');
const scopedPage = (view) => view === 'home' || view === 'summary' || view === 'analysis' || view === 'rules' || view === 'settings' || view === 'manage' || view === 'import' || view === 'assets' || view === 'future' || view === 'subscriptions' || view === 'reports';
const scopedViewVisible = () => homeVisible() || ['summary-view', 'analysis-view', 'rules-view', 'settings-view', 'manage-view', 'import-view', 'assets-page', 'future-view', 'subscriptions-view', 'reports-view'].some(id => !$(id).classList.contains('hidden'));
const pageReads = new Map();
/** A view never receives a partial or stale result for a different period.
 * Loaded shards are reused synchronously by the vault; only missing scopes start transport. */
function scopedReportSource(view, source, selection) {
    const vault = liveVault;
    if (!source || !vault || vault.hasCompleteRecords !== false)
        return { source };
    const opening = vault.scopedOpening, scope = selection(vault), key = JSON.stringify(scope), years = vault.displayAvailableYears();
    const prior = pageReads.get(view), visible = () => view === 'recent' ? $('recent-merchants-dialog').open : view === 'rule-evidence' ? !$('rules-view').classList.contains('hidden') && $('rule-fixed-cost').checked : !$(view === 'assets' ? 'assets-page' : view === 'future-history' ? 'future-view' : `${view}-view`).classList.contains('hidden');
    const redraw = () => view === 'recent' ? renderRecentMerchants() : view === 'rule-evidence' ? updateFixedRulePreview() : view === 'reports' ? reportsUi?.refreshSource() : render();
    const current = () => liveVault === vault && vault.unlocked && vault.scopedOpening === opening;
    const matching = prior?.vault === vault && prior.opening === opening && prior.key === key;
    const retry = () => { pageReads.delete(view); if (!visible())
        return; if (prior?.error?.includes('最新データを取得')) {
        void refreshCloud().catch(error => operationResult(error instanceof Error ? error.message : '最新データを取得できませんでした。', 'bad'));
    }
    else
        redraw(); };
    // A refresh-required error cannot be satisfied by a display-only read.
    if (matching && prior.error?.includes('最新データを取得'))
        return { source: null, status: prior.error, years, retry };
    const cached = vault.cachedDisplayYears(scope);
    if (cached) {
        if (matching && prior.error)
            pageReads.delete(view);
        return { source: { ...source, records: cached.records }, years };
    }
    if (matching && prior.error)
        return { source: null, status: prior.error, years, retry };
    if (!visible() || cloudRefreshing || openingCompletion)
        return { source: null, status: '年度明細を取得中…', years };
    if (!matching || !prior.pending) {
        const request = { vault, opening, key, pending: true };
        const shared = scopeReadGuard(), scopeContext = liveVaultRememberContext ?? browserKeyContext();
        pageReads.set(view, request);
        showActivity('年度明細を取得中…', 'working');
        const done = (error) => {
            if (pageReads.get(view) !== request || !current())
                return;
            request.pending = false;
            if (error)
                request.error = error instanceof Error ? error.message : '年度明細を取得できませんでした。';
            finishActivity('年度明細を取得中');
            if (visible())
                redraw();
        };
        void vault.readDisplayYears(scope).then(() => { persistVerifiedDisplayCache(vault); done(); }, async (error) => {
            if (pageReads.get(view) === request && current() && confirmedScopeLoss(error)) {
                finishActivity('年度明細を取得中');
                await revokeFinanceScope(scopeContext, shared);
                operationResult(error instanceof Error ? error.message : '保管庫を確認してください。', 'bad');
                return;
            }
            done(error);
        });
    }
    return { source: null, status: '年度明細を取得中…', years };
}
const openingDay = () => new Date().toLocaleDateString('sv-SE');
function cachedReportSource(selection) {
    const snapshot = displayCache();
    if (!snapshot)
        return { source: null };
    const records = cachedDisplayRecords(snapshot, selection(snapshot));
    if (!records)
        return { source: null, status: 'この期間の明細は未取得です。OneDriveに接続して取得してください。', years: snapshot.index.years, retry: () => { void refreshCloud().catch(error => operationResult(error instanceof Error ? error.message : '最新データを取得できませんでした。', 'bad')); } };
    const payroll = assetsUi?.payrollSnapshot() ?? { ready: false, syncedAt: null, entries: [] };
    const source = { records, rules: snapshot.rules.rules, categories: listCategories(snapshot.rules), assets: snapshot.assets,
        fixedCostMigrations: snapshot.rules.fixedCostMigrations ?? [], payroll: !payroll.ready && snapshot.payrollConfigured ? { ...payroll, years: [] } : payroll, currentDay: openingDay() };
    return { source, years: snapshot.index.years };
}
const cachedHomeSource = () => cachedReportSource(s => homeYearSelection(s.assets, openingDay(), s.rules.rules.some(r => !!r.fixedCost)));
/** Transitional full-only route boundary: never give an editing screen an incomplete baseline. */
async function ensureCompleteOpening() {
    const vault = liveVault;
    if (!vault?.unlocked || vault.hasCompleteRecords)
        return;
    if (openingCompletion)
        return openingCompletion;
    if (pending().length)
        throw new Error('未保存の明細を先に保存または変更取消してください。');
    if (cloudRefreshing)
        throw new Error('最新データの取得完了後に操作してください。');
    const epoch = lockSequence;
    showActivity('年度明細を取得中…', 'working');
    const task = (async () => {
        await vault.completeScopedOpening();
        if (vault !== liveVault || epoch !== lockSequence || !vault.unlocked || !vault.hasCompleteRecords)
            throw new Error('保管庫が変更されました。');
        pageReads.clear();
        replaceCloudRecords(vault.records(), false, true);
        lastCloudCheckAt = Date.now();
        render();
        updateCloudStatus();
        persistVerifiedDisplayCache(vault);
    })();
    openingCompletion = task;
    try {
        await task;
    }
    finally {
        if (openingCompletion === task) {
            openingCompletion = null;
            finishActivity('年度明細を取得中');
        }
    }
}
function afterCompleteOpening(action) {
    const request = ++navigationRequest, epoch = lockSequence, vault = liveVault;
    if (!vault?.unlocked || vault.hasCompleteRecords) {
        action();
        return;
    }
    void ensureCompleteOpening().then(() => {
        if (request === navigationRequest && epoch === lockSequence && liveVault === vault && vault.unlocked)
            action();
    }).catch(error => { if (request === navigationRequest && epoch === lockSequence && liveVault === vault)
        operationResult(error instanceof Error ? error.message : '年度明細を取得できませんでした。', 'bad'); });
}
/** A single source of truth for operations that must not be interrupted. */
function interruptionState() {
    const busy = [];
    const unsaved = [];
    if (confirmationPending())
        busy.push('操作の確認');
    if (homeUi?.isBusy() || summaryUi?.isBusy())
        busy.push('月次確認の保存');
    if (batchBusy)
        busy.push('カード明細の保存');
    if (filesBusy)
        busy.push('ファイルの解析');
    if (revisionBusy)
        busy.push('明細の差し替え確認');
    if (rulesBusy || categorySaving)
        busy.push('ルール・カテゴリーの保存');
    if (assetsUi?.isBusy())
        busy.push('口座・Payroll処理');
    if (cardSettingsUi?.isBusy())
        busy.push('カード設定の保存');
    if (subscriptionsUi?.isBusy())
        busy.push('固定費の保存');
    if (reportsUi?.isBusy())
        busy.push('月次レポートの処理');
    if (cleanupBusy)
        busy.push('暗号化データの整理');
    if (liveVault?.isRotating)
        busy.push('パスフレーズの変更');
    if (liveVault?.hasPendingYearBatch)
        unsaved.push('結果未確認の明細保存');
    if (liveVault?.hasSettingsWriteRecovery)
        unsaved.push('結果未確認の設定保存');
    if (cloudRefreshing || openingCompletion)
        busy.push('OneDriveの更新');
    if (cloudStartupRunning && liveVault?.unlocked)
        busy.push('OneDriveの接続確認');
    if (pending().length || $('paste-input').value.trim())
        unsaved.push('カード明細');
    if (cachedManagerDirty())
        unsaved.push('同期前の明細編集');
    if (managerRowDialog?.dirty())
        unsaved.push('取引明細の編集');
    if (assetsUi?.isDirty())
        unsaved.push('口座設定');
    if (cardSettingsUi?.isDirty())
        unsaved.push('カード設定');
    if (reportsUi?.isDirty())
        unsaved.push('月次レポートのメモ');
    if (subscriptionsUi?.isDirty())
        unsaved.push('固定費の編集');
    if (categoryDraft) {
        try {
            if (categoryBatchChanged(categoryPlan()) || $('rules-category-name').value.trim())
                unsaved.push('カテゴリー編集');
        }
        catch {
            unsaved.push('カテゴリー編集');
        }
    }
    if (ruleFormHasChanges())
        unsaved.push('利用先ルール');
    return { busy, unsaved };
}
function refreshInterruptionState(allowCardDrafts = false) {
    const state = interruptionState();
    // Report drafts are session-local and refreshCloud never resets reportsUi.
    const recoverable = liveVault?.recoverableSettingsDraft;
    // A cache-backed startup can retain unsaved, unapproved imports without
    // advancing any authoritative edit baseline. Ordinary refresh still protects
    // existing online edits until their reconciliation path is ready.
    const openingWithImports = !liveVault?.unlocked && cacheOnly() && pending().every(s => importStaged.has(s) && !savedIds.has(s));
    const keepCardDrafts = openingWithImports || allowCardDrafts && liveVault?.hasSettingsWriteRecovery && !liveVault.hasPendingYearBatch;
    return { ...state, unsaved: state.unsaved.filter(reason => reason !== '月次レポートのメモ' && reason !== '同期前の明細編集' && reason !== '結果未確認の設定保存' && reason !== recoverable && !(keepCardDrafts && reason === 'カード明細') && !(openingWithImports && ['口座設定', 'カード設定', '利用先ルール', '固定費の編集', 'カテゴリー編集'].includes(reason)) && !(liveVault?.hasSettingsWriteRecovery && ['口座設定', 'カード設定', '固定費の編集', 'カテゴリー編集', '利用先ルール'].includes(reason))) };
}
function assertRefreshSafe(state = interruptionState()) {
    if (state.busy.length)
        throw new Error(`${state.busy.join('・')}が完了してから更新してください。`);
    if (state.unsaved.length)
        throw new Error(`未保存の${state.unsaved.join('・')}があります。保存または破棄してから更新してください。`);
}
const securityConfirmationOwner = {};
/** Bind authorization to the same local vault, lock epoch and account. No credentials are displayed or persisted. */
function confirmationContext() {
    const epoch = lockSequence, vault = liveVault, unlocked = vault?.unlocked, account = activeMicrosoftAccountId(), client = clientIdForTab();
    return () => epoch === lockSequence && vault === liveVault && unlocked === vault?.unlocked && account === activeMicrosoftAccountId() && client === clientIdForTab();
}
let draftInputRevision = 0;
function interruptionDraftFingerprint() {
    return JSON.stringify([draftInputRevision, pending(), cachedManagerDraft?.statement, failedImports, categoryDraft, categoryBaseline, ruleFormFingerprint(),
        $('paste-input').value]);
}
async function confirmInterruption(label, always = false) {
    const state = interruptionState();
    if (currentModal !== null || state.busy.length) {
        operationResult(`${state.busy.join('・') || '保管庫の操作'}が進行中です。${label}はできません。`, 'warn');
        return false;
    }
    if (!state.unsaved.length && !always)
        return true;
    const valid = confirmationContext(), baseline = interruptionDraftFingerprint();
    const dirty = state.unsaved.length > 0;
    if (!await requestConfirmation({ owner: securityConfirmationOwner, title: dirty ? `未保存の変更を破棄して${label}しますか？` : `${label}しますか？`, message: dirty ? `未保存の${state.unsaved.join('・')}があります。保存していない内容は失われます。` : '現在の保管庫をロックします。', acceptLabel: dirty ? `破棄して${label}` : label, cancelLabel: dirty ? '編集を続ける' : 'キャンセル', destructive: dirty }))
        return false;
    const next = interruptionState();
    if (!valid() || next.busy.length || currentModal !== null || JSON.stringify(next.unsaved) !== JSON.stringify(state.unsaved) || baseline !== interruptionDraftFingerprint()) {
        operationResult('確認中に状態が変更されました。再度操作してください。', 'warn');
        return false;
    }
    return true;
}
function rules() { return liveVault?.unlocked ? liveVault.merchantRules() : []; }
function categories() { return liveVault?.unlocked ? liveVault.merchantCategories() : []; }
function categoryById(id, definitions = categories()) {
    const item = definitions.find(category => category.id === id);
    if (!item)
        return null;
    return { ...item, hex: PALETTE.find(color => color.id === item.color)?.hex ?? '#718096' };
}
function cardDisplayName(cardId) {
    return (cardId ? (cacheOnly() ? displayCache()?.assets.cardPreferences?.[cardId]?.name : liveVault?.unlocked ? liveVault.cardPreferenceName(cardId) : undefined) : undefined) ?? getCard(cardId)?.name;
}
function refreshCardOptionLabels() {
    for (const id of ['rule-card', 'recent-merchants-card', 'assets-nisa-card']) {
        const select = document.getElementById(id);
        if (!select)
            continue;
        for (const option of select.options)
            if (getCard(option.value))
                option.textContent = cardDisplayName(option.value);
    }
}
/** One snapshot and one match per row, shared by all labels in this draw. */
function merchantPresentation(ordered = sortedRules(rules()), definitions = categories()) {
    return (row, s) => {
        const matched = matchingSortedRule(row.merchant, s.cardId, ordered);
        return { name: row.merchantOverride?.trim() || matched?.displayName || row.merchant,
            category: categoryById(matched?.categoryId, definitions) };
    };
}
const list = $('statement-list');
const previewEmpty = $('preview-empty');
const previewContent = $('preview-content');
const rowBody = $('transaction-rows');
function active() { return statements[activeIndex]; }
function statementWorkingFingerprint(s) {
    // Duplicate detection is intentionally normalized; editing must compare the
    // exact saved fields (including card, source and row order/case).
    return JSON.stringify([s.provider, s.cardId, s.sourceKind, s.sourceName, s.billingMonth, s.paymentDate, s.statedTotal, s.confirmation, s.zeroUsage === true, s.confirmationBasis, s.issuedOn, s.issuerConfirmationDate, s.debitAdjustment,
        s.rows.map(r => [r.id, r.usedOn, r.merchant, r.merchantOverride ?? null, r.amount, r.description ?? '', r.sourceLine ?? null]), s.warnings]);
}
function hasUnsavedChanges(s) {
    return !savedIds.has(s) || dirty.has(s) || savedFingerprints.get(s) !== statementWorkingFingerprint(s);
}
function markDirty(_s) {
    // Editing only changes the in-memory draft. OneDrive writes require Save.
    render();
}
/** Do not replace the editor DOM on input blur: the following click must reach its button. */
function markManagerInlineDirty(s) {
    if ($('manage-view').classList.contains('hidden'))
        return;
    if (cachedManagerDraft?.statement === s) {
        updateCachedManagerEditState(s, cachedManagerDraft.base);
        return;
    }
    if (active() === s)
        updateManagerEditState(s);
}
function dateDisplay(value) { return formatDate(value, '未取得'); }
function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
        return false;
    const d = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(d.valueOf()) && d.toISOString().slice(0, 10) === value;
}
const originalDownloadUrls = new Map();
function revokeOriginalDownloadUrl(url) {
    const timer = originalDownloadUrls.get(url);
    if (timer === undefined)
        return;
    clearTimeout(timer);
    originalDownloadUrls.delete(url);
    URL.revokeObjectURL(url);
}
function revokeOriginalDownloadUrls() {
    for (const url of originalDownloadUrls.keys())
        revokeOriginalDownloadUrl(url);
}
function downloadFile(bytes, mime, filename) {
    const link = document.createElement('a');
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    originalDownloadUrls.set(url, setTimeout(() => revokeOriginalDownloadUrl(url), 60000));
    try {
        link.href = url;
        link.download = filename;
        document.body.append(link);
        link.click();
    }
    finally {
        link.remove();
    }
}
function setBadgeState(className, text) {
    const detailBadge = $('detail-status-pill');
    detailBadge.className = className;
    detailBadge.textContent = text;
}
function balanced(s) { return (s.rows.length > 0 || isZeroUsage(s)) && s.statedTotal !== null && s.statedTotal === calculatedTotal(s); }
function issues(s, duplicates = duplicateMonths(statements)) {
    const errors = importErrors(s, pendingSources.has(s) || originalSaved.has(s));
    if (conflictStorageYears.has(s))
        errors.push('年度間で明細が競合しています');
    const idx = statements.indexOf(s);
    if (idx >= 0 && duplicates.has(idx))
        errors.push('同じカード・請求月が重複しています');
    return errors;
}
/** Expected Rakuten/Vpass card choices are not red errors; saving still requires a valid card. */
function displayIssues(s, cached) {
    const errors = importDisplayErrors(s, cached ? !!cached.originalId : pendingSources.has(s) || originalSaved.has(s));
    if (cached?.storageYear !== undefined || conflictStorageYears.has(s))
        errors.push('年度間で明細が競合しています');
    const idx = statements.indexOf(s);
    if (idx >= 0 && duplicateMonths(statements).has(idx))
        errors.push('同じカード・請求月が重複しています');
    return errors;
}
/** A duplicate or revision remains a real, inspectable import draft. */
function importCollision(s) {
    if (!importStaged.has(s) || !s.cardId || !s.billingMonth)
        return null;
    const decision = planStatementImport(statements.filter(other => other !== s), s, existing => importedSignatures.get(existing) ?? statementSignature(existing));
    if (decision.kind === 'add')
        return null;
    return savedIds.has(s) ? 'blocked' : decision.kind;
}
/** The bulk action uses the same duplicate policy, but only for disposable drafts. */
function removableDuplicateDrafts() {
    return redundantImportDrafts(statements, s => importStaged.has(s), s => {
        if (importErrors(s, pendingSources.has(s) || originalSaved.has(s)).length)
            return false;
        if (importStaged.has(s))
            return !savedIds.has(s) && !pendingCloudIds.has(s) &&
                importedSignatures.get(s) === statementSignature(s) && !s.rows.some(row => row.merchantOverride);
        return savedIds.has(s) && !hasUnsavedChanges(s);
    });
}
function needsReview(s) { return issues(s).length > 0; }
function pending() { return statements.filter(hasUnsavedChanges); }
function importQueue() { return statements.filter(s => importStaged.has(s)); }
function importActive() {
    const statement = active();
    return statement && importStaged.has(statement) ? statement : undefined;
}
function toast(text) { simpleActivity(text); }
function operationResult(message, kind = 'good') {
    showActivity(message, kind);
}
function sessionStorageSafe() {
    try {
        return window.sessionStorage;
    }
    catch {
        return null;
    }
}
/** One-time cleanup of the obsolete raw AES key. Never read or restore it. */
function purgeLegacyTabKey() {
    const store = sessionStorageSafe();
    if (store)
        try {
            store.removeItem('finance-vault-tab-key-v1');
        }
        catch { /* Private browsing may disable sessionStorage. No key is ever consumed. */ }
}
function clientIdForTab() { return $('cloud-client-id').value.trim(); }
function localStorageSafe() { try {
    return window.localStorage;
}
catch {
    return null;
} }
function browserKeyContext() {
    const homeAccountId = activeMicrosoftAccountId();
    if (!homeAccountId)
        return null;
    const current = { clientId: clientIdForTab(), homeAccountId };
    // Never bind a key to a newly selected account while the vault client still
    // belongs to its prior MSAL login.
    if (liveVault && liveVaultRememberContext &&
        (liveVaultRememberContext.clientId !== current.clientId || liveVaultRememberContext.homeAccountId !== current.homeAccountId))
        return null;
    return current;
}
/** Current tab remains unlocked when notifying other tabs of a completed rotation. */
function broadcastVaultLock() {
    const storage = localStorageSafe();
    if (!storage)
        throw new Error('他のタブへロックを通知できません。ブラウザのサイトデータ設定を確認してください。');
    setManualLock(storage);
    notifyOtherFinanceTabs(storage);
}
/** Force-close sensitive views on a lock from this tab or another one. */
function clearUnlockedFinanceViews() {
    lockSequence++;
    revokeOriginalDownloadUrls();
    closeManagerRowDialog();
    cachedManagerDraft = null;
    payrollCacheEpoch++;
    startupPayroll = null;
    discardStartupDisplay(false);
    navigationRequest++;
    openingCompletion = null;
    pageReads.clear();
    invalidateMicrosoftTokens();
    $('manage-clear-changes').hidden = true;
    $('manage-clear-changes').disabled = true;
    importAbort?.abort();
    clearActivity();
    showBatchDetails([], '');
    cancelAllConfirmations();
    const revisionDialog = document.getElementById('import-revision-dialog');
    if (revisionDialog?.open)
        revisionDialog.close();
    for (const id of ['import-revision-details', 'import-revision-stats', 'import-revision-summary', 'import-revision-debit'])
        $(id).replaceChildren();
    $('import-revision-override-accept').checked = false;
    activeAnalysisDrilldown = null;
    analysisDrilldownSeed = null;
    drilldownRows.clear();
    liveVault?.lock();
    if (currentModal !== null)
        modalClose(false);
    closeImportAddDialog();
    closeManualZeroDialog();
    $('paste-input').value = '';
    for (const id of ['cloud-current-secret', 'cloud-next-secret', 'cloud-next-confirm'])
        clearPasswordField(id);
    resetRuleEditor();
    clearCategoryAndHistoryDialogs();
    currentUploadFailures.splice(0);
    importUploadFeedback = '';
    $('rules-list').replaceChildren();
    $('rules-list-count').textContent = '';
    $('rules-search').value = '';
    summaryUi?.reset();
    futureUi?.reset();
    homeUi?.reset();
    analysisUi?.reset();
    reportsUi?.reset();
    subscriptionsUi?.reset();
    statements.splice(0);
    failedImports.splice(0);
    activeIndex = -1;
    manageProvisionalOnly = false;
    managerRequestedId = null;
    $('cloud-lock-check-result').textContent = '';
    // Hidden views and the import render deferral must not retain financial DOM.
    for (const id of ['statement-list', 'transaction-rows', 'notice-list', 'manage-list', 'manage-rows', 'manage-drilldown-title', 'manage-drilldown-description', 'manage-validation'])
        $(id).replaceChildren();
    for (const id of ['card-display', 'detail-month', 'detail-date', 'detail-count', 'amount-stated', 'amount-calculated', 'amount-diff', 'manage-month'])
        $(id).textContent = '—';
    $('manage-payment').value = '';
    $('manage-debit-amount').value = '';
    $('manage-debit-note').value = '';
    for (const id of ['manage-debit-original', 'manage-debit-difference', 'manage-confirmation-basis'])
        $(id).textContent = '';
    $('import-payment-date').value = '';
    $('manage-points').querySelector('strong').textContent = '—';
    $('manage-card').replaceChildren();
    fillRuleCategoryOptions();
    refreshCardOptionLabels();
    for (const choice of ['import-rakuten-choice', 'import-smbc-choice']) {
        const field = $(choice);
        field.classList.add('hidden');
        field.querySelectorAll('input').forEach(x => x.checked = false);
    }
    buildStatementList();
    renderSummary();
    renderRows();
    updateBatchStatus();
    renderManager();
    render();
    renderRules();
    assetsUi?.reset();
    cardSettingsUi?.reset();
    updateCloudStatus();
    void updateBrowserRememberStatus();
}
/** Capture the old account and retention fence before a remote read. */
function scopeReadGuard() {
    try {
        const local = localStorageSafe();
        if (local)
            return browserLockEpoch(local);
    }
    catch { /* An inaccessible browser store is optional. */ }
    return () => { throw new Error('ブラウザの保存状態を確認できません。'); };
}
function confirmedScopeLoss(error) {
    return error instanceof VaultScopeInvalidatedError || error instanceof GraphError && error.status === 403 || cloudConnectionNotice().kind === 'mismatch';
}
/** Reuse the same account/lock fence for Finance reads initiated by any UI. */
function beginFinanceScopeCheck(vault) {
    const epoch = lockSequence, shared = scopeReadGuard(), context = liveVaultRememberContext ?? browserKeyContext();
    return async (error) => {
        if (vault !== liveVault || epoch !== lockSequence || !confirmedScopeLoss(error))
            return;
        recordCloudConnectionFailure(error);
        await revokeFinanceScope(context, shared);
        operationResult('Financeの保管庫が変更されました。最新の接続状態を確認してください。', 'bad');
    };
}
async function revokeFinanceScope(context, shared) {
    clearUnlockedFinanceViews();
    vaultDiscoveryCompleted = false;
    const epoch = lockSequence;
    if (context)
        await forgetDisplayCache(context, () => { shared(); if (epoch !== lockSequence)
            throw new CloudEditCancelledError('保管庫が変更されました。'); }).catch(() => { });
    updateCloudStatus();
}
let retentionSequence = 0;
function retentionOperation(requireStorage) {
    const storage = localStorageSafe(), valid = confirmationContext(), sequence = ++retentionSequence;
    const generation = liveVault?.unlocked ? liveVault.verifiedBrowserKey() : null;
    let shared = null;
    try {
        if (storage)
            shared = beginBrowserRetention(storage);
    }
    catch (error) {
        if (requireStorage)
            throw error;
    }
    if (requireStorage && !shared)
        throw new Error('ブラウザの鍵記憶設定にアクセスできません。');
    const check = () => {
        if (sequence !== retentionSequence || !valid())
            throw new Error('保管庫または鍵記憶の操作が変更されました。');
        if (generation) {
            const current = liveVault.verifiedBrowserKey();
            if (current.key !== generation.key || current.salt !== generation.salt || current.dataSetId !== generation.dataSetId)
                throw new Error('保管庫世代が変更されました。');
        }
        shared?.check();
    };
    return { check, resume: () => { check(); shared?.resume(); } };
}
async function updateBrowserRememberStatus() {
    const status = $('cloud-remember-status');
    const register = $('cloud-remember-register');
    const forget = $('cloud-remember-forget');
    const context = browserKeyContext() ?? (cacheOnly() ? startupDisplay?.context ?? null : null), valid = confirmationContext(), sequence = retentionSequence;
    // Show only the action that is meaningful right now, never two disabled controls.
    register.classList.add('hidden');
    register.disabled = true;
    forget.classList.add('hidden');
    forget.disabled = true;
    if (!context) {
        status.textContent = 'Microsoftアカウントに接続すると状態を確認できます。';
        return;
    }
    try {
        const remembered = await isBrowserRemembered(context);
        if (!valid() || sequence !== retentionSequence)
            return;
        const local = localStorageSafe();
        const locked = !local || isManuallyLocked(local);
        if (remembered) {
            status.textContent = locked
                ? '記憶済み・手動ロック中。次回も自動解除するには、解除時に「このブラウザを記憶する」を選んでください。'
                : '記憶済み。次回からパスフレーズを入力せずに開けます。';
            forget.classList.remove('hidden');
            forget.disabled = false;
        }
        else if (liveVault?.unlocked && !liveVault.isRotating) {
            status.textContent = '毎回入力';
            register.classList.remove('hidden');
            register.disabled = false;
        }
        else {
            status.textContent = '毎回入力（解除時に変更可能）';
        }
    }
    catch (error) {
        if (!valid() || sequence !== retentionSequence)
            return;
        status.textContent = error instanceof InvalidRememberedBrowserKeyError
            ? '記憶情報が壊れています。「記憶を解除」してから登録し直してください。'
            : '記憶状態を確認できません。通常のパスフレーズ解除は利用できます。';
        // Allow explicitly clearing a broken key; never silently destroy one.
        forget.classList.remove('hidden');
        forget.disabled = false;
    }
}
function div(className, content) {
    const node = document.createElement('div');
    node.className = className;
    if (content !== undefined)
        node.textContent = content;
    return node;
}
function confirmationOnlyImport(s) {
    const matches = statements.filter(other => other !== s && other.cardId === s.cardId && other.billingMonth === s.billingMonth);
    return matches.length === 1 && isConfirmationOnlyRevision(matches[0], s);
}
/** Shared statement card for the import screen and the management screen. */
function createStatementEntry(index, withDelete, cached) {
    const statement = cached?.record.statement ?? statements[index];
    const selected = cached?.selected ?? index === activeIndex;
    const collision = withDelete ? importCollision(statement) : null;
    const state = collision === 'duplicate' ? 'duplicate' : collision ? 'conflict' : displayIssues(statement, cached?.record).length ? 'review' : cardSelectionPending(statement) ? 'selection' : statement.confirmation !== 'confirmed' ? 'provisional' : 'verified';
    const entry = div(`statement-entry${withDelete ? ' has-delete' : ''}`);
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `statement-card ${state}${selected ? ' selected' : ''}`;
    item.setAttribute('aria-pressed', String(selected));
    const left = div('statement-main');
    const name = cardDisplayName(statement.cardId) ?? `${providerLabel(statement.provider)}（カード確認）`;
    const title = document.createElement('b');
    title.textContent = name;
    const subtitle = document.createElement('small');
    subtitle.textContent = `${statement.billingMonth?.replace('-', '/') ?? '請求月不明'} · ${statement.sourceKind === 'pdf' ? canonicalStatementFilename(statement) : statement.sourceName}`;
    if (!withDelete) {
        subtitle.title = subtitle.textContent;
        subtitle.textContent = `${statement.billingMonth?.replace('-', '/') ?? '請求月不明'} · ${isZeroUsage(statement) ? '引落なし' : statement.paymentDate ? `引落 ${dateDisplay(statement.paymentDate)}` : '引落日未設定'}`;
    }
    const storageYear = cached?.record.storageYear ?? conflictStorageYears.get(statement);
    if (storageYear !== undefined)
        subtitle.textContent += ` · 保存年度 ${storageYear}`;
    const right = div('statement-end');
    const amount = document.createElement('strong');
    amount.textContent = yen(statement.statedTotal);
    const flag = document.createElement('span');
    flag.className = `statement-flag ${state}`;
    flag.textContent = collision === 'duplicate' ? '同一明細・重複' : collision === 'revision' ? (confirmationOnlyImport(statement) ? '確定更新待ち' : '差し替え確認') : collision === 'blocked' ? '競合・要確認' : statement.sourceKind === 'csv' && !statement.paymentDate ? '引落日未設定' : state === 'review' ? '要確認' : state === 'selection' ? 'カード選択待ち' : statement.confirmation === 'unknown' ? '確定状態不明' : state === 'provisional' ? '暫定明細' : isZeroUsage(statement) ? statement.sourceKind === 'manual' ? '請求なし（手動）' : '利用なし確認済み' : '照合OK';
    // Save state is shown in the batch action / management status, not on every list row.
    right.append(amount, flag);
    left.append(title, subtitle);
    item.append(left, right);
    item.addEventListener('click', () => { if (cached) {
        if (cacheOnly())
            cached.select();
        return;
    } if (!withDelete) {
        if (managerScoped() && batchBusy)
            return;
        navigationRequest++;
    } activeIndex = index; render(); });
    entry.append(item);
    if (withDelete) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'statement-remove';
        remove.title = '取込待ちの一覧から除外';
        remove.setAttribute('aria-label', `${name} ${statement.billingMonth ?? ''}の取込下書きを除外`);
        const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }))
            icon.setAttribute(key, value);
        for (const d of ['M3 6h18', 'M8 6V4h8v2', 'M6 6l1 14h10l1-14', 'M10 10v7', 'M14 10v7']) {
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', d);
            icon.append(path);
        }
        remove.append(icon);
        remove.disabled = batchBusy || filesBusy || revisionBusy || !!liveVault?.hasPendingYearBatch;
        remove.addEventListener('click', () => {
            if (withDelete)
                discardImportDraft(index);
            else
                void deleteStatement(index);
        });
        entry.append(remove);
    }
    return entry;
}
/** The same uploader DOM is used inline on first visit and inside the modal later. */
function updateImportUploadFeedback() {
    const node = $('import-upload-feedback');
    $('file-input').disabled = filesBusy;
    $('parse-paste').disabled = filesBusy;
    $('dropzone').setAttribute('aria-disabled', String(filesBusy));
    const parsing = filesBusy && importAbort !== null;
    $('import-file-progress').classList.toggle('hidden', !parsing);
    $('import-file-hint').classList.toggle('hidden', parsing);
    const inDialog = $('import-add-dialog').open;
    const messages = [...(inDialog ? currentUploadFailures : []), ...(importUploadFeedback ? [importUploadFeedback] : [])];
    node.textContent = messages.join('\n');
    node.classList.toggle('hidden', messages.length === 0);
    $('import-clear-errors').classList.toggle('hidden', failedImports.length === 0);
}
let pasteAttempt = 0;
function openImportAddDialog() {
    if (filesBusy || revisionBusy || batchBusy)
        return;
    if (!$('import-view').classList.contains('import-compact'))
        return;
    const dialog = $('import-add-dialog');
    if (dialog.open || document.querySelector('dialog[open]'))
        return;
    // Opening an uploader is a new attempt. Previous parsing failures remain
    // visible in the pending list, but are not errors with this new operation.
    currentUploadFailures.splice(0);
    importUploadFeedback = '';
    updateImportUploadFeedback();
    $('import-dialog-content').append($('import-upload-panel'));
    pasteAttempt++;
    dialog.showModal();
    updateImportUploadFeedback();
    $('dropzone').focus();
}
function closeImportAddDialog() {
    const dialog = $('import-add-dialog');
    if (dialog.open)
        dialog.close();
    // Return the single uploader synchronously; do not leave a queued close
    // event able to empty a dialog that the user has already reopened.
    releaseImportAddDialog();
}
function releaseImportAddDialog() {
    pasteAttempt++;
    $('import-inline-entry').append($('import-upload-panel'));
    $('paste-input').value = '';
    $('file-input').value = '';
    $('paste-pane').open = false;
    importUploadFeedback = '';
    currentUploadFailures.splice(0);
    updateImportUploadFeedback();
}
function buildStatementList() {
    // Compact mode belongs to the current draft queue, never to session history.
    // Failed-only imports keep the inline uploader available for immediate retry.
    const hasDrafts = importQueue().length > 0;
    const compact = hasDrafts;
    if (hasDrafts && !importActive())
        activeIndex = statements.findIndex(s => importStaged.has(s));
    if (!hasDrafts && !failedImports.length) {
        currentUploadFailures.splice(0);
        importUploadFeedback = '';
    }
    $('import-view').classList.toggle('has-import-drafts', hasDrafts);
    $('import-view').classList.toggle('has-import-rejections', failedImports.length > 0);
    $('import-view').classList.toggle('import-compact', compact);
    $('import-inline-entry').classList.toggle('hidden', compact);
    $('import-add-open').classList.toggle('hidden', !compact);
    $('import-compact-empty').classList.toggle('hidden', !compact || hasDrafts);
    $('import-compact-empty').textContent = failedImports.length
        ? '確認が必要な項目が残っています。取込待ち一覧から確認できます。'
        : '取込待ちの明細はありません。';
    updateImportUploadFeedback();
    list.closest('.statement-index-panel')?.classList.toggle('is-empty', !importQueue().length && !failedImports.length);
    $('list-count').textContent = `${importQueue().length + failedImports.length}件`;
    list.replaceChildren();
    if (!importQueue().length && !failedImports.length) {
        list.append(div('empty-list', '取込待ちの明細はありません。'));
        return;
    }
    for (const [index, message] of failedImports.entries()) {
        const entry = div('statement-entry failed-entry');
        const card = div('statement-card review', (message.startsWith('重複：') || message.startsWith('競合：')) ? message : `解析失敗 · ${message}`);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'statement-remove';
        remove.textContent = '×';
        remove.title = '確認項目を一覧から除外';
        remove.setAttribute('aria-label', '確認項目を除外');
        remove.disabled = batchBusy || filesBusy || !!liveVault?.hasPendingYearBatch;
        remove.addEventListener('click', () => {
            if (batchBusy || filesBusy || liveVault?.hasPendingYearBatch || failedImports[index] !== message)
                return;
            failedImports.splice(index, 1);
            const currentIndex = currentUploadFailures.indexOf(message);
            if (currentIndex >= 0)
                currentUploadFailures.splice(currentIndex, 1);
            if (!failedImports.length && !currentUploadFailures.length)
                importUploadFeedback = '';
            render();
        });
        entry.append(card, remove);
        list.append(entry);
    }
    for (const index of prioritizedIndices(statements, s => needsReview(s) ? 0 : s.confirmation === 'provisional' ? 1 : 2)) {
        if (importStaged.has(statements[index]))
            list.append(createStatementEntry(index, true));
    }
}
/** Discard a pending import, never delete its already-stored cloud version. */
function discardImportDraft(index, announce = true) {
    const draft = statements[index];
    if (!draft || !importStaged.has(draft) || liveVault?.hasPendingYearBatch || revisionBusy || batchBusy || filesBusy)
        return;
    const storedId = savedIds.get(draft);
    const canonical = storedId ? managerScoped() ? scopedStatementBases.get(draft) : liveVault?.records().find(record => record.id === storedId) : undefined;
    importStaged.delete(draft);
    if (canonical) {
        const restored = structuredClone(canonical.statement);
        savedIds.set(restored, canonical.id);
        if (managerScoped())
            scopedStatementBases.set(restored, structuredClone(canonical));
        if (canonical.originalId)
            originalSaved.add(restored);
        savedFingerprints.set(restored, statementWorkingFingerprint(restored));
        importedSignatures.set(restored, statementSignature(restored));
        statements.splice(index, 1, restored);
    }
    else {
        statements.splice(index, 1);
        if (activeIndex === index)
            activeIndex = -1;
        else if (activeIndex > index)
            activeIndex--;
    }
    if (!importQueue().length && !failedImports.length) {
        currentUploadFailures.splice(0);
        importUploadFeedback = '';
    }
    if (announce) {
        render();
        toast('取込待ちの下書きを破棄しました。OneDriveの保存済み明細は変更していません。');
    }
}
async function deleteStatement(index) {
    if (batchBusy || filesBusy || revisionBusy || confirmationPending())
        return;
    const statement = statements[index];
    if (!statement)
        return;
    const name = cardDisplayName(statement.cardId) ?? providerLabel(statement.provider);
    const storedId = savedIds.get(statement);
    if (conflictStorageYears.has(statement)) {
        operationResult('年度間で競合した明細は通常削除できません。保持する明細を確認してください。', 'warn');
        return;
    }
    const message = `${name}（${statement.billingMonth ?? '請求月不明'}）の明細を削除しますか？` +
        (storedId ? '\nOneDriveの解析済み明細を削除します。' +
            (statement.sourceKind === 'pdf' ? '\n暗号化PDF原本はOneDriveに保持されます。' : '') +
            '\n解析済み明細の削除を元に戻すことはできません。' : '\n未保存の解析結果を破棄します。');
    // Stored records always require confirmation, even when validation currently fails.
    // Only unreviewable, never-saved import drafts may be discarded in one click.
    const mustConfirm = !!storedId || !needsReview(statement);
    const vault = liveVault, epoch = lockSequence, baseline = JSON.stringify(statement);
    if (storedId && !vault?.unlocked)
        return;
    if (mustConfirm && !await requestConfirmation({ owner: ordinaryConfirmationOwner, title: storedId ? '明細を削除しますか？' : '下書きを破棄しますか？',
        message, acceptLabel: storedId ? '削除する' : '破棄する', destructive: true }))
        return;
    if (epoch !== lockSequence || liveVault !== vault || batchBusy || filesBusy || revisionBusy)
        return;
    if (!statements.includes(statement) || JSON.stringify(statement) !== baseline || savedIds.get(statement) !== storedId || storedId && !vault?.unlocked) {
        toast('明細が更新されました。最新情報から確認してください。');
        return;
    }
    return traceFinanceOperation('statement-delete', async () => {
        const scopedDelete = !!storedId && vault?.hasCompleteRecords === false;
        batchBusy = true;
        operationResult(storedId ? `${name}の明細を削除中…` : `${name}の下書きを破棄しています…`, 'working');
        render();
        try {
            if (storedId) {
                if (!vault?.unlocked)
                    throw new Error('OneDrive保管庫を解除してください。');
                if (vault.hasCompleteRecords === false) {
                    const expected = scopedStatementBases.get(statement);
                    if (!expected)
                        throw new Error('明細の保存基準を取得できません。');
                    await vault.editDisplayedStatement(storedId, expected, null, openingDay());
                }
                else
                    await vault.delete(storedId);
            }
            if (epoch !== lockSequence || liveVault !== vault)
                return;
            const mutationWarning = storedId ? vault?.takeMutationWarning() : null;
            if (scopedDelete) {
                pageReads.clear();
                const index = statements.indexOf(statement);
                if (index >= 0) {
                    statements.splice(index, 1);
                    if (activeIndex === index)
                        activeIndex = -1;
                    else if (activeIndex > index)
                        activeIndex--;
                }
                if (vault?.hasCompleteRecords)
                    replaceCloudRecords(vault.records(), false, true);
            }
            else {
                const current = statements.indexOf(statement);
                if (current < 0)
                    return;
                statements.splice(current, 1);
                if (!statements.length)
                    activeIndex = -1;
                else if (activeIndex === current)
                    activeIndex = Math.min(current, statements.length - 1);
                else if (current < activeIndex)
                    activeIndex--;
                if (!$('manage-view').classList.contains('hidden'))
                    selectVisibleManagerStatement();
                if (storedId && !pending().length)
                    replaceCloudRecords(liveVault.records(), false);
            }
            updateCloudStatus();
            const result = storedId ? `${name}の明細を削除しました。` : `${name}の未保存下書きを破棄しました。`;
            operationResult(mutationWarning ?? result, mutationWarning ? 'warn' : 'good');
        }
        catch (error) {
            const unknown = error instanceof CloudWriteUncertainError;
            const result = `${unknown ? '削除結果を確認できません' : '削除できませんでした'}：${error instanceof Error ? error.message : '不明なエラー'}`;
            operationResult(result, unknown ? 'warn' : 'bad');
        }
        finally {
            batchBusy = false;
            render();
        }
    });
}
function providerLabel(provider) {
    return ({ jcb: 'JCB', rakuten: '楽天カード', view: 'ビューカード', smbc: '三井住友カード系', goldpoint: 'GOLD POINT CARD+', unknown: '不明な発行会社' })[provider];
}
function renderCardOptions(s) {
    const cardSelect = $('manage-card');
    cardSelect.replaceChildren();
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = 'カードを選択してください';
    cardSelect.append(blank);
    const candidates = CARDS.filter(card => s.provider === 'unknown' || card.provider === s.provider);
    for (const card of candidates) {
        const option = document.createElement('option');
        option.value = card.id;
        option.textContent = cardDisplayName(card.id) ?? card.name;
        cardSelect.append(option);
    }
    cardSelect.value = s.cardId ?? '';
}
function notice(message, state) {
    const el = div(`notice ${state}`);
    el.textContent = message;
    return el;
}
function renderSummary() {
    const s = importActive();
    if (!s) {
        $('import-payment-date').value = '';
        previewEmpty.classList.remove('hidden');
        previewContent.classList.add('hidden');
        setBadgeState('pill neutral', '待機中');
        return;
    }
    previewEmpty.classList.add('hidden');
    previewContent.classList.remove('hidden');
    $('card-display').textContent = cardDisplayName(s.cardId) ?? 'カード未確定';
    $('card-display').classList.toggle('hidden', s.sourceKind !== 'manual' && (s.provider === 'rakuten' || s.provider === 'smbc' && s.sourceKind !== 'csv'));
    const rakutenChoice = $('import-rakuten-choice');
    rakutenChoice.classList.toggle('hidden', s.provider !== 'rakuten' || s.sourceKind === 'manual');
    const smbcChoice = $('import-smbc-choice');
    smbcChoice.classList.toggle('hidden', s.provider !== 'smbc' || s.sourceKind === 'csv' || s.sourceKind === 'manual');
    for (const choice of [rakutenChoice, smbcChoice]) {
        for (const radio of choice.querySelectorAll('input[type=radio]')) {
            radio.checked = radio.value === s.cardId;
            radio.disabled = batchBusy || filesBusy || revisionBusy || !!liveVault?.hasPendingYearBatch || savedIds.has(s);
        }
    }
    $('detail-month').previousElementSibling.textContent = s.sourceKind === 'manual' ? '支払月' : '請求月';
    $('detail-month').textContent = s.billingMonth ? `${s.billingMonth.slice(0, 4)}年${Number(s.billingMonth.slice(5))}月` : '未取得';
    $('detail-date').textContent = isZeroUsage(s) ? '引落なし' : s.sourceKind === 'csv' && !s.paymentDate ? '未設定' : dateDisplay(s.paymentDate);
    const payment = $('import-payment-date');
    const editable = s.sourceKind === 'csv' && !isZeroUsage(s) && !savedIds.has(s);
    payment.hidden = !editable;
    $('detail-date').hidden = editable;
    payment.value = editable ? s.paymentDate ?? '' : '';
    payment.disabled = batchBusy || filesBusy || revisionBusy || !!liveVault?.hasPendingYearBatch;
    $('detail-count').textContent = `${s.rows.length}件`;
    $('amount-stated').textContent = yen(s.statedTotal);
    $('amount-calculated').textContent = yen(calculatedTotal(s));
    const diff = s.statedTotal === null ? null : s.statedTotal - calculatedTotal(s);
    $('amount-diff').textContent = yen(diff);
    $('amount-diff').classList.toggle('negative', diff !== null && diff !== 0);
    const collision = importCollision(s);
    const validationIssues = displayIssues(s).filter(error => !collision || error !== '同じカード・請求月が重複しています');
    if (collision === 'duplicate')
        setBadgeState('pill neutral', '重複・保存対象外');
    else if (collision === 'revision')
        setBadgeState('pill warn', confirmationOnlyImport(s) ? '確定更新待ち' : '差し替え確認待ち');
    else if (collision === 'blocked')
        setBadgeState('pill warn', '競合・要確認');
    else if (s.sourceKind === 'csv' && !s.paymentDate)
        setBadgeState('pill warn', '引落日未設定');
    else if (validationIssues.length)
        setBadgeState('pill bad', '要確認');
    else if (cardSelectionPending(s))
        setBadgeState('pill info', 'カード選択待ち');
    else if (s.confirmation === 'provisional')
        setBadgeState('pill info', '暫定明細・照合OK');
    else if (isZeroUsage(s))
        setBadgeState('pill good', s.sourceKind === 'manual' ? '請求なし（手動）' : '利用なし確認済み');
    else if (s.confirmation === 'unknown')
        setBadgeState('pill warn', '確定状態不明');
    else
        setBadgeState('pill good', '照合OK');
    const notices = $('notice-list');
    notices.replaceChildren();
    if (!balanced(s) && s.rows.length && s.statedTotal !== null)
        notices.append(notice(`差額が${yen(diff)}あります。金額や未抽出の行を確認してください。`, 'bad'));
    if (s.confirmation === 'provisional')
        notices.append(notice('請求確定前の明細です。確定後に請求額が変わる場合があります。', 'info'));
    for (const error of validationIssues) {
        if (s.sourceKind === 'csv' && !s.paymentDate && error === '支払日が不明または不正です')
            continue;
        notices.append(notice(error, 'bad'));
    }
    if (collision === 'duplicate')
        notices.append(notice('同一内容の明細があります。保存されません。カードを選び直すか、一覧から除外できます。', 'info'));
    if (canWriteOnline() && !cloudStartupRunning && canConfirmUnclassifiedPdfDraft(s)) {
        const confirm = document.createElement('button');
        confirm.type = 'button';
        confirm.className = 'secondary-action';
        confirm.textContent = '原本を確認して確定明細として扱う';
        confirm.disabled = batchBusy || filesBusy || revisionBusy || !!liveVault?.hasPendingYearBatch || confirmationPending();
        confirm.addEventListener('click', () => { void confirmUnclassifiedPdfDraft(s); });
        notices.append(confirm);
    }
    if (collision === 'blocked')
        notices.append(notice('同じカード・請求月に競合があります。カード選択または不要な下書きを確認してください。確定済み明細は未確定の明細で置き換えません。', 'warn'));
    if (collision === 'revision') {
        const resolve = document.createElement('button');
        resolve.type = 'button';
        resolve.className = 'secondary-action';
        resolve.textContent = confirmationOnlyImport(s) ? '確定に更新' : '登録済み明細との差分を確認';
        resolve.disabled = batchBusy || filesBusy || revisionBusy || !!liveVault?.hasPendingYearBatch || !canWriteOnline() || cloudStartupRunning;
        resolve.addEventListener('click', () => { void resolveSelectedImport(s); });
        notices.append(resolve);
    }
    const fixedWarnings = s.warnings.filter(w => !/請求金額と明細合計に差額|対象カードを選択|カードの種類を特定/.test(w));
    for (const w of fixedWarnings)
        notices.append(notice(w, validationIssues.length ? 'bad' : 'warn'));
}
function makeInput(value, className, update, ariaLabel) {
    const input = document.createElement('input');
    // Use the OS date picker for dates, and the phone's number keypad for money.
    // Amounts stay text to preserve signed refunds and comma-separated values.
    input.type = ariaLabel === '利用日' ? 'date' : 'text';
    input.value = input.type === 'date' ? value.replace(/\//g, '-') : value;
    if (ariaLabel === '金額')
        input.inputMode = 'numeric';
    input.className = className;
    input.setAttribute('aria-label', ariaLabel);
    input.addEventListener('change', () => update(input.value, input));
    return input;
}
/** Bind permanent cloud actions once; rendering must never add event handlers. */
function initCloudActionControls() {
    const connectionDialog = $('cloud-connect-dialog');
    const dismissConnection = () => { if (connectionDialog.dataset.mode === 'setup')
        return; cloudConnectDismissed = true; connectionDialog.close(); };
    $('cloud-connect-later').addEventListener('click', dismissConnection);
    $('cloud-connect-close').addEventListener('click', dismissConnection);
    bindModalDismiss(connectionDialog, dismissConnection);
    $('cloud-connect-form').addEventListener('submit', event => {
        event.preventDefault();
        const mode = connectionDialog.dataset.mode;
        if (mode === 'setup')
            return; // Shared Client ID persistence and login are handled in cloud-settings.
        const reauthenticate = connectionDialog.dataset.reauthenticate === 'true';
        cloudConnectDismissed = true;
        connectionDialog.close();
        if (reauthenticate)
            $('cloud-reauth').click();
        else
            $('cloud-login').click();
    });
    $('import-inspect-batch').addEventListener('click', () => $('cloud-inspect-batch').click());
    $('cloud-inspect-batch').addEventListener('click', () => {
        void (async () => {
            const vault = liveVault, epoch = lockSequence;
            if (!vault?.unlocked || !vault.hasPendingYearBatch || batchBusy || filesBusy || revisionBusy || cloudRefreshing)
                return;
            batchBusy = true;
            updateCloudStatus();
            render();
            try {
                const results = await vault.inspectPendingYearBatch();
                if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
                    return;
                operationResult(showPendingBatchResults(results), 'warn');
            }
            catch (error) {
                if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
                    return;
                showBatchDetails(vault.pendingYearBatchEntries().map(item => item.statement), '保存結果未確認');
                operationResult(error instanceof Error ? error.message : '保存結果を確認できませんでした。', 'warn');
            }
            finally {
                batchBusy = false;
                updateCloudStatus();
                render();
            }
        })();
    });
    $('import-resume-batch').addEventListener('click', () => $('cloud-resume-batch').click());
    $('cloud-resume-batch').addEventListener('click', () => {
        void (async () => {
            if (!liveVault?.unlocked || !liveVault.hasPendingYearBatch || batchBusy || filesBusy || revisionBusy || cloudRefreshing)
                return;
            const vault = liveVault, epoch = lockSequence;
            const current = () => epoch === lockSequence && liveVault === vault && vault.unlocked;
            const list = vault.pendingYearBatchEntries();
            const fingerprint = (s) => JSON.stringify(s);
            batchBusy = true;
            updateCloudStatus();
            render();
            showActivity('残りの明細を保存中…', 'working');
            try {
                const completed = await vault.resumePendingYearBatch(async (results) => {
                    const conflicts = results.filter(item => item.status === 'conflict');
                    const summary = showPendingBatchResults(results);
                    const labels = conflicts.map(item => `${cardDisplayName(item.statement.cardId) ?? providerLabel(item.statement.provider)} ${item.statement.billingMonth ?? '請求月不明'}`);
                    return await requestConfirmation({ owner: ordinaryConfirmationOwner, title: '競合した明細を除外して再開しますか？',
                        message: `${summary}\n\n${labels.join('\n')}\n\n競合した明細のこの端末での変更を破棄し、OneDriveの保存済みデータ（削除済みの場合は削除）を優先します。残りの明細は保存・整理を続行します。`,
                        acceptLabel: '競合を除外して再開', cancelLabel: '取込待ちを保持', destructive: true }) && current();
                });
                if (!current())
                    return;
                const records = vault.records();
                const completedIds = new Set(completed), batchIds = new Set(list.map(item => item.id));
                const excluded = list.length - completed.length;
                // Settle only the recovery plan: discard explicitly excluded conflicts,
                // preserve unrelated drafts and later edits of successfully saved records.
                const drafts = statements.filter(s => {
                    if (!hasUnsavedChanges(s))
                        return false;
                    const id = savedIds.get(s) ?? pendingCloudIds.get(s);
                    if (!id || !batchIds.has(id))
                        return true;
                    if (!completedIds.has(id))
                        return false; // Explicitly accepted OneDrive version.
                    if (list.some(item => item.id === id && fingerprint(item.statement) === fingerprint(s)))
                        return false;
                    // A later edit of a successfully recovered draft remains local and dirty.
                    const stored = records.find(record => record.id === id);
                    if (stored) {
                        savedIds.set(s, id);
                        savedFingerprints.set(s, statementWorkingFingerprint(stored.statement));
                        if (stored.originalId)
                            originalSaved.add(s);
                        dirty.add(s);
                    }
                    return true;
                });
                const draftIds = new Set(drafts.map(s => savedIds.get(s) ?? pendingCloudIds.get(s)).filter(Boolean));
                statements.splice(0, statements.length, ...drafts);
                for (const record of records) {
                    if (draftIds.has(record.id))
                        continue;
                    const s = record.statement;
                    rememberStorageConflict(record);
                    savedIds.set(s, record.id);
                    savedFingerprints.set(s, statementWorkingFingerprint(s));
                    importedSignatures.set(s, statementSignature(s));
                    if (record.originalId)
                        originalSaved.add(s);
                    statements.push(s);
                }
                activeIndex = statements.length ? 0 : -1;
                if (!$('assets-page').classList.contains('hidden') || !$('settings-view').classList.contains('hidden'))
                    assetsUi?.render();
                if (!$('settings-view').classList.contains('hidden'))
                    cardSettingsUi?.render();
                showBatchDetails([], '');
                const warning = vault.takeMutationWarning();
                operationResult(`${completedIds.size}件の保存を確認しました。${excluded ? ` 競合${excluded}件はOneDrive側を採用しました。` : ''}${warning ? ` ${warning}` : ''}`, warning || excluded ? 'warn' : 'good');
            }
            catch (error) {
                if (!current())
                    return;
                if (!(error instanceof CloudEditCancelledError))
                    showBatchDetails(list.map(item => item.statement), '保存結果未確認');
                operationResult(error instanceof Error ? error.message : '保存を再開できませんでした。', 'warn');
            }
            finally {
                batchBusy = false;
                finishActivity('残りの明細を保存中');
                updateCloudStatus();
                render();
            }
        })();
    });
}
function renderStatementSortControl(id, label, direction) {
    const button = $(id);
    button.querySelector('.sort-arrow').textContent = direction === 'asc' ? '↑' : direction === 'desc' ? '↓' : '↕';
    button.classList.toggle('active', direction !== null);
    button.setAttribute('aria-label', `${label}を${direction === 'asc' ? '降順' : '昇順'}に並べ替え`);
    button.title = direction === 'asc' ? '昇順（クリックで降順）' : direction === 'desc' ? '降順（クリックで昇順）' : 'クリックで昇順';
    button.closest('th').setAttribute('aria-sort', direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : 'none');
}
function renderSortControls() {
    for (const [key, id, label] of [['usedOn', 'sort-date', '利用日'], ['amount', 'sort-amount', '当月請求額']])
        renderStatementSortControl(id, label, previewSort?.key === key ? previewSort.direction : null);
}
function renderRows() {
    const s = importActive();
    rowBody.replaceChildren();
    renderSortControls();
    if (!s)
        return;
    if (!s.rows.length) {
        const tr = document.createElement('tr'), td = document.createElement('td');
        td.colSpan = 4;
        td.textContent = isZeroUsage(s) ? (s.sourceKind === 'manual' ? '請求0円・取引なし（手動登録）' : '請求0円・取引なし（PDF確認済み）') : '取引がありません。明細の管理から修正するか、読み直してください。';
        tr.append(td);
        rowBody.append(tr);
        return;
    }
    const present = merchantPresentation();
    for (const row of orderedPreviewRows(s.rows, previewSort)) {
        const meta = present(row, s);
        const tr = document.createElement('tr');
        for (const value of [dateDisplay(row.usedOn), meta.name, formatNumber(row.amount), row.description || '—']) {
            const td = document.createElement('td');
            td.textContent = value;
            td.title = value;
            tr.append(td);
        }
        // Keep the category badge beside the merchant instead of adding a second line.
        // Each import-preview row must have one consistent height, regardless of category.
        const merchantCell = tr.children[1];
        merchantCell.title = row.merchant !== meta.name ? `元の利用先：${row.merchant}` : row.merchant;
        const merchantContent = div('preview-merchant-content');
        const merchantName = div('preview-merchant-name');
        merchantName.textContent = meta.name;
        merchantContent.append(merchantName);
        if (meta.category) {
            merchantCell.classList.add('preview-merchant-cell');
            merchantContent.append(categoryChip(meta.category));
        }
        merchantCell.replaceChildren(merchantContent);
        tr.children[2].classList.add('amount-cell');
        tr.children[3].classList.add('note');
        rowBody.append(tr);
    }
}
/** One selection policy for the button and the actual save, including saved-record collisions. */
function importBatchPlan() {
    const duplicates = duplicateMonths(statements);
    const eligible = [], blocked = [];
    for (const draft of importQueue().filter(hasUnsavedChanges))
        (issues(draft, duplicates).length ? blocked : eligible).push(draft);
    return { eligible, blocked };
}
function updateBatchStatus() {
    const { eligible, blocked } = importBatchPlan();
    const selectionOnly = blocked.filter(s => cardSelectionPending(s) && displayIssues(s).length === 0);
    const errors = blocked.filter(s => displayIssues(s).length > 0);
    const errorCount = blocked.length + failedImports.length;
    const button = $('batch-import');
    const missingPaymentCards = cardsMissingCsvPayment();
    const paymentAction = $('import-payment-settings');
    paymentAction.classList.toggle('hidden', missingPaymentCards.length === 0);
    const recovery = !!liveVault?.hasPendingYearBatch;
    for (const id of ['import-inspect-batch', 'import-resume-batch']) {
        const action = $(id);
        action.classList.toggle('hidden', !recovery);
        action.disabled = batchBusy || filesBusy || revisionBusy || cloudRefreshing;
    }
    button.disabled = !eligible.length || batchBusy || filesBusy || revisionBusy || recovery || cloudRefreshing || !canWriteOnline() || cloudStartupRunning;
    $('clear-all').classList.toggle('hidden', importQueue().length + failedImports.length === 0);
    const duplicateAction = $('import-discard-duplicates');
    const redundant = removableDuplicateDrafts().length;
    duplicateAction.classList.toggle('hidden', redundant === 0);
    duplicateAction.disabled = batchBusy || filesBusy || revisionBusy || recovery || confirmationPending();
    duplicateAction.textContent = `重複${redundant}件を除外`;
    button.textContent = batchBusy ? '保存中…' : eligible.length ? `${eligible.length}件を保存` : '保存';
    const confirmationUpdates = blocked.filter(s => importCollision(s) === 'revision' && confirmationOnlyImport(s)).length;
    const collisions = blocked.filter(s => importCollision(s) !== null).length - confirmationUpdates;
    const otherErrors = errors.filter(s => !importCollision(s) && !(s.sourceKind === 'csv' && !s.paymentDate && issues(s).every(e => e === '支払日が不明または不正です'))).length + failedImports.length;
    const status = otherErrors
        ? `${otherErrors}件に不備があります`
        : missingPaymentCards.length ? `${missingPaymentCards.length}枚のカードの引落日が未設定`
            : collisions || confirmationUpdates ? [collisions ? `${collisions}件の重複・競合${redundant ? `（${redundant}件を一括除外可能）` : ''}` : '', confirmationUpdates ? `${confirmationUpdates}件の確定更新待ち` : ''].filter(Boolean).join('／')
                : selectionOnly.length ? `${selectionOnly.length}件のカード選択待ち`
                    : errorCount ? `${errorCount}件に不備があります`
                        : eligible.length ? `${eligible.length}件の明細` : '保存対象はありません';
    $('batch-status').textContent = eligible.length && errorCount ? `${eligible.length}件を保存可能／${errorCount}件は取込待ち` : status;
    $('batch-description').textContent = eligible.length && errorCount ? status : '';
}
/** One adapter supplies the state and actions; every gated page uses the same UI. */
let shownSettingsUnconfirmed = false;
function syncCloudGate() {
    if (startupDisplay && !displayCache())
        discardStartupDisplay(true);
    const cached = cacheOnly();
    const notice = cloudConnectionNotice();
    $('cloud-live-lock').classList.toggle('hidden', !liveVault?.unlocked && !cached);
    const unconfirmed = !!liveVault?.unlocked && !!liveVault.hasUnconfirmedSettings;
    for (const node of document.querySelectorAll('.settings-unconfirmed-notice'))
        node.hidden = !unconfirmed;
    if (shownSettingsUnconfirmed !== unconfirmed) {
        shownSettingsUnconfirmed = unconfirmed;
        if (!$('reports-view').classList.contains('hidden'))
            reportsUi?.refreshSource();
    }
    const opening = cloudStartupRunning || currentModal !== null;
    const checking = opening || notice.kind === 'checking' || (!liveVault?.unlocked && cloudConnectionPending());
    const pending = !liveVault?.unlocked && checking && !cached;
    const progress = $('cloud-live-status').textContent === '自動復号中' ? '保管庫を復号中…' : 'OneDriveに接続中…';
    $('settings-view').classList.toggle('cloud-connection-pending', pending);
    $('cloud-pending-status').textContent = pending ? progress : '';
    const refresh = $('cloud-live-refresh');
    refresh.disabled = opening;
    refresh.classList.toggle('hidden', !liveVault?.unlocked && !cached && notice.kind !== 'connected' && !liveVault?.exists);
    refresh.textContent = opening ? '保管庫を確認中…' : liveVault?.exists && !liveVault.unlocked && vaultDiscoveryCompleted ? '保管庫を解除' : liveVault?.hasSettingsWriteRecovery ? '保存結果を確認' : '最新データ取得';
    $('cloud-new-vault').disabled = opening;
    syncFinanceCloudGates({
        blocked: !liveVault?.unlocked || !!liveVault?.recoveryOnly,
        readablePages: cached ? cachedViews : undefined,
        recovery: !!liveVault?.recoveryOnly,
        locked: !!liveVault?.exists && !liveVault.recoveryOnly && vaultDiscoveryCompleted && notice.kind === 'connected',
        checking, progress,
        notice,
        onSetup: cloudConnectPrompt() === 'setup' ? () => showCloudConnectDialog('setup', true) : undefined,
        onRetry: () => { $('cloud-login').click(); },
        onReauthenticate: () => { $('cloud-reauth').click(); },
        onUnlock: () => { void askVault('unlock'); },
        onSettings: () => showView('settings'),
    });
}
function render() {
    if (cloudRefreshing)
        renderDuringCloudRefresh = true;
    // While parsing a batch, preserve draft state but defer expensive full
    // rebuilds until it finishes. Revision confirmation remains interactive.
    if (filesBusy && !revisionBusy) {
        updateImportUploadFeedback();
        return;
    }
    // Imports are expensive DOM work. Navigation back to Import calls render()
    // explicitly, so hidden screens never need to rebuild their draft tables.
    if (!$('import-view').classList.contains('hidden')) {
        applyCsvPaymentSettings();
        refreshCardOptionLabels();
        buildStatementList();
        renderSummary();
        renderRows();
        updateBatchStatus();
    }
    if (!$('manage-view').classList.contains('hidden'))
        renderManager();
    if (!$('rules-view').classList.contains('hidden'))
        renderRules();
    if (cacheOnly() && !$('settings-view').classList.contains('hidden')) {
        assetsUi?.render();
        cardSettingsUi?.render();
    }
    if (!$('summary-view').classList.contains('hidden'))
        summaryUi?.render();
    if (!$('home-view').classList.contains('hidden'))
        homeUi?.render();
    if (!$('assets-page').classList.contains('hidden')) {
        if (cacheOnly() || liveVault?.hasCompleteRecords === false)
            assetsUi?.render();
        homeUi?.renderFundingHistory();
    }
    if (!$('analysis-view').classList.contains('hidden'))
        analysisUi?.render();
    if (!$('subscriptions-view').classList.contains('hidden'))
        subscriptionsUi?.render();
    // The report page owns its fetched snapshot; avoid refreshing on unrelated edits.
    if (!$('future-view').classList.contains('hidden'))
        futureUi?.render();
    syncCloudGate();
}
function attachSource(statement, source) {
    if (source)
        pendingSources.set(statement, source);
}
function replaceCloudRecords(records, redraw = true, preserveSelection = false) {
    // Never discard an unsaved local draft while reloading remote data.
    if (pending().length && statements.length)
        throw new Error('未保存の編集があるため再読み込みできません。');
    const selected = preserveSelection && active() ? savedIds.get(active()) : undefined;
    const selectedYear = selected && active() ? conflictStorageYears.get(active()) : undefined;
    statements.splice(0);
    activeIndex = -1;
    for (const record of records) {
        const statement = record.statement;
        rememberStorageConflict(record);
        if (liveVault?.hasCompleteRecords === false)
            scopedStatementBases.set(statement, structuredClone(record));
        savedIds.set(statement, record.id);
        if (record.originalId)
            originalSaved.add(statement);
        savedFingerprints.set(statement, statementWorkingFingerprint(statement));
        importedSignatures.set(statement, statementSignature(statement));
        statements.push(statement);
    }
    if (statements.length) {
        const index = selected ? statements.findIndex(s => savedIds.get(s) === selected && conflictStorageYears.get(s) === selectedYear) : -1;
        activeIndex = index >= 0 ? index : 0;
    }
    if (redraw)
        render();
}
function appendCloudRecordsKeepingDrafts(records, redraw = true) {
    const selectedImport = importActive(), selectedRecord = active();
    const selectedId = selectedRecord ? savedIds.get(selectedRecord) : undefined;
    const selectedYear = selectedRecord ? conflictStorageYears.get(selectedRecord) : undefined;
    const drafts = statements.filter(hasUnsavedChanges);
    statements.splice(0);
    for (const record of records) {
        const statement = record.statement;
        rememberStorageConflict(record);
        savedIds.set(statement, record.id);
        if (record.originalId)
            originalSaved.add(statement);
        savedFingerprints.set(statement, statementWorkingFingerprint(statement));
        importedSignatures.set(statement, statementSignature(statement));
        statements.push(statement);
    }
    for (const draft of drafts) {
        // A committed item is now canonical; only preserve unsaved new/edited drafts.
        if (!statements.some(record => savedIds.get(record) === savedIds.get(draft) && savedIds.has(draft)))
            statements.unshift(draft);
    }
    const selectedIndex = selectedImport ? statements.indexOf(selectedImport) : selectedId ? statements.findIndex(s => savedIds.get(s) === selectedId && conflictStorageYears.get(s) === selectedYear) : -1;
    activeIndex = selectedIndex >= 0 ? selectedIndex : statements.length ? 0 : -1;
    if (redraw)
        render();
}
/** Reuse one local write per exact verified source. Ordinary reads remain
 * asynchronous; confirmed saves may await just the IndexedDB transaction. */
const displayWrites = new WeakMap();
function persistVerifiedDisplayCache(vault, rawFallback) {
    try {
        const context = browserKeyContext(), storage = localStorageSafe();
        if (!context || !storage || isManuallyLocked(storage) || vault !== liveVault || !vault.unlocked) {
            countFinanceCacheState('write-no-key');
            return Promise.resolve(false);
        }
        const candidate = vault.displayCacheCandidate();
        if (!candidate) {
            countFinanceCacheState('write-no-candidate');
            return Promise.resolve(false);
        }
        const existing = displayWrites.get(candidate);
        if (existing)
            return existing;
        const epoch = lockSequence, shared = browserLockEpoch(storage), record = vault.verifiedBrowserKey();
        const guard = () => {
            shared();
            candidate.guard();
            if (epoch !== lockSequence || vault !== liveVault || !sameDisplayContext(browserKeyContext(), context))
                throw new CloudEditCancelledError('表示キャッシュの接続先が変更されました。');
        };
        const task = (async () => {
            try {
                let snapshot;
                const saved = await writeRememberedDisplayCache(context, record, () => snapshot = candidate.snapshot(), guard, candidate.payrollRebind, vault.displayRevision() ?? undefined);
                countFinanceCacheState(saved ? (snapshot ? 'write-committed' : 'write-reused') : 'write-rejected');
                if (saved) {
                    // Adopt a proven same-credential revision in memory without another
                    // IndexedDB read/decrypt. The persisted pair was committed atomically.
                    if (candidate.payrollRebind)
                        cachedPayroll();
                    // Original ciphertext reuse is optional and must not delay a save.
                    try {
                        const rawSource = snapshot ?? (rawFallback && displayRevision(rawFallback) === vault.displayRevision() ? rawFallback : undefined);
                        if (rawSource) {
                            const files = vault.captureVerifiedEncryptedReads(rawSource);
                            if (snapshot || files.some(f => f.slot === 'index'))
                                void writeRememberedEncryptedFiles(context, record, files, guard).catch(() => { });
                        }
                    }
                    catch { /* Optional raw cache. */ }
                }
                return saved;
            }
            catch {
                countFinanceCacheState('write-error');
                return false;
            }
        })();
        displayWrites.set(candidate, task);
        void task.then(saved => { if (!saved && displayWrites.get(candidate) === task)
            displayWrites.delete(candidate); });
        return task;
    }
    catch {
        countFinanceCacheState('write-error');
        return Promise.resolve(false);
    }
}
/** A confirmed mutation supersedes the old persisted display, even if the
 * next optional cache write fails. Reuse the vault's verified shards and refs;
 * never fetch every year just to regenerate a display cache. */
const cacheMutationRequests = new WeakMap();
async function afterConfirmedDisplayMutation(vault) {
    const context = browserKeyContext(), storage = localStorageSafe();
    if (!context || !storage || isManuallyLocked(storage) || vault !== liveVault || !vault.unlocked)
        return;
    const epoch = lockSequence, shared = browserLockEpoch(storage), record = vault.verifiedBrowserKey(), request = {};
    cacheMutationRequests.set(vault, request);
    const guard = () => {
        shared();
        const current = browserKeyContext();
        if (epoch !== lockSequence || vault !== liveVault || !vault.unlocked || cacheMutationRequests.get(vault) !== request || !sameDisplayContext(current, context))
            throw new CloudEditCancelledError('表示キャッシュの接続先が変更されました。');
        const key = vault.verifiedBrowserKey();
        if (key.key !== record.key || key.salt !== record.salt || key.dataSetId !== record.dataSetId)
            throw new CloudEditCancelledError('保管庫の鍵が変更されました。');
    };
    // A confirmed source replaces the old view atomically, without an empty
    // cache window. Only the local write is awaited by an ordinary save.
    try {
        guard();
        if (vault.displayCacheCandidate() && await persistVerifiedDisplayCache(vault))
            return;
        guard();
        countFinanceCacheState('write-fallback');
        if (!await invalidateRememberedDisplayCache(context, record, guard))
            return;
    }
    catch {
        // Quota/transaction failures can leave an older entry; try removing it
        // rather than claiming that a cache was updated successfully.
        try {
            guard();
            await forgetDisplayCache(context, guard, true);
        }
        catch { /* Browser storage unavailable. */ }
        return;
    }
    setTimeout(() => {
        void (async () => {
            try {
                guard();
                if (vault.recoveryOnly || vault.hasUnconfirmedSettings || vault.hasPendingYearBatch)
                    return;
                await vault.readDisplayYears(homeYearSelection(vault.assetSettings(), openingDay(), vault.merchantRules().some(rule => !!rule.fixedCost)));
                guard();
                persistVerifiedDisplayCache(vault);
            }
            catch { /* The superseded cache remains hidden until a verified read succeeds. */ }
        })();
    }, 0);
}
/** Finance is usable as soon as its own vault is open; income is a background read. */
async function completeVaultOpening(vault, payrollHint, payrollIndex, upgradeRaw = false) {
    const epoch = lockSequence;
    if (liveVault !== vault || !vault.unlocked)
        return false;
    if (!vault.hasCompleteRecords && !scopedViewVisible())
        await vault.completeScopedOpening();
    if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
        return false;
    const cached = displayCache();
    const keepHome = !!cached && !vault.recoveryOnly && !vault.hasUnconfirmedSettings && !$('home-view').classList.contains('hidden') &&
        !!cachedHomeSource().source && displayRevision(cached) === vault.displayRevision() &&
        $('home-content').querySelector('.home-metrics') !== null;
    if (!vault.recoveryOnly)
        discardStartupDisplay(false);
    if (vault.hasCompleteRecords)
        appendCloudRecordsKeepingDrafts(vault.records(), false);
    lastCloudCheckAt = Date.now();
    if (!$('assets-page').classList.contains('hidden') || !$('settings-view').classList.contains('hidden'))
        assetsUi?.render();
    if (!$('settings-view').classList.contains('hidden'))
        cardSettingsUi?.render();
    if (keepHome) {
        homeUi?.syncWriteAvailability();
        markFinanceStartup('homeOnline');
        syncCloudGate();
    }
    else
        render();
    reportsUi?.refreshArchive();
    updateCloudStatus();
    persistVerifiedDisplayCache(vault, upgradeRaw ? cached ?? undefined : undefined);
    if (!vault.recoveryOnly && !vault.hasUnconfirmedSettings && epoch === lockSequence && liveVault === vault && vault.unlocked)
        markFinanceStartup('oneDriveVerified');
    if (!vault.recoveryOnly) {
        void assetsUi?.refreshPayroll(payrollHint, payrollIndex).catch(() => {
            if (epoch === lockSequence && liveVault === vault && vault.unlocked)
                operationResult('給与データを取得できませんでした。設定から再接続してください。', 'warn');
        });
    }
    return epoch === lockSequence && liveVault === vault && vault.unlocked;
}
function updateCloudStatus(message, onAction) {
    if (!liveVault?.unlocked && !cacheOnly())
        subscriptionsUi?.reset();
    if (!liveVault?.unlocked && reportsUi) {
        reportsUi.reset();
        if (!$('reports-view').classList.contains('hidden'))
            reportsUi.render();
    }
    const label = $('cloud-live-status');
    const bar = $('cloud-live-bar');
    const state = !liveVault ? '未確認' : liveVault.recoveryOnly ? '保存ロックの確認が必要' : liveVault.unlocked ? '解除済み' : !vaultDiscoveryCompleted ? '確認中' : liveVault.exists ? 'ロック中' : '保管庫なし';
    // New vault creation is an explicit action, never a side effect of refresh.
    $('cloud-new-vault').classList.toggle('hidden', !liveVault || !vaultDiscoveryCompleted || liveVault.exists || liveVault.unlocked);
    const connectionIssue = message
        ? /Microsoftアカウントが未接続/.test(message) ? '未接続'
            : /再認証/.test(message) ? 'Microsoftアカウントの再認証が必要'
                : /アクセス権限/.test(message) ? 'OneDriveへのアクセス権限がありません'
                    : /接続してください|失敗|エラー|一時的に/.test(message) ? '一時的に接続できない'
                        : null
        : null;
    const cloudIssue = cloudConnectionNotice();
    label.textContent = !liveVault?.unlocked && ['network', 'reauth', 'restore', 'mismatch', 'unknown'].includes(cloudIssue.kind)
        ? state : connectionIssue ?? state;
    if (connectionIssue === 'OneDriveへのアクセス権限がありません')
        label.textContent = connectionIssue;
    $('cloud-live-lock').classList.toggle('hidden', !liveVault?.unlocked && !cacheOnly());
    // Keep the global bar quiet when connected. Only missing access or an error needs attention.
    const failure = message && /失敗|エラー|不備|接続してください|未保存|更新確認/.test(message);
    bar.textContent = '';
    if (failure && message)
        showActivity(message, 'bad', onAction);
    for (const id of ['cloud-inspect-batch', 'cloud-resume-batch']) {
        const action = $(id);
        action.classList.toggle('hidden', !liveVault?.hasPendingYearBatch);
        action.disabled = batchBusy || filesBusy || revisionBusy || cloudRefreshing;
    }
    syncCloudGate();
}
/** The values are shown only in a local browser confirmation, never transmitted. */
const collisionLabel = { ...settingsConflictLabels,
    balance: '残高', observedAt: '残高確認日時', amount: '金額', usedOn: '利用日', merchant: '利用先', description: '補足',
    merchantOverride: '表示名', statedTotal: '請求総額', paymentDate: '引落日', billingMonth: '請求月',
    name: '名称', displayName: '表示名', pattern: '一致文字列', patterns: '一致候補', mode: '一致方法',
    categoryId: 'カテゴリー', color: '色', enabled: '有効・無効', status: '状態', priority: '優先順位',
    date: '日付', delete: '削除と編集', cardDebitAccounts: 'カード引落口座',
    nisaCardRule: 'NISAのカード積立', payrollDepositAccount: '給与の入金先', payrollAutoPassphrase: '給与の自動取得設定',
    birthMonth: '生年月', mizuhoTransferPlan: 'みずほ送金予測',
};
function collisionValue(value, field = '') {
    return formatSettingsConflictValue(field, value, id => liveVault?.merchantCategories().find(c => c.id === id)?.name, id => cardDisplayName(id) ?? undefined);
}
async function confirmCloudConflicts(title, rows) {
    if (!liveVault?.unlocked || rows.length > 50)
        return false;
    const valid = confirmationContext();
    const details = rows.map(item => `・${item.label} / ${collisionLabel[item.field] ?? item.field}\n  この端末：${item.local}\n  OneDrive：${item.remote}`).join('\n');
    return await requestConfirmation({ owner: securityConfirmationOwner, title: `${title}（${rows.length}件）`, message: details + '\n\nこの端末の変更を採用すると、表示された競合項目が上書きされます。', acceptLabel: 'この端末の変更を保存', cancelLabel: '保存しない', destructive: true }) && valid();
}
async function confirmSettingsRecovery(review) {
    const valid = confirmationContext();
    if (!liveVault?.unlocked)
        return 'cancel';
    const rows = review.domain === 'assets' ? (review.assets ?? []).map(item => ({ label: item.label, field: collisionLabel[item.field] ? item.field : '設定内容', local: item.localValue, remote: item.remoteValue })) :
        (review.rules ?? []).map(item => ({ label: item.label ?? '利用先・カテゴリー設定', field: item.field, local: item.localLabel ?? (item.field === 'cardId' && typeof item.local === 'string' ? cardDisplayName(item.local) ?? 'カード' : collisionValue(item.local, item.field)), remote: item.remoteLabel ?? (item.field === 'cardId' && typeof item.remote === 'string' ? cardDisplayName(item.remote) ?? 'カード' : collisionValue(item.remote, item.field)) }));
    const details = rows.map(item => `・${item.label} / ${collisionLabel[item.field] ?? item.field}\n  この端末：${item.local}\n  OneDrive：${item.remote}`).join('\n');
    const canRetry = review.canRetry && rows.length <= 50;
    const message = (details && rows.length <= 50 ? details + '\n\n' : '') + (canRetry
        ? '入力内容を採用すると、今回の変更対象だけを最新データに反映します。最新データを採用すると、今回の入力による保存を取りやめます。'
        : '保存結果を安全に確定できないため、入力内容の再送はできません。最新データを採用して今回の入力による保存を取りやめるか、入力を保持して後から再確認してください。');
    let remote = false;
    const accepted = await requestConfirmation({ owner: securityConfirmationOwner, title: review.conflict ? '設定に同時編集があります' : '設定の保存結果を確認', message,
        acceptLabel: canRetry ? '入力内容を保存' : '最新データを採用', cancelLabel: '後で確認', destructive: canRetry,
        ...(canRetry ? { alternative: { label: '最新データを採用', select: () => { remote = true; } } } : {}) });
    if (!valid())
        return 'cancel';
    return remote || accepted && !canRetry ? 'remote' : accepted ? 'local' : 'cancel';
}
let cloudConnectDismissed = false;
function showCloudConnectDialog(mode, explicit = false) {
    if (!mode || mode !== 'setup' && cloudConnectDismissed && !explicit)
        return;
    const dialog = $('cloud-connect-dialog');
    if (dialog.open || document.querySelector('dialog[open]'))
        return;
    const setup = mode === 'setup';
    $('cloud-connect-title').textContent = mode === 'reconnect' ? 'OneDriveに再接続' : 'OneDriveに接続';
    $('cloud-connect-copy').textContent = 'Microsoftアカウントで接続してください。';
    $('cloud-connect-continue').textContent = mode === 'reconnect' ? '再接続' : 'Microsoftアカウントで接続';
    const input = $('cloud-connect-client-id');
    input.disabled = !setup;
    input.value = setup ? clientIdForTab() : '';
    $('cloud-connect-id-group').classList.toggle('hidden', !setup);
    $('cloud-connect-close').classList.toggle('hidden', setup);
    $('cloud-connect-later').classList.toggle('hidden', setup);
    $('cloud-connect-error').hidden = true;
    $('cloud-connect-error').textContent = '';
    dialog.dataset.mode = mode;
    dialog.dataset.reauthenticate = String(explicit);
    dialog.showModal();
    if (setup)
        input.focus();
    else
        $('cloud-connect-continue').focus();
}
async function startCloud() {
    return traceFinanceOperation('startup', async () => {
        if (cloudStartupRunning || liveVault?.unlocked)
            return;
        if (cloudConnectPrompt() === 'setup') {
            initialCloudStartup = false;
            updateCloudStatus();
            showCloudConnectDialog('setup');
            return;
        }
        cloudStartupRunning = true;
        lastCloudCheckAt = Date.now();
        const allowStartupReconnect = initialCloudStartup;
        initialCloudStartup = false;
        $('cloud-live-status').textContent = '接続中';
        syncCloudGate();
        const startedWithLockSequence = lockSequence;
        const startupClient = clientIdForTab(), startupContext = localDisplayAccountContext(), startupScopeGuard = scopeReadGuard();
        const cacheRead = allowStartupReconnect ? restoreStartupDisplay() : Promise.resolve();
        vaultDiscoveryCompleted = false;
        // Read authenticated local ciphertext in parallel with Microsoft/Graph.
        // Only the authenticated matching account may consume the result, under
        // the original shared-lock fence.
        const prepareRemembered = async (context, guard) => {
            const remembered = await readBrowserKey(context);
            guard();
            const originals = remembered ? await measureFinancePhase('startup.encrypted-cache', () => readRememberedEncryptedFiles(context, remembered, guard)) : [];
            guard();
            return { remembered, originals };
        };
        const startupLocal = localStorageSafe();
        const prepared = startupContext && startupLocal && !isManuallyLocked(startupLocal) ?
            prepareRemembered(startupContext, startupScopeGuard).then(value => ({ value }), error => ({ error })) : null;
        showActivity('最新データを同期中…', 'working');
        try {
            const client = await measureFinancePhase('startup.auth', () => graphClientWithoutRedirect());
            if (lockSequence !== startedWithLockSequence || clientIdForTab() !== startupClient)
                return;
            if (startupContext && activeMicrosoftAccountId() && activeMicrosoftAccountId() !== startupContext.homeAccountId) {
                await revokeFinanceScope(startupContext, startupScopeGuard);
                return;
            }
            const vault = new LiveVault(client, message => { if (liveVault === vault)
                operationResult(message, 'warn'); });
            revokeOriginalDownloadUrls();
            liveVault = vault;
            vault.setDisplayMutationListener(() => afterConfirmedDisplayMutation(vault));
            vault.setScopeInvalidationListener(() => beginFinanceScopeCheck(vault));
            const authAccountId = activeMicrosoftAccountId();
            liveVaultRememberContext = authAccountId ? { clientId: clientIdForTab(), homeAccountId: authAccountId } : null;
            const resolverVault = liveVault;
            liveVault.setAssetConflictResolver((collisions, details = []) => resolverVault === liveVault && confirmCloudConflicts('資産設定に同時編集があります', collisions.map((item, i) => ({ label: details[i]?.label ?? '資産設定', field: collisionLabel[item.field] ? item.field : '設定内容',
                local: details[i]?.localValue ?? '変更あり', remote: details[i]?.remoteValue ?? '別端末で変更あり' }))));
            liveVault.setStatementConflictResolver(collisions => resolverVault === liveVault && confirmCloudConflicts('カード明細に同時編集があります', collisions.map(item => ({ label: `明細 ${item.recordId.slice(0, 12)} / ${item.path.replace(/^record\.statement\./, '')}`,
                field: item.path.split('.').at(-1) ?? item.path, local: collisionValue(item.local), remote: collisionValue(item.remote) }))));
            liveVault.setRuleConflictResolver(collisions => resolverVault === liveVault && confirmCloudConflicts('利用先ルール・カテゴリーに同時編集があります', collisions.map(item => ({ label: item.label ?? '利用先・カテゴリー設定',
                field: item.field, local: item.localLabel ?? (item.field === 'cardId' && typeof item.local === 'string' ? cardDisplayName(item.local) ?? 'カード' : collisionValue(item.local, item.field)), remote: item.remoteLabel ?? (item.field === 'cardId' && typeof item.remote === 'string' ? cardDisplayName(item.remote) ?? 'カード' : collisionValue(item.remote, item.field)) }))));
            const accountContext = browserKeyContext();
            const preparedForAccount = prepared && startupContext && sameDisplayContext(accountContext, startupContext) ? await prepared : null;
            if (liveVault !== vault || lockSequence !== startedWithLockSequence || !accountContext || !sameDisplayContext(browserKeyContext(), accountContext))
                return;
            if (preparedForAccount && 'value' in preparedForAccount && preparedForAccount.value.remembered) {
                try {
                    startupScopeGuard();
                    vault.restoreVerifiedEncryptedReads(preparedForAccount.value.remembered, preparedForAccount.value.originals);
                }
                catch { /* The ordinary guarded unlock handles revocation. */ }
            }
            const { exists, index: discoveredIndex } = await measureFinancePhase('startup.discover', () => vault.discoverWithIndex());
            if (liveVault !== vault || lockSequence !== startedWithLockSequence || !browserKeyContext())
                return;
            vaultDiscoveryCompleted = true;
            updateCloudStatus();
            if (exists) {
                if (!discoveredIndex && startupContext) {
                    await revokeFinanceScope(startupContext, startupScopeGuard);
                    vaultDiscoveryCompleted = true;
                    finishActivity('最新データを同期中');
                    await askVault('unlock', true);
                    return;
                }
                const browserContext = browserKeyContext();
                const local = localStorageSafe();
                // Fail closed when the manual-lock preference cannot be inspected.
                const allowAutomatic = !!local && !isManuallyLocked(local) && lockSequence === startedWithLockSequence;
                let restored = false;
                if (allowAutomatic && browserContext) {
                    try {
                        const usePrepared = !!preparedForAccount && !!startupContext && sameDisplayContext(browserContext, startupContext);
                        const checkSharedLock = usePrepared ? startupScopeGuard : browserLockEpoch(local);
                        checkSharedLock();
                        const result = usePrepared ? preparedForAccount : { value: await prepareRemembered(browserContext, checkSharedLock) };
                        checkSharedLock();
                        if (liveVault !== vault || lockSequence !== startedWithLockSequence || !sameDisplayContext(browserKeyContext(), browserContext) || isManuallyLocked(local))
                            return;
                        if ('error' in result)
                            throw result.error;
                        const { remembered, originals } = result.value;
                        if (remembered) {
                            // Remote metadata remains authoritative; restored bodies must
                            // match the authenticated generation and fresh ID/ETag observations.
                            if (!usePrepared && originals.length)
                                vault.restoreVerifiedEncryptedReads(remembered, originals);
                            $('cloud-live-status').textContent = '自動復号中';
                            syncCloudGate();
                            let payrollIndex;
                            const prefetchPayroll = () => {
                                try {
                                    checkSharedLock();
                                }
                                catch {
                                    return;
                                }
                                if (liveVault !== vault || lockSequence !== startedWithLockSequence || !sameDisplayContext(browserKeyContext(), browserContext))
                                    return;
                                payrollIndex ??= measureFinancePhase('payroll.index', () => client.readPayrollPublishedFile([], 'index.enc', 1_000_000)).catch(() => undefined);
                            };
                            if (scopedViewVisible() && !pending().length)
                                await vault.openHomeWithBrowserKey(remembered, openingDay(), discoveredIndex ?? undefined, prefetchPayroll);
                            else
                                await vault.unlockBrowserKey(remembered, discoveredIndex ?? undefined, prefetchPayroll);
                            try {
                                checkSharedLock();
                            }
                            catch {
                                vault.lock();
                                return;
                            }
                            if (liveVault !== vault || lockSequence !== startedWithLockSequence || !sameDisplayContext(browserKeyContext(), browserContext) || isManuallyLocked(local)) {
                                vault.lock();
                                return;
                            }
                            if (!await completeVaultOpening(vault, vault.payrollCredentialHint(), payrollIndex, !originals.some(f => f.slot === 'index')))
                                return;
                            if (liveVault.recoveryOnly)
                                operationResult('保存ロックの復旧と最新データ取得が必要です。', 'warn');
                            else if (!allowStartupReconnect)
                                operationResult('このブラウザの保存鍵で自動復号しました。');
                            restored = true;
                        }
                    }
                    catch (error) {
                        // Only proven generation changes or corrupt local records invalidate a
                        // remembered key. Network/auth failures must leave it intact.
                        // Do not delete a key that a different tab may have replaced during this read.
                        if (liveVault !== vault || lockSequence !== startedWithLockSequence)
                            return;
                        if (error instanceof VaultScopeInvalidatedError || error instanceof InvalidRememberedBrowserKeyError) {
                            await revokeFinanceScope(browserContext, startupScopeGuard);
                            vaultDiscoveryCompleted = !(error instanceof VaultIndexMissingError);
                            operationResult('ブラウザの保存鍵を利用できません。保管庫を確認してください。', 'warn');
                            if (vaultDiscoveryCompleted) {
                                finishActivity('最新データを同期中');
                                await askVault('unlock', true);
                            }
                            return;
                        }
                        const kind = classifyMicrosoftAuthError(error instanceof Error && error.cause ? error.cause : error);
                        if (error instanceof GraphError || ['network', 'timeout', 'server', 'interaction'].includes(kind) || ['network', 'reauth', 'unknown'].includes(cloudConnectionNotice().kind)) {
                            // Discovery and automatic unlock are retried together. A transient
                            // authentication/Graph failure is not a reason to ask for the passphrase.
                            vault.lock();
                            vaultDiscoveryCompleted = false;
                            throw error;
                        }
                        operationResult('ブラウザの自動解除を確認できません。パスフレーズで解除してください。', 'warn');
                    }
                }
                await updateBrowserRememberStatus();
                if (!restored) {
                    await cacheRead;
                    if (lockSequence !== startedWithLockSequence)
                        return;
                    updateCloudStatus();
                    if (!cacheOnly()) {
                        finishActivity('最新データを同期中');
                        await askVault('unlock', true);
                    }
                }
            }
            else {
                await revokeFinanceScope(browserKeyContext() ?? startupContext, startupScopeGuard);
                vaultDiscoveryCompleted = true;
                updateCloudStatus();
                operationResult('現在のMicrosoftアカウントのアプリ領域にFinance保管庫が見つかりません。既存データを探している場合は、MicrosoftアカウントとClient IDを確認してください。', 'bad');
            }
            completeStartupMicrosoftReconnect();
        }
        catch (error) {
            finishActivity('最新データを同期中');
            recordCloudConnectionFailure(error);
            if (lockSequence === startedWithLockSequence && confirmedScopeLoss(error)) {
                await revokeFinanceScope(startupDisplay?.context ?? startupContext ?? browserKeyContext(), startupScopeGuard);
                operationResult(error instanceof Error ? error.message : '保管庫への接続を確認してください。', 'bad');
                return;
            }
            await cacheRead;
            if (lockSequence !== startedWithLockSequence)
                return;
            // A read-only cached view is not itself a draft. Allow the existing one-shot
            // recovery, but never navigate away from edits, dialogs or a changed lock.
            if (allowStartupReconnect && await tryStartupMicrosoftReconnect(() => !liveVault?.unlocked && lockSequence === startedWithLockSequence && currentModal === null &&
                !document.querySelector('dialog[open]') && !hasInterruptionRisk(interruptionState()))) {
                return;
            }
            const issue = error instanceof GraphError
                ? error.status === 401 ? 'Microsoftアカウントの再認証が必要です。' : error.status === 403 ? 'OneDriveへのアクセス権限がありません。' :
                    [429, 500, 502, 503, 504].includes(error.status) ? 'OneDriveに一時的に接続できません。時間をおいて再試行してください。' : error.message
                : error instanceof Error ? error.message : '接続エラー';
            updateCloudStatus(`OneDriveに接続してください：${issue}`, !(error instanceof GraphError) && issue === MICROSOFT_AUTH_TIMEOUT_MESSAGE
                ? () => showCloudConnectDialog(cloudConnectPrompt() ?? 'reconnect', true) : undefined);
            if (!cacheOnly())
                showCloudConnectDialog(cloudConnectPrompt());
        }
        finally {
            finishActivity('最新データを同期中');
            cloudStartupRunning = false;
            if ($('cloud-live-status').textContent === '自動復号中')
                updateCloudStatus();
            else
                syncCloudGate();
            if (!$('import-view').classList.contains('hidden')) {
                if (!filesBusy) {
                    applyCsvPaymentSettings();
                    renderSummary();
                }
                updateBatchStatus();
            }
        }
    });
}
function preserveSettingsRecoveryDrafts(vault) {
    assetsUi?.preserveRecoveryDrafts();
    cardSettingsUi?.preserveRecoveryDrafts();
    if (ruleFormHasChanges() && !ruleRecoveryBase && !cachedRuleOriginal && !cachedFixedRuleTarget)
        ruleRecoveryBase = vault.captureRuleEditBase();
    // A cache-origin category draft has no verified edit base until its changed entries are checked.
}
async function refreshCloud(interactive = true) {
    return traceFinanceOperation('refresh', async () => {
        if (cloudStartupRunning || currentModal !== null)
            throw new Error('保管庫を確認中です。完了後に操作してください。');
        assertRefreshSafe(refreshInterruptionState(interactive));
        if (!liveVault || !vaultDiscoveryCompleted || cacheOnly() && !liveVault.unlocked) {
            await startCloud();
            // Successful startup already checked every required remote reference.
            if (liveVault?.unlocked && !liveVault.recoveryOnly && !liveVault.hasSettingsWriteRecovery)
                return false;
        }
        if (!liveVault || !vaultDiscoveryCompleted)
            throw new Error('Microsoftアカウントの認証と保管庫の確認を完了してください。');
        if (!liveVault.exists)
            throw new Error('このMicrosoftアカウントのアプリ領域に保管庫がありません。接続先アカウントとClient IDを確認してください。新規作成は実行していません。');
        if (!liveVault.unlocked) {
            if (cacheOnly())
                throw new Error('最新データを確認できません。OneDriveの接続状態を確認してください。');
            if (!await askVault('unlock'))
                throw new Error('既存保管庫のロック解除をキャンセルしました。');
            return false;
        }
        assertRefreshSafe(refreshInterruptionState(interactive));
        const current = liveVault, scopeEpoch = lockSequence, scopeContext = liveVaultRememberContext ?? browserKeyContext(), shared = scopeReadGuard();
        const recovering = current.hasSettingsWriteRecovery, before = current.displayRevision(), day = openingDay(), priorDay = new Date(lastCloudCheckAt).toLocaleDateString('sv-SE');
        const wasComplete = current.hasCompleteRecords;
        const wasRecovery = current.recoveryOnly || current.hasUnconfirmedSettings || current.hasPendingYearBatch;
        const incomplete = [...pageReads.values()].some(read => read.pending || !!read.error);
        const unchanged = () => !renderDuringCloudRefresh && wasComplete === current.hasCompleteRecords && !recovering && !wasRecovery && !incomplete && !!before && before === current.displayRevision() && priorDay === day && day === openingDay() && !current.recoveryOnly && !current.hasUnconfirmedSettings && !current.hasPendingYearBatch;
        renderDuringCloudRefresh = false;
        cloudRefreshing = true;
        lastCloudCheckAt = Date.now();
        try {
            if (!current.hasCompleteRecords && current.hasUnconfirmedSettings) {
                // Preserve the disputed settings baseline while promoting only the statement data.
                await current.completeScopedOpening();
                pageReads.clear();
                if (current !== liveVault || !current.unlocked || !current.hasCompleteRecords)
                    throw new Error('更新中に保管庫が変更されました。');
                replaceCloudRecords(current.records(), false);
            }
            if (!current.hasCompleteRecords) {
                showActivity('最新データを取得中…', 'working');
                try {
                    await current.refreshScopedOpening(openingDay());
                    pageReads.clear();
                    if (current !== liveVault || !current.unlocked)
                        throw new Error('更新中に保管庫が変更されました。');
                    const same = unchanged() && !startupDisplay;
                    if (current.hasCompleteRecords && !same) {
                        if (pending().length && pending().every(s => importStaged.has(s) && !savedIds.has(s)))
                            appendCloudRecordsKeepingDrafts(current.records(), false);
                        else
                            replaceCloudRecords(current.records(), false);
                    }
                    lastCloudCheckAt = Date.now();
                    cloudRefreshing = false;
                    if (!current.recoveryOnly && startupDisplay)
                        discardStartupDisplay(false);
                    if (!same)
                        render();
                    reportsUi?.refreshArchive();
                    void assetsUi?.refreshPayroll(current.payrollCredentialHint());
                    updateCloudStatus();
                    persistVerifiedDisplayCache(current);
                    return false;
                }
                finally {
                    finishActivity('最新データを取得中');
                }
            }
            // Do not advance the year merge base beneath an edited/replacement statement.
            const keepStatementBaseline = !!recovering && interactive && interruptionState().unsaved.includes('カード明細');
            let recoveryOutcome = 'pending';
            if (recovering)
                preserveSettingsRecoveryDrafts(current);
            const fresh = recovering
                ? await current.refreshSettingsDraft(() => {
                    const state = refreshInterruptionState(keepStatementBaseline);
                    const safe = liveVault === current && current.unlocked && !state.unsaved.length && state.busy.every(reason => reason === 'OneDriveの更新');
                    if (safe)
                        preserveSettingsRecoveryDrafts(current);
                    return safe;
                }, interactive ? confirmSettingsRecovery : undefined, outcome => { recoveryOutcome = outcome; }, keepStatementBaseline)
                : await current.refresh();
            // Never overwrite local state if a different vault has been connected.
            if (current !== liveVault || !current.unlocked)
                throw new Error('更新中に保管庫が変更されました。');
            const payrollHint = current.payrollCredentialHint();
            const same = unchanged();
            cloudRefreshing = false;
            if (!same) {
                if (keepStatementBaseline)
                    render();
                else if (pending().length && pending().every(s => importStaged.has(s) && !savedIds.has(s)))
                    appendCloudRecordsKeepingDrafts(fresh);
                else
                    replaceCloudRecords(fresh, true, true);
                // Assets also owns the NISA/Payroll controls on the settings page.
                if (!$('assets-page').classList.contains('hidden') || !$('settings-view').classList.contains('hidden'))
                    assetsUi?.render();
                if (!$('settings-view').classList.contains('hidden'))
                    cardSettingsUi?.render();
            }
            lastCloudCheckAt = Date.now();
            reportsUi?.refreshArchive();
            void assetsUi?.refreshPayroll(payrollHint);
            updateCloudStatus(keepStatementBaseline
                ? current.hasSettingsWriteRecovery ? '設定の保存結果は未確認です。明細の下書きは保持しています。' : '設定の保存結果を確認しました。明細の下書きは保持しています。'
                : current.hasSettingsWriteRecovery ? '明細を更新しました。設定の保存結果は未確認です。' : 'OneDriveから最新の明細を取得しました。');
            if (!current.hasUnconfirmedSettings)
                persistVerifiedDisplayCache(current);
            if (recovering && interactive) {
                const messages = { committed: '保存済みであることを確認しました。新しい入力は保持しています。', remote: '最新データを採用しました。送信後の入力は保持しています。', unchanged: '未保存であることを確認しました。入力を保持しています。再試行できます。', retried: '送信時の内容を保存しました。', pending: '設定の保存結果は未確認です。入力を保持しています。' };
                operationResult(messages[recoveryOutcome], recoveryOutcome === 'pending' ? 'warn' : 'good');
            }
            return recovering;
        }
        catch (error) {
            if (current === liveVault && scopeEpoch === lockSequence && confirmedScopeLoss(error)) {
                cloudRefreshing = false;
                recordCloudConnectionFailure(error);
                await revokeFinanceScope(scopeContext, shared);
            }
            throw error;
        }
        finally {
            cloudRefreshing = false;
            if (!$('import-view').classList.contains('hidden')) {
                if (!filesBusy && pending().length && applyCsvPaymentSettings())
                    renderSummary();
                updateBatchStatus();
            }
        }
    });
}
/** Temporary hover expansion never changes the saved collapsed preference. */
let desktopMenuPeekTimer = null;
let desktopMenuCloseTimer = null;
let desktopMenuResetTimer = null;
/**
 * A hover-open sidebar can synthesize pointerenter/pointerleave when its
 * overlay closes. After navigation, suppress peek until the pointer *moves*
 * beyond the original 244px-wide drawer region. Never clear this guard from
 * pointerleave: a layout change can trigger it without physical mouse motion.
 */
let desktopMenuNavigationHoverBlock = null;
function blockDesktopMenuHoverUntilExit(sidebar) {
    const shell = document.querySelector('.app-shell');
    if (!shell?.classList.contains('nav-collapsed') || !shell.classList.contains('nav-peeking'))
        return;
    const bounds = sidebar.getBoundingClientRect();
    const expandedWidth = 244; // Explicit CSS drawer width; never use the shrinking rail width.
    desktopMenuNavigationHoverBlock = {
        left: Math.min(0, bounds.left), top: 0,
        right: Math.max(expandedWidth, bounds.right), bottom: window.innerHeight,
    };
    // There may already be a pending dwell timer from an earlier pointerenter.
    if (desktopMenuPeekTimer !== null) {
        window.clearTimeout(desktopMenuPeekTimer);
        desktopMenuPeekTimer = null;
    }
    hideSidebarTooltip();
}
function releaseDesktopMenuHoverOnMove(x, y) {
    const bounds = desktopMenuNavigationHoverBlock;
    if (bounds && (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom))
        desktopMenuNavigationHoverBlock = null;
}
function hideSidebarTooltip() {
    const tip = document.getElementById('sidebar-tooltip');
    if (tip)
        tip.hidden = true;
}
function clearDesktopMenuPeek(preserveManualTransition = false) {
    hideSidebarTooltip();
    if (desktopMenuPeekTimer !== null) {
        window.clearTimeout(desktopMenuPeekTimer);
        desktopMenuPeekTimer = null;
    }
    if (desktopMenuCloseTimer !== null) {
        window.clearTimeout(desktopMenuCloseTimer);
        desktopMenuCloseTimer = null;
    }
    const shell = document.querySelector('.app-shell');
    const wasPeeking = shell?.classList.contains('nav-peeking') ?? false;
    if (desktopMenuResetTimer !== null) {
        window.clearTimeout(desktopMenuResetTimer);
        desktopMenuResetTimer = null;
    }
    // Hover-only teardown must not animate the 244px overlay into its 72px slot.
    // The explicit pin/unpin button, however, needs its own transition, even
    // when it was clicked during the hover preview or its short reset window.
    if (wasPeeking && !preserveManualTransition)
        shell?.classList.add('nav-peek-resetting');
    else
        shell?.classList.remove('nav-peek-resetting');
    shell?.classList.remove('nav-peeking', 'nav-peek-closing');
    // Prevent the 244px overlay from tweening back into the 72px flex slot.
    // Normal button-initiated width transitions remain unchanged.
    if (wasPeeking && !preserveManualTransition)
        desktopMenuResetTimer = window.setTimeout(() => {
            shell?.classList.remove('nav-peek-resetting');
            desktopMenuResetTimer = null;
        }, 40);
}
/** Hover-only closing animation: preserve the rail until the drawer has retracted. */
function closeDesktopMenuPeek() {
    hideSidebarTooltip();
    if (desktopMenuPeekTimer !== null) {
        window.clearTimeout(desktopMenuPeekTimer);
        desktopMenuPeekTimer = null;
    }
    const shell = document.querySelector('.app-shell');
    if (!shell?.classList.contains('nav-peeking') || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        clearDesktopMenuPeek();
        return;
    }
    if (desktopMenuCloseTimer !== null)
        window.clearTimeout(desktopMenuCloseTimer);
    shell.classList.add('nav-peek-closing');
    desktopMenuCloseTimer = window.setTimeout(clearDesktopMenuPeek, 190);
}
/** Desktop compact sidebar preference contains no financial data. */
function setDesktopMenuCollapsed(collapsed) {
    // A deliberate pin/unpin cancels any post-navigation hover suppression.
    desktopMenuNavigationHoverBlock = null;
    // Keep the manual animation active when pinning an already-hovered menu.
    clearDesktopMenuPeek(true);
    const shell = document.querySelector('.app-shell');
    const button = document.getElementById('sidebar-collapse-toggle');
    shell?.classList.toggle('nav-collapsed', collapsed);
    hideSidebarTooltip();
    if (button) {
        button.setAttribute('aria-expanded', String(!collapsed));
        button.setAttribute('aria-label', collapsed ? 'メニューを固定表示する' : 'メニューを折りたたむ');
        button.title = collapsed ? 'メニューを固定表示する' : 'メニューを折りたたむ';
        const label = document.getElementById('sidebar-collapse-label');
        if (label)
            label.textContent = collapsed ? '固定表示' : '折りたたむ';
    }
    try {
        window.localStorage.setItem('finance-sidebar-collapsed', collapsed ? '1' : '0');
    }
    catch { /* storage disabled */ }
}
/** Only mouse hover, and only after a deliberate dwell, temporarily expands the menu. */
function scheduleDesktopMenuPeek() {
    const shell = document.querySelector('.app-shell');
    if (desktopMenuNavigationHoverBlock || !shell?.classList.contains('nav-collapsed') || window.matchMedia('(max-width: 800px)').matches)
        return;
    if (shell.classList.contains('nav-peek-closing')) {
        if (desktopMenuCloseTimer !== null) {
            window.clearTimeout(desktopMenuCloseTimer);
            desktopMenuCloseTimer = null;
        }
        shell.classList.remove('nav-peek-closing');
        return;
    }
    if (desktopMenuPeekTimer !== null)
        window.clearTimeout(desktopMenuPeekTimer);
    desktopMenuPeekTimer = window.setTimeout(() => {
        desktopMenuPeekTimer = null;
        const shell = document.querySelector('.app-shell');
        if (desktopMenuNavigationHoverBlock || !shell?.classList.contains('nav-collapsed'))
            return;
        hideSidebarTooltip();
        shell.classList.add('nav-peeking');
    }, 340);
}
/** The phone header follows document scroll, never nested lists or dialogs. */
function initMobileHeaderScroll(breakpoint) {
    const sidebar = document.getElementById('finance-sidebar');
    if (!sidebar)
        return;
    const hiddenClass = 'mobile-header-hidden';
    const position = () => Math.max(0, Math.min(window.scrollY, Math.max(0, document.documentElement.scrollHeight - window.innerHeight)));
    let anchor = position();
    const reveal = () => { sidebar.classList.remove(hiddenClass); anchor = position(); };
    window.addEventListener('scroll', () => {
        if (!breakpoint.matches)
            return;
        const y = position();
        if (y <= sidebar.offsetHeight || sidebar.classList.contains('mobile-open') || sidebar.querySelector(':focus-visible') ||
            document.activeElement?.matches('input,textarea,select,[contenteditable="true"]') || document.querySelector('dialog[open]')) {
            reveal();
            return;
        }
        if (sidebar.classList.contains(hiddenClass)) {
            anchor = Math.max(anchor, y);
            if (anchor - y >= 8)
                reveal();
        }
        else {
            anchor = Math.min(anchor, y);
            if (y - anchor >= 16) {
                sidebar.classList.add(hiddenClass);
                anchor = y;
            }
        }
    }, { passive: true });
    sidebar.addEventListener('focusin', reveal);
    breakpoint.addEventListener('change', reveal);
}
/** Mobile disclosure uses one state source for buttons, assistive tech and keyboard access. */
function setMobileMenuOpen(requested) {
    const isMobile = window.matchMedia('(max-width: 800px)').matches;
    const expanded = requested && isMobile;
    const sidebar = document.getElementById('finance-sidebar');
    const toggle = document.getElementById('mobile-nav-toggle');
    const panel = document.getElementById('mobile-nav-panel');
    if (expanded && sidebar) {
        sidebar.classList.remove('mobile-header-hidden');
        sidebar.style.setProperty('--finance-mobile-header-height', `${Math.ceil(sidebar.getBoundingClientRect().height)}px`);
    }
    sidebar?.classList.toggle('mobile-open', expanded);
    if (toggle) {
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', expanded ? 'メニューを閉じる' : 'メニューを開く');
        toggle.title = expanded ? 'メニューを閉じる' : 'メニューを開く';
    }
    if (panel)
        panel.inert = isMobile && !expanded;
}
function initReleaseHistoryNavigation() {
    initReleaseHistory(() => {
        if (!window.matchMedia('(max-width: 800px)').matches)
            return;
        setMobileMenuOpen(false);
        // Native dialog focus restoration must target the visible menu toggle.
        document.getElementById('mobile-nav-toggle')?.focus({ preventScroll: true });
    });
}
function showView(view) {
    if (canWriteOnline() && !cloudStartupRunning && managerScoped() && view !== 'import' && !$('import-view').classList.contains('hidden') && (filesBusy || revisionBusy || batchBusy))
        return;
    if (canWriteOnline() && !cloudStartupRunning && managerScoped() && view === 'manage' && importQueue().some(hasUnsavedChanges)) {
        if (filesBusy || revisionBusy || batchBusy)
            return;
        if (pending().length) {
            revisionBusy = true;
            render();
            void promoteImportDrafts().then(() => { revisionBusy = false; showView(view); }).catch(error => operationResult(error instanceof Error ? error.message : '年度明細を取得できませんでした。', 'bad')).finally(() => { revisionBusy = false; render(); });
            return;
        }
    }
    // The two working editors still share a collection. Other pages neither
    // consume nor replace that collection, so leaving the editor is harmless.
    if (view === 'import' && scopedManagerDraftBlocks())
        return;
    if (scopedPage(view))
        navigationRequest++;
    if (!scopedPage(view) && liveVault?.unlocked && !liveVault.hasCompleteRecords) {
        afterCompleteOpening(() => showView(view));
        return;
    }
    // Acquire the guard before any rerender or retract, even for routes that
    // bypass the sidebar click listener. This is navigation, not a manual pin.
    const sidebar = document.getElementById('finance-sidebar');
    if (sidebar)
        blockDesktopMenuHoverUntilExit(sidebar);
    // Client-side navigation keeps the sidebar in the DOM, so let hover reveal
    // retract before removing its overlay. Explicit toggle actions stay separate.
    if (document.querySelector('.app-shell.nav-peeking'))
        closeDesktopMenuPeek();
    else
        clearDesktopMenuPeek();
    hideSidebarTooltip();
    const fromHome = homeNavigationPending;
    homeNavigationPending = false;
    returnToHome = fromHome && (view === 'manage' || view === 'import' || view === 'assets') ? view : null;
    setMobileMenuOpen(false);
    sidebar?.classList.remove('mobile-header-hidden');
    if (view !== 'manage')
        manageReturnToSummary = false;
    if (view !== 'manage') {
        closeManagerRowDialog();
        managerRequestedId = null;
        activeAnalysisDrilldown = null;
        analysisDrilldownSeed = null;
        drilldownRows.clear();
    }
    // The inline uploader is a draft too; navigating must not clear it.
    if (view !== 'import' && $('import-add-dialog').open)
        closeImportAddDialog();
    if (view !== 'import' && view !== 'manage')
        closeManualZeroDialog();
    $('manage-back-summary').classList.toggle('hidden', view !== 'manage' || !manageReturnToSummary);
    $('manage-back-analysis').classList.toggle('hidden', view !== 'manage' || !activeAnalysisDrilldown || fromHome || manageReturnToSummary);
    $('manage-back-home').classList.toggle('hidden', view !== 'manage' || returnToHome !== 'manage');
    $('import-back-home').classList.toggle('hidden', view !== 'import' || returnToHome !== 'import');
    $('assets-back-home').classList.toggle('hidden', view !== 'assets' || returnToHome !== 'assets');
    $('home-view').classList.toggle('hidden', view !== 'home');
    $('import-view').classList.toggle('hidden', view !== 'import');
    $('manage-view').classList.toggle('hidden', view !== 'manage');
    $('rules-view').classList.toggle('hidden', view !== 'rules');
    $('settings-view').classList.toggle('hidden', view !== 'settings');
    $('assets-page').classList.toggle('hidden', view !== 'assets');
    $('future-view').classList.toggle('hidden', view !== 'future'); /* finance-v148 */
    $('summary-view').classList.toggle('hidden', view !== 'summary');
    $('analysis-view').classList.toggle('hidden', view !== 'analysis');
    $('reports-view').classList.toggle('hidden', view !== 'reports');
    $('subscriptions-view').classList.toggle('hidden', view !== 'subscriptions');
    // The overview already shows the cloud state; avoid repeating the global banner.
    $('cloud-live-bar').classList.add('hidden');
    for (const mode of ['home', 'import', 'manage', 'summary', 'analysis', 'subscriptions', 'reports', 'rules', 'assets', 'future', 'settings']) {
        const nav = $(`nav-${mode}`);
        nav.classList.toggle('active', view === mode);
        if (view === mode)
            nav.setAttribute('aria-current', 'page');
        else
            nav.removeAttribute('aria-current');
    }
    if (view === 'import' && managerScoped() && !pending().length) {
        statements.splice(0);
        activeIndex = -1;
    }
    if (view === 'import' && !importActive()) {
        activeIndex = statements.findIndex(s => importStaged.has(s));
    }
    if (view === 'manage')
        renderManager();
    if (view === 'import')
        render();
    if (view === 'rules') {
        renderRules();
    }
    if (view === 'assets') {
        assetsUi?.render();
        homeUi?.renderFundingHistory();
    }
    if (view === 'settings') {
        assetsUi?.render();
        cardSettingsUi?.render();
    }
    if (view === 'future')
        futureUi?.render();
    if (view === 'summary')
        summaryUi?.render();
    if (view === 'analysis')
        analysisUi?.render();
    if (view === 'reports')
        reportsUi?.render();
    if (view === 'subscriptions')
        subscriptionsUi?.render();
    if (view === 'home')
        homeUi?.render();
    syncCloudGate();
    // Switching menus always starts the destination at its top. Explicit
    // 'back to summary' navigation restores its captured position afterward.
    const content = document.querySelector('.workspace > .content');
    if (content)
        content.scrollTop = 0;
    window.scrollTo(0, 0);
    saveLastView(sessionStorageSafe(), view);
}
function managerIndices(context) {
    if (!activeAnalysisDrilldown) {
        drilldownRows.clear();
        return filteredStatementIndices(statements, manageYear, manageMonth, manageProvisionalOnly).filter(index => savedIds.has(statements[index]) && !importStaged.has(statements[index]));
    }
    const source = context?.source ?? analysisSourceProvider?.();
    drilldownRows = source ? analysisDrilldownMatches(source, activeAnalysisDrilldown, context?.reports) : new Map();
    return statements.map((statement, index) => ({ statement, index, id: savedIds.get(statement) }))
        .filter(item => item.id && !importStaged.has(item.statement) && drilldownRows.has(item.id))
        .sort((a, b) => (b.statement.paymentDate ?? '').localeCompare(a.statement.paymentDate ?? '') || a.index - b.index)
        .map(item => item.index);
}
function selectVisibleManagerStatement() {
    if (cacheOnly()) {
        cachedManagerSelection = null;
        if (!cachedManagerDirty())
            cachedManagerDraft = null;
        return;
    }
    const indices = managerIndices();
    if (!indices.includes(activeIndex))
        activeIndex = indices[0] ?? -1;
}
function renderManagerFilters(context) {
    const drilldown = activeAnalysisDrilldown;
    $('manage-drilldown').classList.toggle('hidden', !drilldown);
    $('manage-view').classList.toggle('manage-with-drilldown', !!drilldown);
    $('manage-period-controls').classList.toggle('hidden', !!drilldown);
    $('manage-provisional-only').classList.toggle('hidden', !!drilldown);
    $('manage-provisional-only').setAttribute('aria-pressed', String(manageProvisionalOnly));
    const indices = managerIndices(context);
    if (drilldown) {
        $('manage-drilldown-title').textContent = `${drilldown.label} · ${drilldownPeriodLabel(drilldown.periods)}`;
        const source = context?.source ?? analysisSourceProvider?.();
        let detail = '支払月で絞り込み中 · カード取引のみ表示';
        if (source) {
            let amount = 0;
            const visibleIds = new Set(indices.map(index => savedIds.get(statements[index])));
            for (const record of source.records) {
                if (!visibleIds.has(record.id))
                    continue;
                const matches = drilldownRows.get(record.id);
                for (const row of record.statement.rows)
                    if (matches?.has(row.id))
                        amount += row.amount;
            }
            detail += Number.isSafeInteger(amount) ? ` · 合計 ${yen(amount)}` : ' · 合計算出不可';
        }
        $('manage-drilldown-description').textContent = detail;
    }
    else {
        $('manage-drilldown-title').textContent = '';
        $('manage-drilldown-description').textContent = '';
    }
    syncManagerPeriod?.();
    return indices;
}
let syncManagerPeriod;
const managerPeriodOptions = () => ({ label: '請求月', today: localMonth(), all: () => { if (managerIntentBlocks() || scopedManagerDraftBlocks())
        return; navigationRequest++; managerRequestedId = null; manageYear = 'all'; manageMonth = 'all'; selectVisibleManagerStatement(); renderManager(); } });
function manageChangePeriod(period) {
    if (!monthInRange(period, managerPeriodOptions()) || managerIntentBlocks() || scopedManagerDraftBlocks()) {
        syncManagerPeriod?.();
        return;
    }
    navigationRequest++;
    managerRequestedId = null;
    manageYear = period.slice(0, 4);
    manageMonth = period.slice(5);
    selectVisibleManagerStatement();
    renderManager();
}
function openOneTimeForReview(id) {
    const vault = liveVault;
    if (!vault?.unlocked) {
        toast('OneDrive保管庫を解除してください。');
        return;
    }
    if (!vault.assetSettings().oneTime?.some(item => item.id === id)) {
        toast('単発支出が見つかりません。OneDriveを更新してください。');
        return;
    }
    showView('assets');
    if (!$('assets-page').classList.contains('hidden') && !assetsUi?.openOneTime(id))
        toast('単発支出を開けません。実行中の操作が終わってから再試行してください。');
}
function openRecurringForReview(entryId) {
    const vault = liveVault;
    if (!vault?.unlocked) {
        toast('OneDrive保管庫を解除してください。');
        return;
    }
    if (entryId.startsWith('cash:')) {
        const id = entryId.slice(5);
        if (!vault.assetSettings().fixedCosts?.some(item => item.id === id) && !vault.assetSettings().recurring.some(item => item.id === id && item.kind === 'expense')) {
            toast('固定費が見つかりません。OneDriveを更新してください。');
            return;
        }
        showView('subscriptions');
        subscriptionsUi?.openFixedCost(id);
        return;
    }
    const entry = vault.assetSettings().recurring.find(item => item.id === entryId);
    if (!entry && vault.assetSettings().fixedCosts?.some(item => item.id === entryId)) {
        showView('subscriptions');
        subscriptionsUi?.openFixedCost(entryId);
        return;
    }
    if (!entry) {
        toast('定期入出金が見つかりません。OneDriveを更新してください。');
        return;
    }
    if (entry.kind === 'expense') {
        showView('subscriptions');
        subscriptionsUi?.openFixedCost(entryId);
        return;
    }
    showView('assets');
    void assetsUi?.openRecurring(entryId);
}
/** Update editing feedback without replacing inputs, rows or action buttons. */
function updateManagerEditState(s) {
    $('manage-clear-changes').hidden = !savedIds.has(s) || importStaged.has(s) || !hasUnsavedChanges(s);
    $('manage-clear-changes').disabled = batchBusy || filesBusy || cloudRefreshing || !savedIds.has(s) || importStaged.has(s) || !hasUnsavedChanges(s) || !liveVault?.unlocked;
    $('manage-points').querySelector('strong').textContent = s.cardId && !displayIssues(s).length ? formatPoints(statementPoints(s, liveVault?.unlocked ? liveVault.assetSettings().cardPreferences : undefined)) : '—';
    $('manage-save').disabled = batchBusy || filesBusy || !hasUnsavedChanges(s);
    const errors = displayIssues(s);
    const validation = $('manage-validation');
    validation.textContent = errors.length ? `要修正：${errors.join(' / ')}` : cardSelectionPending(s) ? 'カード選択待ち' : isZeroUsage(s) ? '' : s.confirmation === 'unknown' ? '金額照合OK・確定状態不明。カード会社で請求確定を確認してください。' : s.confirmation === 'provisional' ? '金額照合OK・暫定明細。カード会社で請求確定を確認してください。' : '';
    validation.hidden = !validation.textContent;
    const confirm = $('manage-confirm-statement');
    confirm.classList.toggle('hidden', !canConfirmManagedStatement(s));
    confirm.disabled = batchBusy || filesBusy || cloudRefreshing || revisionBusy;
    const selected = $('manage-list').querySelector('.statement-card.selected');
    const flag = selected?.querySelector('.statement-flag');
    if (selected && flag) {
        const state = errors.length ? 'review' : cardSelectionPending(s) ? 'selection' : s.confirmation !== 'confirmed' ? 'provisional' : 'verified';
        selected.className = `statement-card ${state} selected`;
        flag.className = `statement-flag ${state}`;
        flag.textContent = s.sourceKind === 'csv' && !s.paymentDate ? '引落日未設定' : state === 'review' ? '要確認' : state === 'selection' ? 'カード選択待ち' : s.confirmation === 'unknown' ? '確定状態不明' : state === 'provisional' ? '暫定明細' : isZeroUsage(s) ? s.sourceKind === 'manual' ? '請求なし（手動）' : '利用なし確認済み' : '照合OK';
    }
}
function updateManagerMerchantMetadata(control, row, meta, statement, yearConflict) {
    let secondary = control.querySelector('.manage-merchant-secondary');
    if (!secondary) {
        secondary = div('manage-merchant-secondary');
        const chip = meta.category ? categoryChip(meta.category) : div('category-chip manage-uncategorized', '未分類');
        const action = document.createElement('button');
        action.type = 'button';
        action.className = `${chip.className} manage-rule-link`;
        action.style.cssText = chip.style.cssText;
        action.append(...chip.childNodes);
        const arrow = document.createElement('span');
        arrow.textContent = '›';
        arrow.setAttribute('aria-hidden', 'true');
        action.append(arrow);
        const label = meta.category ? '利用先ルールを編集' : '利用先ルールを設定';
        action.setAttribute('aria-label', `${label}：${row.merchant}`);
        action.title = label;
        action.disabled = yearConflict || !liveVault?.unlocked || !normalizeMerchant(row.merchant);
        action.addEventListener('click', () => { void openManagerRule(statement, row); });
        secondary.append(action);
        control.append(secondary);
    }
    // A display-name edit does not change the matching rule. Keep its button
    // attached so blurring the input cannot swallow the following click.
    secondary.querySelector('.manage-source-text')?.remove();
    const currentDisplay = meta.name.trim(), originalMerchant = row.merchant.trim();
    if (originalMerchant && currentDisplay !== originalMerchant) {
        const original = div('manage-source-text', `原文：${row.merchant}`);
        original.title = row.merchant;
        secondary.append(original);
    }
}
async function openManagerRule(statement, row) {
    const vault = liveVault, storedId = savedIds.get(statement), epoch = lockSequence;
    const available = () => liveVault === vault && epoch === lockSequence && !!vault?.unlocked && !vault.recoveryOnly && !!storedId && savedIds.get(statement) === storedId && active() === statement && statement.rows.includes(row) && !importStaged.has(statement) && !conflictStorageYears.has(statement) && !batchBusy && !filesBusy && !cloudRefreshing && !rulesBusy && !confirmationPending() && !$('manage-view').classList.contains('hidden');
    if (!available() || scopedManagerDraftBlocks())
        return;
    const before = matchingSortedRule(row.merchant, statement.cardId, sortedRules(rules()));
    const reuse = !!before && editingRuleId === before.id && ruleFormHasChanges();
    if (!reuse && !await allowRuleReplacement())
        return;
    if (!available())
        return;
    const matched = matchingSortedRule(row.merchant, statement.cardId, sortedRules(rules()));
    if (reuse && matched?.id !== before?.id)
        return;
    const drilldown = activeAnalysisDrilldown, fromSummary = manageReturnToSummary, fromHome = returnToHome === 'manage';
    const content = document.querySelector('.workspace > .content'), scroll = content?.scrollTop ?? 0, windowScroll = window.scrollY;
    const back = () => {
        activeAnalysisDrilldown = drilldown;
        manageReturnToSummary = fromSummary;
        homeNavigationPending = fromHome;
        activeIndex = statements.findIndex(s => savedIds.get(s) === storedId);
        showView('manage');
        requestAnimationFrame(() => { if (!$('manage-view').classList.contains('hidden')) {
            if (content)
                content.scrollTop = scroll;
            window.scrollTo(0, windowScroll);
        } });
    };
    showView('rules');
    if (!reuse) {
        if (matched)
            populateRuleEditor(matched, undefined, undefined, false, false, true);
        else
            populateRuleEditor({ id: 'preview-rule', pattern: row.merchant, mode: 'exact', displayName: '', cardId: statement.cardId, enabled: true, priority: 100, categoryId: null }, undefined, undefined, true, false, true);
    }
    setRuleReturnToFixedCosts(false, back);
}
function targetManagedRecord(id, billingMonth) {
    if (managerIntentBlocks())
        return;
    activeAnalysisDrilldown = null;
    analysisDrilldownSeed = null;
    drilldownRows.clear();
    manageProvisionalOnly = false;
    manageYear = billingMonth && /^\d{4}-(0[1-9]|1[0-2])$/.test(billingMonth) ? billingMonth.slice(0, 4) : 'all';
    manageMonth = manageYear === 'all' ? 'all' : billingMonth.slice(5);
    managerRequestedId = id;
}
function managerYearSelection(vault) { return managerScope(vault.displayAvailableYears()); }
function managerScope(years) {
    if (activeAnalysisDrilldown) {
        const periods = [...activeAnalysisDrilldown.periods].sort();
        return { periods: periods.flatMap(period => reportYearSelection(period, period).periods ?? []) };
    }
    if (manageYear === 'all')
        return { years: [...years] };
    // The index can contain misplaced bills; coverage and conflict peers are
    // evaluated even when they belong to a different storage year.
    return { years: [manageYear] };
}
function managerScoped() { return liveVault?.hasCompleteRecords === false; }
function scopedManagerDraftBlocks() {
    if (!canWriteOnline() || cloudStartupRunning || !managerScoped() || !pending().some(s => !importStaged.has(s)) || !$('import-view').classList.contains('hidden'))
        return false;
    operationResult('未保存の明細を先に保存または変更取消してください。', 'warn');
    return true;
}
function managedRecordBase(s) {
    return managerScoped() ? scopedStatementBases.get(s) : liveVault?.readonlyRecords().find(record => record.id === savedIds.get(s));
}
/** Transitional edit gate. Preserve the selected identity and reject an action
 * if the full snapshot does not match the record the user just reviewed. */
function withCompleteManagedStatement(action) {
    if (!managerScoped()) {
        action();
        return;
    }
    const statement = active(), id = statement && savedIds.get(statement), year = statement && conflictStorageYears.get(statement);
    if (!statement || !id)
        return;
    const fingerprint = statementWorkingFingerprint(statement);
    afterCompleteOpening(() => {
        if ($('manage-view').classList.contains('hidden'))
            return;
        const i = statements.findIndex(s => savedIds.get(s) === id && conflictStorageYears.get(s) === year);
        if (i < 0 || statementWorkingFingerprint(statements[i]) !== fingerprint) {
            operationResult('明細が更新されました。最新の内容を確認してから操作してください。', 'warn');
            return;
        }
        activeIndex = i;
        renderManager();
        action();
    });
}
function managerIntentBlocks() {
    flushCachedManagerInput();
    if (!cachedManagerDirty())
        return false;
    operationResult('未保存の明細を先に保存または変更取消してください。', 'warn');
    return true;
}
/** Cache records are never installed in statements, savedIds or scopedStatementBases
 * until an exact, authenticated online record has been obtained. */
function clearCachedManagerDom() {
    closeManagerRowDialog();
    for (const id of ['manage-list', 'manage-rows', 'manage-validation', 'manage-drilldown-title', 'manage-drilldown-description'])
        $(id).replaceChildren();
    $('manage-list-count').textContent = '—';
    $('manage-month').textContent = '—';
    $('manage-points').querySelector('strong').textContent = '—';
    $('manage-card').replaceChildren();
    $('manage-payment').value = '';
    $('manage-debit-amount').value = '';
    $('manage-debit-note').value = '';
    for (const id of ['manage-debit-original', 'manage-debit-difference', 'manage-confirmation-basis'])
        $(id).textContent = '';
    $('manage-content').classList.add('hidden');
    $('manage-empty').classList.remove('hidden');
}
const cachedManagerKey = (record) => JSON.stringify([record.id, record.storageYear ?? null]);
function renderCachedManager() {
    const snapshot = displayCache();
    if (!snapshot)
        return;
    if (cachedManagerDirty() && cachedManagerDraft && activeAnalysisDrilldown) {
        const original = cachedManagerDraft.base;
        const source = cachedReportSource(s => managerScope(s.index.years)).source;
        if (!source || !analysisDrilldownMatches(source, activeAnalysisDrilldown).has(original.id))
            activeAnalysisDrilldown = null;
    }
    const request = activeAnalysisDrilldown, result = cachedReportSource(s => managerScope(s.index.years));
    $('manage-drilldown').classList.toggle('hidden', !request);
    $('manage-view').classList.toggle('manage-with-drilldown', !!request);
    $('manage-period-controls').classList.toggle('hidden', !!request);
    $('manage-provisional-only').classList.toggle('hidden', !!request);
    $('manage-provisional-only').setAttribute('aria-pressed', String(manageProvisionalOnly));
    $('manage-manual-zero-open').disabled = true;
    syncManagerPeriod?.();
    clearCachedManagerDom();
    if (request) {
        $('manage-drilldown-title').textContent = `${request.label} · ${drilldownPeriodLabel(request.periods)}`;
        $('manage-drilldown-description').textContent = '支払月で絞り込み中 · カード取引のみ表示';
    }
    const source = result.source;
    if (!source) {
        if (!cachedManagerDirty())
            cachedManagerDraft = null;
        $('manage-empty').querySelector('h3').textContent = '年度明細を取得してください';
        $('manage-list').append(div('empty-list', result.status ?? 'この期間の明細は未取得です。'));
        return;
    }
    const records = source.records;
    const matches = request ? analysisDrilldownMatches(source, request) : null;
    const indices = request ? records.map((r, i) => ({ r, i })).filter(({ r }) => matches?.has(r.id)).sort((a, b) => (b.r.statement.paymentDate ?? '').localeCompare(a.r.statement.paymentDate ?? '') || a.i - b.i).map(({ i }) => i) : filteredStatementIndices(records.map(r => r.statement), manageYear, manageMonth, manageProvisionalOnly);
    if (managerRequestedId) {
        const requested = records.find(r => r.id === managerRequestedId);
        cachedManagerSelection = requested ? cachedManagerKey(requested) : null;
        managerRequestedId = null;
    }
    const selected = indices.find(i => cachedManagerKey(records[i]) === cachedManagerSelection) ?? indices[0];
    cachedManagerSelection = selected === undefined ? null : cachedManagerKey(records[selected]);
    $('manage-list-count').textContent = `${indices.length}件`;
    for (const i of indices) {
        const record = records[i];
        $('manage-list').append(createStatementEntry(i, false, { record, selected: i === selected, select: () => { if (cachedManagerSelection !== cachedManagerKey(record) && managerIntentBlocks())
                return; cachedManagerSelection = cachedManagerKey(record); renderManager(); } }));
    }
    if (selected === undefined) {
        if (!cachedManagerDirty())
            cachedManagerDraft = null;
        $('manage-empty').querySelector('h3').textContent = '該当する明細がありません';
        $('manage-list').append(div('empty-list', 'この条件に一致する明細はありません。'));
        return;
    }
    const record = records[selected];
    if (!cachedManagerDraft || cachedManagerKey(cachedManagerDraft.base) !== cachedManagerKey(record)) {
        cachedManagerDraft = { base: record, statement: structuredClone(record.statement) };
    }
    $('manage-empty').classList.add('hidden');
    $('manage-content').classList.remove('hidden');
    renderManagerDetail(cachedManagerDraft.statement, record, matches?.get(record.id));
}
function renderManager() {
    if (managerRowDialog && !managerRowDialog.valid())
        closeManagerRowDialog();
    if (cacheOnly()) {
        flushCachedManagerInput();
        // A dirty draft pins the selected bill just as the existing scoped editor does.
        if (cachedManagerDirty() && cachedManagerDraft) {
            managerRequestedId = null;
            cachedManagerSelection = cachedManagerKey(cachedManagerDraft.base);
            const period = cachedManagerDraft.base.statement.billingMonth;
            if (manageYear !== 'all' && manageYear !== period?.slice(0, 4) || manageMonth !== 'all' && manageMonth !== period?.slice(5)) {
                manageYear = period?.slice(0, 4) ?? 'all';
                manageMonth = period?.slice(5) ?? 'all';
            }
        }
        renderCachedManager();
        return;
    }
    if (cachedManagerDirty() && cachedManagerDraft && canWriteOnline()) {
        const intent = cachedManagerDraft, vault = liveVault;
        const year = statementBucket(intent.base.statement.billingMonth);
        const scoped = managerScoped();
        // Imports and an online edit already own the ordinary working collection.
        // Keep the intent visible, without replacing those drafts.
        const verified = scoped ? (pending().length ? null : scopedReportSource('manage', analysisSourceProvider?.() ?? null, () => ({ years: [year] })).source?.records ?? null) : vault.readonlyRecords();
        const matches = verified?.filter(r => r.id === intent.base.id) ?? [];
        if (!verified || !scoped && !statements.some(s => savedIds.get(s) === intent.base.id) || pending().some(s => savedIds.get(s) === intent.base.id) || matches.length !== 1 || !sameImportBase(intent.base, matches[0])) {
            intent.status = !verified ? '明細の最新確認後に保存できます。' : '明細が別端末で更新または削除されました。入力を保持しています。変更を取り消して最新情報を確認してください。';
            activeAnalysisDrilldown = null;
            clearCachedManagerDom();
            $('manage-list-count').textContent = '1件';
            $('manage-list').append(createStatementEntry(0, false, { record: { ...intent.base, statement: intent.statement }, selected: true, select: () => { } }));
            $('manage-empty').classList.add('hidden');
            $('manage-content').classList.remove('hidden');
            $('manage-manual-zero-open').disabled = true;
            renderManagerDetail(intent.statement, intent.base);
            return;
        }
        if (scoped)
            replaceCloudRecords(structuredClone([...verified]), false, true);
        const i = statements.findIndex(s => savedIds.get(s) === intent.base.id);
        if (i < 0)
            throw new Error('確認済みの編集対象が見つかりません。');
        const latest = matches[0], draft = intent.statement;
        savedIds.set(draft, latest.id);
        savedFingerprints.set(draft, statementWorkingFingerprint(latest.statement));
        importedSignatures.set(draft, statementSignature(latest.statement));
        if (latest.originalId)
            originalSaved.add(draft);
        if (scoped)
            scopedStatementBases.set(draft, structuredClone(latest));
        statements.splice(i, 1, draft);
        activeIndex = i;
        managerRequestedId = null;
        if (!activeAnalysisDrilldown && (!filteredStatementIndices([draft], manageYear, manageMonth, manageProvisionalOnly).includes(0))) {
            manageYear = latest.statement.billingMonth?.slice(0, 4) ?? 'all';
            manageMonth = latest.statement.billingMonth?.slice(5) ?? 'all';
            manageProvisionalOnly = false;
        }
        cachedManagerDraft = null;
    }
    else if (!cachedManagerDirty())
        cachedManagerDraft = null;
    $('manage-manual-zero-open').disabled = false;
    const request = activeAnalysisDrilldown, base = (request || managerScoped()) ? analysisSourceProvider?.() ?? null : null;
    // A dirty scoped editor pins its displayed snapshot until saved or discarded.
    // Background rerenders must not replace mutable inputs with a fresh read.
    const keepDrafts = managerScoped() && pending().length > 0;
    const scoped = managerScoped() ? (keepDrafts && base
        ? { source: { ...base, records: statements.flatMap(s => { const record = scopedStatementBases.get(s); return record ? [record] : []; }) } }
        : scopedReportSource('manage', base, managerYearSelection)) : null;
    if (scoped && !scoped.source) {
        $('manage-list-count').textContent = '—';
        $('manage-content').classList.add('hidden');
        $('manage-empty').classList.remove('hidden');
        $('manage-empty').querySelector('h3').textContent = '年度明細を取得してください';
        const message = div('empty-list', scoped.status ?? '年度明細を取得中…');
        message.setAttribute('role', 'status');
        if (scoped.status && scoped.status !== '年度明細を取得中…' && scoped.retry) {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'secondary-action';
            retry.textContent = '再試行';
            retry.addEventListener('click', scoped.retry);
            message.append(retry);
        }
        $('manage-list').replaceChildren(message);
        syncManagerPeriod?.();
        return;
    }
    if (scoped?.source && !keepDrafts) {
        replaceCloudRecords(structuredClone([...scoped.source.records]), false, true);
    }
    if (managerRequestedId) {
        const index = statements.findIndex(s => savedIds.get(s) === managerRequestedId);
        managerRequestedId = null;
        if (index >= 0)
            activeIndex = index;
        else
            toast('明細が見つかりません。OneDriveを更新してください。');
    }
    const source = request ? (scoped?.source ?? base) : null;
    const seed = analysisDrilldownSeed;
    analysisDrilldownSeed = null;
    let context = null;
    if (request && source) {
        // Reuse the just-rendered analysis reports only when all mutable inputs
        // remain exactly the same; otherwise build a fresh per-render context.
        const sameSource = seed && seed.source.records === source.records &&
            JSON.stringify([seed.source.assets, seed.source.rules, seed.source.categories, seed.source.payroll, seed.source.currentPeriod, seed.source.currentDay]) ===
                JSON.stringify([source.assets, source.rules, source.categories, source.payroll, source.currentPeriod, source.currentDay]);
        if (sameSource && request.periods.every(p => seed.reports.has(p)))
            context = { source, reports: seed.reports };
        else {
            const prepared = prepareMonthlyReports(source.records);
            context = { source, reports: new Map(request.periods.map(p => [p, monthlyReport(p, source, prepared)])) };
        }
    }
    const indices = renderManagerFilters(context);
    $('manage-list-count').textContent = `${indices.length}件`;
    const managerList = $('manage-list');
    if (!indices.includes(activeIndex))
        activeIndex = indices[0] ?? -1;
    managerList.replaceChildren();
    for (const index of indices)
        managerList.append(createStatementEntry(index, false));
    if (!indices.length)
        managerList.append(div('empty-list', activeAnalysisDrilldown ? 'この条件に一致する明細はありません。' : manageProvisionalOnly ? '暫定明細はありません。' : statements.length ? 'この年月の明細はありません。' : '明細がありません。'));
    const s = indices.includes(activeIndex) ? active() : undefined;
    const empty = $('manage-empty');
    empty.classList.toggle('hidden', !!s);
    empty.querySelector('h3').textContent = indices.length ? '編集する明細を選択してください' : '該当する明細がありません';
    $('manage-content').classList.toggle('hidden', !s);
    if (!s) {
        $('manage-clear-changes').hidden = true;
        $('manage-clear-changes').disabled = true;
        return;
    }
    renderManagerDetail(s);
}
function updateCachedManagerEditState(s, cached) {
    $('manage-clear-changes').hidden = !cachedManagerDirty();
    $('manage-clear-changes').disabled = !cachedManagerDirty() || batchBusy || filesBusy || confirmationPending();
    $('manage-confirm-statement').classList.add('hidden');
    $('manage-save').disabled = true;
    const errors = displayIssues(s, cached), assets = displayCache()?.assets ?? (liveVault?.unlocked ? liveVault.assetSettings() : null);
    $('manage-points').querySelector('strong').textContent = s.cardId && !errors.length ? formatPoints(statementPoints(s, assets?.cardPreferences)) : '—';
    const message = cachedManagerDraft?.status ?? (errors.length ? `要確認：${errors.join(' / ')}` : '');
    $('manage-validation').textContent = message;
    $('manage-validation').hidden = !message;
}
/** Mobile rows are text until an explicit, isolated edit is requested. The
 * existing statement draft and guarded OneDrive save remain the only write path. */
function openManagerRowDialog(s, row, fields, opener, cached) {
    if (managerRowDialog || document.querySelector('dialog[open]') || !window.matchMedia('(max-width:800px)').matches)
        return;
    const epoch = lockSequence, vault = liveVault, baseline = statementWorkingFingerprint(s);
    const valid = () => epoch === lockSequence && liveVault === vault && managerWorkingStatement() === s && s.rows.includes(row) && statementWorkingFingerprint(s) === baseline && !$('manage-view').classList.contains('hidden') && !batchBusy && !filesBusy && !cloudRefreshing && !openingCompletion && !revisionBusy && !confirmationPending() && !conflictStorageYears.has(s) && !cached?.storageYear && (cached ? cacheOnly() && !!displayCache() : canWriteOnline() && savedIds.has(s) && !liveVault?.hasPendingYearBatch);
    if (!valid())
        return;
    const directSave = !cached && !hasUnsavedChanges(s);
    const dialog = document.createElement('dialog');
    dialog.id = 'manage-row-dialog';
    dialog.className = 'finance-modal manage-row-dialog';
    dialog.setAttribute('aria-labelledby', 'manage-row-dialog-title');
    const form = document.createElement('form');
    form.className = 'manage-row-form';
    form.autocomplete = 'off';
    form.noValidate = true;
    const title = document.createElement('h2');
    title.id = 'manage-row-dialog-title';
    title.textContent = '取引明細を編集';
    const head = div('finance-modal-head'), x = document.createElement('button');
    x.type = 'button';
    x.className = 'finance-modal-x';
    x.textContent = '×';
    x.setAttribute('aria-label', '閉じる');
    head.append(title, x);
    form.append(head);
    const inputs = fields.map(field => {
        const label = document.createElement('label');
        label.textContent = field.getAttribute('aria-label');
        const input = document.createElement('input');
        input.type = field.type;
        input.inputMode = field.inputMode;
        input.value = field.value;
        input.autocomplete = 'off';
        input.setAttribute('aria-label', label.textContent ?? '');
        label.append(input);
        form.append(label);
        return input;
    });
    const error = div('manage-row-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    form.append(error);
    const actions = div('finance-modal-actions'), cancel = document.createElement('button'), save = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'secondary-action';
    cancel.textContent = 'キャンセル';
    save.type = 'submit';
    save.className = 'save-action';
    save.textContent = directSave ? '保存' : '変更を反映';
    actions.append(cancel, save);
    form.append(actions);
    dialog.append(form);
    document.body.append(dialog);
    const close = () => { if (managerRowDialog?.close !== close)
        return; managerRowDialog = null; unbind(); for (const field of inputs)
        field.value = ''; if (dialog.open)
        dialog.close(); dialog.remove(); if (opener.isConnected)
        opener.focus({ preventScroll: true }); };
    const initialValues = inputs.map(input => input.value);
    const unbind = bindModalDismiss(dialog, close);
    managerRowDialog = { close, valid, dirty: () => inputs.some((input, index) => input.value !== initialValues[index]) };
    x.addEventListener('click', close);
    cancel.addEventListener('click', close);
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (!valid()) {
            close();
            operationResult('明細の状態が変わりました。再度編集してください。', 'warn');
            return;
        }
        const date = inputs[0], amount = inputs[2], raw = amount.value.trim();
        const message = !validDate(date.value) ? '有効な利用日を選択してください' : !/^-?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(raw) || !Number.isSafeInteger(Number(raw.replace(/,/g, ''))) ? '金額は有効な整数で入力してください' : '';
        if (message) {
            error.textContent = message;
            error.hidden = false;
            (!validDate(date.value) ? date : amount).focus();
            return;
        }
        const values = inputs.map(input => input.value);
        close();
        fields.forEach((field, index) => { field.value = values[index]; field.dispatchEvent(new Event('change')); });
        if (directSave && hasUnsavedChanges(s))
            void saveEditedStatement(s, true);
        else
            render();
    });
    dialog.showModal();
    inputs[0]?.focus({ preventScroll: true });
}
function renderManagerDetail(s, cached, cachedMatches) {
    renderCardOptions(s);
    const yearConflict = cached ? cached.storageYear !== undefined : conflictStorageYears.has(s), scopedMode = managerScoped();
    const editBusy = batchBusy || filesBusy || !!liveVault?.hasPendingYearBatch || (cached ? !cacheOnly() : cloudRefreshing || !!openingCompletion || !liveVault?.unlocked);
    $('manage-card').disabled = editBusy || yearConflict || s.sourceKind === 'manual';
    const recoveryButton = $('manage-resolve-year');
    recoveryButton.classList.toggle('hidden', !yearConflict);
    recoveryButton.disabled = !!cached || batchBusy || filesBusy || cloudRefreshing || revisionBusy || !!liveVault?.hasPendingYearBatch;
    $('manage-month').previousElementSibling.textContent = s.sourceKind === 'manual' ? '支払月' : '請求月';
    $('manage-month').setAttribute('aria-label', `${s.sourceKind === 'manual' ? '支払月' : '請求月'}（登録後は変更不可）`);
    $('manage-month').textContent = formatMonth(s.billingMonth, '未取得');
    const payment = $('manage-payment');
    const zero = isZeroUsage(s);
    payment.value = zero ? '' : s.paymentDate ?? '';
    payment.hidden = zero;
    $('manage-no-payment').hidden = !zero;
    payment.disabled = zero || yearConflict || editBusy;
    const basis = $('manage-confirmation-basis');
    basis.hidden = s.confirmationBasis !== 'publication';
    basis.textContent = basis.hidden ? '' : '確定（カード設定による判定）';
    const adjustment = $('manage-debit-adjustment');
    adjustment.hidden = zero || s.statedTotal === null || !!activeAnalysisDrilldown;
    adjustment.open = !!s.debitAdjustment;
    $('manage-debit-original').textContent = yen(s.statedTotal);
    const debit = $('manage-debit-amount'), note = $('manage-debit-note');
    debit.value = s.debitAdjustment ? String(s.debitAdjustment.amount) : '';
    note.value = s.debitAdjustment?.note ?? '';
    $('manage-debit-difference').textContent = yen((debitTotal(s) ?? 0) - (s.statedTotal ?? 0));
    debit.disabled = note.disabled = $('manage-debit-clear').disabled = editBusy || yearConflict || zero || s.statedTotal === null;
    const originalButton = $('manage-original-download');
    const savedId = savedIds.get(s);
    const hasOriginal = !cached && !!savedId && !!liveVault?.unlocked && (scopedMode ? originalSaved.has(s) : liveVault.readonlyRecords().some(record => record.id === savedId && !!record.originalId));
    originalButton.classList.toggle('hidden', !hasOriginal);
    originalButton.disabled = batchBusy || filesBusy || !hasOriginal || yearConflict;
    originalButton.title = hasOriginal ? '復号したPDFが端末のダウンロード先に保存されます。' : '';
    $('manage-add-row').disabled = editBusy || !!activeAnalysisDrilldown || isZeroUsage(s) || yearConflict;
    $('manage-delete').disabled = !!cached || batchBusy || filesBusy || yearConflict;
    if (cached)
        updateCachedManagerEditState(s, cached);
    else
        updateManagerEditState(s);
    const saveButton = $('manage-save');
    saveButton.textContent = '保存';
    if (editBusy)
        saveButton.disabled = true;
    if (yearConflict) {
        $('manage-validation').hidden = false;
        $('manage-validation').textContent = 'この明細は集計対象外です。保存年度ごとの明細を確認し、保持する明細を選択してください。';
        $('manage-save').disabled = true;
        $('manage-clear-changes').disabled = true;
    }
    for (const [key, id, label] of [['usedOn', 'manage-sort-date', '利用日'], ['amount', 'manage-sort-amount', '当月請求額']])
        renderStatementSortControl(id, label, manageSort?.key === key ? manageSort.direction : null);
    const body = $('manage-rows');
    body.replaceChildren();
    if (isZeroUsage(s)) {
        const tr = document.createElement('tr'), td = document.createElement('td');
        td.colSpan = 5;
        td.textContent = (s.sourceKind === 'manual' ? '請求0円・取引なし（手動登録）' : '請求0円・取引なし（PDF確認済み）');
        tr.append(td);
        body.append(tr);
        return;
    }
    // Sorting is display-only: deletions must continue to address original row indices.
    const matchingRows = cached ? cachedMatches : activeAnalysisDrilldown ? drilldownRows.get(savedIds.get(s) ?? '') : null;
    const visibleRows = s.rows.map((row, index) => ({ row, index, usedOn: row.usedOn, amount: row.amount }))
        .filter(item => !activeAnalysisDrilldown || matchingRows?.has(item.row.id));
    const snapshot = cached ? displayCache() : null;
    const present = snapshot ? merchantPresentation(sortedRules(snapshot.rules.rules), listCategories(snapshot.rules)) : merchantPresentation();
    for (const { row } of orderedPreviewRows(visibleRows, manageSort)) {
        const meta = present(row, s);
        const tr = document.createElement('tr');
        tr.className = 'manage-transaction-row';
        const editorFields = [];
        const fields = [
            [row.usedOn, '利用日', (value, input) => {
                    const next = value.trim().replace(/\//g, '-');
                    if (!validDate(next)) {
                        toast('有効な利用日を選択してください');
                        input.value = row.usedOn;
                        return;
                    }
                    if (next === row.usedOn)
                        return;
                    row.usedOn = next;
                    markManagerInlineDirty(s);
                }],
            [meta.name, '利用先', (value, input) => {
                    const requested = value.trim();
                    const defaultDisplay = displayMerchant(row.merchant, s.cardId, snapshot?.rules.rules ?? rules());
                    const previous = row.merchantOverride;
                    if (!requested || requested === defaultDisplay)
                        delete row.merchantOverride;
                    else
                        row.merchantOverride = requested;
                    const presentation = present(row, s);
                    input.value = presentation.name;
                    if (previous === row.merchantOverride)
                        return;
                    const control = input.closest('.manage-merchant-control');
                    if (control)
                        updateManagerMerchantMetadata(control, row, presentation, s, yearConflict);
                    markManagerInlineDirty(s);
                }],
            [row.amount.toLocaleString('ja-JP'), '金額', (value, input) => {
                    if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value.trim())) {
                        toast('金額は整数で入力してください');
                        input.value = row.amount.toLocaleString('ja-JP');
                        return;
                    }
                    const next = Number(value.replace(/,/g, ''));
                    if (!Number.isSafeInteger(next)) {
                        toast('金額が大きすぎます');
                        input.value = row.amount.toLocaleString('ja-JP');
                        return;
                    }
                    if (next === row.amount)
                        return;
                    row.amount = next;
                    markManagerInlineDirty(s);
                }],
            [row.description ?? '', '補足', value => {
                    const next = value.trim();
                    if (next === (row.description ?? ''))
                        return;
                    row.description = next;
                    markManagerInlineDirty(s);
                }],
        ];
        for (const [value, aria, update] of fields) {
            const td = document.createElement('td');
            td.dataset.label = aria;
            const field = makeInput(value, aria === '金額' ? 'numeric-input' : '', (v, input) => { if (cached ? cachedManagerDraft?.statement === s && !!displayCache() && !input.disabled : active() === s && canWriteOnline()) {
                update(v, input);
                if (cached)
                    input.defaultValue = input.value;
            } }, aria);
            if (cached)
                field.defaultValue = field.value;
            field.disabled = editBusy || yearConflict;
            field.classList.add('manage-inline-input');
            editorFields.push(field);
            const read = div('manage-row-read', aria === '金額' ? yen(row.amount) : field.value);
            field.addEventListener('change', () => { read.textContent = aria === '金額' ? yen(row.amount) : field.value; });
            if (aria === '利用先') {
                const cell = div('manage-merchant-control manage-merchant-quiet');
                const main = div('manage-merchant-main');
                main.append(field, read);
                cell.append(main);
                updateManagerMerchantMetadata(cell, row, meta, s, yearConflict || !!cached);
                td.append(cell);
            }
            else
                td.append(field, read);
            tr.append(td);
            if (aria === '金額')
                td.classList.add('amount-cell');
        }
        const td = document.createElement('td');
        td.dataset.label = '操作';
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'manage-row-delete quiet-action';
        remove.textContent = '削除';
        remove.setAttribute('aria-label', 'この取引を削除');
        remove.title = 'この取引を削除';
        remove.disabled = editBusy || yearConflict;
        remove.addEventListener('click', () => {
            if (batchBusy || filesBusy || managerWorkingStatement() !== s || (!cached && cloudRefreshing) || !cacheOnly() && !canWriteOnline())
                return;
            const index = s.rows.findIndex(entry => entry.id === row.id);
            if (index < 0)
                return;
            s.rows.splice(index, 1);
            markDirty(s);
            $('manage-clear-changes').focus();
        });
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'manage-row-edit';
        edit.textContent = '編集';
        edit.setAttribute('aria-label', `${meta.name}の取引を編集`);
        edit.disabled = editBusy || yearConflict || (!cached && !savedIds.has(s));
        edit.addEventListener('click', () => openManagerRowDialog(s, row, editorFields, edit, cached));
        td.append(remove, edit);
        tr.append(td);
        body.append(tr);
    }
}
function updateRuleCategoryVisual() {
    const selected = $('rule-category').value;
    const category = categoryById(selected, cacheOnly() ? listCategories(displayCache().rules) : categories());
    const dot = $('rule-category-dot');
    dot.style.setProperty('--category-color', category?.hex ?? '#718096');
    dot.classList.toggle('is-empty', !category);
}
function fillRuleCategoryOptions() {
    const select = $('rule-category');
    const selected = select.value, previousLabel = select.selectedOptions[0]?.textContent, wasDirty = ruleFormHasChanges();
    const definitions = cacheOnly() ? listCategories(displayCache().rules) : categories();
    select.replaceChildren(new Option('分類しない', ''));
    for (const category of definitions) {
        const color = PALETTE.find(item => item.id === category.color);
        const option = new Option(`${category.name}（${color?.name ?? '灰'}）`, category.id);
        option.style.color = color?.hex ?? '';
        select.add(option);
    }
    if (selected && (ruleRecoveryBase || cachedRuleOriginal || wasDirty) && !definitions.some(category => category.id === selected)) {
        select.add(new Option((ruleRecoveryBase ? listCategories(ruleRecoveryBase.document).find(category => category.id === selected)?.name : previousLabel) ?? '更新前のカテゴリー', selected));
    }
    select.value = [...select.options].some(option => option.value === selected) ? selected : '';
    // A category removed by a saved category operation is not a user edit of the rule.
    if (selected !== select.value && ruleEditorBaseline !== null) {
        const baseline = JSON.parse(ruleEditorBaseline);
        if (baseline.category === selected) {
            baseline.category = select.value;
            ruleEditorBaseline = JSON.stringify(baseline);
        }
    }
    updateRuleCategoryVisual();
}
function currentRuleMode() { return (document.querySelector('input[name="rule-mode-choice"]:checked')?.value ?? 'exact'); }
function syncRuleModeRadios() {
    const mode = $('rule-mode').value;
    document.querySelectorAll('input[name="rule-mode-choice"]').forEach(radio => {
        radio.checked = radio.value === mode;
    });
}
function rulePatternInputs() {
    return Array.from($('rule-pattern-alternatives').querySelectorAll('input[data-rule-alternative]'));
}
function renderRulePatternAlternatives(values) {
    const container = $('rule-pattern-alternatives');
    container.replaceChildren();
    for (const value of values) {
        const row = div('rule-pattern-row');
        const input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 200;
        input.value = value;
        input.placeholder = '追加の利用先名';
        input.dataset.ruleAlternative = 'true';
        input.autocomplete = 'off';
        input.setAttribute('autocapitalize', 'off');
        input.setAttribute('autocorrect', 'off');
        input.spellcheck = false;
        // Explicit 1Password opt-out: this is a merchant string, never a credential.
        input.setAttribute('data-1p-ignore', 'true');
        input.setAttribute('aria-label', '追加の利用先名');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'rule-pattern-remove quiet-action';
        remove.textContent = '削除';
        remove.setAttribute('aria-label', 'この利用先を削除');
        remove.addEventListener('click', () => { row.remove(); $('rule-pattern-add').disabled = rulePatternInputs().length >= 19; updateFixedRulePreview(); syncRuleReset(); });
        row.append(input, remove);
        container.append(row);
    }
    $('rule-pattern-add').disabled = values.length >= 19;
}
function addRulePatternAlternative() {
    const existing = rulePatternInputs();
    if (existing.length >= 19)
        return;
    renderRulePatternAlternatives([...existing.map(item => item.value), '']);
    const latest = rulePatternInputs();
    latest[latest.length - 1]?.focus();
}
let ruleEditorBaseline = null;
let ruleReturnToFixedCosts = false;
let ruleReturnToManager = null;
function setRuleReturnToFixedCosts(on, manager = null) {
    ruleReturnToFixedCosts = on;
    ruleReturnToManager = manager;
    const back = $('rule-back-fixed-costs');
    back.hidden = !on && !manager;
    back.textContent = manager ? '明細管理に戻る' : '固定費管理に戻る';
}
let fixedRuleDraft;
let fixedDraftKey;
let fixedDraftMode = 'exact';
let fixedRouteSignature = '';
let splitRuleId = null;
let pickedMerchant = null;
function allRulePatternInputs() { return [$('rule-pattern'), ...rulePatternInputs()]; }
function historyHasRoom() { return allRulePatternInputs().some(input => !input.value.trim()) || rulePatternInputs().length < 19; }
const ruleToday = () => { const d = new Date(); return `${localMonth()}-${String(d.getDate()).padStart(2, '0')}`; };
function ruleSource() {
    if (cacheOnly())
        return cachedReportSource(s => homeYearSelection(s.assets, openingDay(), true)).source;
    const source = analysisSourceProvider?.() ?? null, vault = liveVault;
    if (!source || vault?.hasCompleteRecords !== false)
        return source;
    const cached = vault.cachedDisplayYears(homeYearSelection(vault.assetSettings(), ruleToday(), true));
    return cached ? { ...source, records: cached.records } : null;
}
function applyFixedRuleFields(fixed, key, mode = 'exact') {
    fixedRuleDraft = fixed;
    fixedDraftKey = fixed ? key : undefined;
    fixedDraftMode = mode;
    const state = fixed ? ruleFixedState(fixed, ruleToday()) : 'active';
    const saved = !!fixed && (!!fixed.legacyId || !!cachedRuleOriginal?.fixedCost || !!ruleRecoveryBase?.document.rules.some(r => r.id === editingRuleId && r.fixedCost));
    const checkbox = $('rule-fixed-cost');
    checkbox.checked = !!fixed;
    checkbox.disabled = false;
    $('rule-fixed-aggregation').value = fixed?.aggregation ?? 'regular';
    $('rule-fixed-frequency').value = fixed?.frequency ?? 'monthly';
    const select = $('rule-fixed-state'), ended = select.querySelector('option[value="ended"]');
    ended.hidden = ended.disabled = !saved;
    select.value = state === 'paused' ? 'paused' : state === 'ended' && saved ? 'ended' : 'active';
    updateFixedRulePreview();
}
function fixedRuleForDraft(rule) {
    const on = $('rule-fixed-cost').checked;
    // Clearing the flag removes fixed-cost metadata only; ending a contract keeps its history.
    if (!on)
        return undefined;
    const state = $('rule-fixed-state').value;
    const usage = $('rule-fixed-aggregation').value === 'usage';
    const frequency = usage ? 'monthly' : $('rule-fixed-frequency').value;
    const draft = editRuleFixedDraft(rule, fixedRuleDraft, fixedDraftKey, state, frequency, ruleToday(), ruleSource(), fixedDraftMode);
    if (usage)
        draft.aggregation = 'usage';
    else
        delete draft.aggregation;
    return draft;
}
function updateFixedRulePreview() {
    const on = $('rule-fixed-cost').checked;
    $('rule-fixed-fields').hidden = !on;
    $('rule-fixed-state-choice').hidden = !on;
    const usage = $('rule-fixed-aggregation').value === 'usage';
    $('rule-fixed-frequency-choice').hidden = usage;
    $('rule-fixed-frequency').disabled = usage;
    syncFixedRoute(on ? baseRule() : null);
    const history = $('rule-history-evidence'), scope = $('rule-card').value;
    const name = normalizeMerchant(pickedMerchant?.item.merchant ?? '');
    if (pickedMerchant && ![$('rule-pattern'), ...rulePatternInputs()].some(input => normalizeMerchant(input.value) === name))
        pickedMerchant = null;
    const picked = pickedMerchant;
    const item = picked ? (scope === picked.scope ? picked.item : recentMerchants(historyStatements(), { cardId: scope, merchant: name, period: recentPeriod })[0]) : undefined;
    history.hidden = !on && !picked;
    history.textContent = !picked ? '' : !item ? '履歴の利用実績：未取得' : `履歴の直近利用：${formatYen(item.amount, 0, '金額不明')}（${formatDate(item.lastDate, '利用日不明')}）`;
    if (!on)
        return;
    const evidence = cacheOnly() ? cachedReportSource(s => homeYearSelection(s.assets, openingDay(), true)) : scopedReportSource('rule-evidence', analysisSourceProvider?.() ?? null, vault => homeYearSelection(vault.assetSettings(), ruleToday(), true));
    if (evidence.status) {
        history.textContent = evidence.status;
        if (evidence.retry && evidence.status !== '年度明細を取得中…') {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'secondary-action';
            retry.textContent = '再試行';
            retry.addEventListener('click', evidence.retry);
            history.append(' ', retry);
        }
        return;
    }
    const rule = proposedRule(), source = ruleSource();
    history.textContent = !rule || !fixedRuleEligible(rule) ? (!$('rule-fixed-route').hidden ? '固定費にする利用先条件を選択してください。' : '固定費の利用先条件を確認してください。') : !source ? '金額は確定明細から自動取得します。' : (() => {
        if (rule.fixedCost?.aggregation === 'usage') {
            const result = ruleUsageSummary(source, rule, ruleToday());
            return result.average === null ? '利用実績：明細未取得・照合不可' : `月額見込み：${yen(result.average)}（直近3か月のうち確認済み${result.sampleCount}か月）`;
        }
        const charge = ruleFixedCharge(source, rule, ruleToday());
        return charge ? `${charge.previousRoute ? '変更前の実績による見込み' : '直近の利用実績'}：${yen(charge.amount)}（${formatDate(charge.usedOn)}）` : '明細未取得・照合不可。金額は確定明細から自動取得します。';
    })();
}
function ruleFormFingerprint() {
    const form = $('rules-form');
    return JSON.stringify([...form.querySelectorAll('input,select,textarea')]
        .map((field, index) => [field.id || field.name || String(index), field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio') ? field.checked : field.value]));
}
/** Compare the inputs that can actually be saved, not mirrored controls, empty
 * alternative rows, or inactive fixed-cost fields. Raw fingerprints remain for
 * async confirmation/recovery guards. */
function ruleDraftSnapshot() {
    const val = (id) => $(id).value;
    const checked = (id) => $(id).checked;
    const fixed = checked('rule-fixed-cost');
    return JSON.stringify({ patterns: [$('rule-pattern'), ...rulePatternInputs()].map(f => f.value.trim()).filter(Boolean),
        mode: currentRuleMode(), card: val('rule-card'), category: val('rule-category'), name: val('rule-display-name').trim(),
        priority: val('rule-priority'), enabled: checked('rule-enabled'), fixed,
        aggregation: fixed ? val('rule-fixed-aggregation') : '', frequency: fixed && val('rule-fixed-aggregation') !== 'usage' ? val('rule-fixed-frequency') : '', state: fixed ? val('rule-fixed-state') : '',
        route: fixed && !$('rule-fixed-route').hidden ? val('rule-fixed-pattern').trim() : null });
}
function ruleFormHasChanges() { return ruleEditorBaseline !== null && ruleDraftSnapshot() !== ruleEditorBaseline; }
function syncRuleReset() { const dirty = ruleFormHasChanges(); const button = $('rule-reset'); button.hidden = !dirty && !editingRuleId && !ruleReturnToFixedCosts && !ruleReturnToManager; button.textContent = dirty ? '変更を取り消す' : '編集を終了'; }
function resetRuleEditor(keepReturn = false) {
    if (!keepReturn)
        setRuleReturnToFixedCosts(false);
    ruleRecoveryBase = undefined;
    cachedRuleOriginal = null;
    cachedFixedRuleTarget = null;
    editingRuleId = null;
    pickedMerchant = null;
    splitRuleId = null;
    fixedRouteSignature = '';
    $('rules-editor-title').textContent = '新しいルール';
    $('rules-form').reset();
    document.querySelector("#rules-form .rules-advanced").open = false;
    syncRuleModeRadios();
    renderRulePatternAlternatives([]);
    $('rule-card').value = '';
    $('rule-category').value = '';
    updateRuleCategoryVisual();
    $('rule-priority').value = '100';
    $('rule-enabled').checked = true;
    $('rule-save').textContent = '保存';
    applyFixedRuleFields(undefined);
    ruleEditorBaseline = ruleDraftSnapshot();
    syncRuleReset();
}
function finishRuleEditor() {
    const visible = !$('rules-view').classList.contains('hidden');
    const returnToCosts = ruleReturnToFixedCosts && visible, returnToManager = visible ? ruleReturnToManager : null;
    resetRuleEditor();
    if (returnToManager)
        returnToManager();
    else if (returnToCosts)
        showView('subscriptions');
}
async function allowRuleReplacement() {
    const epoch = lockSequence, vault = liveVault, cache = startupDisplay, baseline = ruleFormFingerprint(), editor = editingRuleId;
    if ((!canWriteOnline() && !cacheOnly()) || rulesBusy || confirmationPending())
        return false;
    if (ruleFormHasChanges() && !await requestConfirmation({ owner: ordinaryConfirmationOwner, title: '未保存のルールを破棄しますか？', message: '入力した内容は保存されません。', acceptLabel: '破棄する', cancelLabel: '編集を続ける', destructive: true }))
        return false;
    return epoch === lockSequence && (canWriteOnline() && liveVault === vault || cacheOnly() && startupDisplay === cache) && !rulesBusy && editingRuleId === editor && ruleFormFingerprint() === baseline;
}
async function editRuleWithGuard(rule) {
    if (editingRuleId === rule.id && ruleFormHasChanges())
        return; // already editing: retain the draft
    if (!await allowRuleReplacement())
        return;
    if (JSON.stringify((cacheOnly() ? displayCache().rules.rules : rules()).find(x => x.id === rule.id)) !== JSON.stringify(rule))
        return;
    populateRuleEditor(rule);
}
function populateRuleEditor(rule, fixed, sourceKey, isNew = false, fromFixedCosts = false, fromManager = false) {
    setRuleReturnToFixedCosts(fromFixedCosts);
    // Preserve the displayed rule's baseline even if a clean editor is refreshed before typing.
    cachedFixedRuleTarget = null;
    cachedRuleOriginal = !isNew && cacheOnly() ? structuredClone(rule) : null;
    ruleRecoveryBase = isNew || cachedRuleOriginal ? undefined : liveVault?.captureRuleEditBase();
    editingRuleId = isNew ? null : rule.id;
    pickedMerchant = null;
    splitRuleId = null;
    fixedRouteSignature = '';
    document.querySelector('#rules-form .rules-advanced').open = false;
    $('rules-editor-title').textContent = isNew ? '新しいルール' : 'ルールの編集';
    $('rule-pattern').value = rule.pattern;
    renderRulePatternAlternatives(rule.patterns ?? []);
    $('rule-mode').value = rule.mode;
    syncRuleModeRadios();
    $('rule-display-name').value = rule.displayName;
    $('rule-card').value = rule.cardId ?? '';
    fillRuleCategoryOptions();
    $('rule-category').value = rule.categoryId ?? '';
    updateRuleCategoryVisual();
    $('rule-priority').value = String(rule.priority);
    $('rule-enabled').checked = rule.enabled;
    $('rule-save').textContent = '保存';
    // Normal rule editing must not implicitly turn a legacy contract into a
    // fixed-cost draft. The dedicated fixed-cost entry point supplies that draft.
    applyFixedRuleFields(fixed ?? rule.fixedCost, sourceKey ?? (fixedRuleEligible(rule) ? fixedRuleKey(rule) : undefined), rule.mode);
    ruleEditorBaseline = ruleDraftSnapshot();
    syncRuleReset();
    if (!fromManager)
        $('rule-pattern').focus();
    $('rules-form').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function baseRule() {
    const patterns = [$('rule-pattern').value, ...rulePatternInputs().map(input => input.value)].map(p => p.trim()).filter(Boolean); /* finance-v147 */
    const pattern = patterns[0] ?? '';
    if (patterns.length > 20 || patterns.some(p => p.length > 200) ||
        new Set(patterns.map(normalizeMerchant)).size !== patterns.length)
        return null;
    const displayName = $('rule-display-name').value.trim();
    const priority = Number($('rule-priority').value);
    if (!normalizeMerchant(pattern) || !Number.isSafeInteger(priority) || priority < 0 || priority > 1000)
        return null;
    const rule = { id: editingRuleId ?? 'preview-rule', pattern, ...(patterns.length > 1 ? { patterns: patterns.slice(1) } : {}), mode: currentRuleMode(),
        displayName, cardId: $('rule-card').value || null, enabled: $('rule-enabled').checked, priority,
        categoryId: ($('rule-category').value || null) };
    return rule;
}
/** A multi-merchant classification can nominate one contract without narrowing the saved classification. Card scope stays optional. */
function syncFixedRoute(rule) {
    const panel = $('rule-fixed-route'), merchant = $('rule-fixed-pattern');
    const show = !!rule && $('rule-fixed-cost').checked && !!rule.patterns?.length && !fixedRuleDraft;
    panel.hidden = !show;
    merchant.disabled = !show;
    if (!show || !rule) {
        fixedRouteSignature = '';
        merchant.value = '';
        $('rule-fixed-pattern-options').replaceChildren();
        return;
    }
    const names = [rule.pattern, ...(rule.patterns ?? [])], signature = JSON.stringify(names);
    if (signature !== fixedRouteSignature) {
        fixedRouteSignature = signature;
        merchant.value = '';
        const options = $('rule-fixed-pattern-options');
        options.replaceChildren();
        for (const name of names) {
            const opt = document.createElement('option');
            opt.value = name;
            options.append(opt);
        }
    }
}
function proposedRule() {
    let rule = baseRule();
    if (!rule)
        return null;
    if (!$('rule-fixed-route').hidden) {
        const pattern = $('rule-fixed-pattern').value.trim();
        if (!pattern || ![rule.pattern, ...(rule.patterns ?? [])].some(p => normalizeMerchant(p) === normalizeMerchant(pattern)))
            return null;
        const { patterns: _patterns, ...base } = rule;
        rule = { ...base, pattern };
    }
    const fixed = fixedRuleForDraft(rule);
    if (fixed)
        rule.fixedCost = fixed;
    return rule;
}
/** Candidate and legacy entry points open the same rule editor, never a second price form. */
async function openCardFixedRule(target = {}) {
    const source = ruleSource();
    if (!source)
        return;
    const cached = cacheOnly();
    if (target.rule?.id === editingRuleId && ruleFormHasChanges() && (canWriteOnline() || cacheOnly()) && !rulesBusy && !confirmationPending()) {
        setRuleReturnToFixedCosts(true);
        showView('rules');
        return;
    }
    if (target.rule && !source.rules.some(r => r.id === target.rule.id))
        return;
    if (!await allowRuleReplacement())
        return;
    if (target.rule) {
        const current = ruleSource()?.rules.find(r => r.id === target.rule.id);
        if (!current)
            return;
        showView('rules');
        populateRuleEditor(current, undefined, undefined, false, true);
        return;
    }
    const current = ruleSource();
    if (!current)
        return;
    if (target.legacy && JSON.stringify(current.assets.fixedCosts?.find(x => x.id === target.legacy.id)) !== JSON.stringify(target.legacy))
        return;
    if (target.candidate && JSON.stringify(pendingCardSubscriptions(current, ruleToday()).find(x => x.key === target.candidate.key)) !== JSON.stringify(target.candidate))
        return;
    const { rule, fixed, key, isNew } = prepareCardFixedRule(current, ruleToday(), target);
    showView('rules');
    populateRuleEditor(rule, fixed, key, isNew, true);
    if (cached && (target.legacy || target.candidate))
        cachedFixedRuleTarget = structuredClone(target);
}
function renderRules() {
    const unlocked = canWriteOnline(), cached = cacheOnly();
    $('rules-lock-message').classList.toggle('hidden', unlocked || cached);
    $('rules-workspace').classList.toggle('hidden', !unlocked && !cached);
    $('rules-form').inert = rulesBusy;
    $('rule-save').disabled = !unlocked || rulesBusy;
    $('rules-category-jump').disabled = (!unlocked && !cached) || rulesBusy;
    $('rules-pick-merchant').disabled = (!unlocked && !cached) || rulesBusy;
    if (categoryDraft && !$('rules-category-status').classList.contains('bad'))
        updateCategoryDraftStatus();
    if (!unlocked && !cached)
        return;
    fillRuleCategoryOptions();
    renderRuleList();
    if ($('recent-merchants-dialog').open)
        renderRecentMerchants();
    if ($('rule-fixed-cost').checked)
        updateFixedRulePreview();
}
function renderRuleList() {
    const snapshot = cacheOnly() ? displayCache() : null;
    if (!snapshot && !liveVault?.unlocked)
        return;
    const all = sortedRules(snapshot?.rules.rules ?? rules()), definitions = snapshot ? listCategories(snapshot.rules) : categories();
    const query = normalizeMerchant($('rules-search').value);
    const current = query ? all.filter(rule => [rule.pattern, ...(rule.patterns ?? []), rule.displayName].some(name => normalizeMerchant(name).includes(query))) : all;
    $('rules-list-count').textContent = query ? `${current.length}/${all.length}件` : `${all.length}件`;
    syncRuleReset();
    const list = $('rules-list');
    list.replaceChildren();
    if (!current.length)
        list.append(div('empty-list', query ? '該当するルールがありません。' : '利用先ルールはまだありません。'));
    for (const rule of current) {
        const item = div(`rules-item${rule.enabled ? '' : ' rules-disabled'}`);
        const top = div('rules-item-top'), main = div('rules-item-main');
        const heading = div('rules-item-heading');
        const patterns = [rule.pattern, ...(rule.patterns ?? [])].join(' / ');
        const name = div('rules-item-name', rule.displayName || patterns);
        heading.append(name);
        if (rule.displayName && rule.displayName !== patterns)
            heading.append(div('rules-item-source', patterns));
        main.append(heading);
        const card = rule.cardId ? cardDisplayName(rule.cardId) ?? rule.cardId : '全カード';
        const metaLine = div('rules-item-meta-line');
        const category = categoryById(rule.categoryId, definitions);
        metaLine.append(category ? categoryChip(category) : div('category-chip manage-uncategorized', '未分類'));
        const cardLabel = div('rules-item-meta rules-item-card', card);
        cardLabel.title = card;
        metaLine.append(cardLabel);
        if (rule.fixedCost && ruleFixedState(rule.fixedCost, ruleToday()) !== 'ended')
            metaLine.append(div('rules-item-meta', ruleFixedState(rule.fixedCost, ruleToday()) === 'paused' ? '固定費・停止中' : '固定費'));
        main.append(metaLine);
        top.append(main);
        item.append(top);
        const buttons = div('rules-item-actions');
        if (!rule.enabled)
            buttons.append(div('rules-tag', '無効'));
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'quiet-action';
        edit.textContent = '✎';
        edit.setAttribute('aria-label', '編集');
        edit.disabled = rulesBusy;
        edit.addEventListener('click', () => { if (canWriteOnline() || cacheOnly())
            void editRuleWithGuard(rule); });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'rules-remove quiet-action';
        remove.textContent = '削除';
        remove.disabled = !!snapshot || rulesBusy;
        remove.addEventListener('click', () => { if (!snapshot && canWriteOnline())
            void deleteRule(rule); });
        buttons.append(edit, remove);
        item.append(buttons);
        list.append(item);
    }
}
/** Edit the entire list in a modal; no cloud writes or main screen rerenders until Save. */
function openCategoryDialog() {
    if ((!canWriteOnline() && !cacheOnly()) || rulesBusy)
        return;
    categoryRecoveryBase = canWriteOnline() ? liveVault.captureRuleEditBase() : undefined;
    categoryBaseline = (cacheOnly() ? listCategories(displayCache().rules) : categories()).map(item => ({ ...item }));
    categoryDraft = [...categoryBaseline.filter(item => item.id.startsWith('cat-')).reverse(), ...categoryBaseline.filter(item => !item.id.startsWith('cat-'))].map(item => ({ ...item }));
    $('rules-category-name').value = '';
    $('rules-category-color').value = 'blue';
    renderCategoryDraft();
    $('categories-dialog').showModal();
}
function pendingCategory() {
    const name = $('rules-category-name').value.trim();
    return name ? { id: `cat-${crypto.randomUUID()}`, name, color: $('rules-category-color').value } : undefined;
}
function categoryPlan(pending = pendingCategory()) {
    if (!categoryDraft)
        return { upserts: [], removeIds: [] };
    return planCategoryBatch(categoryBaseline, (pending ? [pending, ...categoryDraft] : categoryDraft).slice().reverse());
}
function updateCategoryDraftStatus() {
    const status = $('rules-category-status');
    try {
        const changes = categoryPlan();
        const n = changes.upserts.length + changes.removeIds.length;
        status.textContent = n ? `未保存の変更：${n}件` : '';
        status.classList.remove('bad');
        $('categories-dialog-save').disabled = categorySaving || !canWriteOnline() || !categoryBatchChanged(changes);
    }
    catch (error) {
        status.textContent = error instanceof Error ? error.message : '入力を確認してください。';
        status.classList.add('bad');
        $('categories-dialog-save').disabled = true;
    }
}
function categoryColorPicker(value, label, disabled, onChange) {
    const picker = div('category-color-picker');
    picker.setAttribute('role', 'group');
    picker.setAttribute('aria-label', label);
    const options = div('category-color-options');
    const buttons = [];
    const paint = (id) => buttons.forEach((button, index) => button.setAttribute('aria-pressed', String(PALETTE[index]?.id === id)));
    for (const color of PALETTE) {
        const button = document.createElement('button');
        button.type = 'button';
        button.disabled = disabled;
        const dot = div('rules-category-dot');
        dot.setAttribute('aria-hidden', 'true');
        dot.style.setProperty('--category-color', color.hex);
        button.append(dot, document.createTextNode(color.name));
        button.addEventListener('click', () => { onChange(color.id); paint(color.id); });
        buttons.push(button);
        options.append(button);
    }
    picker.append(options);
    paint(value);
    return picker;
}
function renderCategoryDraft() {
    const box = $('rules-category-list');
    box.replaceChildren();
    if (!categoryDraft)
        return;
    for (const item of categoryDraft) {
        const row = div('rules-category-row');
        const name = document.createElement('input');
        name.type = 'text';
        name.maxLength = 60;
        name.value = item.name;
        name.setAttribute('aria-label', `${item.name}の名前`);
        name.addEventListener('input', () => { item.name = name.value; updateCategoryDraftStatus(); });
        const colorField = div('category-list-color');
        const dot = div('rules-category-dot');
        dot.setAttribute('aria-hidden', 'true');
        const select = document.createElement('select');
        select.setAttribute('aria-label', `${item.name}の色`);
        for (const color of PALETTE)
            select.add(new Option(color.name, color.id));
        select.value = item.color;
        select.disabled = categorySaving;
        const paint = () => dot.style.setProperty('--category-color', PALETTE.find(color => color.id === item.color)?.hex ?? '#718096');
        paint();
        select.addEventListener('change', () => { item.color = select.value; paint(); updateCategoryDraftStatus(); });
        colorField.append(dot, select);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'category-delete quiet-action';
        remove.textContent = '削除';
        remove.setAttribute('aria-label', `${item.name}を削除予定にする`);
        remove.addEventListener('click', () => { categoryDraft = categoryDraft.filter(c => c.id !== item.id); renderCategoryDraft(); });
        name.disabled = remove.disabled = categorySaving;
        row.append(name, colorField, remove);
        box.append(row);
    }
    if (!categoryDraft.length)
        box.append(div('empty-list', 'カテゴリーはありません。上から追加してください。'));
    $('rules-category-add').disabled = categorySaving;
    $('categories-dialog-cancel').disabled = categorySaving;
    $('categories-dialog-close').disabled = categorySaving;
    $('rules-category-name').disabled = categorySaving;
    const newColor = $('rules-category-color');
    $('rules-category-color-picker').replaceChildren(categoryColorPicker(newColor.value, '新しいカテゴリーの色', categorySaving, color => { newColor.value = color; newColor.dispatchEvent(new Event('change', { bubbles: true })); }));
    updateCategoryDraftStatus();
}
function addDraftCategory() {
    if (!categoryDraft || categorySaving)
        return;
    const input = $('rules-category-name');
    const name = input.value.trim();
    if (!name) {
        input.focus();
        $('rules-category-status').textContent = '追加するカテゴリー名を入力してください。';
        return;
    }
    categoryDraft.unshift(pendingCategory());
    input.value = '';
    renderCategoryDraft();
    input.focus();
}
async function closeCategoryDialog() {
    const dialog = $('categories-dialog');
    if (categorySaving || confirmationPending() || !dialog.open)
        return;
    const epoch = lockSequence, draft = categoryDraft, vault = liveVault, cached = cacheOnly();
    const snapshot = () => JSON.stringify([categoryDraft, categoryBaseline, $('rules-category-name').value, $('rules-category-color').value]);
    const baseline = snapshot();
    if (categoryDraft) {
        let changed = true;
        try {
            changed = categoryBatchChanged(categoryPlan());
        }
        catch {
            changed = true;
        }
        if (changed || $('rules-category-name').value.trim()) {
            if (!await requestConfirmation({ owner: ordinaryConfirmationOwner, parent: dialog, title: '未保存の変更を破棄しますか？',
                message: '保存していないカテゴリーの変更を破棄します。', acceptLabel: '破棄する', cancelLabel: '編集を続ける', destructive: true }))
                return;
            if (epoch !== lockSequence || (!canWriteOnline() && !cacheOnly()) || (!cached && vault !== liveVault) || categorySaving || !dialog.open || categoryDraft !== draft || snapshot() !== baseline)
                return;
        }
    }
    categoryDraft = null;
    categoryBaseline = [];
    categoryRecoveryBase = undefined;
    $('categories-dialog').close();
}
async function saveCategoryDialog() {
    if (categorySaving || rulesBusy || confirmationPending() || !liveVault?.unlocked || !canWriteOnline() || !categoryDraft)
        return;
    const pending = pendingCategory();
    let changes;
    try {
        changes = categoryPlan(pending);
    }
    catch (error) {
        updateCategoryDraftStatus();
        return;
    }
    if (!categoryBatchChanged(changes))
        return;
    if (!categoryRecoveryBase) {
        const current = categories();
        const touched = [...changes.upserts.map(c => c.id), ...changes.removeIds];
        if (touched.some(id => JSON.stringify(current.find(c => c.id === id)) !== JSON.stringify(categoryBaseline.find(c => c.id === id)))) {
            const status = $('rules-category-status');
            status.textContent = 'カテゴリーが更新されました。入力内容を確認し、最新情報から編集し直してください。';
            status.classList.add('bad');
            return;
        }
        categoryRecoveryBase = liveVault.captureRuleEditBase();
    }
    // Materialize the pending entry once, only after validating the entire batch.
    // On failure it stays in the draft with the same ID for retry/reconciliation.
    if (pending) {
        categoryDraft.unshift(pending);
        $('rules-category-name').value = '';
    }
    const vault = liveVault, originalBaseline = categoryBaseline, valid = confirmationContext();
    const fingerprint = () => JSON.stringify([categoryDraft, categoryBaseline, $('rules-category-name').value]);
    const submitted = fingerprint();
    categorySaving = true;
    rulesBusy = true;
    renderCategoryDraft();
    $('rules-category-status').textContent = '';
    showActivity('カテゴリーを保存中…', 'working');
    let saved = false;
    try {
        await vault.applyCategoryBatch(changes, categoryRecoveryBase);
        categoryDraft = null;
        categoryBaseline = [];
        categoryRecoveryBase = undefined;
        $('categories-dialog').close();
        operationResult('カテゴリーを保存しました。');
        saved = true;
    }
    catch (error) {
        const status = $('rules-category-status');
        const unknown = error instanceof CloudWriteUncertainError;
        const draftValid = () => valid() && categoryBaseline === originalBaseline && !!categoryDraft && fingerprint() === submitted && !$('rules-category-name').value.trim();
        let removeRecovery = () => { };
        if (unknown && vault.registerSettingsDraftRecovery(error, 'rules', 'カテゴリー編集', draftValid, () => {
            categoryDraft = null;
            categoryBaseline = [];
            categoryRecoveryBase = undefined;
            $('categories-dialog').close();
        }, (_outcome, confirmedBase) => { removeRecovery(); if (confirmedBase && valid() && categoryBaseline === originalBaseline && categoryDraft) {
            categoryRecoveryBase = confirmedBase;
            categoryBaseline = listCategories(categoryRecoveryBase.document);
        } }))
            removeRecovery = offerSettingsDraftRecovery(status);
        status.textContent = `${unknown ? '保存結果未確認' : '保存失敗'}：${error instanceof Error ? error.message : '通信エラー'}。編集内容は残っています。`;
        status.classList.add('bad');
        operationResult(unknown ? 'カテゴリーが保存済みの可能性があります。最新データを取得して確認してください。' : 'カテゴリーの一括保存に失敗しました。編集内容は保持しています。', unknown ? 'warn' : 'bad');
    }
    finally {
        rulesBusy = false;
        categorySaving = false;
        if (categoryDraft) {
            const status = $('rules-category-status');
            const failure = status.classList.contains('bad') ? status.textContent : null;
            renderCategoryDraft();
            if (failure) {
                status.textContent = failure;
                status.classList.add('bad');
            }
        }
        // On success render once, after the busy state has been released.
        if (saved)
            render();
        else
            renderRules();
    }
}
function clearCategoryAndHistoryDialogs() {
    categoryDraft = null;
    categoryBaseline = [];
    categoryRecoveryBase = undefined;
    for (const id of ['categories-dialog', 'recent-merchants-dialog']) {
        const dialog = $(id);
        if (dialog.open)
            dialog.close();
    }
    for (const id of ['rules-category-list', 'rules-category-status', 'recent-merchants-list', 'recent-merchants-count'])
        $(id).replaceChildren();
    $('rules-category-name').value = '';
    $('recent-merchants-search').value = '';
    recentTotal = 0;
    recentPeriod = '';
    recentLimit = RECENT_PAGE_SIZE;
    syncRecentMerchantPeriod?.();
}
const RECENT_PAGE_SIZE = 60;
let recentPeriod = '', recentLimit = RECENT_PAGE_SIZE, recentTotal = 0;
let syncRecentMerchantPeriod;
function recentSelection(vault) { return recentPeriod ? { periods: [{ first: recentPeriod, last: recentPeriod }] } : { years: vault.displayAvailableYears() }; }
function cachedHistorySource() { return cachedReportSource(s => recentPeriod ? { periods: [{ first: recentPeriod, last: recentPeriod }] } : { years: s.years.map(y => y.year) }); }
function historyStatements() {
    if (cacheOnly())
        return cachedHistorySource().source?.records.map(r => r.statement) ?? [];
    const vault = liveVault;
    if (vault?.hasCompleteRecords === false)
        return (vault.cachedDisplayYears(recentSelection(vault))?.records ?? []).map(r => r.statement);
    return statements.filter(s => savedIds.has(s) && !importStaged.has(s));
}
function resetRecentMerchantResults() { recentLimit = RECENT_PAGE_SIZE; renderRecentMerchants(); $('recent-merchants-list').scrollTop = 0; }
function changeRecentMerchantPeriod(value) { recentPeriod = value; resetRecentMerchantResults(); }
/** Picker is read-only: it fills the predicate and selected card scope without saving. */
function renderRecentMerchants(append = false) {
    if (!canWriteOnline() && !cacheOnly()) {
        $('recent-merchants-list').replaceChildren();
        $('recent-merchants-count').textContent = '';
        recentTotal = 0;
        return;
    }
    const card = $('recent-merchants-card').value;
    let history;
    const vault = liveVault, cached = cacheOnly();
    if (cached || vault?.hasCompleteRecords === false) {
        const scoped = cached ? cachedHistorySource() : scopedReportSource('recent', analysisSourceProvider?.() ?? null, recentSelection);
        if (!scoped.source) {
            const list = $('recent-merchants-list');
            list.replaceChildren();
            recentTotal = 0;
            $('recent-merchants-count').textContent = '';
            list.append(div('empty-list', scoped.status ?? '年度明細を取得中…'));
            if (scoped.retry && scoped.status !== '年度明細を取得中…') {
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'secondary-action';
                retry.textContent = '再試行';
                retry.addEventListener('click', scoped.retry);
                list.append(retry);
            }
            return;
        }
        history = scoped.source.records.map(r => r.statement);
    }
    else
        history = historyStatements();
    const candidates = recentMerchants(history, { cardId: card, rules: cached ? displayCache().rules.rules : rules(), period: recentPeriod });
    const search = normalizeMerchant($('recent-merchants-search').value);
    const draftNames = new Set(allRulePatternInputs().map(input => normalizeMerchant(input.value)).filter(Boolean));
    const filtered = candidates.filter(item => { const key = normalizeMerchant(item.merchant); return !draftNames.has(key) && (!search || key.includes(search)); });
    const list = $('recent-merchants-list');
    const start = append ? list.querySelectorAll('.recent-merchant-item').length : 0;
    if (!append)
        list.replaceChildren();
    recentTotal = filtered.length;
    const count = filtered.length > recentLimit ? `${filtered.length}件（${recentLimit}件表示）` : filtered.length ? `${filtered.length}件` : '';
    $('recent-merchants-count').textContent = cached && !recentPeriod ? `${count}${count ? ' · ' : ''}取得済み年度のみ` : count;
    for (const item of filtered.slice(start, recentLimit)) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'recent-merchant-item';
        const name = document.createElement('strong');
        name.textContent = item.merchant;
        const detail = document.createElement('small');
        detail.textContent = `${cardDisplayName(item.cardId) ?? 'カード不明'} · ${formatDate(item.lastDate, '利用日不明')} · ${formatYen(item.amount, 0, '金額不明')}${item.count > 1 ? ` 他${item.count - 1}件` : ''}`;
        button.append(name, detail);
        button.addEventListener('click', () => {
            if ((!canWriteOnline() && !cacheOnly()) || rulesBusy || !$('recent-merchants-dialog').open)
                return;
            const primary = $('rule-pattern');
            const inputs = allRulePatternInputs();
            if (inputs.some(input => normalizeMerchant(input.value) === normalizeMerchant(item.merchant)))
                return;
            let target = inputs.find(input => !input.value.trim());
            if (!target) {
                if (!historyHasRoom())
                    return;
                addRulePatternAlternative();
                target = rulePatternInputs().at(-1);
            }
            if (!target)
                return;
            const chosen = item;
            const select = $('rule-card');
            // Only an initial, single-predicate new rule adopts the history card scope.
            // An existing or multi-predicate rule has a shared scope of its own.
            if (target === primary && editingRuleId === null && !rulePatternInputs().length) {
                select.value = card || (chosen.partiallyRegistered && chosen.cardId !== 'unknown' ? chosen.cardId : '');
            }
            target.value = item.merchant;
            const scope = select.value;
            const selected = recentMerchants(historyStatements(), { cardId: scope, merchant: normalizeMerchant(item.merchant), period: recentPeriod })[0];
            pickedMerchant = { item: chosen, scope: card };
            if (selected)
                pickedMerchant = { item: selected, scope };
            updateFixedRulePreview();
            syncRuleReset();
            $('recent-merchants-dialog').close();
            target.focus();
        });
        list.append(button);
    }
    if (!filtered.length)
        list.append(div('empty-list', '該当する利用先がありません。'));
}
function openRecentMerchants() {
    if ((!canWriteOnline() && !cacheOnly()) || rulesBusy || confirmationPending())
        return;
    if (!historyHasRoom()) {
        toast('利用先は20件まで登録できます。');
        return;
    }
    const picker = $('recent-merchants-card');
    picker.value = $('rule-card').value;
    $('recent-merchants-search').value = '';
    recentPeriod = localMonth();
    syncRecentMerchantPeriod?.();
    $('recent-merchants-dialog').showModal();
    resetRecentMerchantResults();
    $('recent-merchants-search').focus();
}
async function saveRule(rule, submittedFromEditor = false) {
    if (rulesBusy || !liveVault?.unlocked)
        return;
    const vault = liveVault, valid = confirmationContext(), submitted = ruleFormFingerprint(), submittedDraft = ruleDraftSnapshot(), editor = editingRuleId;
    const form = $('rules-form');
    rulesBusy = true;
    form.inert = true;
    $('rule-save').disabled = true;
    $('rules-sync-status').className = 'rules-sync-status';
    $('rules-sync-status').textContent = '';
    showActivity('利用先ルールを保存中…', 'working');
    let saved = false;
    try {
        await vault.upsertMerchantRule(rule, submittedFromEditor ? ruleRecoveryBase : undefined);
        if (editingRuleId === rule.id || (submittedFromEditor && editingRuleId === editor && rule.id === splitRuleId)) {
            if (submittedFromEditor)
                finishRuleEditor();
            else
                resetRuleEditor();
        }
        $('rules-sync-status').textContent = '';
        operationResult('利用先ルールを保存しました。');
        saved = true;
    }
    catch (error) {
        const unknown = error instanceof CloudWriteUncertainError;
        const draftValid = () => valid() && editingRuleId === editor && ruleFormFingerprint() === submitted;
        let removeRecovery = () => { };
        if (unknown && submittedFromEditor && (editor === rule.id || rule.id === splitRuleId) && vault.registerSettingsDraftRecovery(error, 'rules', '利用先ルール', draftValid, () => {
            finishRuleEditor();
        }, (_outcome, confirmedBase) => {
            removeRecovery();
            if (confirmedBase && valid() && editingRuleId === editor) {
                ruleRecoveryBase = confirmedBase;
                const acknowledged = ruleRecoveryBase.document.rules.find(x => x.id === editor);
                if (acknowledged) {
                    fixedRuleDraft = acknowledged.fixedCost;
                    fixedDraftKey = acknowledged.fixedCost ? fixedRuleKey(acknowledged) : undefined;
                    fixedDraftMode = acknowledged.mode;
                    ruleEditorBaseline = submittedDraft;
                }
            }
        }))
            removeRecovery = offerSettingsDraftRecovery($('rules-sync-status'));
        operationResult(`利用先ルールの${unknown ? '保存結果未確認' : '保存失敗'}：${error instanceof Error ? error.message : '不明なエラー'}。${unknown ? '最新データを取得して確認してください。' : '編集内容を保持しています。'}`, unknown ? 'warn' : 'bad');
    }
    finally {
        rulesBusy = false;
        form.inert = false;
        $('rule-save').disabled = false;
        if (saved) {
            render();
            if (filesBusy && !revisionBusy)
                renderRules();
        }
        else
            renderRules();
    }
}
async function deleteRule(rule) {
    const vault = liveVault, epoch = lockSequence;
    if (rulesBusy || confirmationPending() || !vault?.unlocked)
        return;
    const unchanged = () => JSON.stringify(vault.merchantRules().find(x => x.id === rule.id)) === JSON.stringify(rule);
    if (!unchanged())
        return;
    const editor = editingRuleId, fingerprint = ruleFormFingerprint();
    if (!await requestConfirmation({ owner: ordinaryConfirmationOwner, title: '利用先ルールを削除しますか？',
        message: `「${rule.pattern}${rule.displayName ? ` → ${rule.displayName}` : ''}」を削除します。\n元のカード明細は変更されません。${rule.fixedCost ? '\n固定費管理からも削除されます。' : ''}${editor === rule.id && ruleFormHasChanges() ? '\n編集中の入力も破棄されます。' : ''}`, acceptLabel: '削除する', destructive: true }))
        return;
    if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked || rulesBusy)
        return;
    if (!unchanged() || editingRuleId !== editor || ruleFormFingerprint() !== fingerprint) {
        toast('ルールまたは入力が更新されました。再確認してください。');
        return;
    }
    const form = $('rules-form');
    rulesBusy = true;
    if (editingRuleId === rule.id)
        form.inert = true;
    let saved = false;
    try {
        $('rules-sync-status').textContent = '';
        showActivity('利用先ルールを削除中…', 'working');
        await vault.removeMerchantRule(rule.id);
        if (epoch !== lockSequence || liveVault !== vault)
            return;
        if (editingRuleId === rule.id)
            resetRuleEditor();
        $('rules-sync-status').textContent = '';
        operationResult('利用先ルールを削除しました。');
        saved = true;
    }
    catch (error) {
        const unknown = error instanceof CloudWriteUncertainError;
        operationResult(`利用先ルールの${unknown ? '削除結果未確認' : '削除失敗'}：${error instanceof Error ? error.message : '不明なエラー'}。${unknown ? '最新データを取得して確認してください。' : ''}`, unknown ? 'warn' : 'bad');
    }
    finally {
        rulesBusy = false;
        form.inert = false;
        if (saved) {
            render();
            if (filesBusy && !revisionBusy)
                renderRules();
        }
        else
            renderRules();
    }
}
async function refreshVaultControls() {
    updateCloudStatus();
}
function modalClose(success) {
    const dlg = $('vault-dialog');
    if (dlg.open)
        dlg.close();
    clearPasswordField('vault-passphrase');
    clearPasswordField('vault-passphrase-confirm');
    currentModal = null;
    modalResolve?.(success);
    modalResolve = null;
    syncCloudGate();
}
function askVault(mode, fromStartup = false) {
    // Only startup itself may request manual input after automatic recovery ends.
    if (cloudStartupRunning && !fromStartup)
        return Promise.resolve(false);
    if (mode === 'unlock' && liveVault?.unlocked)
        return Promise.resolve(true);
    // A hidden dialog can still have an in-flight unlock; never replace its resolver.
    if (confirmationPending() || currentModal !== null || $('vault-dialog').open)
        return Promise.resolve(false);
    return new Promise(resolve => {
        modalResolve = resolve;
        currentModal = mode;
        syncCloudGate();
        $('vault-error').textContent = '';
        $('vault-confirm-group').classList.toggle('hidden', mode !== 'create');
        $('vault-retention-every-time').checked = true;
        const pass = $('vault-passphrase');
        pass.minLength = mode === 'create' ? 12 : 1;
        pass.autocomplete = mode === 'create' ? 'new-password' : 'current-password';
        hidePasswordField('vault-passphrase');
        hidePasswordField('vault-passphrase-confirm');
        $('vault-dialog-title').textContent = mode === 'create' ? 'OneDrive保管庫の新規作成' : 'OneDrive保管庫のロック解除';
        const unlockDescription = mode === 'create'
            ? 'OneDriveに暗号化保管庫を作成します。12文字以上のパスフレーズを1Passwordに保存してください。'
            : liveVault?.needsLayoutMigration
                ? '旧v1.0の保管庫が見つかりました。復号後、年別フォルダへ暗号化データとPDFを安全に移行します。旧データは削除しません。移行完了後は古いv1.0からの編集を避けてください。'
                : '';
        $('vault-dialog-copy').textContent = unlockDescription;
        $('vault-dialog-copy').classList.toggle('hidden', !unlockDescription);
        $('vault-submit').textContent = mode === 'create' ? '暗号化保管庫を作成' : '復号して開く';
        $('vault-dialog').showModal();
        pass.focus();
    });
}
async function ensureUnlocked() {
    if (liveVault?.unlocked)
        return true;
    if (!liveVault)
        await startCloud();
    if (liveVault?.unlocked)
        return true;
    if (!liveVault || cloudStartupRunning)
        return false;
    return askVault(liveVault.exists ? 'unlock' : 'create');
}
async function downloadManagedOriginal() {
    return traceFinanceOperation('original-read', async () => {
        const s = active();
        const id = s ? savedIds.get(s) : undefined;
        if (!s || !id || !liveVault?.unlocked) {
            toast('保存済みのPDF原本を選択してください。');
            return;
        }
        const button = $('manage-original-download');
        if (button.disabled || filesBusy || cloudRefreshing)
            return;
        filesBusy = true;
        button.disabled = true;
        const vault = liveVault, epoch = lockSequence;
        try {
            const bytes = await vault.original(id);
            if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
                return;
            if (!bytes)
                throw new Error('この明細のPDF原本は保存されていません。');
            downloadFile(new Uint8Array(bytes).buffer, 'application/pdf', canonicalStatementFilename(s, id));
            toast('暗号化PDF原本を復号し、統一ファイル名でダウンロードしました。');
        }
        catch (error) {
            if (epoch === lockSequence && liveVault === vault && vault.unlocked)
                toast(`PDF原本の取得に失敗しました：${error instanceof Error ? error.message : '不明なエラー'}`);
        }
        finally {
            button.disabled = false;
            filesBusy = false;
            updateImportUploadFeedback();
            if (!$('import-view').classList.contains('hidden'))
                render();
        }
    });
}
/** Restore only the selected saved statement, without writing to OneDrive. */
function clearManagerChanges() {
    if (cachedManagerDirty() && !batchBusy && !filesBusy && !confirmationPending()) {
        cachedManagerDraft = null;
        renderManager();
        return;
    }
    const s = active(), vault = liveVault;
    if (!s || !vault?.unlocked || batchBusy || filesBusy || cloudRefreshing || revisionBusy || confirmationPending() || importStaged.has(s) || !hasUnsavedChanges(s))
        return;
    const id = savedIds.get(s);
    if (!id)
        return;
    const current = managedRecordBase(s);
    if (!current)
        return;
    const restored = structuredClone(current.statement);
    savedIds.set(restored, id);
    savedFingerprints.set(restored, statementWorkingFingerprint(restored));
    if (managerScoped())
        scopedStatementBases.set(restored, current);
    importedSignatures.set(restored, statementSignature(restored));
    if (current.originalId)
        originalSaved.add(restored);
    statements.splice(activeIndex, 1, restored);
    render();
    $('manage-add-row').focus();
}
/** Confirm a saved bill only after the user verifies the issuer's current final bill.
 * Keep the existing ID, rows, original and every local annotation. */
function canConfirmManagedStatement(s) {
    return !!liveVault?.unlocked && !liveVault.hasPendingYearBatch && !cloudStartupRunning &&
        !activeAnalysisDrilldown && s.confirmation !== 'confirmed' && savedIds.has(s) &&
        !importStaged.has(s) && !hasUnsavedChanges(s) && !issues(s).length &&
        new Set(s.rows.map(row => row.id)).size === s.rows.length;
}
async function confirmManagedStatement() {
    const s = active(), vault = liveVault;
    if (!s || !vault || !canConfirmManagedStatement(s) || batchBusy || filesBusy || revisionBusy || cloudRefreshing || confirmationPending())
        return;
    const id = savedIds.get(s), valid = confirmationContext(), baseline = JSON.stringify(s);
    const record = managedRecordBase(s);
    if (!record || JSON.stringify(record.statement) !== baseline)
        return;
    const original = JSON.stringify(record);
    if (!await requestConfirmation({ owner: ordinaryConfirmationOwner, title: '明細の確定',
        message: '明細を確定します。よろしいですか？',
        acceptLabel: 'はい', cancelLabel: 'キャンセル' }))
        return;
    if (!valid() || active() !== s || savedIds.get(s) !== id || JSON.stringify(s) !== baseline ||
        !canConfirmManagedStatement(s) || batchBusy || filesBusy || revisionBusy || cloudRefreshing ||
        JSON.stringify(managedRecordBase(s)) !== original)
        return;
    s.confirmation = 'confirmed';
    await saveEditedStatement(s, true);
}
async function resolveManagedYearConflict() {
    const s = active(), vault = liveVault, id = s && savedIds.get(s), year = s && conflictStorageYears.get(s);
    if (!s || !vault?.unlocked || !id || !year || batchBusy || filesBusy || revisionBusy || cloudRefreshing || confirmationPending() || vault.hasPendingYearBatch)
        return;
    if (pending().length) {
        operationResult('未保存の編集を先に保存または破棄してください。', 'warn');
        return;
    }
    const reviewed = vault.yearConflictCopies(id), selected = reviewed.find(copy => copy.year === year), valid = confirmationContext();
    if (!selected)
        return;
    const describe = (row) => `${row.usedOn} ${row.merchant} ${yen(row.amount)}`;
    const details = reviewed.map(copy => {
        const r = copy.record, st = r.statement;
        const reference = JSON.stringify([r.originalId, r.originalMonth]) === JSON.stringify([selected.record.originalId, selected.record.originalMonth]) ? '同じ原本参照' : '異なる原本参照';
        const selectedRows = new Map(selected.record.statement.rows.map(row => [row.id, row]));
        const otherRows = new Map(st.rows.map(row => [row.id, row]));
        const changes = [...new Set([...selectedRows.keys(), ...otherRows.keys()])].filter(key => JSON.stringify(selectedRows.get(key)) !== JSON.stringify(otherRows.get(key)));
        const diff = changes.slice(0, 20).map(key => `  ${selectedRows.has(key) ? describe(selectedRows.get(key)) : 'なし'} → ${otherRows.has(key) ? describe(otherRows.get(key)) : 'なし'}`).join('\n');
        return `${copy.year === year ? '【保持する明細】' : '【整理する複製】'} 保存年度 ${copy.year}\n${cardDisplayName(st.cardId) ?? providerLabel(st.provider)} / 請求月 ${st.billingMonth ?? '未設定'} / 引落日 ${st.paymentDate ?? '未設定'} / ${yen(st.statedTotal)} / ${st.confirmation === 'confirmed' ? '確定' : st.confirmation === 'provisional' ? '暫定' : '不明'}\n原本：${r.originalId ? 'あり' : 'なし'}（${reference}）・取引行差分 ${changes.length}件${diff ? '\n' + diff : ''}${changes.length > 20 ? '\n残りの差分は明細一覧で確認できます。' : ''}`;
    }).join('\n\n');
    if (!await requestConfirmation({ owner: ordinaryConfirmationOwner, title: '選択した年度の明細を保持しますか？', message: `${details}\n\n選択した明細の保存を確認してから他の年度の複製を論理削除します。PDF原本は削除しません。`, acceptLabel: 'この明細を保持', cancelLabel: 'キャンセル', destructive: true }) || !valid() || active() !== s || pending().length)
        return;
    batchBusy = true;
    render();
    try {
        const records = await vault.resolveYearConflict(id, year, reviewed);
        if (!valid())
            return;
        replaceCloudRecords(records, false);
        updateCloudStatus();
        operationResult('年度間の明細競合を解消しました。', 'good');
    }
    catch (error) {
        if (valid())
            operationResult(error instanceof Error ? error.message : '競合を解消できませんでした。', 'warn');
    }
    finally {
        batchBusy = false;
        render();
    }
}
async function saveEditedStatement(s, manual = false) {
    return traceFinanceOperation('statement-save', async () => {
        if (!savedIds.has(s))
            return;
        if (!hasUnsavedChanges(s)) {
            if (manual)
                operationResult('変更はありません。保存済みです。');
            return;
        }
        if (batchBusy || filesBusy) {
            if (manual)
                operationResult('別の保存処理中です。変更は未保存のまま保持しています。', 'working');
            return;
        }
        if (issues(s).length) {
            updateCloudStatus('変更内容に不備があります。修正してから保存してください。');
            operationResult('内容に不備があるため、OneDriveへの保存を保留しています。', 'warn');
            return;
        }
        if (!liveVault?.unlocked) {
            updateCloudStatus('ロック中のため変更は未保存です。');
            operationResult('保管庫がロック中のため未保存です。', 'warn');
            return;
        }
        const vault = liveVault, epoch = lockSequence, scoped = managerScoped(), expected = scopedStatementBases.get(s);
        if (scoped && !expected) {
            operationResult('明細の保存基準を取得できません。最新データを取得してください。', 'warn');
            return;
        }
        const submitted = structuredClone(s), fingerprint = statementWorkingFingerprint(submitted);
        batchBusy = true;
        updateBatchStatus();
        if (scoped)
            render();
        operationResult('変更内容を保存中…', 'working');
        try {
            const id = savedIds.get(s);
            if (scoped) {
                await vault.editDisplayedStatement(id, expected, submitted, openingDay());
                pageReads.clear();
            }
            else
                await vault.saveBatch([{ id, statement: submitted, source: s.sourceKind === 'pdf' ? pendingSources.get(s) : undefined }]);
            if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
                return;
            if (scoped)
                scopedStatementBases.set(s, { ...expected, statement: submitted });
            const mutationWarning = vault.takeMutationWarning();
            if (statementWorkingFingerprint(s) === fingerprint) {
                savedFingerprints.set(s, fingerprint);
                dirty.delete(s);
                pendingSources.delete(s);
                importStaged.delete(s);
                if (s.sourceKind === 'pdf')
                    originalSaved.add(s);
                if (!pending().length && vault.hasCompleteRecords !== false)
                    replaceCloudRecords(vault.records(), false);
            }
            else {
                // Further edits during an in-flight Save remain in memory until the next click.
            }
            if (!hasUnsavedChanges(s)) {
                updateCloudStatus(mutationWarning ?? '変更を保存しました。');
                operationResult(mutationWarning ?? '変更内容を保存しました。', mutationWarning ? 'warn' : 'good');
            }
            else
                operationResult('保存中に新しい変更がありました。もう一度保存してください。', 'warn');
        }
        catch (error) {
            if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
                return;
            const uncertain = error instanceof CloudWriteUncertainError;
            const result = `${uncertain ? '保存結果を確認できません' : '保存失敗（未保存の変更を保持中）'}：${error instanceof Error ? error.message : '不明なエラー'}`;
            updateCloudStatus();
            operationResult(result, uncertain ? 'warn' : 'bad');
        }
        finally {
            batchBusy = false;
            render();
        }
    });
}
function showBatchDetails(items, status) {
    const details = $('batch-outcome-details');
    const list = $('batch-outcome-list');
    list.replaceChildren();
    details.hidden = !items.length;
    if (!items.length)
        details.open = false;
    for (const [index, item] of items.entries()) {
        const row = div('batch-outcome-row');
        row.append(div('batch-outcome-name', `${cardDisplayName(item.cardId) ?? providerLabel(item.provider)} ${item.billingMonth ?? '請求月不明'}`), div('batch-outcome-state', typeof status === 'string' ? status : status[index] ?? '保存結果未確認'));
        list.append(row);
    }
}
function showPendingBatchResults(results) {
    const labels = { saved: '保存確認済み', unsaved: '未保存・再開対象', cleanup: '保存済み・旧年度整理待ち', conflict: '競合・要確認' };
    showBatchDetails(results.map(item => item.statement), results.map(item => labels[item.status]));
    const counts = { saved: 0, unsaved: 0, cleanup: 0, conflict: 0 };
    for (const item of results)
        counts[item.status]++;
    return '照合時点：' + Object.entries(labels).map(([status, label]) => `${label} ${counts[status]}件`).join('／');
}
async function saveAllPending() {
    return traceFinanceOperation('statement-save', async () => {
        if (batchBusy || filesBusy || revisionBusy || liveVault?.hasPendingYearBatch || cloudRefreshing || cloudStartupRunning || !canWriteOnline())
            return;
        const epoch = lockSequence;
        let candidates = importBatchPlan().eligible;
        if (!candidates.length)
            return;
        const initialCount = candidates.length;
        let confirmed = false;
        batchBusy = true;
        updateBatchStatus();
        showBatchDetails([], '');
        operationResult(`${candidates.length}件の明細を保存中…`, 'working');
        try {
            if (!await ensureUnlocked()) {
                if (epoch === lockSequence)
                    operationResult('ロック解除がキャンセルされました。明細は未保存です。', 'warn');
                return;
            }
            if (epoch !== lockSequence)
                return;
            const vault = liveVault;
            // Unlock may reveal saved records that conflict with a previously valid draft.
            if (managerScoped())
                await prepareImportEvidence();
            let latest = importBatchPlan().eligible;
            let scopedSave = false;
            if (managerScoped() && latest.length) {
                const item = latest[0], expected = scopedStatementBases.get(item);
                scopedSave = latest.length === 1 && item.sourceKind !== 'manual' && !!item.billingMonth && (!savedIds.has(item) || !!expected && expected.statement.sourceKind !== 'manual' && expected.statement.billingMonth === item.billingMonth && !expected.storageYear);
                if (!scopedSave) {
                    await promoteImportDrafts();
                    latest = importBatchPlan().eligible;
                }
            }
            if (!latest.length) {
                operationResult('保存可能な明細がありません。取込待ちの内容を確認してください。', 'warn');
                return;
            }
            candidates = latest;
            const fingerprints = latest.map(s => statementWorkingFingerprint(s));
            const ids = scopedSave ? [await vault.saveDisplayedImport(structuredClone(latest[0]), openingDay(), savedIds.has(latest[0]) ? scopedStatementBases.get(latest[0]) : undefined, latest[0].sourceKind === 'pdf' ? pendingSources.get(latest[0]) : undefined, approvedConfirmationRegressions.has(latest[0]))] : await vault.saveBatch(latest.map(s => {
                let id = savedIds.get(s) ?? pendingCloudIds.get(s);
                if (!id) {
                    id = crypto.randomUUID();
                    pendingCloudIds.set(s, id);
                }
                return { id, statement: structuredClone(s), source: s.sourceKind === 'pdf' ? pendingSources.get(s) : undefined, replace: savedIds.has(s) && importStaged.has(s), ...(approvedConfirmationRegressions.has(s) ? { allowConfirmationRegression: true } : {}) };
            }), (phase, done, total) => { if (epoch === lockSequence && liveVault === vault && vault.unlocked)
                showActivity(`明細を保存中… ${phase} ${done}/${total}`, 'working'); });
            if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
                return;
            confirmed = true;
            for (const [index, s] of latest.entries()) {
                savedIds.set(s, ids[index]);
                if (statementWorkingFingerprint(s) === fingerprints[index]) {
                    savedFingerprints.set(s, fingerprints[index]);
                    dirty.delete(s);
                    pendingSources.delete(s);
                    importStaged.delete(s);
                    if (s.sourceKind === 'pdf')
                        originalSaved.add(s);
                }
            }
            if (scopedSave) {
                pageReads.clear();
                if (!pending().length) {
                    statements.splice(0);
                    activeIndex = -1;
                }
            }
            else if (!pending().length)
                replaceCloudRecords(vault.records(), false);
            let mutationWarning = vault.takeMutationWarning();
            showActivity('保存結果を反映中…', 'working');
            try {
                await refreshVaultControls();
            }
            catch {
                mutationWarning = mutationWarning ?? 'OneDriveへの保存は完了しましたが、画面の更新に失敗しました。最新データを取得してください。';
            }
            if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
                return;
            const remaining = importQueue().filter(hasUnsavedChanges).length + failedImports.length;
            const message = `${latest.length}件の明細を保存しました。${remaining ? ` ${remaining}件は取込待ちに残っています。` : ''}`;
            operationResult(mutationWarning ? `${message} ${mutationWarning}` : message, mutationWarning || remaining ? 'warn' : 'good');
        }
        catch (error) {
            const uncertain = error instanceof CloudWriteUncertainError;
            if (epoch !== lockSequence)
                return;
            if (confirmed) {
                operationResult(`${candidates.length}件の保存は確認済みですが、画面の更新に失敗しました。最新データを確認してください。`, 'warn');
                return;
            }
            const message = `${uncertain ? '一括保存結果を確認できません' : '一括保存に失敗しました'}：${error instanceof Error ? error.message : '不明なエラー'}`;
            showBatchDetails(candidates, uncertain ? '保存結果未確認・照合が必要' : '今回の保存失敗・取込待ちを保持');
            let resultMessage = `${candidates.length}件：${message}。取込待ちを保持しています。`;
            const vault = liveVault;
            if (uncertain && vault?.hasPendingYearBatch) {
                try {
                    const results = await vault.inspectPendingYearBatch();
                    if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
                        return;
                    resultMessage = showPendingBatchResults(results);
                }
                catch {
                    if (epoch !== lockSequence || liveVault !== vault || !vault.unlocked)
                        return; /* Keep unknown results on read failure. */
                }
            }
            updateCloudStatus();
            operationResult(resultMessage, uncertain ? 'warn' : 'bad');
        }
        finally {
            batchBusy = false;
            finishActivity('明細を保存中');
            finishActivity('保存結果を反映中');
            finishActivity(`${initialCount}件の明細を保存中`);
            render();
        }
    });
}
/** Display actual old/new rows before a month is replaced, regardless of import source. */
function confirmStatementRevision(old, newStatement, diff) {
    return new Promise(resolve => {
        const dialog = $('import-revision-dialog');
        const ok = $('import-revision-accept');
        const cancel = $('import-revision-cancel');
        const close = $('import-revision-close');
        const warning = $('import-revision-override-warning');
        const acknowledged = $('import-revision-override-accept');
        const details = $('import-revision-details');
        details.replaceChildren();
        const confirmationOnly = diff.confirmationOnly === true;
        $('import-revision-title').textContent = confirmationOnly ? '明細を確定に更新' : '既存明細との差分確認';
        $('import-revision-note').textContent = confirmationOnly ? '内容は変更せず、確定状態と新しい取り込み元を更新します。保存操作でOneDriveへ反映されます。' : '差し替えは取込待ちに追加され、保存操作でOneDriveへ反映されます。';
        ok.textContent = confirmationOnly ? '確定に更新' : '差し替える';
        cancel.textContent = confirmationOnly ? 'キャンセル' : '差し替えない';
        const regression = old.confirmation === 'confirmed' && newStatement.confirmation !== 'confirmed';
        const needsAck = diff.overridesLost.length > 0 || regression;
        warning.classList.toggle('hidden', !needsAck);
        const ackLabel = acknowledged.parentElement;
        const ackText = ackLabel?.querySelector('span');
        if (ackText)
            ackText.textContent = regression ? '確定状態の変更と差し替え内容を確認しました。' : '引き継げない表示名・補足があることを確認しました。';
        acknowledged.checked = false;
        ok.disabled = needsAck;
        const label = cardDisplayName(newStatement.cardId) ?? 'カード';
        $('import-revision-summary').textContent =
            `${label}　${formatMonth(newStatement.billingMonth, '年月未取得')}分\n既存（${old.confirmation === 'provisional' ? '暫定' : old.confirmation === 'confirmed' ? '確定' : '確定状態不明'}）：${old.sourceKind === 'manual' ? '手動登録' : old.sourceKind === 'paste' ? 'テキスト' : old.sourceKind.toUpperCase()} ${yen(old.statedTotal)}（${old.rows.length}件）\n` +
                `新規（${newStatement.confirmation === 'provisional' ? '暫定' : newStatement.confirmation === 'confirmed' ? '確定' : '確定状態不明'}）：${newStatement.sourceKind === 'manual' ? '手動登録' : newStatement.sourceKind === 'paste' ? 'テキスト' : newStatement.sourceKind.toUpperCase()} ${yen(newStatement.statedTotal)}（${newStatement.rows.length}件）`;
        const adjustmentBox = $('import-revision-debit');
        adjustmentBox.replaceChildren();
        const needsAdjustment = !!old.debitAdjustment && old.statedTotal !== newStatement.statedTotal;
        const amountBefore = old.debitAdjustment?.amount ?? old.statedTotal;
        const after = () => newStatement.debitAdjustment?.amount ?? newStatement.statedTotal;
        const amounts = document.createElement('p');
        adjustmentBox.append(amounts);
        const updateAmounts = () => {
            const amountAfter = after();
            amounts.textContent = (old.statedTotal !== newStatement.statedTotal && old.statedTotal !== null && newStatement.statedTotal !== null ? `請求額の差額：${yen(newStatement.statedTotal - old.statedTotal)}\n` : '') +
                (amountBefore !== amountAfter && amountBefore !== null && amountAfter !== null ? `引落予定額：${yen(amountBefore)} → ${yen(amountAfter)}（差額 ${yen(amountAfter - amountBefore)}）` : '');
            if (old.cardId === 'rakuten-mizuho' && old.paymentDate && liveVault?.unlocked && liveVault.assetSettings && amountAfter !== null) {
                const assets = liveVault.assetSettings();
                const receipt = assets.mizuhoFundingChecks?.[old.paymentDate.slice(0, 7)];
                const ledger = recordedMizuhoFundingAmount({ cardId: old.cardId, paymentDate: old.paymentDate, amount: amountAfter }, assets, new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }));
                const actual = receipt?.actualAmount === undefined ? ledger : Math.max(receipt.actualAmount, ledger ?? 0);
                if (actual !== null)
                    amounts.textContent += `\n送金実績：${yen(actual)} · 不足額：${yen(Math.max(0, amountAfter - actual))}`;
                else if (receipt?.done)
                    amounts.textContent += '\n送金確認済み（実額未記録）';
            }
            if (regression)
                amounts.textContent += '\n確定済み明細が暫定・確定状態不明に変更されます。差し替えない場合は既存明細が保持されます。';
            amounts.hidden = !amounts.textContent;
            adjustmentBox.hidden = !needsAdjustment && !amounts.textContent;
        };
        let choice, adjusted, adjustNote;
        if (needsAdjustment) {
            const label = document.createElement('label');
            label.textContent = '引落額の調整';
            choice = document.createElement('select');
            for (const [value, name] of [['', '選択してください'], ['keep', '現在の調整額を維持'], ['edit', '調整額を修正'], ['clear', '調整解除（新しい請求額）']])
                choice.append(new Option(name, value));
            label.append(choice);
            adjustmentBox.append(label);
            const valueLabel = document.createElement('label');
            valueLabel.textContent = '引落予定額';
            adjusted = document.createElement('input');
            adjusted.inputMode = 'numeric';
            adjusted.value = String(old.debitAdjustment.amount);
            valueLabel.append(adjusted);
            const noteLabel = document.createElement('label');
            noteLabel.textContent = '備考（任意）';
            adjustNote = document.createElement('input');
            adjustNote.maxLength = 1000;
            adjustNote.value = old.debitAdjustment.note ?? '';
            noteLabel.append(adjustNote);
            adjustmentBox.append(valueLabel, noteLabel);
            valueLabel.hidden = noteLabel.hidden = true;
            const update = () => {
                valueLabel.hidden = noteLabel.hidden = choice.value !== 'edit';
                if (choice.value === 'keep')
                    newStatement.debitAdjustment = structuredClone(old.debitAdjustment);
                else if (choice.value === 'edit' && /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(adjusted.value.trim()) && Number.isSafeInteger(Number(adjusted.value.replace(/,/g, ''))))
                    newStatement.debitAdjustment = { amount: Number(adjusted.value.replace(/,/g, '')), ...(adjustNote.value.trim() ? { note: adjustNote.value.trim() } : {}) };
                else
                    delete newStatement.debitAdjustment;
                updateAmounts();
                onChange();
            };
            choice.addEventListener('change', update);
            adjusted.addEventListener('input', update);
            adjustNote.addEventListener('input', update);
        }
        const adjustmentReady = () => !needsAdjustment || !!choice?.value && (choice.value !== 'edit' || !!newStatement.debitAdjustment);
        updateAmounts();
        ok.disabled = needsAck || !adjustmentReady();
        const stats = $('import-revision-stats');
        stats.replaceChildren();
        stats.classList.toggle('hidden', confirmationOnly);
        details.classList.toggle('hidden', confirmationOnly);
        for (const [name, count] of [['一致', diff.matched], ['新規', diff.added.length], ['削除', diff.removed.length],
            ['補足変更', diff.changed.length], ['重複・曖昧', diff.ambiguous.length], ['表示名引継ぎ', diff.transferred], ['補足引継ぎ', diff.notesTransferred]]) {
            const span = document.createElement('span');
            span.textContent = `${name} ${count}件`;
            stats.append(span);
        }
        const section = (heading, rows) => {
            if (!rows.length)
                return;
            const block = document.createElement('section');
            const strong = document.createElement('strong');
            strong.textContent = `${heading}（${rows.length}件）`;
            block.append(strong);
            for (const row of rows.slice(0, 50)) {
                const p = document.createElement('p');
                p.textContent = `${row.usedOn}　${row.merchant}　${yen(row.amount)}${row.merchantOverride ? '　表示名:' + row.merchantOverride : ''}`;
                block.append(p);
            }
            if (rows.length > 50) {
                const more = document.createElement('p');
                more.textContent = `ほか${rows.length - 50}件`;
                block.append(more);
            }
            details.append(block);
        };
        section('CSV・新しい明細にのみ存在', diff.added);
        section('旧明細にのみ存在（差し替えで削除）', diff.removed);
        section('同条件の取引が複数あり、一対一で引き継げない行', diff.ambiguous);
        section('引き継げない表示名・補足がある行', diff.overridesLost);
        if (diff.changed.length) {
            const block = document.createElement('section');
            const head = document.createElement('strong');
            head.textContent = `補足の変更（${diff.changed.length}件）`;
            block.append(head);
            for (const change of diff.changed.slice(0, 50)) {
                const x = document.createElement('p');
                x.textContent = `${change.after.usedOn} ${change.after.merchant}：${change.before.description || 'なし'} → ${change.after.description || 'なし'}`;
                block.append(x);
            }
            details.append(block);
        }
        if (!details.children.length) {
            const neutral = document.createElement('section');
            neutral.textContent = '取引金額・利用先・日付に差分はありません。取り込み元を更新します。';
            details.append(neutral);
        }
        // The checkbox label stays stable across repeated imports; counts are shown above.
        let settled = false;
        const finish = (accepted) => {
            if (settled)
                return;
            settled = true;
            unbindDismiss();
            dialog.removeEventListener('close', onClosed);
            close.removeEventListener('click', onCancelClick);
            ok.removeEventListener('click', onOk);
            cancel.removeEventListener('click', onCancelClick);
            acknowledged.removeEventListener('change', onChange);
            if (dialog.open)
                dialog.close();
            adjustmentBox.replaceChildren();
            resolve(accepted);
        };
        const onClosed = () => { if (!dialog.open)
            finish(false); };
        const onCancelClick = () => finish(false);
        const onOk = () => { if (!dialog.open || needsAck && !acknowledged.checked || !adjustmentReady())
            return; finish(true); };
        const onChange = () => { ok.disabled = needsAck && !acknowledged.checked || !adjustmentReady(); };
        const unbindDismiss = bindModalDismiss(dialog, onCancelClick);
        dialog.addEventListener('close', onClosed);
        close.addEventListener('click', onCancelClick);
        cancel.addEventListener('click', onCancelClick);
        ok.addEventListener('click', onOk);
        acknowledged.addEventListener('change', onChange);
        try {
            dialog.showModal();
            cancel.focus();
        }
        catch {
            finish(false);
        }
    });
}
/** CSV is structurally valid even when its payment configuration is missing.
 *  Payment-date validation belongs to the save gate, never to CSV parsing. */
function bindStatementPaymentDates() {
    const imported = $('import-payment-date'), managed = $('manage-payment');
    imported.addEventListener('change', () => {
        const s = importActive();
        if (!s || imported.disabled || imported.hidden || s.sourceKind !== 'csv' || savedIds.has(s) || isZeroUsage(s))
            return;
        if (!validDate(imported.value)) {
            imported.value = s.paymentDate ?? '';
            return;
        }
        s.paymentDate = imported.value;
        importedSignatures.set(s, statementSignature(s));
        render();
    });
    managed.addEventListener('input', () => {
        const s = managerWorkingStatement();
        if (!s || managed.disabled || managed.hidden || (!cacheOnly() && !savedIds.has(s)) || isZeroUsage(s) || conflictStorageYears.has(s))
            return;
        s.paymentDate = validDate(managed.value) ? managed.value : null;
        markManagerInlineDirty(s);
    });
    const debitInput = $('manage-debit-amount'), debitNote = $('manage-debit-note');
    const adjustDebit = () => {
        const s = managerWorkingStatement();
        if (!s || debitInput.disabled || s.statedTotal === null)
            return;
        const raw = debitInput.value.trim();
        const amount = Number(raw.replace(/,/g, ''));
        if (raw && (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(raw) || !Number.isSafeInteger(amount))) {
            toast('引落予定額は0円以上の整数で入力してください。');
            debitInput.value = s.debitAdjustment ? String(s.debitAdjustment.amount) : '';
            return;
        }
        if (!raw) {
            delete s.debitAdjustment;
            debitNote.value = '';
        }
        else
            s.debitAdjustment = { amount, ...(debitNote.value.trim() ? { note: debitNote.value.trim() } : {}) };
        $('manage-debit-difference').textContent = yen((debitTotal(s) ?? 0) - s.statedTotal);
        markManagerInlineDirty(s);
    };
    debitInput.addEventListener('change', adjustDebit);
    debitNote.addEventListener('change', adjustDebit);
    $('manage-debit-clear').addEventListener('click', () => { debitInput.value = ''; adjustDebit(); });
}
function csvPaymentDate(cardId, billingMonth) {
    const saved = statements.filter(s => savedIds.has(s) && !importStaged.has(s) && s.cardId === cardId && s.billingMonth === billingMonth && s.sourceKind !== 'manual');
    if (saved.length > 1)
        return null;
    const existing = saved[0];
    if (existing?.paymentDate && validDate(existing.paymentDate))
        return existing.paymentDate;
    const pref = liveVault?.unlocked ? liveVault.assetSettings().cardPreferences?.[cardId] : undefined;
    const timing = paymentTimingForMonth(pref, billingMonth, billingMonth >= localMonth());
    try {
        return timing ? cardPaymentDate(billingMonth, timing) : null;
    }
    catch {
        return null;
    }
}
/** Complete queued, still-unpaid CSV drafts after the encrypted card settings are saved. */
function applyCsvPaymentSettings() {
    if (!canWriteOnline() || cloudStartupRunning || cloudRefreshing)
        return false;
    let changed = false;
    for (const statement of importQueue()) {
        if (statement.sourceKind !== 'csv' || statement.paymentDate || !statement.cardId || !statement.billingMonth)
            continue;
        const date = csvPaymentDate(statement.cardId, statement.billingMonth);
        if (!date)
            continue;
        statement.paymentDate = date;
        changed = true;
        importedSignatures.set(statement, statementSignature(statement));
    }
    return changed;
}
function cardsMissingCsvPayment() {
    return [...new Set(importQueue()
            .filter(s => s.sourceKind === 'csv' && !s.paymentDate && s.cardId)
            .map(s => s.cardId))];
}
/** Reuse the authenticated display reader for import review. A reviewed replacement
 * retains its original record (including the PDF reference) until saved or discarded. */
function sameImportBase(a, b) {
    const canonical = (v) => JSON.stringify(v, (_k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
    return !!a && !!b && canonical(a) === canonical(b);
}
function installImportEvidence(records, complete = false) {
    const selected = importActive(), drafts = importQueue().filter(hasUnsavedChanges);
    let invalidated = false;
    // Never silently retarget an approved replacement. If promotion has already
    // happened, restore it as an unapproved draft against the new complete baseline.
    for (const draft of drafts) {
        const id = savedIds.get(draft);
        if (!id)
            continue;
        const matches = records.filter(r => r.id === id);
        if (matches.length === 1 && sameImportBase(scopedStatementBases.get(draft), matches[0]))
            continue;
        if (!complete)
            throw new CloudEditCancelledError('差し替え対象が更新されました。取込待ちを確認してください。');
        invalidated = true;
        savedIds.delete(draft);
        savedFingerprints.delete(draft);
        originalSaved.delete(draft);
        dirty.delete(draft);
        scopedStatementBases.delete(draft);
    }
    statements.splice(0, statements.length, ...drafts);
    for (const record of records) {
        if (drafts.some(d => savedIds.get(d) === record.id))
            continue;
        const r = structuredClone(record), s = r.statement;
        rememberStorageConflict(r);
        scopedStatementBases.set(s, structuredClone(r));
        savedIds.set(s, r.id);
        if (r.originalId)
            originalSaved.add(s);
        savedFingerprints.set(s, statementWorkingFingerprint(s));
        importedSignatures.set(s, statementSignature(s));
        statements.push(s);
    }
    activeIndex = selected ? statements.indexOf(selected) : drafts.length ? 0 : -1;
    if (invalidated)
        throw new CloudEditCancelledError('差し替え対象が更新されました。取込待ちを再確認してください。');
}
async function prepareImportEvidence(incoming) {
    const vault = liveVault;
    if (!vault?.unlocked || vault.hasCompleteRecords !== false)
        return;
    const epoch = lockSequence, visible = () => $('import-view').classList.contains('hidden') === false;
    if (!visible())
        throw new CloudEditCancelledError('明細の取り込み画面を開いてください。');
    const drafts = [...importQueue().filter(hasUnsavedChanges), ...(incoming && !importStaged.has(incoming) ? [incoming] : [])];
    const periods = [...new Set(drafts.flatMap(s => [s.billingMonth, statementPeriod(s)]).filter((p) => !!p && /^\d{4}-(0[1-9]|1[0-2])$/.test(p)))];
    const scope = drafts.some(s => !s.billingMonth || !/^\d{4}-(0[1-9]|1[0-2])$/.test(s.billingMonth) || s.sourceKind === 'manual') ? { years: vault.displayAvailableYears() } : { years: [...new Set(periods.map(p => p.slice(0, 4)))], periods: periods.map(p => ({ first: p, last: p })) };
    const check = () => { if (vault !== liveVault || epoch !== lockSequence || !vault.unlocked || !visible())
        throw new CloudEditCancelledError('取込状態が変更されました。'); };
    const read = async () => { const cached = vault.cachedDisplayYears(scope); if (cached)
        return cached; const view = await vault.readDisplayYears(scope); persistVerifiedDisplayCache(vault); return view; };
    showActivity('年度明細を取得中…', 'working');
    try {
        const view = await read();
        check();
        installImportEvidence(view.records);
    }
    finally {
        finishActivity('年度明細を取得中');
    }
}
/** Operations not yet supported by scoped writes retain the old full workflow.
 * Preserve draft/source identities and invalidate approval if a remote changed. */
async function promoteImportDrafts() {
    const vault = liveVault;
    if (!vault?.unlocked || vault.hasCompleteRecords !== false)
        return;
    const epoch = lockSequence;
    await vault.completeScopedOpening();
    if (vault !== liveVault || epoch !== lockSequence || !vault.unlocked || !vault.hasCompleteRecords)
        throw new CloudEditCancelledError('保管庫が変更されました。');
    pageReads.clear();
    installImportEvidence(vault.records(), true);
    persistVerifiedDisplayCache(vault);
}
async function acceptStatement(s, source, queued) {
    if (batchBusy || revisionBusy || liveVault?.hasPendingYearBatch) {
        toast('別の処理中または保存結果未確認のため、明細を追加できません。');
        return false;
    }
    if (queued && (queued !== s || !importStaged.has(queued) || savedIds.has(queued) || !statements.includes(queued)))
        return false;
    const newDraft = !queued;
    if (s.cardId && s.issuedOn && liveVault?.unlocked) {
        applyPublicationConfirmation(s, liveVault.assetSettings().cardPreferences?.[s.cardId]);
        importedSignatures.set(s, statementSignature(s));
    }
    // Parsing and source retention are local operations. The authenticated
    // duplicate/replacement baseline is obtained separately before a write.
    if (newDraft) {
        importedSignatures.set(s, statementSignature(s));
        attachSource(s, source);
        importStaged.add(s);
        statements.unshift(s);
        activeIndex = 0;
    }
    if (!canWriteOnline() || cloudStartupRunning || cloudRefreshing) {
        render();
        return newDraft;
    }
    if (managerScoped()) {
        const epoch = lockSequence, vault = liveVault;
        revisionBusy = true;
        updateBatchStatus();
        try {
            await prepareImportEvidence(s);
            if (s.sourceKind === 'csv' && !s.paymentDate && s.cardId && s.billingMonth) {
                s.paymentDate = csvPaymentDate(s.cardId, s.billingMonth);
                if (s.paymentDate) {
                    importedSignatures.set(s, statementSignature(s));
                    await prepareImportEvidence(s);
                }
            }
        }
        catch (error) {
            if (epoch !== lockSequence || vault !== liveVault || !statements.includes(s))
                return false;
            operationResult('明細は取込待ちに保持しています。最新明細を確認できませんでした。', 'warn');
            return newDraft;
        }
        finally {
            revisionBusy = false;
            render();
        }
        if (epoch !== lockSequence || vault !== liveVault || !statements.includes(s))
            return false;
    }
    // Keep the parsed source regardless of collision; no conversion into an error string.
    const others = statements.filter(existing => existing !== s);
    const decision = planStatementImport(others, s, existing => importedSignatures.get(existing) ?? statementSignature(existing));
    if (decision.kind === 'blocked' || decision.kind === 'duplicate') {
        activeIndex = statements.indexOf(s);
        render();
        return newDraft;
    }
    if (decision.kind === 'revision') {
        const existing = others[decision.index];
        const index = statements.indexOf(existing);
        if (importErrors(s, !!source).length) {
            render();
            return newDraft;
        }
        if (existing.confirmation === 'confirmed' && s.confirmation !== 'confirmed' && source && savedIds.has(existing)) {
            const record = scopedStatementBases.get(existing) ?? liveVault?.readonlyRecords?.().find(r => r.id === savedIds.get(existing));
            if (record?.originalSha256 && await originalDigest(source.bytes) === record.originalSha256) {
                toast('同じPDFのため、登録済みの確定状態を維持します。');
                render();
                return newDraft;
            }
        }
        if (hasUnsavedChanges(existing) && !importStaged.has(existing)) {
            toast('同じ月に未保存の編集があります。先に明細の管理で保存してください。');
            render();
            return newDraft;
        }
        const prepared = prepareStatementRevision(existing, s);
        const baseline = JSON.stringify(existing), incomingBaseline = JSON.stringify(s), epoch = lockSequence, vault = liveVault;
        revisionBusy = true;
        render();
        try {
            if (!await confirmStatementRevision(existing, prepared.statement, prepared.diff)) {
                if (epoch !== lockSequence || liveVault !== vault)
                    return false;
                return newDraft;
            }
            // A cloud refresh or local edit while the dialog was open must not retarget the replacement.
            if (epoch !== lockSequence || liveVault !== vault || statements[index] !== existing || JSON.stringify(existing) !== baseline || JSON.stringify(s) !== incomingBaseline ||
                (!statements.includes(s) || !importStaged.has(s) || savedIds.has(s)))
                throw new Error('差し替え対象が更新されました。最新の明細を確認してください。');
            const revised = prepared.statement;
            if (existing.confirmation === 'confirmed' && revised.confirmation !== 'confirmed')
                approvedConfirmationRegressions.add(revised);
            statements[index] = revised;
            const oldId = savedIds.get(existing) ?? pendingCloudIds.get(existing);
            if (oldId) {
                if (savedIds.has(existing)) {
                    savedIds.set(revised, oldId);
                    const expected = scopedStatementBases.get(existing);
                    if (expected)
                        scopedStatementBases.set(revised, expected);
                    savedFingerprints.set(revised, savedFingerprints.get(existing) ?? statementWorkingFingerprint(existing));
                    dirty.add(revised);
                }
                else
                    pendingCloudIds.set(revised, oldId);
                if (originalSaved.has(existing))
                    originalSaved.add(revised);
            }
            attachSource(revised, source);
            importedSignatures.set(revised, statementSignature(s));
            importStaged.add(revised);
            const draftIndex = statements.indexOf(s);
            importStaged.delete(s);
            pendingSources.delete(s);
            statements.splice(draftIndex, 1);
            activeIndex = statements.indexOf(revised);
            render();
        }
        finally {
            revisionBusy = false;
            render();
        }
        return true;
    }
    if (queued) {
        render();
        return true;
    }
    render();
    return true;
}
/** Explicit human verification is restricted to a complete, selected PDF
 * replacing a not-yet-confirmed record. Never infer finality from equal amounts. */
function canConfirmUnclassifiedPdfDraft(s) {
    return s.sourceKind === 'pdf' && s.confirmation === 'unknown' && !!s.cardId && !!s.billingMonth &&
        importStaged.has(s) && !savedIds.has(s) && pendingSources.has(s) && !importErrors(s, true).length &&
        statements.filter(old => old !== s && statementMonthsConflict(old, s)).length === 1 &&
        statements.some(old => old !== s && savedIds.has(old) && statementMonthsConflict(old, s) && (old.confirmation !== 'confirmed' || old.sourceKind === 'manual'));
}
async function confirmUnclassifiedPdfDraft(s) {
    if (!canConfirmUnclassifiedPdfDraft(s) || batchBusy || filesBusy || revisionBusy || liveVault?.hasPendingYearBatch || confirmationPending())
        return;
    const valid = confirmationContext(), baseline = JSON.stringify(s), source = pendingSources.get(s);
    const old = statements.find(other => other !== s && statementMonthsConflict(other, s));
    const oldBaseline = JSON.stringify(old);
    if (!await requestConfirmation({ owner: ordinaryConfirmationOwner, title: '確定明細ですか？', message: '自動判定では確定を確認できませんでした。カード会社の公式画面・PDF原本で、このカードと請求月の請求金額が確定済みであることを確認した場合だけ進んでください。暫定明細のままなら取り消してください。', acceptLabel: '確定済みを確認した', cancelLabel: '取り消す' }))
        return;
    if (!valid() || !statements.includes(s) || !statements.includes(old) || JSON.stringify(old) !== oldBaseline || JSON.stringify(s) !== baseline || pendingSources.get(s) !== source || !canConfirmUnclassifiedPdfDraft(s) || batchBusy || filesBusy || revisionBusy || liveVault?.hasPendingYearBatch)
        return;
    const previousSignature = importedSignatures.get(s);
    s.confirmation = 'confirmed';
    importedSignatures.set(s, statementSignature(s));
    try {
        await resolveSelectedImport(s);
    }
    finally {
        // Confirmation belongs only to this approved replacement, not to a reusable draft.
        if (statements.includes(s) && importStaged.has(s) && !savedIds.has(s)) {
            s.confirmation = 'unknown';
            if (previousSignature !== undefined)
                importedSignatures.set(s, previousSignature);
            else
                importedSignatures.delete(s);
            render();
        }
    }
}
/** Shared entry point: manual zero is a normal import draft, saved by the existing batch action. */
function closeManualZeroDialog() {
    const dialog = document.getElementById('manual-zero-dialog');
    if (dialog?.open)
        dialog.close();
    if (dialog) {
        for (const id of ['manual-zero-card', 'manual-zero-year', 'manual-zero-period'])
            $(id).replaceChildren();
        $('manual-zero-error').textContent = '';
        $('manual-zero-error').classList.add('hidden');
    }
}
function bindManualZeroDialog() {
    const dialog = $('manual-zero-dialog'), card = $('manual-zero-card'), year = $('manual-zero-year'), period = $('manual-zero-period'), error = $('manual-zero-error');
    const submit = dialog.querySelector('button[type="submit"]');
    const busy = () => batchBusy || filesBusy || revisionBusy || cloudRefreshing || !!liveVault?.hasPendingYearBatch || !liveVault?.unlocked || liveVault.recoveryOnly;
    const currentMonth = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 7);
    const occupied = (s) => statements.some(other => statementMonthsConflict(other, s));
    let preferred = '';
    const clearError = () => { error.textContent = ''; error.classList.add('hidden'); };
    const renderPeriods = () => {
        const now = currentMonth();
        const options = [];
        if (card.value && year.value) {
            for (let m = 12; m >= 1; m--) {
                const value = `${year.value}-${String(m).padStart(2, '0')}`;
                if (value <= now && !occupied(createManualZeroStatement(card.value, value, now)))
                    options.push(new Option(`${m}月`, value));
            }
        }
        const placeholder = new Option(!card.value ? 'カードを選択' : options.length ? '月を選択' : '登録できる月がありません', '');
        placeholder.disabled = true;
        period.replaceChildren(placeholder, ...options);
        period.value = options.some(option => option.value === preferred) ? preferred : '';
        period.disabled = !options.length;
        submit.disabled = !period.value;
    };
    const open = (fromManager) => {
        if (busy() || document.querySelector('dialog[open]'))
            return;
        card.replaceChildren(new Option('カードを選択', ''), ...CARDS.map(c => new Option(cardDisplayName(c.id) ?? c.name, c.id)));
        const now = currentMonth();
        preferred = fromManager && manageYear !== 'all' && manageMonth !== 'all' ? `${manageYear}-${manageMonth}` : now;
        if (preferred > now)
            preferred = now;
        const currentYear = Number(now.slice(0, 4));
        year.replaceChildren(...Array.from({ length: currentYear - 1899 }, (_, i) => new Option(`${currentYear - i}年`, String(currentYear - i))));
        year.value = preferred.slice(0, 4);
        clearError();
        renderPeriods();
        dialog.showModal();
        card.focus();
    };
    card.addEventListener('change', () => { clearError(); renderPeriods(); });
    year.addEventListener('change', () => { clearError(); preferred = ''; renderPeriods(); });
    period.addEventListener('change', () => { clearError(); preferred = period.value; submit.disabled = !period.value; });
    $('import-manual-zero-open').addEventListener('click', () => { if (!managerScoped()) {
        open(false);
        return;
    } if (busy())
        return; revisionBusy = true; void promoteImportDrafts().then(() => { revisionBusy = false; open(false); }).catch(error => operationResult(error instanceof Error ? error.message : '年度明細を取得できませんでした。', 'bad')).finally(() => { revisionBusy = false; render(); }); });
    $('manage-manual-zero-open').addEventListener('click', () => afterCompleteOpening(() => { if (!$('manage-view').classList.contains('hidden'))
        open(true); }));
    $('manual-zero-close').addEventListener('click', closeManualZeroDialog);
    $('manual-zero-cancel').addEventListener('click', closeManualZeroDialog);
    bindModalDismiss(dialog, closeManualZeroDialog);
    $('manual-zero-form').addEventListener('submit', event => {
        event.preventDefault();
        if (!dialog.open || busy())
            return;
        try {
            const s = createManualZeroStatement(card.value, period.value);
            if (occupied(s)) {
                renderPeriods();
                throw new Error('同じカード・支払月の明細が既にあります。明細管理または取込待ちをご確認ください。');
            }
            closeManualZeroDialog();
            void acceptStatement(s).then(accepted => { if (accepted && liveVault?.unlocked && !$('manage-view').classList.contains('hidden'))
                showView('import'); }).catch(e => operationResult(e instanceof Error ? e.message : '請求なしを追加できませんでした。', 'bad'));
        }
        catch (e) {
            error.textContent = e instanceof Error ? e.message : '請求なしを登録できませんでした。';
            error.classList.remove('hidden');
        }
    });
}
/** Explicit selection resolves a previously ambiguous issuer without re-reading the PDF. */
async function resolveSelectedImport(s) {
    if (batchBusy || filesBusy || revisionBusy || liveVault?.hasPendingYearBatch || !importStaged.has(s) || savedIds.has(s) || !s.cardId || !s.billingMonth)
        return;
    if (!managerScoped() && !statements.some(other => other !== s && statementMonthsConflict(other, s)))
        return;
    const epoch = lockSequence, vault = liveVault;
    try {
        await acceptStatement(s, pendingSources.get(s), s);
    }
    catch (error) {
        if (epoch === lockSequence && liveVault === vault)
            operationResult(error instanceof Error ? error.message : '差し替えを確認できませんでした。', 'bad');
    }
}
function bindImportCardChoices() {
    $('import-rakuten-choice').addEventListener('change', event => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.type !== 'radio')
            return;
        const s = importActive();
        if (!s || s.sourceKind === 'manual' || s.provider !== 'rakuten' || !['rakuten-etc', 'rakuten-mizuho'].includes(input.value))
            return;
        if (batchBusy || filesBusy || revisionBusy || liveVault?.hasPendingYearBatch || savedIds.has(s))
            return;
        s.cardId = input.value;
        if (s.issuedOn && liveVault?.unlocked) {
            applyPublicationConfirmation(s, liveVault.assetSettings().cardPreferences?.[s.cardId]);
            importedSignatures.set(s, statementSignature(s));
        }
        markDirty(s);
        void resolveSelectedImport(s);
    });
    $('import-smbc-choice').addEventListener('change', event => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.type !== 'radio')
            return;
        const s = importActive();
        if (!s || s.sourceKind === 'manual' || s.provider !== 'smbc' || s.sourceKind === 'csv' || !['smbc-nl', 'amazon'].includes(input.value))
            return;
        if (batchBusy || filesBusy || revisionBusy || liveVault?.hasPendingYearBatch || savedIds.has(s))
            return;
        s.cardId = input.value;
        markDirty(s);
        void resolveSelectedImport(s);
    });
}
/** A successful upload closes the dialog only when nothing still needs attention. */
function importBatchIsClean(accepted, rejected, failed) {
    return accepted > 0 && rejected === 0 && failed === 0 && currentUploadFailures.length === 0 && !importUploadFeedback;
}
async function handleFiles(files) {
    if (filesBusy)
        return;
    if (batchBusy || revisionBusy) {
        toast('別の取込処理が完了してから追加してください。');
        return;
    }
    const chosen = Array.from(files);
    if (!chosen.length)
        return;
    const epoch = lockSequence, controller = new AbortController();
    importAbort = controller;
    const current = () => epoch === lockSequence && !controller.signal.aborted;
    filesBusy = true;
    importUploadFeedback = '';
    currentUploadFailures.splice(0);
    updateImportUploadFeedback();
    updateBatchStatus();
    let accepted = 0, rejected = 0, failed = 0;
    try {
        for (const file of chosen) {
            if (!current())
                return;
            const name = file.name.toLowerCase();
            if (!name.endsWith('.pdf') && !name.endsWith('.csv')) {
                const reason = `${file.name}: CSVまたはPDF形式ではありません。`;
                failedImports.push(reason);
                currentUploadFailures.push(reason);
                failed++;
                render();
                continue;
            }
            try {
                let result = false;
                if (name.endsWith('.csv')) {
                    if (file.size === 0 || file.size > 2_000_000)
                        throw new Error('CSVのサイズが不正です（上限2MB）。');
                    const bytes = await file.arrayBuffer();
                    if (!current())
                        return;
                    const text = decodeCardCsv(bytes);
                    const meta = identifyCardCsv(text, file.name);
                    const date = managerScoped() || !canWriteOnline() || cloudStartupRunning || cloudRefreshing ? null : csvPaymentDate(meta.cardId, meta.billingMonth);
                    result = await acceptStatement(parseCardCsv(text, file.name, date));
                }
                else {
                    // Check the 15 MB limit BEFORE allocating a byte buffer.
                    assertPdfLimits(file.size);
                    // Read the Blob once. PDF.js receives its own copy because its
                    // worker may transfer (detach) the buffer during extraction.
                    const originalBytes = new Uint8Array(await file.arrayBuffer());
                    if (!current())
                        return;
                    const parsed = await parsePdfFile(file, originalBytes, controller.signal);
                    if (!current())
                        return;
                    result = await acceptStatement(parsed, { bytes: originalBytes, mime: 'application/pdf' });
                }
                if (!current())
                    return;
                if (result)
                    accepted++;
                else
                    rejected++;
            }
            catch (error) {
                if (!current())
                    return;
                const reason = `${file.name}: ${error instanceof Error ? error.message : '読み込みに失敗しました。'}`;
                failedImports.push(reason);
                currentUploadFailures.push(reason);
                failed++;
                render();
            }
        }
    }
    finally {
        if (importAbort === controller)
            importAbort = null;
        filesBusy = false;
        render();
        if (!current())
            return;
        // A clean successful batch returns to the review list. Failed/duplicate
        // batches remain open so the user can see what happened and retry.
        if (importBatchIsClean(accepted, rejected, failed))
            closeImportAddDialog();
        else if (accepted === 0 && rejected > 0 && failed === 0 && !importUploadFeedback)
            importUploadFeedback = '追加できる新しい明細はありませんでした。';
        updateImportUploadFeedback();
        if (failed)
            toast(`${failed}件の明細を解析できませんでした。`);
    }
}
const THEME_KEY = 'finance-theme';
function getThemeMode() {
    try {
        return localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
    }
    catch {
        return 'light';
    }
}
function applyTheme(mode) {
    document.documentElement.dataset.theme = mode;
}
function initTheme() {
    const toggles = [document.getElementById('mobile-theme-toggle'), document.getElementById('desktop-theme-toggle')];
    const syncIcons = () => {
        const dark = document.documentElement.dataset.theme === 'dark';
        const message = dark ? 'ライトモードに切り替える' : 'ダークモードに切り替える';
        for (const toggle of toggles) {
            if (!toggle)
                continue;
            toggle.setAttribute('aria-label', message);
            toggle.setAttribute('aria-pressed', String(dark));
            toggle.title = message;
        }
    };
    applyTheme(getThemeMode());
    syncIcons();
    for (const toggle of toggles)
        toggle?.addEventListener('click', () => {
            const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
            try {
                localStorage.setItem(THEME_KEY, next);
            }
            catch { /* Private browsing */ }
            applyTheme(next);
            syncIcons();
        });
}
function bindMerchantRuleControls() {
    $('rules-search').addEventListener('input', renderRuleList);
    for (const card of CARDS) {
        const opt = document.createElement('option');
        opt.value = card.id;
        opt.textContent = card.name;
        $('rule-card').append(opt);
        const recentOption = document.createElement('option');
        recentOption.value = card.id;
        recentOption.textContent = card.name;
        $('recent-merchants-card').append(recentOption);
    }
    $('rules-category-add').addEventListener('click', addDraftCategory);
    $('rules-category-name').addEventListener('input', updateCategoryDraftStatus);
    $('rules-category-color').addEventListener('change', updateCategoryDraftStatus);
    $('rules-pick-merchant').addEventListener('click', openRecentMerchants);
    $('rules-category-jump').addEventListener('click', openCategoryDialog);
    $('categories-dialog-close').addEventListener('click', closeCategoryDialog);
    $('categories-dialog-cancel').addEventListener('click', closeCategoryDialog);
    $('categories-dialog-save').addEventListener('click', () => { void saveCategoryDialog(); });
    bindModalDismiss($('categories-dialog'), () => { void closeCategoryDialog(); });
    $('recent-merchants-close').addEventListener('click', () => $('recent-merchants-dialog').close());
    bindModalDismiss($('recent-merchants-dialog'), () => $('recent-merchants-dialog').close());
    $('recent-merchants-card').addEventListener('change', resetRecentMerchantResults);
    $('recent-merchants-search').addEventListener('input', resetRecentMerchantResults);
    $('recent-merchants-dialog').addEventListener('keydown', event => {
        if (!(event instanceof KeyboardEvent) || event.isComposing || !['ArrowDown', 'ArrowUp'].includes(event.key))
            return;
        const list = $('recent-merchants-list');
        const items = Array.from(list.querySelectorAll('.recent-merchant-item'));
        const index = items.indexOf(document.activeElement);
        if (event.target !== $('recent-merchants-search') && index < 0)
            return;
        if (!items.length)
            return;
        event.preventDefault();
        const next = index < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1) : index + (event.key === 'ArrowDown' ? 1 : -1);
        if (next < 0) {
            $('recent-merchants-search').focus();
            return;
        }
        if (next >= items.length && recentLimit < recentTotal) {
            recentLimit += RECENT_PAGE_SIZE;
            renderRecentMerchants(true);
        }
        list.querySelectorAll('.recent-merchant-item')[next]?.focus();
    });
    syncRecentMerchantPeriod = bindMonthNavigator($('recent-merchants-period-controls'), {
        previous: $('recent-merchants-prev-month'), picker: $('recent-merchants-period'), next: $('recent-merchants-next-month'), current: $('recent-merchants-current-month'), all: $('recent-merchants-show-all')
    }, () => recentPeriod, changeRecentMerchantPeriod, () => ({ label: '利用年月', today: localMonth(), all: () => changeRecentMerchantPeriod('') }));
    $('recent-merchants-list').addEventListener('scroll', () => {
        if ((!canWriteOnline() && !cacheOnly()) || !$('recent-merchants-dialog').open || recentLimit >= recentTotal)
            return;
        const list = $('recent-merchants-list');
        if (list.scrollHeight - list.scrollTop - list.clientHeight > 2)
            return;
        recentLimit += RECENT_PAGE_SIZE;
        renderRecentMerchants(true);
    }, { passive: true });
    $('rule-category').addEventListener('change', updateRuleCategoryVisual);
    $('rule-reset').addEventListener('click', () => { if ((canWriteOnline() || cacheOnly()) && !rulesBusy && !confirmationPending())
        resetRuleEditor(true); });
    $('rule-back-fixed-costs').addEventListener('click', () => { void (async () => { if ((ruleReturnToFixedCosts || ruleReturnToManager) && await allowRuleReplacement())
        finishRuleEditor(); })(); });
    document.querySelectorAll('input[name="rule-mode-choice"]').forEach(radio => radio.addEventListener('change', () => {
        if (radio.checked) {
            $('rule-mode').value = radio.value;
            updateFixedRulePreview();
        }
    }));
    $('rule-pattern-add').addEventListener('click', () => { addRulePatternAlternative(); updateFixedRulePreview(); syncRuleReset(); });
    $('rules-form').addEventListener('input', () => { updateFixedRulePreview(); syncRuleReset(); });
    $('rules-form').addEventListener('change', () => { updateFixedRulePreview(); syncRuleReset(); });
    $('rules-form').addEventListener('submit', event => {
        event.preventDefault();
        if (rulesBusy || confirmationPending() || !liveVault?.unlocked || !canWriteOnline())
            return;
        if (cachedRuleOriginal) {
            // Refuse a stale/deleted rule without consuming the user's local draft.
            if (JSON.stringify(rules().find(r => r.id === cachedRuleOriginal.id)) !== JSON.stringify(cachedRuleOriginal)) {
                operationResult('ルールが更新されました。入力内容を確認し、最新のルールから編集し直してください。', 'warn');
                return;
            }
            ruleRecoveryBase ??= liveVault.captureRuleEditBase();
            cachedRuleOriginal = null;
        }
        const selectedCategory = $('rule-category').value;
        if (selectedCategory && !categories().some(c => c.id === selectedCategory)) {
            operationResult('カテゴリーが更新されました。最新のカテゴリーを選択してください。', 'warn');
            return;
        }
        updateFixedRulePreview();
        if (liveVault.hasCompleteRecords === false && $('rule-fixed-cost').checked && !ruleSource()) {
            operationResult('固定費の利用実績を取得してから保存してください。', 'warn');
            return;
        }
        if (cachedFixedRuleTarget) {
            const source = ruleSource(), target = cachedFixedRuleTarget;
            if (!source || target.legacy && JSON.stringify(source.assets.fixedCosts?.find(x => x.id === target.legacy.id)) !== JSON.stringify(target.legacy) || target.candidate && JSON.stringify(pendingCardSubscriptions(source, ruleToday()).find(x => x.key === target.candidate.key)) !== JSON.stringify(target.candidate)) {
                operationResult('固定費の登録元が更新されました。入力内容を確認し、最新情報から編集し直してください。', 'warn');
                return;
            }
            ruleRecoveryBase ??= liveVault.captureRuleEditBase();
        }
        const candidate = proposedRule();
        if (!candidate) {
            if (!$('rule-fixed-route').hidden) {
                toast('固定費にする利用先条件を確認してください。');
                $('rule-fixed-pattern').focus();
            }
            else
                toast('利用先ルールの入力内容を確認してください。');
            return;
        }
        if (candidate.fixedCost && !fixedRuleEligible(candidate)) {
            toast(candidate.cardId !== null && !getCard(candidate.cardId) ? '対象カードを確認してください。' : candidate.patterns?.length ? '固定費にする利用先条件を1件選んでください。' : fixedRuleKey(candidate).length > 240 ? '固定費の利用先条件が長すぎます。短い条件を指定してください。' : '固定費の利用先条件を確認してください。');
            return;
        }
        // Preserve only multi-merchant classifications when selecting a single contract.
        const original = rules().find(r => r.id === editingRuleId);
        const split = !!candidate.fixedCost && !!original && !original.fixedCost && !$('rule-fixed-route').hidden;
        if (split || candidate.fixedCost && !original) {
            const duplicate = rules().find(r => r.id !== editingRuleId && fixedRuleEligible(r) && r.mode === candidate.mode && fixedRuleKey(r) === fixedRuleKey(candidate));
            if (duplicate) {
                toast('同じ対象カード・利用先条件のルールは登録済みです。一覧の該当ルールから固定費を設定してください。');
                return;
            }
        }
        if (candidate.fixedCost && rules().some(r => r.id !== editingRuleId && r.fixedCost && (fixedRuleKey(r) === fixedRuleKey(candidate) || fixedRulesOverlap(r, candidate)))) {
            toast('固定費の利用先条件が重複しています。登録済みルールを確認してください。');
            return;
        }
        if (split) {
            splitRuleId ??= crypto.randomUUID();
            candidate.id = splitRuleId;
        }
        else if (!editingRuleId) {
            editingRuleId = crypto.randomUUID();
            candidate.id = editingRuleId;
        }
        void saveRule(candidate, true);
    });
}
function bindManagerControls() {
    $('manage-back-analysis').addEventListener('click', () => {
        showView('analysis');
        const content = document.querySelector('.workspace > .content');
        if (content)
            content.scrollTop = analysisReturnContentY;
        window.scrollTo(0, analysisReturnPageY);
    });
    $('manage-drilldown-clear').addEventListener('click', () => {
        if (managerIntentBlocks() || scopedManagerDraftBlocks())
            return;
        navigationRequest++;
        managerRequestedId = null;
        activeAnalysisDrilldown = null;
        drilldownRows.clear();
        activeIndex = -1;
        selectVisibleManagerStatement();
        renderManager();
        $('manage-back-analysis').classList.add('hidden');
    });
    $('manage-back-summary').addEventListener('click', () => {
        showView('summary');
        const content = document.querySelector('.workspace .content');
        if (content)
            content.scrollTop = summaryReturnContentY;
        window.scrollTo(0, summaryReturnPageY);
    });
    $('manage-original-download').addEventListener('click', () => { void downloadManagedOriginal(); });
    for (const [key, id] of [['usedOn', 'manage-sort-date'], ['amount', 'manage-sort-amount']]) {
        $(id).addEventListener('click', () => {
            manageSort = { key, direction: manageSort?.key === key && manageSort.direction === 'asc' ? 'desc' : 'asc' };
            renderManager();
        });
    }
    $('manage-provisional-only').addEventListener('click', () => {
        if (managerIntentBlocks() || scopedManagerDraftBlocks())
            return;
        navigationRequest++;
        managerRequestedId = null;
        manageProvisionalOnly = !manageProvisionalOnly;
        if (manageProvisionalOnly) {
            manageYear = 'all';
            manageMonth = 'all';
        }
        selectVisibleManagerStatement();
        renderManager();
    });
    syncManagerPeriod = bindMonthNavigator($('manage-period-controls'), {
        previous: $('manage-prev-month'), picker: $('manage-period'), next: $('manage-next-month'), current: $('manage-current-month'), all: $('manage-show-all')
    }, () => manageYear === 'all' || manageMonth === 'all' ? '' : `${manageYear}-${manageMonth}`, manageChangePeriod, managerPeriodOptions);
    $('manage-clear-changes').addEventListener('click', clearManagerChanges);
    $('manage-confirm-statement').addEventListener('click', () => { void confirmManagedStatement(); });
    $('manage-save').addEventListener('click', () => { if (!canWriteOnline() || cachedManagerDirty())
        return; const s = active(); if (s) {
        if (savedIds.has(s)) {
            void saveEditedStatement(s, true);
        }
        else
            void saveAllPending();
    } });
    $('manage-delete').addEventListener('click', () => { if (canWriteOnline() && !cachedManagerDirty() && activeIndex >= 0)
        void deleteStatement(activeIndex); });
    $('manage-resolve-year').addEventListener('click', () => withCompleteManagedStatement(() => { void resolveManagedYearConflict(); }));
    $('manage-add-row').addEventListener('click', () => { const s = managerWorkingStatement(); if (batchBusy || filesBusy || (!cacheOnly() && !canWriteOnline()) || (!cacheOnly() && cloudRefreshing) || !s || $('manage-add-row').matches(':disabled') || isZeroUsage(s) || conflictStorageYears.has(s))
        return; s.rows.push({ id: crypto.randomUUID(), usedOn: new Date().toISOString().slice(0, 10), merchant: '', amount: 0 }); markDirty(s); });
}
function bindPasteImport() {
    const pasteInput = $('paste-input');
    let accepting = null;
    pasteInput.addEventListener('input', () => { pasteAttempt++; });
    $('parse-paste').addEventListener('click', () => {
        if (accepting === pasteAttempt || filesBusy || batchBusy || revisionBusy)
            return;
        if (!pasteInput.value.trim()) {
            importUploadFeedback = '明細を貼り付けてください。';
            updateImportUploadFeedback();
            return;
        }
        importUploadFeedback = '';
        currentUploadFailures.splice(0);
        updateImportUploadFeedback();
        const recordPasteFailure = (error) => {
            importUploadFeedback = error instanceof Error ? error.message : '解析できませんでした。';
            updateImportUploadFeedback();
        };
        try {
            const text = pasteInput.value, attempt = ++pasteAttempt;
            const s = parseStatementText(text, 'paste', 'Web明細の貼り付け');
            const epoch = lockSequence;
            const current = () => epoch === lockSequence && attempt === pasteAttempt && pasteInput.value === text;
            accepting = attempt;
            void acceptStatement(s).then(added => {
                if (!current() || !added)
                    return;
                pasteInput.value = '';
                if (importBatchIsClean(1, 0, 0))
                    closeImportAddDialog();
            }).catch(error => {
                if (!current())
                    return;
                recordPasteFailure(error);
            }).finally(() => { if (accepting === attempt)
                accepting = null; });
        }
        catch (error) {
            recordPasteFailure(error);
        }
    });
}
function init() {
    purgeLegacyTabKey();
    // Register navigation before complex initializers. A failure later must not
    // prevent opening Settings to investigate the startup problem.
    $('brand-home').addEventListener('click', () => showView('home'));
    $('nav-home').addEventListener('click', () => showView('home'));
    $('manage-back-home').addEventListener('click', () => showView('home'));
    $('import-back-home').addEventListener('click', () => showView('home'));
    $('assets-back-home').addEventListener('click', () => showView('home'));
    $('nav-import').addEventListener('click', () => showView('import'));
    $('nav-manage').addEventListener('click', () => { manageReturnToSummary = false; activeAnalysisDrilldown = null; showView('manage'); });
    $('nav-summary').addEventListener('click', () => showView('summary'));
    $('nav-analysis').addEventListener('click', () => showView('analysis'));
    $('nav-reports').addEventListener('click', () => showView('reports'));
    $('nav-subscriptions').addEventListener('click', () => showView('subscriptions'));
    $('nav-rules').addEventListener('click', () => showView('rules'));
    $('nav-assets').addEventListener('click', () => showView('assets'));
    $('nav-future').addEventListener('click', () => showView('future'));
    $('nav-settings').addEventListener('click', () => showView('settings'));
    $('import-payment-settings').addEventListener('click', () => showView('settings'));
    initCloudActionControls();
    initActivityLog();
    initReleaseHistoryNavigation();
    // storage events fire only in *other* tabs of this origin, never the sender.
    window.addEventListener('storage', event => {
        if (event.key !== CROSS_TAB_LOCK_KEY || !event.newValue)
            return;
        const storage = localStorageSafe();
        if (storage)
            try {
                setManualLock(storage);
            }
            catch { /* Automatic unlock fails closed without storage. */ }
        clearUnlockedFinanceViews();
        operationResult('別のFinanceタブで保管庫がロック・切り替えされました。このタブもロックしました。未保存の作業は破棄されています。', 'warn');
    });
    document.addEventListener('input', () => { draftInputRevision++; }, true);
    document.addEventListener('change', () => { draftInputRevision++; }, true);
    initPasswordFields();
    initTheme();
    let sidebarCollapsed = false;
    try {
        sidebarCollapsed = window.localStorage.getItem('finance-sidebar-collapsed') !== '0';
    }
    catch {
        sidebarCollapsed = true;
    }
    setDesktopMenuCollapsed(sidebarCollapsed);
    document.documentElement.classList.remove('finance-nav-boot-collapsed');
    document.getElementById('sidebar-collapse-toggle')?.addEventListener('click', () => {
        setDesktopMenuCollapsed(!document.querySelector('.app-shell')?.classList.contains('nav-collapsed'));
    });
    const desktopSidebar = document.getElementById('finance-sidebar');
    // Capture before individual navigation handlers call showView()/retract the
    // drawer. Do not suppress keyboard activation or non-mouse navigation.
    desktopSidebar?.addEventListener('click', event => {
        if (event.detail > 0 && event.target instanceof Element && event.target.closest('.nav-entry'))
            blockDesktopMenuHoverUntilExit(desktopSidebar);
    }, true);
    // Pointerleave generated by a shrinking fixed drawer is NOT a physical
    // exit. Release only when the mouse actually moves beyond its old bounds.
    document.addEventListener('pointermove', event => {
        if (event.pointerType === 'mouse')
            releaseDesktopMenuHoverOnMove(event.clientX, event.clientY);
    });
    desktopSidebar?.addEventListener('pointerenter', event => {
        if (event.pointerType === 'mouse')
            scheduleDesktopMenuPeek();
    });
    desktopSidebar?.addEventListener('pointerleave', () => { closeDesktopMenuPeek(); });
    desktopSidebar?.addEventListener('pointerover', event => {
        if (desktopMenuNavigationHoverBlock || event.pointerType !== 'mouse' || !document.querySelector('.app-shell.nav-collapsed:not(.nav-peeking)'))
            return;
        const target = event.target instanceof Element ? event.target.closest('[data-nav-label]') : null;
        const tip = document.getElementById('sidebar-tooltip');
        if (!tip || !target || !desktopSidebar.contains(target))
            return;
        const bounds = target.getBoundingClientRect();
        tip.textContent = target.dataset.navLabel ?? '';
        tip.style.left = `${Math.round(desktopSidebar.getBoundingClientRect().right + 9)}px`;
        tip.style.top = `${Math.max(6, Math.min(window.innerHeight - 42, bounds.top + bounds.height / 2 - 18))}px`;
        tip.hidden = false;
    });
    desktopSidebar?.addEventListener('pointerout', event => {
        if (event.relatedTarget instanceof Node && event.target instanceof Element) {
            const old = event.target.closest('[data-nav-label]');
            const next = event.relatedTarget instanceof Element ? event.relatedTarget.closest('[data-nav-label]') : null;
            if (old && old === next)
                return;
        }
        hideSidebarTooltip();
    });
    desktopSidebar?.addEventListener('click', event => {
        if (!(event.target instanceof Element && event.target.closest('.nav-entry')))
            return;
        const shell = document.querySelector('.app-shell');
        if (shell?.classList.contains('nav-peek-closing'))
            return;
        if (shell?.classList.contains('nav-peeking'))
            closeDesktopMenuPeek();
        else
            clearDesktopMenuPeek();
    });
    const mobileToggle = document.getElementById('mobile-nav-toggle');
    const mobileBreakpoint = window.matchMedia('(max-width: 800px)');
    initMobileHeaderScroll(mobileBreakpoint);
    setMobileMenuOpen(false);
    mobileToggle?.addEventListener('click', () => {
        setMobileMenuOpen(!document.getElementById('finance-sidebar')?.classList.contains('mobile-open'));
    });
    mobileBreakpoint.addEventListener('change', () => {
        setMobileMenuOpen(false);
        setDesktopMenuCollapsed(!!document.querySelector('.app-shell')?.classList.contains('nav-collapsed'));
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && document.getElementById('finance-sidebar')?.classList.contains('mobile-open')) {
            setMobileMenuOpen(false);
            mobileToggle?.focus();
        }
    });
    document.addEventListener('pointerdown', event => {
        const sidebar = document.getElementById('finance-sidebar');
        if (sidebar?.classList.contains('mobile-open') && event.target instanceof Node && !sidebar.contains(event.target))
            setMobileMenuOpen(false);
    });
    futureUi = initFutureProjection(() => null, () => {
        if (cacheOnly()) {
            const snapshot = displayCache();
            // The calculation contract has a credential field, but a display source never has a credential.
            const assets = { ...snapshot.assets, payrollAutoPassphrase: null };
            let result = cachedHomeSource();
            if (result.source && assets.birthMonth && assets.nisaCardRule?.enabled && suggestedNisaMonthly(assets, result.source.records, openingDay()).amount === 0) {
                result = cachedReportSource(s => ({ years: s.index.years }));
            }
            return { ...result, source: result.source ? { assets, records: result.source.records } : null };
        }
        const base = analysisSourceProvider?.() ?? null, vault = liveVault;
        let result = scopedReportSource('future', base, v => homeYearSelection(v.assetSettings(), openingDay(), v.merchantRules().some(rule => !!rule.fixedCost)));
        if (result.source && vault?.hasCompleteRecords === false && vault.assetSettings().birthMonth && vault.assetSettings().nisaCardRule?.enabled && suggestedNisaMonthly(vault.assetSettings(), result.source.records, openingDay()).amount === 0) {
            // Preserve the distinction between an old sample and no sample. Only the
            // missing-evidence case needs the historic fallback, never an active sample.
            result = scopedReportSource('future-history', base, v => ({ years: v.displayAvailableYears() }));
        }
        return { ...result, source: result.source && vault ? { assets: vault.assetSettings(), records: result.source.records } : null };
    });
    cardSettingsUi = initCardSettings(() => liveVault?.recoveryOnly ? null : liveVault, () => { refreshCardOptionLabels(); render(); }, () => cacheOnly() ? displayCache()?.assets ?? null : null);
    assetsUi = initAssetsSettings(() => liveVault?.recoveryOnly ? null : liveVault, categories, message => {
        operationResult(message);
        // showView() always renders the destination on entry. Update only the
        // currently visible view rather than rebuilding four hidden pages.
        render();
    }, (payrollOnly, dataChanged = true) => {
        if (!payrollOnly || dataChanged && ['home-view', 'assets-page', 'summary-view', 'analysis-view'].some(id => !$(id).classList.contains('hidden')))
            render();
        if (payrollOnly && !$('reports-view').classList.contains('hidden'))
            reportsUi?.refreshSource();
    }, id => { showView('subscriptions'); if (id)
        subscriptionsUi?.openFixedCost(id); }, () => {
        if (cacheOnly()) {
            const account = cachedReportSource(s => accountYearSelection(s.assets, openingDay(), s.rules.rules.some(r => !!r.fixedCost)));
            if (account.source)
                return account;
            const home = cachedHomeSource();
            return home.source ? { ...home, reconciliationAvailable: false } : account;
        }
        return scopedReportSource('assets', analysisSourceProvider?.() ?? null, vault => accountYearSelection(vault.assetSettings(), openingDay(), vault.merchantRules().some(rule => !!rule.fixedCost)));
    }, () => cacheOnly() ? displayCache() : null, cachedPayroll, updatePayrollDisplay, beginFinanceScopeCheck);
    const homeSource = () => {
        if (!liveVault?.unlocked || liveVault.recoveryOnly)
            return null;
        return { records: liveVault.scopedOpening?.records ?? liveVault.readonlyRecords(), rules: liveVault.merchantRules(),
            categories: liveVault.merchantCategories(), assets: liveVault.assetSettings(), fixedCostMigrations: liveVault.fixedCostMigrations(),
            settingsUnconfirmed: liveVault.hasUnconfirmedSettings, payroll: assetsUi?.payrollSnapshot() ?? { ready: false, syncedAt: null, entries: [] }, currentDay: new Date().toLocaleDateString('sv-SE') };
    };
    analysisSourceProvider = homeSource;
    const openCardSettings = () => { showView('settings'); const panel = document.getElementById('settings-card-disclosure'); if (panel) {
        panel.open = true;
        panel.scrollIntoView({ block: 'start' });
    } };
    homeUi = initHome({ source: homeSource, canWrite: canWriteOnline, scopedSource: () => cacheOnly() ? cachedHomeSource() : scopedReportSource('home', homeSource(), vault => homeYearSelection(vault.assetSettings(), openingDay(), vault.merchantRules().some(rule => !!rule.fixedCost))), openCardSettings,
        openPayrollSettings: () => { homeNavigationPending = true; showView('settings'); const panel = document.getElementById('settings-payroll-disclosure'); if (panel) {
            panel.open = true;
            panel.scrollIntoView({ block: 'start' });
        } },
        openBalanceAccount: id => { homeNavigationPending = true; showView('assets'); document.querySelector(`[data-balance-account="${id}"]`)?.scrollIntoView({ block: 'start' }); },
        openOneTimeMovements: () => { homeNavigationPending = true; showView('assets'); document.getElementById('assets-once-title')?.scrollIntoView({ block: 'start' }); },
        openFundingMovement: snapshot => { if (homeVisible())
            homeNavigationPending = true; showView('assets'); assetsUi?.openFundingMovement(snapshot); }, navigate: (destination, recordId, period) => {
            const navigate = () => {
                activeAnalysisDrilldown = null;
                analysisDrilldownSeed = null;
                drilldownRows.clear();
                if (destination === 'manage' && recordId) {
                    const record = (cacheOnly() ? cachedHomeSource() : scopedReportSource('home', homeSource(), vault => homeYearSelection(vault.assetSettings(), openingDay(), vault.merchantRules().some(rule => !!rule.fixedCost)))).source?.records.find(item => item.id === recordId);
                    if (!record) {
                        toast('明細が見つかりません。OneDriveを更新してください。');
                        return;
                    }
                    targetManagedRecord(recordId, record.statement.billingMonth);
                }
                if (destination === 'summary' && period)
                    summaryUi?.setPeriod(period);
                homeNavigationPending = true;
                showView(destination);
            };
            if (scopedPage(destination))
                navigate();
            else
                afterCompleteOpening(navigate);
        }, saveMizuhoFunding: async (month, done, snapshot) => {
            if (!liveVault?.unlocked || !canWriteOnline())
                throw new Error('OneDrive保管庫を解除してください。');
            const vault = liveVault, epoch = lockSequence;
            await vault.setMizuhoFundingChecked(month, done, snapshot);
            if (vault !== liveVault || epoch !== lockSequence || !vault.unlocked)
                throw new Error('保管庫が変更されました。');
        } });
    analysisUi = initAnalysis({ source: homeSource, scopedSource: (mode, end, count, year, today) => cacheOnly() ? cachedReportSource(() => analysisYearSelection(mode, end, count, year, today)) : scopedReportSource('analysis', homeSource(), () => analysisYearSelection(mode, end, count, year, today)), openMonth: (period) => { summaryUi?.setPeriod(period); showView('summary'); },
        openDrilldown: (request, context) => {
            if (!cacheOnly() && !homeSource()) {
                toast('先にOneDrive保管庫を解除してください。');
                return;
            }
            analysisReturnPageY = window.scrollY;
            const content = document.querySelector('.workspace > .content');
            analysisReturnContentY = content?.scrollTop ?? 0;
            activeAnalysisDrilldown = request;
            analysisDrilldownSeed = context;
            manageReturnToSummary = false;
            activeIndex = -1;
            showView('manage');
        }, openSettings: () => showView('settings'), openRecurring: openRecurringForReview, openFixedCost: id => openRecurringForReview(`cash:${id}`), openOneTime: openOneTimeForReview });
    subscriptionsUi = initSubscriptions({ source: homeSource, scopedSource: () => cacheOnly() ? cachedReportSource(s => homeYearSelection(s.assets, openingDay(), true)) : scopedReportSource('subscriptions', homeSource(), vault => homeYearSelection(vault.assetSettings(), openingDay(), true)), vault: () => canWriteOnline() ? liveVault : null,
        onSaved: () => {
            if (!$('home-view').classList.contains('hidden'))
                homeUi?.render();
            if (!$('summary-view').classList.contains('hidden'))
                summaryUi?.render();
            if (!$('analysis-view').classList.contains('hidden'))
                analysisUi?.render();
            if (!$('assets-page').classList.contains('hidden'))
                assetsUi?.render();
        }, openAccountSettings: () => showView('assets'), openCardRule: target => { void openCardFixedRule(target); } });
    reportsUi = initMonthlyReports({ source: period => scopedReportSource('reports', homeSource(), () => archivedReportYearSelection(period)), vault: () => liveVault });
    summaryUi = initMonthlySummary({
        source: homeSource, canWrite: canWriteOnline, scopedSource: period => cacheOnly() ? cachedReportSource(s => monthlyYearSelection(period, openingDay(), s.assets, s.rules.rules.some(r => !!r.fixedCost))) : scopedReportSource('summary', homeSource(), vault => monthlyYearSelection(period, openingDay(), vault.assetSettings(), vault.merchantRules().some(rule => !!rule.fixedCost))),
        openCardSettings,
        refreshCardData: async () => { await refreshCloud(); },
        saveCardNoUseMonth: async (period, confirmed) => { const vault = liveVault; if (!vault?.unlocked || !canWriteOnline())
            throw new Error('保管庫を解除してください。'); const epoch = lockSequence; await vault.setCardNoUseMonth(period, confirmed); if (vault !== liveVault || epoch !== lockSequence || !vault.unlocked)
            throw new Error('保管庫が変更されました。'); homeUi?.render(); },
        openReport: (period) => { reportsUi?.openPeriod(period); showView('reports'); },
        openRecurring: id => openRecurringForReview(id),
        openFixedCost: id => openRecurringForReview(`cash:${id}`),
        openOneTime: openOneTimeForReview,
        openDrilldown: (request) => {
            if (!cacheOnly() && !homeSource()) {
                toast('先にOneDrive保管庫を解除してください。');
                return;
            }
            summaryReturnPageY = window.scrollY;
            const content = document.querySelector('.workspace > .content');
            summaryReturnContentY = content?.scrollTop ?? 0;
            activeAnalysisDrilldown = request;
            manageReturnToSummary = true;
            activeIndex = -1;
            showView('manage');
        },
        openRecord: (id, billingMonth) => {
            targetManagedRecord(id, billingMonth === undefined ? statements.find(s => savedIds.get(s) === id)?.billingMonth : billingMonth);
            summaryReturnPageY = window.scrollY;
            const content = document.querySelector('.workspace .content');
            summaryReturnContentY = content?.scrollTop ?? 0;
            manageReturnToSummary = true;
            showView('manage');
            if (content)
                content.scrollTop = 0;
            window.scrollTo(0, 0);
        },
    });
    $('cloud-new-vault').addEventListener('click', () => {
        void (async () => {
            try {
                if (cloudStartupRunning || confirmationPending() || currentModal !== null || !liveVault || !vaultDiscoveryCompleted)
                    throw new Error('先に接続先の保管庫を確認してください。');
                const vault = liveVault, valid = confirmationContext();
                const nowExists = await vault.discover();
                if (!valid())
                    return;
                vaultDiscoveryCompleted = true;
                updateCloudStatus();
                if (nowExists) {
                    operationResult('既存の保管庫が見つかりました。新規作成せずに解除してください。');
                    await askVault('unlock');
                    return;
                }
                const answer = await requestConfirmation({ owner: securityConfirmationOwner, title: '新しい保管庫を作成しますか？', message: '現在接続しているMicrosoftアカウントのアプリ領域にFinance保管庫が見つかりません。\n\n既存のFinanceデータを探している場合は、新規作成せずアカウントとClient IDを確認してください。', acceptLabel: '新規作成へ進む' });
                if (!answer || !valid() || cloudStartupRunning || currentModal !== null)
                    return;
                const exists = await vault.discover();
                if (!valid() || currentModal !== null)
                    return;
                updateCloudStatus();
                if (exists) {
                    operationResult('既存の保管庫が見つかりました。新規作成せずに解除してください。');
                    await askVault('unlock');
                }
                else
                    await askVault('create');
            }
            catch (error) {
                operationResult(`保管庫の確認に失敗しました：${error instanceof Error ? error.message : '通信エラー'}`, 'bad');
            }
        })();
    });
    $('cloud-remember-register').addEventListener('click', () => {
        void (async () => {
            try {
                const context = browserKeyContext();
                if (!context || !liveVault?.unlocked)
                    throw new Error('Microsoftアカウントと保管庫を解除してください。');
                const operation = retentionOperation(true);
                await rememberBrowserKey(context, liveVault.verifiedBrowserKey(), operation.check);
                operation.resume();
                const candidate = liveVault.displayCacheCandidate();
                if (candidate)
                    displayWrites.delete(candidate);
                persistVerifiedDisplayCache(liveVault);
                operationResult('このブラウザを記憶しました。次回から自動復号します。');
            }
            catch (error) {
                operationResult(error instanceof Error ? error.message : 'ブラウザに鍵を保存できません。', 'bad');
            }
            finally {
                await updateBrowserRememberStatus();
            }
        })();
    });
    $('cloud-remember-forget').addEventListener('click', () => {
        void (async () => {
            try {
                const context = browserKeyContext() ?? (cacheOnly() ? startupDisplay?.context ?? null : null);
                if (!context)
                    throw new Error('Microsoftアカウントを接続してください。');
                const wasCached = cacheOnly();
                const operation = retentionOperation(true);
                await forgetBrowserKey(context, operation.check);
                operation.check();
                const local = localStorageSafe();
                if (local)
                    setManualLock(local);
                if (wasCached) {
                    clearUnlockedFinanceViews();
                }
                operationResult('このブラウザの記憶を解除しました。次回の解除にはパスフレーズが必要です。');
            }
            catch (error) {
                operationResult(error instanceof Error ? error.message : 'ブラウザの記憶を解除できません。', 'bad');
            }
            finally {
                await updateBrowserRememberStatus();
            }
        })();
    });
    initCloudSettings({
        onConnectionStateChange: () => {
            const old = startupDisplay?.context ?? (liveVault?.unlocked ? liveVaultRememberContext : null), now = localDisplayAccountContext();
            if (old && (cloudConnectionNotice().kind === 'mismatch' || now && !sameDisplayContext(now, old))) {
                void revokeFinanceScope(old, scopeReadGuard());
                return;
            }
            syncCloudGate();
        },
        hasUnsavedChanges: () => { const state = interruptionState(); return !!(state.busy.length || state.unsaved.length); },
        canNavigate: () => confirmInterruption('認証画面へ移動'),
        recoveryPending: () => !!(liveVault?.hasPendingYearBatch || liveVault?.hasSettingsWriteRecovery),
        runRecoveryAuthentication: async (run) => {
            if (interruptionState().busy.length || currentModal !== null)
                throw new Error('実行中の操作が完了してから再認証してください。');
            cloudRefreshing = true;
            updateCloudStatus();
            render();
            try {
                await run();
            }
            finally {
                cloudRefreshing = false;
                updateCloudStatus();
                render();
            }
            if (!liveVault?.unlocked && !interruptionState().unsaved.length)
                await startCloud();
        },
        confirmationContext,
        onRecoverSaveLock: async (approve, purpose) => {
            const vault = liveVault, valid = confirmationContext();
            if (!vault?.unlocked)
                throw new Error('先に保管庫を解除してください。');
            const busy = () => interruptionState().busy;
            if (busy().length)
                throw new Error('実行中の操作が完了してから復旧してください。');
            const result = await vault.recoverSaveLock(approve, () => valid() && !busy().length);
            if (!valid() || result === 'cancelled')
                return result;
            const state = refreshInterruptionState(true);
            if (state.busy.length || state.unsaved.length || currentModal !== null) {
                updateCloudStatus();
                render();
                if (purpose === 'settings')
                    throw new Error('実行中の操作または未保存の明細があるため確認できません。');
                return result;
            }
            try {
                await refreshCloud();
                return valid() && !vault.hasSettingsWriteRecovery ? 'refreshed' : result;
            }
            catch (error) {
                if (valid()) {
                    updateCloudStatus();
                    render();
                }
                if (purpose === 'settings')
                    throw error;
                return 'refresh-failed';
            }
        },
        onChangePassphrase: async (current, next, onProgress) => {
            if (!liveVault?.unlocked)
                throw new Error('先にOneDrive保管庫をロック解除してください。');
            assertRefreshSafe();
            const rememberedContext = browserKeyContext();
            const vault = liveVault, started = lockSequence;
            try {
                await ensureCompleteOpening();
                if (vault !== liveVault || started !== lockSequence || !vault.unlocked)
                    throw new Error('保管庫が変更されました。');
                await vault.changePassphrase(current, next, onProgress);
            }
            catch (error) {
                if (vault === liveVault && started === lockSequence && !vault.unlocked)
                    clearUnlockedFinanceViews();
                throw error;
            }
            if (vault !== liveVault || started !== lockSequence || !vault.unlocked)
                throw new Error('保管庫が変更されました。最新の状態を確認してください。');
            revokeOriginalDownloadUrls();
            // Other open tabs retain the old in-memory key until explicitly notified.
            try {
                broadcastVaultLock();
            }
            catch {
                operationResult('パスフレーズは変更済みですが、他のタブへロックを通知できません。すべてのFinanceタブを閉じてください。', 'warn');
            }
            // Only after an acknowledged generation switch: never delete on a
            // temporary Graph/authentication failure before publication.
            if (rememberedContext) {
                try {
                    const operation = retentionOperation(true);
                    await forgetBrowserKey(rememberedContext, operation.check);
                }
                catch {
                    showActivity('新しいパスフレーズへの変更は完了しましたが、旧ブラウザ鍵を削除できませんでした。ブラウザのサイトデータを確認してください。', 'bad');
                }
            }
            if (vault !== liveVault || started !== lockSequence || !vault.unlocked)
                throw new Error('保管庫が変更されました。最新の状態を確認してください。');
            void updateBrowserRememberStatus();
            replaceCloudRecords(vault.records());
            lastCloudCheckAt = Date.now();
            if (!$('assets-page').classList.contains('hidden') || !$('settings-view').classList.contains('hidden'))
                assetsUi?.render();
            if (!$('settings-view').classList.contains('hidden'))
                cardSettingsUi?.render();
            updateCloudStatus('OneDrive：新しい暗号化パスフレーズに更新しました。');
            operationResult('暗号化パスフレーズを変更しました。すべての有効データを新しい鍵で再暗号化しました。');
        },
        onCleanupPreview: async () => {
            assertRefreshSafe();
            if (!liveVault?.unlocked)
                throw new Error('保管庫を解除してから調べてください。');
            const vault = liveVault, started = lockSequence;
            await ensureCompleteOpening();
            if (vault !== liveVault || started !== lockSequence || !vault.unlocked)
                throw new Error('保管庫が変更されました。');
            return vault.previewCleanup();
        },
        onCleanupDelete: async (which, onProgress) => {
            assertRefreshSafe();
            if (!liveVault?.unlocked)
                throw new Error('保管庫を解除してください。');
            cleanupBusy = true;
            try {
                // Lock other open tabs before deleting a previewed generation/orphan.
                broadcastVaultLock();
                const vault = liveVault, started = lockSequence;
                const result = await vault.deletePreviewedCleanup(which, onProgress);
                if (vault !== liveVault || started !== lockSequence || !vault.unlocked)
                    throw new Error('整理中に保管庫が変更されました。最新の状態を確認してください。');
                operationResult(`${result}件の暗号化ファイルを整理しました。`);
                return result;
            }
            finally {
                cleanupBusy = false;
            }
        },
        onRefresh: refreshCloud,
        onLock: async (label = 'ロック', auth = () => true) => {
            if (!await confirmInterruption(label, label !== 'ロック') || !auth())
                return false;
            const cacheContext = label === 'ロック' ? null : browserKeyContext() ?? liveVaultRememberContext ?? startupDisplay?.context ?? localDisplayAccountContext();
            try {
                broadcastVaultLock();
            }
            catch {
                // Even without localStorage, this tab must always be lockable.
                operationResult('他のタブへのロック通知に失敗しました。他のFinanceタブも手動で閉じてください。', 'warn');
            }
            clearUnlockedFinanceViews();
            if (cacheContext)
                try {
                    await forgetDisplayCache(cacheContext);
                }
                catch { /* Shared manual lock still prevents automatic restoration. */ }
            return true;
        },
    });
    for (const [key, id] of [['usedOn', 'sort-date'], ['amount', 'sort-amount']]) {
        $(id).addEventListener('click', () => {
            previewSort = { key, direction: previewSort?.key === key && previewSort.direction === 'asc' ? 'desc' : 'asc' };
            renderRows();
        });
    }
    bindManagerControls();
    bindMerchantRuleControls();
    bindManualZeroDialog();
    $('import-add-open').addEventListener('click', openImportAddDialog);
    const dismissImportAdd = async () => {
        const dialog = $('import-add-dialog');
        if (filesBusy || revisionBusy || batchBusy || confirmationPending() || !dialog.open)
            return;
        const epoch = lockSequence, vault = liveVault, input = $('paste-input'), text = input.value;
        if (text.trim()) {
            if (!await requestConfirmation({ owner: ordinaryConfirmationOwner, parent: dialog, title: '未解析の明細を破棄しますか？',
                message: '貼り付けた内容は解析されていません。', acceptLabel: '破棄する', cancelLabel: '編集を続ける', destructive: true }))
                return;
            if (epoch !== lockSequence || liveVault !== vault || filesBusy || revisionBusy || batchBusy || !dialog.open || input.value !== text)
                return;
        }
        closeImportAddDialog();
    };
    $('import-add-close').addEventListener('click', dismissImportAdd);
    bindModalDismiss($('import-add-dialog'), dismissImportAdd);
    $('import-add-dialog').addEventListener('close', () => {
        if (!$('import-add-dialog').open)
            releaseImportAddDialog();
    });
    $('import-clear-errors').addEventListener('click', () => {
        if (filesBusy || batchBusy || liveVault?.hasPendingYearBatch)
            return;
        failedImports.splice(0);
        currentUploadFailures.splice(0);
        importUploadFeedback = '';
        render();
    });
    $('batch-import').addEventListener('click', () => { void saveAllPending(); });
    $('file-input').addEventListener('change', event => {
        const input = event.target;
        // Copy the FileList before resetting the input; some browsers expose a live list.
        const chosen = Array.from(input.files ?? []);
        input.value = '';
        if (chosen.length)
            void handleFiles(chosen);
    });
    const dropzone = $('dropzone');
    dropzone.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        $('file-input').click();
    } });
    dropzone.addEventListener('dragover', event => { event.preventDefault(); if (!filesBusy)
        dropzone.classList.add('dragover'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', event => {
        event.preventDefault();
        dropzone.classList.remove('dragover');
        if (event.dataTransfer?.files)
            void handleFiles(event.dataTransfer.files);
    });
    bindImportCardChoices();
    bindStatementPaymentDates();
    bindPasteImport();
    $('manage-card').addEventListener('change', event => {
        const s = managerWorkingStatement();
        if (batchBusy || filesBusy || (!cacheOnly() && !canWriteOnline()) || (!cacheOnly() && cloudRefreshing) || !s || $('manage-card').matches(':disabled') || s.sourceKind === 'manual' || conflictStorageYears.has(s))
            return;
        s.cardId = event.target.value || null;
        const chosen = getCard(s.cardId);
        if (chosen)
            s.provider = chosen.provider;
        // An account/month collision is shown as an error and blocks the batch.
        markDirty(s);
    });
    $('import-discard-duplicates').addEventListener('click', () => {
        if (batchBusy || filesBusy || revisionBusy || confirmationPending() || liveVault?.hasPendingYearBatch)
            return;
        const duplicates = removableDuplicateDrafts();
        for (const draft of duplicates)
            discardImportDraft(statements.indexOf(draft), false);
        if (!duplicates.length)
            return;
        render();
        toast(`同一内容の下書き${duplicates.length}件を除外しました。残した明細・保存済み明細は変更していません。`);
    });
    $('clear-all').addEventListener('click', async () => {
        if (batchBusy || filesBusy || revisionBusy || confirmationPending() || liveVault?.hasPendingYearBatch)
            return;
        const drafts = importQueue();
        if (!drafts.length && !failedImports.length) {
            toast('破棄できる取込待ちの明細はありません。');
            return;
        }
        const epoch = lockSequence, vault = liveVault, baseline = JSON.stringify([drafts, failedImports]);
        if (!await requestConfirmation({ owner: ordinaryConfirmationOwner, title: '取込待ちの明細を破棄しますか？',
            message: `取込待ちの明細${drafts.length}件と解析失敗${failedImports.length}件を破棄します。\nOneDriveに保存済みの明細は削除されません。`, acceptLabel: '破棄する', destructive: true }))
            return;
        if (epoch !== lockSequence || liveVault !== vault || batchBusy || filesBusy || revisionBusy)
            return;
        const current = importQueue();
        if (current.length !== drafts.length || current.some((draft, i) => draft !== drafts[i]) || JSON.stringify([current, failedImports]) !== baseline) {
            toast('取込待ちの明細が変更されました。再確認してください。');
            return;
        }
        for (const draft of drafts)
            discardImportDraft(statements.indexOf(draft), false);
        failedImports.splice(0);
        currentUploadFailures.splice(0);
        importUploadFeedback = '';
        activeIndex = -1;
        render();
        toast('未保存の明細を破棄しました。');
    });
    const dismissVault = () => modalClose(false);
    $('vault-cancel').addEventListener('click', dismissVault);
    $('vault-close').addEventListener('click', dismissVault);
    bindModalDismiss($('vault-dialog'), dismissVault);
    $('vault-form').addEventListener('submit', event => {
        event.preventDefault();
        void (async () => {
            const mode = currentModal;
            if (!mode || $('vault-submit').disabled)
                return;
            const startedWithLockSequence = lockSequence;
            const originalVault = liveVault, originalContext = browserKeyContext();
            let sharedRetention = null;
            const retentionId = ++retentionSequence;
            const checkRetention = () => {
                if (startedWithLockSequence !== lockSequence || retentionId !== retentionSequence || originalVault !== liveVault || JSON.stringify(originalContext) !== JSON.stringify(browserKeyContext()))
                    throw new Error('保管庫または鍵記憶の操作が変更されました。');
                sharedRetention?.check();
            };
            const pass = $('vault-passphrase').value;
            const confirmPass = $('vault-passphrase-confirm').value;
            const rememberBrowser = $('vault-browser-keep').checked;
            const submit = $('vault-submit');
            $('vault-error').textContent = '';
            if (mode === 'create' && pass !== confirmPass) {
                $('vault-error').textContent = '確認用パスフレーズが一致しません。';
                return;
            }
            submit.disabled = true;
            // The global loading surface owns progress. Keep the unlock dialog out
            // of the way while OneDrive downloads/decrypts; reopen on a real failure.
            const vaultDialog = $('vault-dialog');
            if (vaultDialog.open)
                vaultDialog.close();
            showActivity('OneDriveの保管庫を開いています…', 'working');
            try {
                let browserSaveFailure = null;
                try {
                    const storage = localStorageSafe();
                    if (storage)
                        sharedRetention = beginBrowserRetention(storage);
                }
                catch { /* Explicit password unlock remains available. */ }
                if (!liveVault)
                    throw new Error('Microsoftアカウントへの接続が必要です。');
                // Revoke an obsolete browser key before creating a new cloud vault.
                // An IndexedDB failure must not leave a successfully created vault behind
                // while the dialog reports that creation failed.
                if (mode === 'create' && !rememberBrowser) {
                    const newContext = browserKeyContext();
                    if (!newContext)
                        throw new Error('Microsoftアカウントを確認できません。');
                    await applyBrowserRetentionChoice(newContext, false, undefined, checkRetention);
                }
                if (mode === 'create')
                    await liveVault.create(pass);
                else {
                    const layoutMigration = liveVault.needsLayoutMigration;
                    if (scopedViewVisible() && !pending().length)
                        await liveVault.openHomeWithPassphrase(pass, openingDay());
                    else
                        await liveVault.unlock(pass);
                    if (layoutMigration)
                        toast('旧OneDrive保管庫を年別構造へ移行しました。旧ファイルも保持しています。');
                }
                if (lockSequence !== startedWithLockSequence) {
                    liveVault.lock();
                    throw new Error('別のタブで保管庫がロックされました。解除操作を中止しました。');
                }
                try {
                    checkRetention();
                }
                catch (error) {
                    originalVault?.lock();
                    throw error;
                }
                const context = browserKeyContext();
                if (rememberBrowser) {
                    // Browser memory is opt-in. Never export raw AES key bytes.
                    try {
                        if (!context)
                            throw new Error('Microsoftアカウントを確認できません。');
                        if (!sharedRetention)
                            throw new Error('ブラウザの鍵記憶設定にアクセスできません。');
                        await applyBrowserRetentionChoice(context, true, liveVault.verifiedBrowserKey(), checkRetention);
                    }
                    catch (error) {
                        browserSaveFailure = `保管庫は解除できましたが、このブラウザを記憶できませんでした：${error instanceof Error ? error.message : '保存エラー'}`;
                    }
                }
                else if (mode !== 'create') {
                    // "毎回入力する" explicitly revokes an older remembered key.
                    // If deletion cannot be verified, keep the vault locked and the dialog open.
                    try {
                        if (!context)
                            throw new Error('Microsoftアカウントを確認できません。');
                        await applyBrowserRetentionChoice(context, false, undefined, checkRetention);
                    }
                    catch (error) {
                        liveVault.lock();
                        throw new Error(`以前のブラウザ記憶を解除できませんでした。再試行してください：${error instanceof Error ? error.message : '保存エラー'}`);
                    }
                }
                if (lockSequence !== startedWithLockSequence) {
                    liveVault.lock();
                    throw new Error('別のタブで保管庫がロックされました。再度解除してください。');
                }
                await updateBrowserRememberStatus();
                if (lockSequence !== startedWithLockSequence) {
                    liveVault.lock();
                    throw new Error('別のタブで保管庫がロックされました。再度解除してください。');
                }
                try {
                    checkRetention();
                    if (!browserSaveFailure)
                        sharedRetention?.resume();
                }
                catch (error) {
                    originalVault?.lock();
                    throw error;
                }
                if (browserSaveFailure)
                    $('cloud-remember-status').textContent = browserSaveFailure;
                if (!await completeVaultOpening(liveVault))
                    return;
                modalClose(true);
                await refreshVaultControls();
                if (browserSaveFailure)
                    operationResult(browserSaveFailure, 'bad');
                else if (liveVault.recoveryOnly)
                    operationResult('保存ロックの復旧と最新データ取得が必要です。', 'warn');
                else if (mode === 'unlock')
                    toast('OneDriveの保管庫を復号しました。');
            }
            catch (error) {
                $('vault-error').textContent = error instanceof Error ? error.message : '認証できませんでした。';
                // Keep the original askVault promise active so the user can retry.
                if (currentModal === mode && !vaultDialog.open) {
                    vaultDialog.showModal();
                    $('vault-passphrase').focus();
                }
            }
            finally {
                finishActivity('OneDriveの保管庫を開いています');
                submit.disabled = false;
                syncCloudGate();
            }
        })();
    });
    ruleEditorBaseline = ruleDraftSnapshot();
    syncRuleReset();
    // Every fresh app load starts on Home, regardless of the prior tab route.
    showView('home');
    void refreshVaultControls();
    document.documentElement.dataset.financeReady = 'true';
    void startCloud();
    let focusChecking = false;
    const resumeSync = (networkRestored = false) => {
        if (focusChecking || cloudStartupRunning || cloudRefreshing || currentModal !== null || managerRowDialog || navigator.onLine === false)
            return;
        if (!shouldRefreshOnFocus(Date.now(), lastCloudCheckAt, !!liveVault?.unlocked || cacheOnly(), document.hidden, refreshInterruptionState(), networkRestored))
            return;
        if (!liveVault?.unlocked) {
            void startCloud();
            return;
        }
        const vault = liveVault, epoch = lockSequence, previousCheck = lastCloudCheckAt, priorRevision = vault.displayRevision();
        const onScopeFailure = beginFinanceScopeCheck(vault);
        const current = () => vault === liveVault && epoch === lockSequence && vault.unlocked;
        focusChecking = true;
        void (async () => {
            try {
                // Recovery and date rollover retain the ordinary update path.
                if (!networkRestored && !startupDisplay && !vault.recoveryOnly && !vault.hasUnconfirmedSettings && !vault.hasPendingYearBatch &&
                    new Date(previousCheck).toLocaleDateString('sv-SE') === openingDay() &&
                    ![...pageReads.values()].some(read => read.pending || !!read.error) && await vault.checkDisplayUnchanged()) {
                    if (current() && previousCheck === lastCloudCheckAt && !cloudRefreshing) {
                        lastCloudCheckAt = Date.now();
                        if (!hasInterruptionRisk(refreshInterruptionState())) {
                            if ($('cloud-live-status').textContent !== '解除済み')
                                updateCloudStatus();
                            reportsUi?.refreshArchive();
                            void assetsUi?.refreshPayroll(vault.payrollCredentialHint());
                        }
                    }
                    return;
                }
                // Local editing/saving may have started during the read-only check.
                // Never advance the editable baseline or replace drafts in that case.
                if (!current() || previousCheck !== lastCloudCheckAt || cloudRefreshing || currentModal !== null || managerRowDialog || document.hidden || hasInterruptionRisk(refreshInterruptionState()))
                    return;
                await refreshCloud(false);
            }
            catch (error) {
                if (!current() || previousCheck !== lastCloudCheckAt || cloudRefreshing)
                    return;
                if (confirmedScopeLoss(error)) {
                    await onScopeFailure(error);
                    return;
                }
                if (priorRevision !== vault.displayRevision() || hasInterruptionRisk(refreshInterruptionState()))
                    return;
                lastCloudCheckAt = Date.now();
                updateCloudStatus(`更新確認失敗：${error instanceof Error ? error.message : '通信エラー'}`);
            }
            finally {
                focusChecking = false;
            }
        })();
    };
    window.addEventListener('online', () => resumeSync(true));
    window.addEventListener('focus', () => resumeSync());
    window.addEventListener('pageshow', event => { if (event.persisted)
        resumeSync(); });
    document.addEventListener('visibilitychange', () => resumeSync());
    window.addEventListener('beforeunload', event => {
        const state = interruptionState();
        if (hasInterruptionRisk(state)) {
            event.preventDefault();
            event.returnValue = '';
        }
    });
}
init();
