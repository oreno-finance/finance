import { statementPeriod } from "../models/types.js";
import { statementMonthKey } from "../importers/import-policy.js";
/** Shared OneDrive application namespace. Payroll will use `payroll/` with the same Entra app ID. */
export const FINANCE_DIR = 'finance';
export const PAYROLL_DIR = 'payroll';
/** A correction with no verified billing month must still have a durable, retrievable home. */
export function statementBucket(billingMonth) {
    if (billingMonth && /^(19|20|21)\d\d-(0[1-9]|1[0-2])$/.test(billingMonth))
        return billingMonth.slice(0, 4);
    return 'undated';
}
export function checkBucket(value) {
    if (!/^(19|20|21)\d\d$|^undated$/.test(value))
        throw new Error('保存年度が不正です。');
    return value;
}
export function originalParts(billingMonth) {
    const bucket = statementBucket(billingMonth);
    return [bucket, bucket === 'undated' ? '00' : billingMonth.slice(5, 7)];
}
export function checkOriginalMonth(month) {
    if (!/^(0[1-9]|1[0-2]|00)$/.test(month))
        throw new Error('PDF保存月が不正です。');
}
function shiftScopeMonth(month, delta) {
    if (!monthValid(month))
        throw new Error('取得期間が不正です。');
    const value = Math.max(1900 * 12, Math.min(2199 * 12 + 11, Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + delta));
    return `${Math.floor(value / 12)}-${String(value % 12 + 1).padStart(2, '0')}`;
}
/** Include adjacent usage months for NISA reconciliation, and both years for comparisons. */
export function reportYearSelection(first, last) {
    if (!monthValid(first) || !monthValid(last) || first > last)
        throw new Error('取得期間が不正です。');
    return { periods: [{ first: shiftScopeMonth(first, -1), last: shiftScopeMonth(last, 1) }] };
}
export function archivedReportYearSelection(period) { return reportYearSelection(shiftScopeMonth(period, -1), period); }
export function analysisYearSelection(mode, end, count, year, today) {
    if (mode === 'month')
        return reportYearSelection(shiftScopeMonth(end, 1 - count), end);
    const first = `${Math.max(1900, year - 1)}-01`;
    return reportYearSelection(first, `${year}-${year === Number(today.slice(0, 4)) ? today.slice(5) : '12'}`);
}
/** Monthly report also renders prior-month comparison and the bank's baseline-to-end timeline.
 * Reuse Home’s existing bounded evidence window and latest-card evidence closure
 * when forecasts are needed; do not treat earlier unseen evidence as absent. */
