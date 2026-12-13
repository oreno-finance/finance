import { recurringOccursOn, recurringEffectiveAmount } from './recurring-schedule.js';
import { CARDS } from '../models/types.js';
import { validatePaymentHistory, validateHistoricalMerchantRoutes } from '../fixed-costs/payment-history.js';
import { validateFixedCosts, validatePricing, validatePauses } from '../fixed-costs/contracts.js';
/** Finance assets settings are independent from statements and merchant rules.
 * Snapshots are confirmed balances, not reconstructed transactions. */
export const ASSET_ACCOUNTS = [
    { id: 'rakuten-bank', name: '楽天銀行', detail: '生活費・カード引落など', icon: '🏦' },
    { id: 'mizuho-bank', name: 'みずほ銀行', detail: 'みずほ楽天カードの引落', icon: '🏛️' },
    { id: 'cash-savings', name: '現金貯金専用口座', detail: '楽天銀行から定期送金', icon: '🐖' },
    { id: 'nisa', name: 'NISA口座', detail: '積立投資の評価額', icon: '🌱' },
];
export const BALANCE_WARNING_ACCOUNTS = ['rakuten-bank', 'mizuho-bank'];
export function validateBalanceWarningLimits(value) {
    if (value === undefined)
        return {};
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('残高警告の設定が不正です。');
    const result = {};
    for (const [id, amount] of Object.entries(value)) {
        if (!BALANCE_WARNING_ACCOUNTS.some(account => account === id) || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0)
            throw new Error('残高警告の下限額は0円以上の整数で指定してください。');
        if (amount > 0)
            result[id] = amount;
    }
    return result;
}
/** For legacy assets (without history), the existing rule applies to all dates. */
export function nisaRuleOnDay(settings, day) {
    for (const entry of settings.nisaCardRuleHistory ?? []) {
        if (day < entry.effectiveOn)
            return entry.previous;
    }
    return settings.nisaCardRule;
}
/** Derived status, never stored or automatically promoted to done. */
export function isOverdueOneTime(entry, today) {
    return entry.status === 'planned' && entry.date < today;
}
export function overdueAccountImpact(entries, accountId, start, asOf, today) {
    let count = 0, delta = 0, debit = 0;
    for (const entry of entries) {
        if (entry.date <= start || entry.date > asOf || !isOverdueOneTime(entry, today))
            continue;
        const change = oneTimeAccountDelta(entry, accountId);
        if (!change)
            continue;
        count++;
        delta += change;
        debit += Math.min(0, change);
        if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(debit))
            throw Error('未確認予定の合計額が大きすぎます。');
    }
    return { count, delta, debit };
}
export function oneTimeAccountDelta(entry, accountId) {
    return (entry.toAccountId === accountId ? entry.amount : 0) - (entry.fromAccountId === accountId ? entry.amount : 0);
}
/** Match only a unique one-off to a unique scheduled occurrence. Ambiguity
 * never silently deletes another payment. Cash contracts have no bank route. */
