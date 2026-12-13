/** Read-only snapshot format. Never a source of edit baselines or Payroll credentials. */
import { validateAssets } from './assets.js';
import { validateRules } from './merchant-rules.js';
import { validateCloudDocument } from './merge.js';
import { checkBucket, validateIndex, selectYearBuckets, latestEvidenceYears, statementBucket } from './layout.js';
import { statementPeriod } from '../models/types.js';
import { confirmedRecords } from '../importers/batch-policy.js';
import { combinePayrollIncome } from './payroll-income.js';
import { combineAnnualProjections, validatePayrollAnnualCache } from './payroll-bridge.js';
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });
// A cache exceeding the budget is optional; the ordinary online path remains available.
const maxBytes = 64 * 1024 * 1024;
const ref = (v) => {
    if (!v || typeof v.id !== 'string' || !v.id || typeof v.etag !== 'string' || !v.etag || v.id.length > 4096 || v.etag.length > 4096)
        throw Error('表示キャッシュの参照情報が不正です。');
    return { id: v.id, etag: v.etag };
};
const sameRef = (a, b) => a.id === b.id && a.etag === b.etag;
const aad = (scope, record) => encoder.encode(JSON.stringify(['Finance browser display cache v1', scope, record.salt, record.dataSetId]));
function displayDocument(doc) {
    // Copy only the display contract. Arbitrary extensions, merge history and
    // original file contents are not needed in a local read-only snapshot.
    const validated = validateCloudDocument(doc);
    return validateCloudDocument({ format: validated.format, deleted: [], conflicts: [], records: validated.records.map(r => {
            const s = r.statement;
            return { id: r.id, ...(r.originalId ? { originalId: r.originalId, ...(r.originalMonth !== undefined ? { originalMonth: r.originalMonth } : {}), ...(r.originalSha256 !== undefined ? { originalSha256: r.originalSha256 } : {}) } : {}), statement: {
                    provider: s.provider, cardId: s.cardId, sourceKind: s.sourceKind, sourceName: s.sourceName, billingMonth: s.billingMonth, paymentDate: s.paymentDate,
                    statedTotal: s.statedTotal, confirmation: s.confirmation, ...(s.confirmationBasis ? { confirmationBasis: s.confirmationBasis } : {}), ...(s.issuedOn ? { issuedOn: s.issuedOn } : {}), ...(s.issuerConfirmationDate ? { issuerConfirmationDate: s.issuerConfirmationDate } : {}), ...(s.debitAdjustment ? { debitAdjustment: structuredClone(s.debitAdjustment) } : {}), ...(s.zeroUsage ? { zeroUsage: s.zeroUsage } : {}), warnings: [...s.warnings], rows: s.rows.map(row => ({
                        id: row.id, usedOn: row.usedOn, merchant: row.merchant, amount: row.amount, ...(row.merchantOverride !== undefined ? { merchantOverride: row.merchantOverride } : {}),
                        ...(row.description !== undefined ? { description: row.description } : {}), ...(row.sourceLine !== undefined ? { sourceLine: row.sourceLine } : {})
                    }))
                } };
        }) });
}
function displayAssets(doc) {
    // Drop both the credential and generic merge-history values (which may
    // contain former credentials). Do not copy the encrypted assets original.
    const { payrollAutoPassphrase: _credential, ...assets } = validateAssets({ ...doc, payrollAutoPassphrase: null, conflicts: [] });
    return assets;
}
export function makeDisplayCache(input) {
    const { assets, ...rest } = input;
    return validateDisplayCache({ ...rest, format: 'finance-display-cache-v1', assets: displayAssets(assets), payrollConfigured: !!assets.payrollAutoPassphrase });
}
export function validateDisplayCache(raw) {
    const s = raw;
    if (!s || s.format !== 'finance-display-cache-v1' || !Number.isSafeInteger(s.confirmedAt) || s.confirmedAt <= 0 || typeof s.payrollConfigured !== 'boolean' || !Array.isArray(s.files) || s.files.length > 301 || !Array.isArray(s.years) || s.years.length > 301 || !s.assets || 'payrollAutoPassphrase' in s.assets)
        throw Error('表示キャッシュの形式が不正です。');
    const index = validateIndex(s.index), files = s.files.map(f => ({ year: checkBucket(f.year), ...ref(f) }));
    const catalog = new Map(files.map(f => [f.year, f]));
    if (catalog.size !== files.length || files.length !== index.years.length || index.years.some(y => !catalog.has(y)) || index.coverage?.some(h => !catalog.has(h.year) || !sameRef(catalog.get(h.year), h)))
        throw Error('表示キャッシュの年度一覧が不正です。');
    const loaded = new Set();
    const years = s.years.map(y => { if (!catalog.has(y.year) || loaded.has(y.year))
        throw Error('表示キャッシュの取得範囲が不正です。'); loaded.add(y.year); return { year: y.year, document: displayDocument(y.document) }; });
    return { format: s.format, confirmedAt: s.confirmedAt, index, indexRef: ref(s.indexRef), files, years,
        assets: displayAssets({ ...s.assets, payrollAutoPassphrase: null }), assetsRef: s.assetsRef === null ? null : ref(s.assetsRef),
        rules: validateRules({ ...s.rules, conflicts: [] }), rulesRef: s.rulesRef === null ? null : ref(s.rulesRef), payrollConfigured: s.payrollConfigured };
}
/** Same authenticated revisions and loaded coverage imply the same display input.
 * Excludes verification timestamps; never use as an editable baseline. */