export function monthlyYearSelection(period, today, assets, hasRuleCosts) {
    let first = shiftScopeMonth(period, -1), last = period;
    const baseline = assets.snapshots.filter(s => s.accountId === 'rakuten-bank' && new Date(s.observedAt).toLocaleDateString('sv-SE').slice(0, 7) <= period)
        .sort((a, b) => b.observedAt.localeCompare(a.observedAt))[0];
    if (baseline) {
        const month = new Date(baseline.observedAt).toLocaleDateString('sv-SE').slice(0, 7);
        if (monthValid(month) && month >= shiftScopeMonth(period, -24)) {
            if (month < first)
                first = month;
            last = shiftScopeMonth(period, 1);
            if (period >= today.slice(0, 7) && (hasRuleCosts || assets.fixedCosts?.some(x => x.payment === 'card' || x.paymentHistory?.some(t => t.payment === 'card')) || assets.recurring.some(x => x.paymentHistory?.some(t => t.payment === 'card')))) {
                const home = homeYearSelection(assets, today, hasRuleCosts), report = reportYearSelection(first, last);
                return { ...home, periods: [...(home.periods ?? []), ...(report.periods ?? [])] };
            }
        }
    }
    return reportYearSelection(first, last);
}
export function homeYearSelection(assets, today, hasRuleCosts = false) {
    if (!dayMonth(today))
        throw new Error('取得基準日が不正です。');
    const year = Number(today.slice(0, 4));
    const shift = (month, n) => {
        const value = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + n;
        return value < 1900 * 12 ? '1900-01' : `${Math.floor(value / 12)}-${String(value % 12 + 1).padStart(2, '0')}`;
    };
    const needsCostEvidence = hasRuleCosts || assets.fixedCosts?.some(c => c.payment === 'card' || c.paymentHistory?.some(t => t.payment === 'card')) || assets.recurring?.some(c => c.paymentHistory?.some(t => t.payment === 'card'));
    let first = needsCostEvidence ? shift(today.slice(0, 7), -38) : `${Math.max(1900, year - 1)}-01`;
    const latest = new Map();
    for (const snapshot of assets.snapshots) {
        const date = new Date(snapshot.observedAt);
        if (!Number.isFinite(date.getTime()))
            continue;
        const day = date.toLocaleDateString('sv-SE');
        if (day > today || !dayMonth(day))
            continue;
        const prior = latest.get(snapshot.accountId);
        if (!prior || prior.observedAt < snapshot.observedAt)
            latest.set(snapshot.accountId, { observedAt: snapshot.observedAt, day });
    }
    for (const { day } of latest.values()) {
        const candidate = shift(day.slice(0, 7), -1);
        if (candidate < first)
            first = candidate;
    }
    return { years: [String(year - 1), String(year)].filter(y => Number(y) >= 1900), periods: [{ first, last: '2199-12' }], latestCardEvidence: true, timingCards: Object.keys(assets.cardDebitAccounts ?? {}).filter(id => !!assets.cardDebitAccounts?.[id]), configuredTimingCards: Object.entries(assets.cardPreferences ?? {}).filter(([, p]) => !!p.payment || !!p.paymentHistory?.length).map(([id]) => id) };
}
/** Account reconciliation needs the previous distinct-day observation too.
 * The existing reconciliation ignores intervals exceeding 1096 days. */
export function accountYearSelection(assets, today, hasRuleCosts = false) {
    const scope = homeYearSelection(assets, today, hasRuleCosts), periods = [...(scope.periods ?? [])];
    for (const account of new Set(assets.snapshots.map(s => s.accountId))) {
        if (account === 'nisa')
            continue;
        const sorted = assets.snapshots.filter(s => s.accountId === account).sort((a, b) => b.observedAt.localeCompare(a.observedAt) || b.id.localeCompare(a.id));
        const latest = sorted[0];
        if (!latest)
            continue;
        const day = new Date(latest.observedAt).toLocaleDateString('sv-SE');
        if (!dayMonth(day) || day > today)
            continue;
        const previous = sorted.map(s => new Date(s.observedAt).toLocaleDateString('sv-SE')).find(d => dayMonth(d) && d < day);
        if (previous && Date.parse(day) - Date.parse(previous) <= 1096 * 86400000)
            periods.push({ first: shiftScopeMonth(previous.slice(0, 7), -1), last: shiftScopeMonth(day.slice(0, 7), 1) });
    }
    return { ...scope, periods };
}
/** Payment identity is already present in authenticated coverage. A candidate
 * in the same payment month can have a later day; include ties. If no valid
 * observation is loaded, conservatively include every candidate for that card. */