export function recurringOneTimeMatch(occurrence, day, entries = [], status, peers = [occurrence]) {
    const normalize = (name) => name.normalize('NFKC').trim().toLocaleLowerCase();
    const name = normalize(occurrence.name);
    const sameRoute = (entry) => entry.kind === occurrence.kind && entry.fromAccountId === occurrence.fromAccountId && entry.toAccountId === occurrence.toAccountId && normalize(entry.name) === name;
    const count = entries.filter(entry => (status === undefined || entry.status === status) && entry.date === day && entry.amount === occurrence.amount && sameRoute(entry)).length;
    if (!count)
        return 'none';
    const candidates = peers.filter(entry => sameRoute(entry) && recurringOccursOn(entry, day) && recurringEffectiveAmount(entry, day) === occurrence.amount);
    return count === 1 && candidates.length === 1 ? 'unique' : 'ambiguous';
}
export function recurringCoveredByOneTime(occurrence, day, entries = [], status, peers) {
    return recurringOneTimeMatch(occurrence, day, entries, status, peers) === 'unique';
}
/** Each month is independently merged between devices. */
export function validateMizuhoFundingChecks(raw) {
    if (raw === undefined)
        return undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 240)
        throw new Error('みずほ送金確認の設定が不正です。');
    const result = Object.create(null);
    for (const [month, item] of Object.entries(raw)) {
        if (!/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(month) || !item || typeof item !== 'object' || Array.isArray(item))
            throw new Error('みずほ送金確認の年月が不正です。');
        const v = item;
        if (typeof v.done !== 'boolean' || typeof v.updatedAt !== 'string' || v.updatedAt.length > 35 ||
            !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v.updatedAt) ||
            !Number.isFinite(Date.parse(v.updatedAt)) || new Date(v.updatedAt).toISOString() !== v.updatedAt)
            throw new Error('みずほ送金確認の記録が不正です。');
        const keys = ['billAmount', 'paymentDate', 'transferAmount', 'billId'];
        const hasSnapshot = keys.some(key => v[key] !== undefined);
        if (hasSnapshot && (!Number.isSafeInteger(v.billAmount) || v.billAmount <= 0 ||
            !Number.isSafeInteger(v.transferAmount) || v.transferAmount <= 0 ||
            typeof v.paymentDate !== 'string' || !validateDate(v.paymentDate) ||
            typeof v.billId !== 'string' || !idPattern.test(v.billId) || v.billId.length > 80))
            throw new Error('みずほ送金の請求確認情報が不正です。');
        if (v.actualAmount !== undefined && (!hasSnapshot || !v.done || !Number.isSafeInteger(v.actualAmount) || v.actualAmount < 0))
            throw Error('みずほ送金の実績額が不正です。');
        result[month] = { done: v.done, updatedAt: v.updatedAt, ...(v.actualAmount !== undefined ? { actualAmount: v.actualAmount } : {}),
            ...(hasSnapshot ? { billAmount: v.billAmount, paymentDate: v.paymentDate, transferAmount: v.transferAmount, billId: v.billId } : {}) };
    }
    return result;
}
export const DEFAULT_MIZUHO_PLAN = { enabled: false, leadDays: 3, extraForSmallBills: true };
export function validateMizuhoPlan(value) {
    if (value === undefined || value === null)
        return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('みずほ送金予測の設定が不正です。');
    const v = value;
    if (typeof v.enabled !== 'boolean' || !Number.isSafeInteger(v.leadDays) || v.leadDays < 0 || v.leadDays > 20 || typeof v.extraForSmallBills !== 'boolean')
        throw new Error('みずほ送金予測の設定が不正です。');
    return { enabled: v.enabled, leadDays: v.leadDays, extraForSmallBills: v.extraForSmallBills };
}
import { validBillingMonth } from '../importers/payment-date.js';
export function validateCardPreferences(raw) {
    if (raw === undefined || raw === null)
        return undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error('カード設定が不正です。');
    const validIds = new Set(CARDS.map(c => c.id));
    const result = {};
    for (const [id, value] of Object.entries(raw)) {
        if (!validIds.has(id) || !value || typeof value !== 'object' || Array.isArray(value))
            throw new Error('カード設定が不正です。');
        const item = value;
        const entry = {};
        if (item.name !== undefined) {
            if (typeof item.name !== 'string' || !item.name.trim() || item.name.trim().length > 60)
                throw new Error('カード名を確認してください。');
            entry.name = item.name.trim();
        }
        if (item.issuer !== undefined) {
            if (!['rakuten', 'jcb', 'view', 'smbc', 'goldpoint'].includes(item.issuer))
                throw new Error('カード会社を確認してください。');
            entry.issuer = item.issuer;
        }
        if (item.review !== undefined) {
            if (item.review !== null && (!item.review || !Number.isInteger(item.review.day) || item.review.day < 1 || item.review.day > 31 ||
                (item.review.monthOffset !== 0 && item.review.monthOffset !== -1)))
                throw new Error('確定目安日を確認してください。');
            entry.review = item.review === null ? null : { day: item.review.day, monthOffset: item.review.monthOffset };
        }
        if (item.confirmAfterPublication !== undefined) {
            if (item.confirmAfterPublication !== true)
                throw Error('明細公開日の確定設定が不正です。');
            entry.confirmAfterPublication = true;
        }
        if (item.payment !== undefined) {
            if (!['smbc-nl', 'amazon', 'goldpoint'].includes(id) || !item.payment ||
                !Number.isInteger(item.payment.day) || item.payment.day < 1 || item.payment.day > 31 ||
                (item.payment.monthOffset !== 0 && item.payment.monthOffset !== 1))
                throw new Error('引落日設定が不正です。');
            entry.payment = { monthOffset: item.payment.monthOffset, day: item.payment.day };
        }
        if (item.paymentHistory !== undefined) {
            if (item.payment !== undefined || !Array.isArray(item.paymentHistory) || !item.paymentHistory.length || item.paymentHistory.length > 256)
                throw new Error('引落日設定の履歴が不正です。');
            let previous = '';
            entry.paymentHistory = item.paymentHistory.map(change => {
                if (!change || typeof change.effectiveMonth !== 'string' || !validBillingMonth(change.effectiveMonth) || change.effectiveMonth <= previous ||
                    (change.timing !== null && (!change.timing || !Number.isInteger(change.timing.day) || change.timing.day < 1 || change.timing.day > 31 || ![0, 1].includes(change.timing.monthOffset))))
                    throw new Error('引落日設定の履歴が不正です。');
                previous = change.effectiveMonth;
                return { effectiveMonth: previous, timing: change.timing === null ? null : { monthOffset: change.timing.monthOffset, day: change.timing.day } };
            });
        }
        if (item.pointRatePercent !== undefined) {
            if (typeof item.pointRatePercent !== 'number' || !Number.isFinite(item.pointRatePercent) ||
                item.pointRatePercent < 0 || item.pointRatePercent > 100 || Math.abs(Math.round(item.pointRatePercent * 100) - item.pointRatePercent * 100) > 1e-8)
                throw new Error('ポイント概算還元率は0〜100%、小数第2位までで入力してください。');
            entry.pointRatePercent = item.pointRatePercent;
        }
        if (item.pointRateHistory !== undefined) {
            if (!Array.isArray(item.pointRateHistory) || item.pointRateHistory.length < 1 || item.pointRateHistory.length > 256)
                throw new Error('ポイント還元率の履歴が不正です。');
            let previous = '';
            entry.pointRateHistory = item.pointRateHistory.map(change => {
                if (!change || typeof change !== 'object' || typeof change.effectiveOn !== 'string' ||
                    !/^\d{4}-\d{2}-\d{2}$/.test(change.effectiveOn) ||
                    Number.isNaN(Date.parse(`${change.effectiveOn}T00:00:00Z`)) ||
                    new Date(`${change.effectiveOn}T00:00:00Z`).toISOString().slice(0, 10) !== change.effectiveOn ||
                    change.effectiveOn <= previous || typeof change.ratePercent !== 'number' ||
                    !Number.isFinite(change.ratePercent) || change.ratePercent < 0 || change.ratePercent > 100 ||
                    Math.abs(Math.round(change.ratePercent * 100) - change.ratePercent * 100) > 1e-8)
                    throw new Error('ポイント還元率の履歴が不正です。');
                previous = change.effectiveOn;
                return { effectiveOn: change.effectiveOn, ratePercent: change.ratePercent };
            });
        }
        if (Object.keys(entry).length)
            result[id] = entry;
    }
    return result;
}
export function cardRecurringKey(cardId, merchant) {
    return `${cardId}|${merchant.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim()}`;
}
export function validateCardRecurringDecisions(raw) {
    if (raw === undefined || raw === null)
        return undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 1000)
        throw new Error('カード定期支出の設定が不正です。');
    const allowed = new Set(CARDS.map(c => c.id));
    const result = Object.create(null);
    for (const [key, entry] of Object.entries(raw)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
            throw new Error('カード定期支出の設定が不正です。');
        const v = entry;
        if (!allowed.has(v.cardId) || typeof v.merchant !== 'string' || !v.merchant || v.merchant.length > 160 ||
            cardRecurringKey(v.cardId, v.merchant) !== key || typeof v.label !== 'string' || !v.label.trim() || v.label.length > 100 ||
            !Number.isSafeInteger(v.amount) || v.amount <= 0 || !['monthly', 'yearly'].includes(v.frequency) ||
            !['registered', 'ignored'].includes(v.state) || typeof v.updatedAt !== 'string' ||
            v.updatedAt.length > 40 || !Number.isFinite(Date.parse(v.updatedAt)) || !/(Z|[+-]\d{2}:\d{2})$/.test(v.updatedAt))
            throw new Error('カード定期支出の設定が不正です。');
        result[key] = { cardId: v.cardId, merchant: v.merchant, label: v.label.trim(), amount: v.amount,
            frequency: v.frequency, state: v.state, updatedAt: new Date(v.updatedAt).toISOString() };
    }
    return result;
}
export function emptyAssets() {
    return { format: 'finance-assets-v1', snapshots: [], recurring: [], deletedSnapshots: [], deletedRecurring: [], conflicts: [], nisaCardRule: null, payrollDepositAccount: null, payrollAutoPassphrase: null };
}
const accountIds = new Set(ASSET_ACCOUNTS.map(a => a.id));
const idPattern = /^[a-zA-Z0-9-]{6,80}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const clone = (value) => structuredClone(value);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
function validateDate(value) {
    if (typeof value !== 'string' || !datePattern.test(value))
        return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function checkAccount(value) { return typeof value === 'string' && accountIds.has(value); }
export function validateSnapshot(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !idPattern.test(raw.id) ||
        !checkAccount(raw.accountId) || !Number.isSafeInteger(raw.balance) || raw.balance < 0 ||
        typeof raw.observedAt !== 'string' || raw.observedAt.length > 40 ||
        !/^\d{4}-\d{2}-\d{2}T/.test(raw.observedAt) ||
        !Number.isFinite(Date.parse(raw.observedAt)) || !/(Z|[+-]\d{2}:\d{2})$/.test(raw.observedAt))
        throw new Error('口座残高の記録が不正です。金額と確認日時を確認してください。');
    const a = raw.reconciliationAcceptance;
    // Acknowledgement is optional UI metadata, never a condition for unlocking balances.
    const acceptance = a && typeof a.previousId === 'string' && idPattern.test(a.previousId) && a.previousId !== raw.id && Number.isSafeInteger(a.predicted) && a.actual === raw.balance && a.predicted !== a.actual
        ? { previousId: a.previousId, predicted: a.predicted, actual: a.actual } : undefined;
    return { id: raw.id, accountId: raw.accountId, balance: raw.balance, observedAt: new Date(raw.observedAt).toISOString(), ...(acceptance ? { reconciliationAcceptance: acceptance } : {}) };
}
export function validateOneTime(raw) {
    if (!raw || typeof raw !== 'object' || (typeof raw.id !== 'string' || !idPattern.test(raw.id)) || !validateDate(raw.date) ||
        typeof raw.name !== 'string' || !raw.name.trim() || raw.name.trim().length > 80 ||
        !Number.isSafeInteger(raw.amount) || raw.amount <= 0 ||
        !['expense', 'income', 'transfer', 'withdrawal'].includes(raw.kind) ||
        !['done', 'planned'].includes(raw.status) ||
        (raw.fromAccountId !== null && !checkAccount(raw.fromAccountId)) ||
        (raw.toAccountId !== null && !checkAccount(raw.toAccountId)))
        throw new Error('単発の入出金を確認してください。');
    if (raw.kind === 'income' && (!checkAccount(raw.toAccountId) || raw.fromAccountId !== null))
        throw new Error('入金先口座を指定してください。');
    if ((raw.kind === 'expense' || raw.kind === 'withdrawal') && (!checkAccount(raw.fromAccountId) || raw.toAccountId !== null))
        throw new Error('出金元口座を指定してください。');
    if (raw.kind === 'transfer' && (!checkAccount(raw.fromAccountId) || !checkAccount(raw.toAccountId) || raw.fromAccountId === raw.toAccountId))
        throw new Error('振替元と振替先を別々に指定してください。');
    if (raw.categoryId !== undefined && raw.categoryId !== null &&
        (typeof raw.categoryId !== 'string' || !/^[-a-z0-9]{1,90}$/.test(raw.categoryId)))
        throw new Error('単発支出のカテゴリーが不正です。');
    if (raw.cardFunding !== undefined && typeof raw.cardFunding !== 'boolean')
        throw new Error('カード送金の区別が不正です。');
    if (raw.cardFunding && !(raw.kind === 'transfer' && raw.fromAccountId === 'rakuten-bank' && raw.toAccountId === 'mizuho-bank'))
        throw new Error('カード代金送金は楽天銀行からみずほ銀行への振替だけ指定できます。');
    return { ...raw, name: raw.name.trim() };
}
export function validateRecurring(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !idPattern.test(raw.id) ||
        typeof raw.name !== 'string' || !raw.name.trim() || raw.name.trim().length > 80 ||
        !Number.isSafeInteger(raw.amount) || raw.amount <= 0 ||
        !['expense', 'income', 'transfer'].includes(raw.kind) ||
        (raw.fromAccountId !== null && !checkAccount(raw.fromAccountId)) ||
        (raw.toAccountId !== null && !checkAccount(raw.toAccountId)) ||
        !['monthly', 'yearly', 'weekly'].includes(raw.frequency) ||
        !validateDate(raw.startOn) || (raw.endOn !== null && !validateDate(raw.endOn)) ||
        (raw.kind !== 'expense' && raw.endOn !== null && raw.endOn < raw.startOn) ||
        (raw.categoryId !== null && (typeof raw.categoryId !== 'string' || raw.categoryId.length > 90 || !/^[a-z0-9-]+$/.test(raw.categoryId))) ||
        typeof raw.enabled !== 'boolean')
        throw new Error('定期入出金の登録内容が不正です。');
    if (raw.kind === 'expense' && (!checkAccount(raw.fromAccountId) || raw.toAccountId !== null))
        throw new Error('支出の引落元口座を指定してください。');
    if (raw.kind === 'income' && (!checkAccount(raw.toAccountId) || raw.fromAccountId !== null))
        throw new Error('収入の入金先口座を指定してください。');
    if (raw.kind === 'transfer' && (!checkAccount(raw.fromAccountId) || !checkAccount(raw.toAccountId) || raw.fromAccountId === raw.toAccountId))
        throw new Error('振替元と振替先は別の口座を指定してください。');
    if (raw.frequency === 'weekly') {
        if (!Number.isInteger(raw.weekday) || raw.weekday === null || raw.weekday < 0 || raw.weekday > 6 || raw.dayOfMonth !== null || raw.monthOfYear !== null)
            throw new Error('毎週の曜日設定が不正です。');
    }
    else {
        if (!Number.isInteger(raw.dayOfMonth) || raw.dayOfMonth === null || raw.dayOfMonth < 0 || raw.dayOfMonth > 31 || raw.weekday !== null ||
            (raw.frequency === 'monthly' ? raw.monthOfYear !== null : !Number.isInteger(raw.monthOfYear) || raw.monthOfYear === null || raw.monthOfYear < 1 || raw.monthOfYear > 12))
            throw new Error('定期入出金の日付設定が不正です。');
    }
    if (raw.priceKind !== undefined && !['fixed', 'variable'].includes(raw.priceKind))
        throw new Error('定期支出の金額種類が不正です。');
    if (raw.note !== undefined && (typeof raw.note !== 'string' || raw.note.length > 500))
        throw new Error('定期支出のメモが不正です。');
    const pricing = raw.pricing === undefined ? undefined : validatePricing(raw.pricing, raw.startOn);
    const pauses = raw.pauses === undefined ? undefined : validatePauses(raw.pauses, raw.startOn, raw.endOn);
    if (pricing && pricing.at(-1).amount !== raw.amount)
        throw new Error('定期支出の料金履歴と最新金額が一致しません。');
    const paymentHistory = validatePaymentHistory(raw.paymentHistory, raw);
    return { ...raw, name: raw.name.trim(), ...(pricing ? { pricing } : {}), ...(pauses ? { pauses } : {}), ...(paymentHistory ? { paymentHistory } : {}) };
}
export function validateNisaCardRule(raw) {
    if (raw == null)
        return null; // Existing finance-assets-v1 documents remain readable.
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error('NISAのカード積立連携設定が不正です。');
    const rule = raw;
    if (typeof rule.cardId !== 'string' || !rule.cardId || rule.cardId.length > 80 ||
        typeof rule.merchantContains !== 'string' || rule.merchantContains.trim().length < 3 || rule.merchantContains.trim().length > 90 ||
        typeof rule.enabled !== 'boolean')
        throw new Error('NISAのカード積立連携設定が不正です。');
    const funding = rule.bankFunding;
    if (funding !== undefined && (!funding || typeof funding !== 'object' || Array.isArray(funding) ||
        (funding.kind !== 'independent' && (funding.kind !== 'same' || typeof funding.recurringId !== 'string' || !idPattern.test(funding.recurringId)))))
        throw Error('NISA積立の対応設定が不正です。');
    return { cardId: rule.cardId, merchantContains: rule.merchantContains.trim(), enabled: rule.enabled,
        ...(funding ? { bankFunding: funding.kind === 'independent' ? { kind: 'independent' } : { kind: 'same', recurringId: funding.recurringId } } : {}) };
}
/** Preserve old rule applicability by date. Strictly ascending cutoffs prevent
 * ambiguous historic reconstructions and protect against malformed backups. */