export function displayRevision(input) {
    const refKey = (r) => r ? [r.id, r.etag] : null;
    return JSON.stringify([refKey(input.indexRef), refKey(input.assetsRef), refKey(input.rulesRef),
        input.files.map(f => [f.year, f.id, f.etag]).sort((a, b) => a[0].localeCompare(b[0])), input.years.map(y => y.year).sort()]);
}
/** Previously downloaded years are reusable only against the newly verified catalog. */
export function mergeDisplayCache(next, previous) {
    if (previous.confirmedAt > next.confirmedAt)
        return previous;
    const known = new Map(previous.files.map(f => [f.year, f])), fresh = new Map(next.files.map(f => [f.year, f]));
    const loaded = new Set(next.years.map(y => y.year));
    const retained = previous.years.filter(y => !loaded.has(y.year) && known.has(y.year) && fresh.has(y.year) && sameRef(known.get(y.year), fresh.get(y.year)));
    return { ...next, years: [...next.years, ...retained] };
}
export async function sealDisplayCache(snapshot, scope, record) {
    const bytes = encoder.encode(JSON.stringify(validateDisplayCache(snapshot)));
    if (bytes.byteLength > maxBytes)
        throw Error('表示キャッシュのサイズ上限を超えています。');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(scope, record) }, record.key, bytes);
    return { iv, data };
}
export async function openDisplayCache(cipher, scope, record) {
    if (!(cipher?.iv instanceof Uint8Array) || cipher.iv.byteLength !== 12 || !(cipher.data instanceof ArrayBuffer) || cipher.data.byteLength > maxBytes + 16)
        throw Error('表示キャッシュの暗号形式が不正です。');
    const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.iv, additionalData: aad(scope, record) }, record.key, cipher.data);
    return validateDisplayCache(JSON.parse(decoder.decode(clear)));
}
/** Use identical storage-position and duplicate-ID markings for live and cached reads. */
export function displayRecordViews(documents) {
    const counts = new Map();
    for (const doc of documents.values())
        for (const record of doc.records)
            counts.set(record.id, (counts.get(record.id) ?? 0) + 1);
    return [...documents].flatMap(([year, doc]) => doc.records.map(record => (counts.get(record.id) ?? 0) > 1 || statementBucket(record.statement.billingMonth) !== year ? { ...record, storageYear: year } : record));
}
export function additionalDisplayEvidence(index, documents, selection) {
    const records = displayRecordViews(documents), raw = new Map(), verified = new Map();
    const collect = (items, target, requiresBill) => {
        for (const { statement: s } of items) {
            if (!s.cardId || !s.paymentDate || !statementPeriod(s) || requiresBill && !s.billingMonth)
                continue;
            const month = s.paymentDate.slice(0, 7);
            if (month > (target.get(s.cardId) ?? ''))
                target.set(s.cardId, month);
        }
    };
    collect(records, raw, false);
    collect(confirmedRecords(records), verified, true);
    return latestEvidenceYears(index, new Set(documents.keys()), raw, verified, selection.timingCards, selection.configuredTimingCards);
}
/** An empty loaded year is evidence; a missing required year is not. */
export function cachedDisplayRecords(snapshot, selection) {
    const available = new Map(snapshot.years.map(y => [y.year, y.document])), documents = new Map();
    const load = (years) => {
        for (const year of years) {
            const doc = available.get(year);
            if (!doc)
                return false;
            documents.set(year, doc);
        }
        return true;
    };
    if (!load(selectYearBuckets(snapshot.index, snapshot.files, selection)))
        return null;
    if (selection.latestCardEvidence) {
        const extra = additionalDisplayEvidence(snapshot.index, documents, selection);
        if (extra.length && !load(selectYearBuckets(snapshot.index, snapshot.files, { ...selection, years: [...(selection.years ?? []), ...extra] })))
            return null;
    }
    return displayRecordViews(new Map(snapshot.files.flatMap(({ year }) => documents.has(year) ? [[year, documents.get(year)]] : [])));
}
export function samePayrollIdentity(a, b) {
    return a.indexId === b.indexId && a.salt === b.salt && a.generation === b.generation;
}
export function payrollCacheMatches(snapshot, assetsRef) {
    return !!snapshot && !!assetsRef && sameRef(snapshot.assetsRef, assetsRef);
}
export function validatePayrollCache(raw) {
    const s = raw;
    if (!s || !Number.isSafeInteger(s.confirmedAt) || s.confirmedAt <= 0 || !s.identity || typeof s.identity.indexId !== 'string' || !s.identity.indexId || s.identity.indexId.length > 4096 ||
        typeof s.identity.salt !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(s.identity.salt) ||
        (s.identity.generation !== null && (typeof s.identity.generation !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s.identity.generation))) ||
        !Array.isArray(s.years) || s.years.length > 300 || s.years.some(y => typeof y !== 'string' || !/^(19|20|21)\d{2}$/.test(y)) || new Set(s.years).size !== s.years.length || !Array.isArray(s.entries) || s.entries.length > 100000)
        throw Error('給与キャッシュの形式が不正です。');
    const groups = new Map(s.years.map(y => [y, []]));
    for (const entry of s.entries) {
        const list = groups.get(entry?.paidOn?.slice(0, 4));
        if (!list)
            throw Error('給与キャッシュの取得範囲が不正です。');
        list.push(entry);
    }
    const entries = combinePayrollIncome([...groups].map(([y, entries]) => ({ format: 'payroll-income-v1', year: Number(y), updatedAt: new Date(0).toISOString(), entries, deletedIds: [] })));
    // Legacy or unusable shard metadata never prevents the authenticated display
    // projection from being used; the next online read rebuilds the shard cache.
    let shards;
    if (s.shards !== undefined)
        try {
            const candidate = validatePayrollAnnualCache(s.shards);
            const covered = new Set([...candidate.map(x => x.year), ...entries.map(x => x.paidOn.slice(0, 4))]);
            if (covered.size === s.years.length && s.years.every(y => covered.has(y)) && JSON.stringify(combineAnnualProjections(candidate.map(x => x.projected))) === JSON.stringify(entries))
                shards = candidate;
        }
        catch { /* Fall back to downloading the authoritative annual files. */ }
    return { confirmedAt: s.confirmedAt, assetsRef: ref(s.assetsRef), identity: { indexId: s.identity.indexId, salt: s.identity.salt, generation: s.identity.generation }, years: [...s.years], entries, ...(shards ? { shards } : {}) };
}
const payrollAAD = (scope, record) => encoder.encode(JSON.stringify(['Finance payroll projection cache v1', scope, record.salt, record.dataSetId]));
export async function sealPayrollCache(snapshot, scope, record) {
    const bytes = encoder.encode(JSON.stringify(validatePayrollCache(snapshot)));
    if (bytes.byteLength > 8 * 1024 * 1024)
        throw Error('給与キャッシュのサイズ上限を超えています。');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { iv, data: await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: payrollAAD(scope, record) }, record.key, bytes) };
}
export async function openPayrollCache(cipher, scope, record) {
    if (!(cipher?.iv instanceof Uint8Array) || cipher.iv.length !== 12 || !(cipher.data instanceof ArrayBuffer) || cipher.data.byteLength > 8 * 1024 * 1024 + 16)
        throw Error('給与キャッシュの暗号形式が不正です。');
    const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cipher.iv, additionalData: payrollAAD(scope, record) }, record.key, cipher.data);
    return validatePayrollCache(JSON.parse(decoder.decode(clear)));
}