export function latestEvidenceYears(index, loaded, raw, verified, timingCards = [], configuredTimingCards = []) {
    const years = new Set();
    for (const hint of index.coverage ?? []) {
        if (loaded.has(hint.year))
            continue;
        for (const key of hint.keys) {
            if (!key.startsWith('pay:'))
                continue;
            let identity;
            try {
                identity = JSON.parse(key.slice(4));
            }
            catch {
                years.add(hint.year);
                break;
            }
            if (!Array.isArray(identity) || typeof identity[0] !== 'string' || !monthValid(identity[1])) {
                years.add(hint.year);
                break;
            }
            const [card, month] = identity;
            if (configuredTimingCards.includes(card))
                continue;
            // Current/previous-year activity is already loaded. Old evidence is only
            // useful for an active card or an explicitly mapped debit account.
            if (!raw.has(card) && !timingCards.includes(card))
                continue;
            if (!raw.get(card) || !verified.get(card) || month >= raw.get(card) || month >= verified.get(card)) {
                years.add(hint.year);
                break;
            }
        }
    }
    return [...years];
}
const monthValid = (v) => typeof v === 'string' && /^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(v);
const dayMonth = (day) => {
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !monthValid(day.slice(0, 7)))
        return null;
    const date = new Date(day + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? day.slice(0, 7) : null;
};
function rangeAdd(range, month) {
    return range ? { first: month < range.first ? month : range.first, last: month > range.last ? month : range.last } : { first: month, last: month };
}
function rangeValid(v) {
    if (v === null)
        return true;
    if (!v || typeof v !== 'object')
        return false;
    const r = v;
    return monthValid(r.first) && monthValid(r.last) && r.first <= r.last;
}
const safeText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const COVERAGE_BUDGET = 500_000; // UTF-8 cleartext; leaves space in the existing 1 MB envelope.
/** A malformed or oversized optional hint is treated as unknown, not as an empty year. */
function validatedCoverage(raw, years) {
    if (!Array.isArray(raw) || raw.length > 301)
        return [];
    const seen = new Set(), out = [];
    for (const value of raw) {
        if (!value || typeof value !== 'object')
            continue;
        const v = value;
        if (!years.has(v.year) || seen.has(v.year))
            return [];
        seen.add(v.year);
        if (!safeText(v.id, 1024) || !safeText(v.etag, 1024) || !rangeValid(v.billing) || !rangeValid(v.payment) || !rangeValid(v.usage) || typeof v.uncertain !== 'boolean' || !Array.isArray(v.keys) || v.keys.length > 30000 || v.keys.some(k => !safeText(k, 1400)))
            continue;
        const keys = [...new Set(v.keys)].sort();
        out.push({ year: v.year, id: v.id, etag: v.etag, billing: v.billing && { first: v.billing.first, last: v.billing.last }, payment: v.payment && { first: v.payment.first, last: v.payment.last }, usage: v.usage && { first: v.usage.first, last: v.usage.last }, uncertain: v.uncertain, keys });
    }
    // Hints are optional. Never let their size make the actual vault unreadable.
    let bytes = 0;
    const result = [];
    for (const v of out.sort((a, b) => b.year.localeCompare(a.year))) {
        const size = new TextEncoder().encode(JSON.stringify(v)).length + 1;
        if (bytes + size > COVERAGE_BUDGET)
            continue;
        bytes += size;
        result.push(v);
    }
    return result.sort((a, b) => a.year.localeCompare(b.year));
}
function paymentIdentity(s) {
    const period = statementPeriod(s) ?? s.billingMonth;
    return s.cardId && period ? JSON.stringify([s.cardId, period]) : null;
}
/** Construct hints only from a decrypted document and its matching verified reference. */
export function describeYear(ref, document) {
    const keys = new Set();
    let billing = null, payment = null, usage = null, uncertain = false;
    for (const record of document.records) {
        const s = record.statement;
        keys.add('id:' + record.id);
        const billKey = statementMonthKey(s), payKey = paymentIdentity(s);
        if (billKey)
            keys.add('bill:' + billKey);
        // Include all payment identities: a manual no-use entry can collide with an issuer bill.
        if (payKey)
            keys.add('pay:' + payKey);
        if (monthValid(s.billingMonth))
            billing = rangeAdd(billing, s.billingMonth);
        else
            uncertain = true;
        const paid = statementPeriod(s);
        if (monthValid(paid))
            payment = rangeAdd(payment, paid);
        else
            uncertain = true;
        if (s.paymentDate && dayMonth(s.paymentDate) !== paid)
            uncertain = true;
        if (statementBucket(s.billingMonth) !== ref.year || s.confirmation !== 'confirmed')
            uncertain = true;
        for (const row of s.rows) {
            const used = dayMonth(row.usedOn);
            if (used)
                usage = rangeAdd(usage, used);
            else
                uncertain = true;
        }
    }
    return { ...ref, billing, payment, usage, uncertain, keys: [...keys].sort() };
}
/** Return a new index with only hints tied to the currently observed file revisions. */
export function indexWithCoverage(index, files, loaded) {
    const prior = new Map((index.coverage ?? []).map(c => [c.year, c]));
    const coverage = [];
    for (const file of files) {
        const shard = loaded.get(file.year), known = prior.get(file.year);
        if (shard && shard.ref.id === file.id && shard.ref.etag === file.etag) {
            if (known && known.id === file.id && known.etag === file.etag)
                coverage.push(known);
            else
                coverage.push(describeYear({ year: file.year, id: file.id, etag: file.etag }, shard.document));
        }
        else if (known && known.id === file.id && known.etag === file.etag)
            coverage.push(known);
    }
    return validateIndex({ format: index.format, years: index.years, coverage });
}
/** Conservative selection. Unknown/stale hints, undated shards and all cross-year
 * conflict peers are loaded even when outside the requested dates. A period is
 * the union of billing, debit and actual usage dates, not a storage-year guess. */