export function validateNisaRuleHistory(raw) {
    if (raw === undefined)
        return undefined;
    if (!Array.isArray(raw) || raw.length > 512)
        throw new Error('NISA積立判定履歴の形式が不正です。');
    let previousDate = '';
    return raw.map((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new Error('NISA積立判定履歴が不正です。');
        const entry = value;
        if (!validateDate(entry.effectiveOn) || entry.effectiveOn <= previousDate)
            throw new Error('NISA積立判定履歴の日付が不正です。');
        previousDate = entry.effectiveOn;
        return { effectiveOn: entry.effectiveOn, previous: validateNisaCardRule(entry.previous) };
    });
}
/** Returns a new assets document without mutating the original. Changes apply
 * only from tomorrow; today and every prior transaction keep their old classification.
 * An initial configuration on legacy data retains the old backfill behavior. */
export function withUpdatedNisaCardRule(doc, newRule, today) {
    if (!validateDate(today))
        throw new Error('NISA積立設定の更新日が不正です。');
    const clean = validateNisaCardRule(newRule);
    if (same(doc.nisaCardRule, clean))
        return clone(doc);
    const next = clone(doc);
    const history = [...(next.nisaCardRuleHistory ?? [])];
    // Initial registration historically classified imported transactions too.
    // Preserve that behavior when there has never been an active rule.
    if (next.nisaCardRule !== null || history.length) {
        const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
        const last = history.at(-1);
        if (last && cutoff < last.effectiveOn)
            throw new Error('NISAの設定日が保存済みの変更履歴より前です。端末の日付をご確認ください。');
        if (!last || last.effectiveOn !== cutoff)
            history.push({ effectiveOn: cutoff, previous: next.nisaCardRule });
        next.nisaCardRuleHistory = validateNisaRuleHistory(history);
    }
    next.nisaCardRule = clean;
    if (clean?.bankFunding || history.some(h => h.previous?.bankFunding))
        next.format = 'finance-assets-v3';
    return next;
}
export function validatePayrollDepositAccount(raw) {
    if (raw === undefined || raw === null)
        return null;
    if (!checkAccount(raw) || raw === 'nisa')
        throw new Error('給与の受取口座の設定が不正です。');
    return raw;
}
/** Preserve the exact secret, including whitespace, for the Payroll PBKDF2 derivation. */
export function validatePayrollAutoPassphrase(raw) {
    if (raw === null || raw === undefined)
        return null;
    if (typeof raw !== 'string' || [...raw].length < 12 || [...raw].length > 1024)
        throw new Error('Payrollの自動連携用パスフレーズの形式が不正です。');
    return raw;
}
export function validateBirthMonth(value) {
    if (value === undefined || value === null || value === '')
        return undefined;
    if (typeof value !== 'string' || !/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(value))
        throw new Error('生年月を確認してください。');
    return value;
}
export function validateCardDebitAccounts(value) {
    if (value === undefined || value === null)
        return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('カード引落口座の設定が不正です。');
    const allowed = new Set(CARDS.map(c => c.id));
    const result = {};
    for (const [id, account] of Object.entries(value)) {
        if (!allowed.has(id) || !checkAccount(account) || account === 'nisa')
            throw new Error('カード引落口座の設定が不正です。');
        result[id] = account;
    }
    return result;
}
// A synthetic baseline represents the previous configured route, not an observed change date.
const ROUTE_BASELINE = '0001-01-01';
function validateRouteHistory(raw, current) {
    if (!Array.isArray(raw) || raw.length < 2 || raw.length > 256)
        throw Error('口座設定履歴が不正です。');
    let previous = '';
    const history = raw.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
            throw Error('口座設定履歴が不正です。');
        const { effectiveOn, accountId } = entry;
        if (!validateDate(effectiveOn) || effectiveOn <= previous || accountId === undefined ||
            (accountId !== null && (!checkAccount(accountId) || accountId === 'nisa')))
            throw Error('口座設定履歴が不正です。');
        previous = effectiveOn;
        return { effectiveOn, accountId };
    });
    if (history[0]?.effectiveOn !== ROUTE_BASELINE || history.at(-1)?.accountId !== current)
        throw Error('現在の口座設定と履歴が一致しません。');
    return history;
}
function validateCardRouteHistories(raw, current) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw Error('カード引落口座履歴が不正です。');
    const histories = {};
    for (const [id, value] of Object.entries(raw)) {
        if (!CARDS.some(card => card.id === id))
            throw Error('カード引落口座履歴が不正です。');
        histories[id] = validateRouteHistory(value, current[id] ?? null);
    }
    return histories;
}
function routeOnDay(history, current, day) {
    if (!validateDate(day))
        return null;
    if (!history)
        return current;
    for (let i = history.length - 1; i >= 0; i--) {
        const change = history[i];
        if (change.effectiveOn <= day)
            return change.accountId;
    }
    return null;
}
export function cardDebitAccountOnDay(assets, cardId, day) {
    return day ? routeOnDay(assets.cardDebitAccountHistory?.[cardId], assets.cardDebitAccounts?.[cardId] ?? null, day) : null;
}
export function payrollDepositAccountOnDay(assets, day, fallback = assets.payrollDepositAccount ?? null) {
    return routeOnDay(assets.payrollDepositAccountHistory, fallback, day);
}
function appendRoute(history, previous, next, day) {
    if (previous === next)
        return history;
    if (!validateDate(day) || day <= ROUTE_BASELINE)
        throw Error('口座設定の適用日が不正です。');
    const result = history ? clone(history) : [{ effectiveOn: ROUTE_BASELINE, accountId: previous }];
    if (result.at(-1).effectiveOn > day)
        throw Error('過去の口座設定履歴は変更できません。');
    if (result.at(-1).effectiveOn === day)
        result.pop();
    result.push({ effectiveOn: day, accountId: next });
    return validateRouteHistory(result, next);
}
export function updateCardDebitRoutes(doc, value, day) {
    const clean = validateCardDebitAccounts(value) ?? {};
    if (doc.mizuhoTransferPlan?.enabled && clean['rakuten-mizuho'] !== 'mizuho-bank')
        throw Error('送金予測が有効です。みずほ銀行を選んでください。');
    const histories = { ...doc.cardDebitAccountHistory };
    for (const id of new Set([...Object.keys(doc.cardDebitAccounts ?? {}), ...Object.keys(clean)])) {
        const history = appendRoute(histories[id], doc.cardDebitAccounts?.[id] ?? null, clean[id] ?? null, day);
        if (history)
            histories[id] = history;
    }
    doc.cardDebitAccounts = clean;
    if (Object.keys(histories).length) {
        doc.cardDebitAccountHistory = histories;
        doc.format = 'finance-assets-v3';
    }
}
export function updatePayrollDepositRoute(doc, account, day) {
    const clean = validatePayrollDepositAccount(account);
    const history = appendRoute(doc.payrollDepositAccountHistory, doc.payrollDepositAccount, clean, day);
    doc.payrollDepositAccount = clean;
    if (history) {
        doc.payrollDepositAccountHistory = history;
        doc.format = 'finance-assets-v3';
    }
}
function cardRoute(doc, id) { return { accountId: doc.cardDebitAccounts?.[id] ?? null, history: doc.cardDebitAccountHistory?.[id] }; }
function payrollRoute(doc) { return { accountId: doc.payrollDepositAccount ?? null, history: doc.payrollDepositAccountHistory }; }
function routeIds(...docs) { return new Set(docs.flatMap(doc => [...Object.keys(doc.cardDebitAccounts ?? {}), ...Object.keys(doc.cardDebitAccountHistory ?? {})])); }
// Changes to a previously recorded day other than the latest day are never an approved merge.
function keepRouteHistory(base, next) {
    if (!base.history)
        return;
    if (!next.history || next.history.length < base.history.length || !same(base.history.slice(0, -1), next.history.slice(0, base.history.length - 1)) ||
        next.history[base.history.length - 1]?.effectiveOn !== base.history.at(-1)?.effectiveOn ||
        (next.history.length > base.history.length && !same(base.history, next.history.slice(0, base.history.length))))
        throw Error('口座設定履歴が失われるため保存を停止しました。');
}
export function assertAccountRouteContinuity(base, next) {
    if (base.format === 'finance-assets-v3' && next.format !== 'finance-assets-v3')
        throw Error('口座設定履歴のある資産設定が旧形式へ戻っています。');
    keepRouteHistory(payrollRoute(base), payrollRoute(next));
    for (const id of routeIds(base, next))
        keepRouteHistory(cardRoute(base, id), cardRoute(next, id));
}
export function validateAssets(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error('資産設定の暗号データが不正です。');
    const doc = raw;
    if (!['finance-assets-v1', 'finance-assets-v2', 'finance-assets-v3'].includes(doc.format) || !Array.isArray(doc.snapshots) || !Array.isArray(doc.recurring) ||
        !Array.isArray(doc.deletedSnapshots) || !Array.isArray(doc.deletedRecurring) || !Array.isArray(doc.conflicts) ||
        doc.recurring.length > 300 || doc.deletedRecurring.length > 2500 || doc.conflicts.length > 300)
        throw new Error('資産設定の形式または件数が不正です。');
    const snapshots = doc.snapshots.map(validateSnapshot), recurring = doc.recurring.map(validateRecurring);
    const fixedCosts = validateFixedCosts(doc.fixedCosts, doc.format !== 'finance-assets-v1');
    if (doc.format !== 'finance-assets-v3' && [...recurring, ...(fixedCosts ?? [])].some(x => x.endOn !== null && x.endOn < x.startOn))
        throw new Error('開始前に終了した契約の保存形式が不正です。');
    const historyCount = [...recurring, ...(fixedCosts ?? [])].reduce((n, x) => n + (x.paymentHistory?.length ?? 0), 0);
    if (historyCount > 2048 || (historyCount > 0 && doc.format === 'finance-assets-v1'))
        throw new Error('固定費履歴の保存形式または件数が不正です。');
    // A unified contract is still stored in exactly one original collection.
    if (doc.format !== 'finance-assets-v1' && recurring.some(x => fixedCosts?.some(f => f.id === x.id)))
        throw new Error('固定費の契約IDが重複しています。');
    if (doc.format !== 'finance-assets-v1')
        validateHistoricalMerchantRoutes({ recurring, fixedCosts });
    if (doc.cardNoUseMonths !== undefined && (!Array.isArray(doc.cardNoUseMonths) || doc.cardNoUseMonths.length > 240 ||
        doc.cardNoUseMonths.some(month => typeof month !== 'string' || !/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(month))))
        throw new Error('カード利用なし確認の形式が不正です。');
    if (doc.deletedFixedCosts !== undefined && (!Array.isArray(doc.deletedFixedCosts) || doc.deletedFixedCosts.length > 1500))
        throw new Error('削除済み固定費の形式が不正です。');
    if (doc.oneTime !== undefined && (!Array.isArray(doc.oneTime) || doc.oneTime.length > 3000))
        throw new Error('単発の入出金件数が不正です。');
    if (doc.deletedOneTime !== undefined && (!Array.isArray(doc.deletedOneTime) || doc.deletedOneTime.length > 5000))
        throw new Error('単発の削除履歴が不正です。');
    const oneTime = (doc.oneTime ?? []).map(validateOneTime);
    for (const list of [snapshots, recurring, oneTime]) {
        const ids = new Set();
        for (const item of list) {
            if (ids.has(item.id))
                throw new Error('資産設定の識別子が重複しています。');
            ids.add(item.id);
        }
    }
    const checkDeleted = (ids) => {
        if (ids.some(x => typeof x !== 'string' || !idPattern.test(x)))
            throw new Error('削除済み設定の形式が不正です。');
        return [...new Set(ids)];
    };
    const deletedSnapshots = checkDeleted(doc.deletedSnapshots), deletedRecurring = checkDeleted(doc.deletedRecurring);
    const deletedOneTime = checkDeleted(doc.deletedOneTime ?? []);
    const deletedFixedCosts = checkDeleted(doc.deletedFixedCosts ?? []);
    const deletedSnapshotIds = new Set(deletedSnapshots);
    if (snapshots.some(s => deletedSnapshotIds.has(s.id)) || recurring.some(s => deletedRecurring.includes(s.id)) || oneTime.some(s => deletedOneTime.includes(s.id)) ||
        doc.fixedCosts?.some(s => deletedFixedCosts.includes(s.id)))
        throw new Error('削除済み設定と有効な設定が重複しています。');
    if (doc.conflicts.some(c => !c || typeof c.itemId !== 'string' || !idPattern.test(c.itemId) || typeof c.field !== 'string' || c.field.length > 50 || typeof c.at !== 'string' || !Number.isFinite(Date.parse(c.at))))
        throw new Error('資産設定の競合履歴が不正です。');
    const cardHistories = doc.cardDebitAccountHistory === undefined ? undefined : validateCardRouteHistories(doc.cardDebitAccountHistory, validateCardDebitAccounts(doc.cardDebitAccounts) ?? {});
    const payrollHistory = doc.payrollDepositAccountHistory === undefined ? undefined : validateRouteHistory(doc.payrollDepositAccountHistory, validatePayrollDepositAccount(doc.payrollDepositAccount));
    const nisaRule = validateNisaCardRule(doc.nisaCardRule), nisaHistory = validateNisaRuleHistory(doc.nisaCardRuleHistory);
    if ((!!Object.keys(cardHistories ?? {}).length || !!payrollHistory || !!nisaRule?.bankFunding || nisaHistory?.some(h => h.previous?.bankFunding)) && doc.format !== 'finance-assets-v3')
        throw Error('資産設定履歴の保存形式が不正です。');
    if (doc.format === 'finance-assets-v3' && doc.mizuhoTransferPlan?.enabled && doc.cardDebitAccounts?.['rakuten-mizuho'] !== 'mizuho-bank')
        throw Error('送金予測と引落口座が一致しません。');
    return { format: doc.format, ...(cardHistories ? { cardDebitAccountHistory: cardHistories } : {}), ...(payrollHistory ? { payrollDepositAccountHistory: payrollHistory } : {}), snapshots, recurring, deletedSnapshots, deletedRecurring, conflicts: clone(doc.conflicts), nisaCardRule: nisaRule,
        ...(nisaHistory !== undefined ? { nisaCardRuleHistory: nisaHistory } : {}), payrollDepositAccount: validatePayrollDepositAccount(doc.payrollDepositAccount),
        ...(doc.balanceWarningLimits !== undefined ? { balanceWarningLimits: validateBalanceWarningLimits(doc.balanceWarningLimits) } : {}),
        ...(validateMizuhoPlan(doc.mizuhoTransferPlan) ? { mizuhoTransferPlan: validateMizuhoPlan(doc.mizuhoTransferPlan) } : {}),
        ...(doc.mizuhoFundingChecks !== undefined ? { mizuhoFundingChecks: validateMizuhoFundingChecks(doc.mizuhoFundingChecks) } : {}),
        ...(doc.cardNoUseMonths !== undefined ? { cardNoUseMonths: [...new Set(doc.cardNoUseMonths)].sort() } : {}),
        payrollAutoPassphrase: validatePayrollAutoPassphrase(doc.payrollAutoPassphrase),
        ...(validateBirthMonth(doc.birthMonth) ? { birthMonth: validateBirthMonth(doc.birthMonth) } : {}),
        ...(doc.cardDebitAccounts !== undefined ? { cardDebitAccounts: validateCardDebitAccounts(doc.cardDebitAccounts) } : {}),
        ...(doc.cardPreferences !== undefined ? { cardPreferences: validateCardPreferences(doc.cardPreferences) } : {}),
        ...(doc.cardRecurringDecisions !== undefined ? { cardRecurringDecisions: validateCardRecurringDecisions(doc.cardRecurringDecisions) } : {}),
        ...(doc.fixedCosts !== undefined ? { fixedCosts } : {}),
        ...(doc.deletedFixedCosts !== undefined ? { deletedFixedCosts } : {}),
        ...(doc.oneTime !== undefined ? { oneTime } : {}), ...(doc.deletedOneTime !== undefined ? { deletedOneTime } : {}) };
}
export function latestBalance(doc, account, asOf) {
    const found = doc.snapshots.filter(s => s.accountId === account && (!asOf || s.observedAt <= asOf));
    return found.sort((a, b) => b.observedAt.localeCompare(a.observedAt) || b.id.localeCompare(a.id))[0] ?? null;
}
/** Finds only same-field changes (and delete-vs-edit collisions). Disjoint edits
 * are safe to merge without interrupting the user. */
/** NISA current rule and its history are one atomic merge unit. */
function nisaSettings(doc) {
    return { nisaCardRule: doc.nisaCardRule ?? null, ...(doc.nisaCardRuleHistory?.length ? { nisaCardRuleHistory: doc.nisaCardRuleHistory } : {}) };
}
/** A pre-start correction can move a contract between the two storage
 * collections. The inactive collection retains a tombstone. Merge this logical
 * identity as one unit, including after a move back or a subsequent deletion. */
function relocatedContractIds(...docs) {
    const ids = new Set();
    for (const doc of docs) {
        const fixedDeleted = new Set(doc.deletedFixedCosts ?? []), bankDeleted = new Set(doc.deletedRecurring);
        for (const x of doc.recurring)
            if (x.kind === 'expense' && fixedDeleted.has(x.id))
                ids.add(x.id);
        for (const x of doc.fixedCosts ?? [])
            if (bankDeleted.has(x.id))
                ids.add(x.id);
        for (const id of bankDeleted)
            if (fixedDeleted.has(id))
                ids.add(id);
    }
    return ids;
}
function contractPlacement(doc, id) {
    return { bank: doc.recurring.find(x => x.id === id), fixed: doc.fixedCosts?.find(x => x.id === id),
        bankDeleted: doc.deletedRecurring.includes(id), fixedDeleted: !!doc.deletedFixedCosts?.includes(id) };
}
function samePlacement(a, b) {
    const canonical = (value) => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
    return canonical(a) === canonical(b);
}
export function detectAssetsEditCollisions(base, local, remote) {
    const collisions = [];
    const relocated = relocatedContractIds(base, local, remote);
    const mark = (itemId, field) => {
        if (!collisions.some(c => c.itemId === itemId && c.field === field))
            collisions.push({ itemId, field });
    };
    const sameEdit = (itemId, field, baseline, left, right) => {
        if (!same(left, baseline) && !same(right, baseline) && !same(left, right))
            mark(itemId, field);
    };
    const collection = (b, l, r, bDeleted, lDeleted, rDeleted, fields, contract = false) => {
        const bm = new Map(b.map(x => [x.id, x])), lm = new Map(l.map(x => [x.id, x])), rm = new Map(r.map(x => [x.id, x]));
        const leftDeleted = new Set(lDeleted), rightDeleted = new Set(rDeleted);
        for (const id of new Set([...bm.keys(), ...lm.keys(), ...rm.keys(), ...bDeleted, ...lDeleted, ...rDeleted])) {
            if (contract && relocated.has(id))
                continue; // Atomic relocation conflicts fail closed in mergeAssets.
            const bv = bm.get(id), lv = lm.get(id), rv = rm.get(id);
            if (leftDeleted.has(id) && rv && !same(rv, bv))
                mark(id, 'delete');
            if (rightDeleted.has(id) && lv && !same(lv, bv))
                mark(id, 'delete');
            if (!lv || !rv || leftDeleted.has(id) || rightDeleted.has(id))
                continue;
            for (const field of fields)
                sameEdit(id, String(field), bv?.[field], lv[field], rv[field]);
        }
    };
    collection(base.snapshots, local.snapshots, remote.snapshots, base.deletedSnapshots, local.deletedSnapshots, remote.deletedSnapshots, ['accountId', 'balance', 'observedAt', 'reconciliationAcceptance']);
    collection(base.recurring, local.recurring, remote.recurring, base.deletedRecurring, local.deletedRecurring, remote.deletedRecurring, ['name', 'amount', 'kind', 'fromAccountId', 'toAccountId', 'frequency', 'dayOfMonth', 'monthOfYear', 'weekday', 'startOn', 'endOn', 'categoryId', 'enabled', 'pricing', 'pauses', 'priceKind', 'note', 'paymentHistory'], true);
    collection(base.oneTime ?? [], local.oneTime ?? [], remote.oneTime ?? [], base.deletedOneTime ?? [], local.deletedOneTime ?? [], remote.deletedOneTime ?? [], ['date', 'name', 'amount', 'kind', 'status', 'categoryId', 'fromAccountId', 'toAccountId', 'cardFunding']);
    collection(base.fixedCosts ?? [], local.fixedCosts ?? [], remote.fixedCosts ?? [], base.deletedFixedCosts ?? [], local.deletedFixedCosts ?? [], remote.deletedFixedCosts ?? [], ['name', 'payment', 'cardId', 'merchantKey', 'categoryId', 'frequency', 'dayOfMonth', 'monthOfYear', 'weekday', 'startOn', 'endOn', 'amount', 'priceKind', 'pricing', 'pauses', 'note', 'updatedAt', 'paymentHistory'], true);
    sameEdit('nisa-card-rule', 'nisaCardRule', nisaSettings(base), nisaSettings(local), nisaSettings(remote));
    sameEdit('payroll-deposit-account', 'payrollDepositAccount', payrollRoute(base), payrollRoute(local), payrollRoute(remote));
    sameEdit('payroll-auto-credential', 'payrollAutoPassphrase', base.payrollAutoPassphrase ?? null, local.payrollAutoPassphrase ?? null, remote.payrollAutoPassphrase ?? null);
    sameEdit('birth-month', 'birthMonth', base.birthMonth, local.birthMonth, remote.birthMonth);
    for (const id of routeIds(base, local, remote))
        sameEdit('card-debit-accounts', id, cardRoute(base, id), cardRoute(local, id), cardRoute(remote, id));
    for (const id of new Set([...Object.keys(base.cardPreferences ?? {}), ...Object.keys(local.cardPreferences ?? {}), ...Object.keys(remote.cardPreferences ?? {})]))
        sameEdit('card-preferences', id, base.cardPreferences?.[id], local.cardPreferences?.[id], remote.cardPreferences?.[id]);
    for (const id of new Set([...Object.keys(base.cardRecurringDecisions ?? {}), ...Object.keys(local.cardRecurringDecisions ?? {}), ...Object.keys(remote.cardRecurringDecisions ?? {})]))
        sameEdit('card-recurring-decisions', id, base.cardRecurringDecisions?.[id], local.cardRecurringDecisions?.[id], remote.cardRecurringDecisions?.[id]);
    for (const month of new Set([...Object.keys(base.mizuhoFundingChecks ?? {}), ...Object.keys(local.mizuhoFundingChecks ?? {}), ...Object.keys(remote.mizuhoFundingChecks ?? {})]))
        sameEdit('mizuho-funding', month, base.mizuhoFundingChecks?.[month], local.mizuhoFundingChecks?.[month], remote.mizuhoFundingChecks?.[month]);
    for (const id of BALANCE_WARNING_ACCOUNTS)
        sameEdit('balance-warning-limits', id, base.balanceWarningLimits?.[id] ?? 0, local.balanceWarningLimits?.[id] ?? 0, remote.balanceWarningLimits?.[id] ?? 0);
    sameEdit('mizuho-transfer-plan', 'mizuhoTransferPlan', base.mizuhoTransferPlan, local.mizuhoTransferPlan, remote.mizuhoTransferPlan);
    return collisions;
}
/** Merge independent additions, removals and field edits from two devices. Concurrent
 * same-field edits prefer the saving device ONLY after explicit user approval in LiveVault.
 * This pure function retains old merge behavior for compatibility with existing audit data. */