export function unverifiedYearBuckets(index, files) {
    const hints = new Map((index.coverage ?? []).map(c => [c.year, c]));
    return files.filter(f => { const c = hints.get(f.year); return !c || c.id !== f.id || c.etag !== f.etag; }).map(f => f.year);
}
export function selectYearBuckets(index, files, selection) {
    const requested = new Set(selection.years ?? []), keys = new Set(selection.keys ?? []), periods = selection.periods ?? [];
    for (const year of requested)
        checkBucket(year);
    for (const period of periods)
        if (!period || !rangeValid(period))
            throw new Error('取得期間が不正です。');
    const hints = new Map((index.coverage ?? []).map(c => [c.year, c]));
    const selected = new Set();
    const overlap = (a, b) => !!a && a.first <= b.last && b.first <= a.last;
    const current = new Map();
    let unknown = false;
    for (const file of files) {
        const c = hints.get(file.year);
        if (!c || c.id !== file.id || c.etag !== file.etag) {
            selected.add(file.year);
            unknown = true;
            continue;
        }
        current.set(file.year, c);
        if (file.year === 'undated' || requested.has(file.year) || c.keys.some(key => keys.has(key)) || c.uncertain || periods.some(p => overlap(c.billing, p) || overlap(c.payment, p) || overlap(c.usage, p)))
            selected.add(file.year);
    }
    // Until unknown documents are read we cannot know their cross-year identities.
    // A first pass must build all missing hints, then reselect using their verified keys.
    if (unknown)
        return files.map(f => f.year);
    // Expand the dependency closure without rescanning keys on every newly selected year.
    const peers = new Map();
    for (const [year, c] of current)
        for (const key of c.keys) {
            const list = peers.get(key) ?? [];
            list.push(year);
            peers.set(key, list);
        }
    const queue = [...selected], visitedKeys = new Set();
    for (let i = 0; i < queue.length; i++)
        for (const key of current.get(queue[i])?.keys ?? []) {
            if (visitedKeys.has(key))
                continue;
            visitedKeys.add(key);
            for (const year of peers.get(key) ?? [])
                if (!selected.has(year)) {
                    selected.add(year);
                    queue.push(year);
                }
        }
    return files.map(f => f.year).filter(y => selected.has(y));
}
export function emptyIndex() { return { format: 'finance-cloud-index-v1', years: [] }; }
export function validateIndex(raw) {
    if (!raw || typeof raw !== 'object')
        throw new Error('クラウド索引が不正です。');
    const obj = raw;
    if (obj.format !== 'finance-cloud-index-v1' || !Array.isArray(obj.years) || obj.years.length > 301)
        throw new Error('クラウド索引の形式が不正です。');
    const years = new Set();
    for (const year of obj.years) {
        if (typeof year !== 'string')
            throw new Error('年度情報が不正です。');
        checkBucket(year);
        if (years.has(year))
            throw new Error('年度が重複しています。');
        years.add(year);
    }
    const coverage = validatedCoverage(obj.coverage, years);
    return { format: obj.format, years: obj.years, ...(coverage.length ? { coverage } : {}) };
}