export function mergeAssets(base, local, remote, now = new Date().toISOString(), preferLocalDeletes = false) {
    const conflicts = [...remote.conflicts];
    for (const c of local.conflicts)
        if (!conflicts.some(x => same(x, c)))
            conflicts.push(clone(c));
    const mergeGroup = (b, l, r, bDeleted, lDeleted, rDeleted, fields) => {
        const bm = new Map(b.map(x => [x.id, x])), lm = new Map(l.map(x => [x.id, x])), rm = new Map(r.map(x => [x.id, x]));
        const leftDeleted = new Set(lDeleted), rightDeleted = new Set(rDeleted);
        const deleted = new Set([...bDeleted, ...lDeleted, ...rDeleted]);
        const entries = [];
        for (const id of new Set([...bm.keys(), ...lm.keys(), ...rm.keys(), ...deleted])) {
            const bv = bm.get(id), lv = lm.get(id), rv = rm.get(id);
            if (leftDeleted.has(id) && (!rv || same(bv, rv))) {
                deleted.add(id);
                continue;
            }
            if (rightDeleted.has(id) && (!lv || same(bv, lv))) {
                deleted.add(id);
                continue;
            }
            if (leftDeleted.has(id) && rv && !same(rv, bv)) {
                if (preferLocalDeletes) {
                    conflicts.push({ itemId: id, field: 'delete', discarded: clone(rv), chosen: '削除', at: now });
                    deleted.add(id);
                    continue;
                }
                conflicts.push({ itemId: id, field: 'delete', discarded: '削除', chosen: clone(rv), at: now });
                entries.push(clone(rv));
                deleted.delete(id);
                continue;
            }
            if (rightDeleted.has(id) && lv && !same(lv, bv)) {
                conflicts.push({ itemId: id, field: 'delete', discarded: '削除', chosen: clone(lv), at: now });
                entries.push(clone(lv));
                deleted.delete(id);
                continue;
            }
            if (!lv && !rv)
                continue;
            if (!lv && rv) {
                entries.push(clone(rv));
                deleted.delete(id);
                continue;
            }
            if (!rv && lv) {
                entries.push(clone(lv));
                deleted.delete(id);
                continue;
            }
            if (!lv || !rv)
                continue;
            const merged = { id };
            for (const k of fields) {
                if (k === 'id')
                    continue;
                const key = String(k), baseline = bv?.[k], left = lv[k], right = rv[k];
                if (same(left, baseline))
                    merged[key] = clone(right);
                else if (same(right, baseline) || same(left, right))
                    merged[key] = clone(left);
                else {
                    if (key === 'paymentHistory')
                        throw new Error('支払条件履歴が同時に変更されました。最新情報を取得して変更し直してください。');
                    merged[key] = clone(left);
                    conflicts.push({ itemId: id, field: key, discarded: clone(right), chosen: clone(left), at: now });
                }
            }
            entries.push(merged);
            deleted.delete(id);
        }
        return { entries, deleted: [...deleted] };
    };
    const snapshots = mergeGroup(base.snapshots, local.snapshots, remote.snapshots, base.deletedSnapshots, local.deletedSnapshots, remote.deletedSnapshots, ['accountId', 'balance', 'observedAt', 'reconciliationAcceptance']);
    const relocated = relocatedContractIds(base, local, remote);
    const ordinary = (items) => items.filter(x => !relocated.has(x.id));
    const ordinaryDeleted = (ids) => ids.filter(id => !relocated.has(id));
    const recurring = mergeGroup(ordinary(base.recurring), ordinary(local.recurring), ordinary(remote.recurring), ordinaryDeleted(base.deletedRecurring), ordinaryDeleted(local.deletedRecurring), ordinaryDeleted(remote.deletedRecurring), ['name', 'amount', 'kind', 'fromAccountId', 'toAccountId', 'frequency', 'dayOfMonth', 'monthOfYear', 'weekday', 'startOn', 'endOn', 'categoryId', 'enabled', 'pricing', 'pauses', 'priceKind', 'note', 'paymentHistory']);
    const oneTimes = mergeGroup(base.oneTime ?? [], local.oneTime ?? [], remote.oneTime ?? [], base.deletedOneTime ?? [], local.deletedOneTime ?? [], remote.deletedOneTime ?? [], ['date', 'name', 'amount', 'kind', 'status', 'categoryId', 'fromAccountId', 'toAccountId', 'cardFunding']);
    const fixedCosts = mergeGroup(ordinary(base.fixedCosts ?? []), ordinary(local.fixedCosts ?? []), ordinary(remote.fixedCosts ?? []), ordinaryDeleted(base.deletedFixedCosts ?? []), ordinaryDeleted(local.deletedFixedCosts ?? []), ordinaryDeleted(remote.deletedFixedCosts ?? []), ['name', 'payment', 'cardId', 'merchantKey', 'categoryId', 'frequency', 'dayOfMonth', 'monthOfYear', 'weekday', 'startOn', 'endOn', 'amount', 'priceKind', 'pricing', 'pauses', 'note', 'updatedAt', 'paymentHistory']);
    for (const id of relocated) {
        const b = contractPlacement(base, id), l = contractPlacement(local, id), r = contractPlacement(remote, id);
        const chosen = samePlacement(l, b) ? r : samePlacement(r, b) || samePlacement(l, r) ? l : null;
        if (!chosen)
            throw new Error('固定費の支払方法または契約内容が同時に変更・削除されました。最新情報を取得してください。');
        if (chosen.bank)
            recurring.entries.push(clone(chosen.bank));
        if (chosen.fixed)
            fixedCosts.entries.push(clone(chosen.fixed));
        if (chosen.bankDeleted)
            recurring.deleted.push(id);
        if (chosen.fixedDeleted)
            fixedCosts.deleted.push(id);
    }
    const baseline = nisaSettings(base), left = nisaSettings(local), right = nisaSettings(remote);
    let nisa;
    if (same(left, baseline))
        nisa = clone(right);
    else if (same(right, baseline) || same(left, right))
        nisa = clone(left);
    else {
        nisa = clone(left);
        conflicts.push({ itemId: 'nisa-card-rule', field: 'nisaCardRule', discarded: clone(right), chosen: clone(left), at: now });
    }
    const nisaCardRule = nisa.nisaCardRule;
    const oldAccount = payrollRoute(base), localAccount = payrollRoute(local), remoteAccount = payrollRoute(remote);
    const payroll = same(localAccount, oldAccount) ? remoteAccount : localAccount;
    keepRouteHistory(oldAccount, localAccount);
    keepRouteHistory(oldAccount, remoteAccount);
    keepRouteHistory(remoteAccount, payroll);
    if (!same(localAccount, oldAccount) && !same(remoteAccount, oldAccount) && !same(localAccount, remoteAccount))
        conflicts.push({ itemId: 'payroll-deposit-account', field: 'payrollDepositAccount', discarded: remoteAccount.accountId, chosen: localAccount.accountId, at: now });
    const payrollDepositAccount = payroll.accountId;
    const previousSecret = base.payrollAutoPassphrase ?? null;
    const localSecret = local.payrollAutoPassphrase ?? null;
    const remoteSecret = remote.payrollAutoPassphrase ?? null;
    let payrollAutoPassphrase;
    if (same(localSecret, previousSecret))
        payrollAutoPassphrase = remoteSecret;
    else if (same(remoteSecret, previousSecret) || same(localSecret, remoteSecret))
        payrollAutoPassphrase = localSecret;
    else {
        payrollAutoPassphrase = localSecret;
        // Never put either old or new credential into the permanent conflict log.
        conflicts.push({ itemId: 'payroll-auto-credential', field: 'payrollAutoPassphrase', discarded: '競合', chosen: '保存端末側を優先', at: now });
    }
    const bBirth = base.birthMonth, lBirth = local.birthMonth, rBirth = remote.birthMonth;
    const birthMonth = same(lBirth, bBirth) ? rBirth : lBirth;
    if (!same(lBirth, bBirth) && !same(rBirth, bBirth) && !same(lBirth, rBirth))
        conflicts.push({ itemId: 'birth-month', field: 'birthMonth', discarded: rBirth ?? null, chosen: lBirth ?? null, at: now });
    const accounts = {}, cardHistories = {};
    for (const id of routeIds(base, local, remote)) {
        const original = cardRoute(base, id), left = cardRoute(local, id), right = cardRoute(remote, id);
        const next = same(left, original) ? right : left;
        keepRouteHistory(original, left);
        keepRouteHistory(original, right);
        keepRouteHistory(right, next);
        if (next.accountId)
            accounts[id] = next.accountId;
        if (next.history)
            cardHistories[id] = clone(next.history);
        if (!same(left, original) && !same(right, original) && !same(left, right))
            conflicts.push({ itemId: 'card-debit-accounts', field: id, discarded: right.accountId, chosen: left.accountId, at: now });
    }
    const cardPreferences = {};
    for (const id of new Set([...Object.keys(base.cardPreferences ?? {}), ...Object.keys(local.cardPreferences ?? {}), ...Object.keys(remote.cardPreferences ?? {})])) {
        const original = base.cardPreferences?.[id], left = local.cardPreferences?.[id], right = remote.cardPreferences?.[id];
        const next = same(left, original) ? right : left;
        if (next)
            cardPreferences[id] = clone(next);
        if (!same(left, original) && !same(right, original) && !same(left, right))
            conflicts.push({ itemId: 'card-preferences', field: id, discarded: right ?? null, chosen: left ?? null, at: now });
    }
    const cardRecurringDecisions = {};
    for (const id of new Set([...Object.keys(base.cardRecurringDecisions ?? {}), ...Object.keys(local.cardRecurringDecisions ?? {}), ...Object.keys(remote.cardRecurringDecisions ?? {})])) {
        const original = base.cardRecurringDecisions?.[id], left = local.cardRecurringDecisions?.[id], right = remote.cardRecurringDecisions?.[id];
        const next = same(left, original) ? right : left;
        if (next)
            cardRecurringDecisions[id] = clone(next);
        if (!same(left, original) && !same(right, original) && !same(left, right))
            conflicts.push({ itemId: 'card-recurring-decisions', field: id, discarded: right ?? null, chosen: left ?? null, at: now });
    }
    const baseNoUse = new Set(base.cardNoUseMonths ?? []), localNoUse = new Set(local.cardNoUseMonths ?? []), remoteNoUse = new Set(remote.cardNoUseMonths ?? []);
    const cardNoUseMonths = [];
    for (const month of new Set([...baseNoUse, ...localNoUse, ...remoteNoUse])) {
        const original = baseNoUse.has(month), left = localNoUse.has(month), right = remoteNoUse.has(month);
        const value = left === original ? right : left;
        if (value)
            cardNoUseMonths.push(month);
        if (left !== original && right !== original && left !== right)
            conflicts.push({ itemId: 'card-no-use', field: month, discarded: right, chosen: left, at: now });
    }
    const mizuhoFundingChecks = {};
    for (const month of new Set([...Object.keys(base.mizuhoFundingChecks ?? {}), ...Object.keys(local.mizuhoFundingChecks ?? {}), ...Object.keys(remote.mizuhoFundingChecks ?? {})])) {
        const original = base.mizuhoFundingChecks?.[month], left = local.mizuhoFundingChecks?.[month], right = remote.mizuhoFundingChecks?.[month];
        const value = same(left, original) ? right : left;
        if (value)
            mizuhoFundingChecks[month] = clone(value);
        if (!same(left, original) && !same(right, original) && !same(left, right))
            conflicts.push({ itemId: 'mizuho-funding', field: month, discarded: right ?? null, chosen: left ?? null, at: now });
    }
    const balanceWarningLimits = {};
    for (const id of BALANCE_WARNING_ACCOUNTS) {
        const original = base.balanceWarningLimits?.[id] ?? 0, left = local.balanceWarningLimits?.[id] ?? 0, right = remote.balanceWarningLimits?.[id] ?? 0;
        const next = left === original ? right : left;
        if (next > 0)
            balanceWarningLimits[id] = next;
        if (left !== original && right !== original && left !== right)
            conflicts.push({ itemId: 'balance-warning-limits', field: id, discarded: right, chosen: left, at: now });
    }
    const bPlan = base.mizuhoTransferPlan, lPlan = local.mizuhoTransferPlan, rPlan = remote.mizuhoTransferPlan;
    const plan = same(lPlan, bPlan) ? rPlan : lPlan;
    if (!same(lPlan, bPlan) && !same(rPlan, bPlan) && !same(lPlan, rPlan))
        conflicts.push({ itemId: 'mizuho-transfer-plan', field: 'mizuhoTransferPlan', discarded: rPlan ?? null, chosen: lPlan ?? null, at: now });
    return validateAssets({ format: [base, local, remote].some(x => x.format === 'finance-assets-v3') ? 'finance-assets-v3' : [base, local, remote].some(x => x.format === 'finance-assets-v2') ? 'finance-assets-v2' : 'finance-assets-v1', snapshots: snapshots.entries, recurring: recurring.entries,
        deletedSnapshots: snapshots.deleted, deletedRecurring: recurring.deleted, conflicts: conflicts.slice(-200), nisaCardRule, ...(nisa.nisaCardRuleHistory ? { nisaCardRuleHistory: nisa.nisaCardRuleHistory } : {}), payrollDepositAccount, payrollAutoPassphrase,
        ...(birthMonth ? { birthMonth } : {}), ...(Object.keys(accounts).length ? { cardDebitAccounts: accounts } : {}),
        ...(Object.keys(cardHistories).length ? { cardDebitAccountHistory: cardHistories } : {}), ...(payroll.history ? { payrollDepositAccountHistory: payroll.history } : {}),
        ...(Object.keys(cardPreferences).length ? { cardPreferences } : {}),
        ...(Object.keys(cardRecurringDecisions).length ? { cardRecurringDecisions } : {}),
        ...(base.fixedCosts !== undefined || local.fixedCosts !== undefined || remote.fixedCosts !== undefined ? { fixedCosts: fixedCosts.entries } : {}),
        ...(base.deletedFixedCosts !== undefined || local.deletedFixedCosts !== undefined || remote.deletedFixedCosts !== undefined ? { deletedFixedCosts: fixedCosts.deleted } : {}),
        ...(plan ? { mizuhoTransferPlan: plan } : {}),
        ...(Object.keys(balanceWarningLimits).length ? { balanceWarningLimits } : {}),
        ...(base.mizuhoFundingChecks !== undefined || local.mizuhoFundingChecks !== undefined || remote.mizuhoFundingChecks !== undefined ? { mizuhoFundingChecks } : {}),
        ...(base.cardNoUseMonths !== undefined || local.cardNoUseMonths !== undefined || remote.cardNoUseMonths !== undefined ? { cardNoUseMonths: cardNoUseMonths.sort() } : {}), ...(base.oneTime !== undefined || local.oneTime !== undefined || remote.oneTime !== undefined ? { oneTime: oneTimes.entries } : {}),
        ...(base.deletedOneTime !== undefined || local.deletedOneTime !== undefined || remote.deletedOneTime !== undefined ? { deletedOneTime: oneTimes.deleted } : {}) });
}
export function describeAssetsEditCollisions(base, local, remote, collisions, categoryName) {
    const cardName = (id) => local.cardPreferences?.[id]?.name ?? remote.cardPreferences?.[id]?.name ?? base.cardPreferences?.[id]?.name ?? CARDS.find(c => c.id === id)?.name;
    const format = (field, value) => formatSettingsConflictValue(field, value, categoryName, cardName, id => [...local.recurring, ...remote.recurring, ...base.recurring].find(x => x.id === id)?.name);
    const find = (doc, id) => [...doc.snapshots, ...doc.recurring, ...(doc.oneTime ?? []), ...(doc.fixedCosts ?? [])].find(entry => entry.id === id);
    return collisions.map(item => {
        const present = find(local, item.itemId) ?? find(remote, item.itemId) ?? find(base, item.itemId);
        let label = '資産設定';
        if (present) {
            if ('accountId' in present)
                label = `${ASSET_ACCOUNTS.find(a => a.id === present.accountId)?.name ?? present.accountId}・${present.observedAt.slice(0, 10)}の残高`;
            else if ('date' in present)
                label = `${present.date}・${present.name}`;
            else
                label = `${'payment' in present ? '固定費' : '定期入出金'}「${present.name}」`;
        }
        else if (item.itemId === 'mizuho-transfer-plan')
            label = 'みずほ送金予測';
        else if (item.itemId === 'balance-warning-limits')
            label = `残高警告（${ASSET_ACCOUNTS.find(a => a.id === item.field)?.name ?? '銀行口座'}）`;
        else if (item.itemId === 'mizuho-funding')
            label = `みずほ銀行への${item.field}分送金確認`;
        else if (item.itemId === 'card-preferences')
            label = `カード設定（${cardName(item.field) ?? 'カード'}）`;
        else if (item.itemId === 'card-recurring-decisions')
            label = `カード定期支出「${local.cardRecurringDecisions?.[item.field]?.label ?? remote.cardRecurringDecisions?.[item.field]?.label ?? base.cardRecurringDecisions?.[item.field]?.label ?? '登録候補'}」`;
        else if (item.itemId === 'card-debit-accounts')
            label = `カード引落口座（${cardName(item.field) ?? 'カード'}）`;
        else if (item.itemId === 'nisa-card-rule')
            label = 'NISAのカード積立';
        else if (item.itemId === 'payroll-deposit-account')
            label = '給与入金先';
        else if (item.itemId === 'payroll-auto-credential')
            label = '給与自動取得の認証';
        else if (item.itemId === 'birth-month')
            label = '生年月';
        const entryFor = (doc) => find(doc, item.itemId);
        let left, right;
        if (present) {
            if (item.field === 'delete') {
                left = entryFor(local) ?? '削除';
                right = entryFor(remote) ?? '削除';
            }
            else {
                left = entryFor(local)?.[item.field];
                right = entryFor(remote)?.[item.field];
            }
        }
        else if (item.itemId === 'card-preferences') {
            left = local.cardPreferences?.[item.field];
            right = remote.cardPreferences?.[item.field];
        }
        else if (item.itemId === 'card-recurring-decisions') {
            left = local.cardRecurringDecisions?.[item.field];
            right = remote.cardRecurringDecisions?.[item.field];
        }
        else if (item.itemId === 'card-debit-accounts') {
            left = cardRoute(local, item.field);
            right = cardRoute(remote, item.field);
        }
        else if (item.itemId === 'balance-warning-limits') {
            const id = item.field;
            left = local.balanceWarningLimits?.[id] ?? 0;
            right = remote.balanceWarningLimits?.[id] ?? 0;
        }
        else if (item.itemId === 'mizuho-funding') {
            left = local.mizuhoFundingChecks?.[item.field];
            right = remote.mizuhoFundingChecks?.[item.field];
        }
        else if (item.itemId === 'nisa-card-rule') {
            left = nisaSettings(local);
            right = nisaSettings(remote);
        }
        else if (item.itemId === 'payroll-deposit-account') {
            left = payrollRoute(local);
            right = payrollRoute(remote);
        }
        else {
            const name = item.field;
            left = local[name];
            right = remote[name];
        }
        return { itemId: item.itemId, field: item.field, label, localValue: format(item.itemId === 'balance-warning-limits' ? 'amount' : item.field, left), remoteValue: format(item.itemId === 'balance-warning-limits' ? 'amount' : item.field, right) };
    });
}
/** Shared human-facing settings comparison. Raw IDs are never useful as labels. */
export const settingsConflictLabels = {
    name: '名称', displayName: '表示名', pattern: '一致文字列', patterns: '一致候補', mode: '一致方法', priority: '優先順位', color: '色',
    amount: '金額', balance: '残高', reconciliationAcceptance: '残高照合の確認', date: '日付', observedAt: '確認日時', accountId: '口座', cardId: 'カード', payment: '支払方法', pricing: '料金履歴', pauses: '休止期間',
    pointRatePercent: '還元率', ratePercent: '還元率', pointRateHistory: '還元率履歴', effectiveOn: '適用日', startOn: '開始日', endOn: '終了日', enabled: '有効・無効',
    paymentHistory: '支払条件履歴', effectiveMonth: '適用開始月', timing: '引落日設定', history: '変更履歴', issuer: '発行会社', review: '明細確定案内', fromAccountId: '振替元', toAccountId: '振替先',
    kind: '種類', frequency: '周期', dayOfMonth: '支払日', monthOfYear: '支払月', weekday: '曜日', monthOffset: '対象月の差', day: '日', categoryId: 'カテゴリー',
    priceKind: '料金種別', note: 'メモ', status: '状態', state: '状態', merchant: '利用先', merchantKey: '利用先', merchantContains: '利用先の一致文字列',
    previous: '以前の設定', through: '最終適用日', fixedCost: '固定費', key: '利用先', label: '表示名', updatedAt: '更新日時', delete: '削除と編集',
    nisaCardRule: 'NISAのカード積立', nisaCardRuleHistory: '積立設定の履歴', bankFunding: '銀行積立との関係', recurringId: '対応する定期入出金',
    payrollDepositAccount: '給与入金先', payrollAutoPassphrase: '給与自動取得の認証', birthMonth: '生年月', mizuhoTransferPlan: 'みずほ送金予測',
    leadDays: '送金の前倒し日数', extraForSmallBills: '少額請求時の予備費', done: '確認済み', billAmount: '請求額', transferAmount: '送金額', paymentDate: '引落日', cardFunding: 'カード支払用送金',
};
export function formatSettingsConflictValue(field, value, categoryName, cardName, recordName) {
    if (/passphrase|password|secret|token/i.test(field))
        return '（セキュリティ保護のため非表示）';
    if (field === 'displayName' && value === '')
        return '元の利用先名を表示';
    if (value === undefined || value === null || value === '')
        return '未設定';
    if (typeof value === 'boolean')
        return value ? '有効' : '無効';
    if (typeof value === 'number') {
        if (!Number.isFinite(value))
            return '不明';
        if (field === 'weekday')
            return ['日曜日', '月曜日', '火曜日', '水曜日', '木曜日', '金曜日', '土曜日'][value] ?? '不明';
        if (field === 'dayOfMonth' && value === 0)
            return '末日';
        if (field === 'monthOffset')
            return value === -1 ? '前月' : value === 0 ? '当月' : value === 1 ? '翌月' : String(value);
        return `${value.toLocaleString('ja-JP')}${['amount', 'balance', 'billAmount', 'transferAmount'].includes(field) ? '円' : ['ratePercent', 'pointRatePercent'].includes(field) ? '%' : field === 'leadDays' ? '日' : ''}`;
    }
    if (typeof value === 'string') {
        const card = (id) => cardName?.(id) ?? CARDS.find(c => c.id === id)?.name ?? 'カード';
        if (field === 'cardId')
            return card(value);
        if (field === 'categoryId')
            return categoryName?.(value) ?? '削除済みカテゴリー';
        if (field === 'recurringId')
            return recordName?.(value) ?? '登録済みの定期入出金';
        if ((field === 'merchantKey' || field === 'key') && value.includes('|')) {
            const [id, ...merchant] = value.split('|');
            return `${card(id)}：${merchant.join('|')}`;
        }
        if (['accountId', 'fromAccountId', 'toAccountId', 'payrollDepositAccount'].includes(field))
            return ASSET_ACCOUNTS.find(a => a.id === value)?.name ?? '口座';
        const names = { color: { blue: '青', indigo: '藍', violet: '紫', pink: '桃', red: '赤', orange: '橙', amber: '琥珀', yellow: '黄', green: '緑', teal: '青緑', slate: '灰', brown: '茶' }, issuer: { rakuten: '楽天', smbc: '三井住友カード', jcb: 'JCB', view: 'ビューカード', goldpoint: 'ゴールドポイントカード' }, frequency: { monthly: '毎月', yearly: '毎年', weekly: '毎週' }, payment: { bank: '銀行引落', card: 'カード払い', cash: '現金' }, kind: { expense: '支出', income: '収入', transfer: '振替', withdrawal: '現金引出', independent: '別々の積立', same: '同じ積立' }, state: { active: '利用中', paused: '一時停止', ended: '終了', registered: '登録済み', ignored: '対象外' }, status: { done: '実行済み', planned: '予定' }, priceKind: { fixed: '固定額', variable: '変動額' }, mode: { exact: '完全一致', prefix: '前方一致', contains: '部分一致' } };
        return names[field]?.[value] ?? value;
    }
    const fmt = (key, v) => formatSettingsConflictValue(key, v, categoryName, cardName, recordName);
    if (Array.isArray(value))
        return value.length ? value.map(v => fmt(field, v)).join('、') : 'なし';
    if (typeof value === 'object')
        return Object.entries(value).filter(([key]) => !['id', 'legacyId', 'billId'].includes(key)).map(([key, v]) => `${settingsConflictLabels[key] ?? key}：${fmt(key, v)}`).join(' / ') || '設定あり';
    return String(value);
}
