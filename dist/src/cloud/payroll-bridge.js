import { measureFinancePhase } from './performance-diagnostics.js';
import { combinePayrollIncome, validatePayrollIncome } from './payroll-income.js';
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });
const indexAAD = encoder.encode('Payroll OneDrive index v1');
const annualAAD = encoder.encode('Payroll OneDrive annual records v1');
const maxYears = 300;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const year = /^(19|20|21)\d{2}$/;
function obj(raw) { return raw !== null && typeof raw === 'object' && !Array.isArray(raw); }
function b64(value, limit = 30_000_000) {
    if (typeof value !== 'string' || value.length > Math.ceil(limit * 4 / 3) + 8 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}(?![\s\S])/.test(value))
        throw Error('Payroll暗号データの形式が不正です。');
    const plain = atob(value);
    if (plain.length > limit)
        throw Error('Payroll暗号データが容量上限を超えています。');
    return Uint8Array.from(plain, c => c.charCodeAt(0));
}
function envelope(text, kind) {
    let raw;
    try {
        raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    }
    catch {
        throw Error('Payrollの暗号ファイルがJSONではありません。');
    }
    if (!obj(raw) || raw.format !== 'payroll-cloud-envelope-v1' || raw.kind !== kind || typeof raw.data !== 'string' ||
        b64(raw.iv, 32).length !== 12 || (raw.salt !== undefined && (raw.iterations !== 310000 || b64(raw.salt, 32).length !== 16)))
        throw Error('Payrollの暗号ファイルの形式が一致しません。');
    return raw;
}
async function keyFrom(passphrase, salt) {
    if ([...passphrase].length < 12)
        throw Error('Payrollのパスフレーズは12文字以上が必要です。');
    const raw = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64(salt, 32), iterations: 310000, hash: 'SHA-256' }, raw, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
}
async function decoded(e, key, aad) {
    let bytes;
    try {
        bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(e.iv, 32), additionalData: new Uint8Array(aad) }, key, b64(e.data));
    }
    catch {
        throw Error('Payrollのパスフレーズが一致しないか、暗号ファイルが破損しています。');
    }
    try {
        return JSON.parse(decoder.decode(bytes));
    }
    catch {
        throw Error('Payrollの復号内容がJSONとして読み取れません。');
    }
}
function indexCheck(raw) {
    if (!obj(raw) || !['payroll-index-v1', 'payroll-index-v2'].includes(String(raw.format)) || !Array.isArray(raw.years) ||
        (raw.format === 'payroll-index-v1' && (!Array.isArray(raw.incomeYears) || raw.incomeYears.length > maxYears || raw.incomeYears.some(y => typeof y !== 'string' || !year.test(y)))) ||
        (raw.format === 'payroll-index-v2' && raw.incomeYears !== undefined && (!Array.isArray(raw.incomeYears) || raw.incomeYears.length !== 0)) ||
        raw.years.length > maxYears || raw.years.some(y => typeof y !== 'string' || !year.test(y)) || new Set(raw.years).size !== raw.years.length ||
        (raw.generation !== undefined && (typeof raw.generation !== 'string' || !uuid.test(raw.generation))) || raw.rotation !== undefined)
        throw Error('Payrollの索引が不正またはパスフレーズ変更中です。');
    return { format: raw.format, years: [...raw.years], ...(raw.generation ? { generation: raw.generation } : {}) };
}
export function adaptPayrollSource(doc) {
    if (!obj(doc) || doc.format !== 'payroll-income-v1' || typeof doc.year !== 'string' || !year.test(doc.year) ||
        !Array.isArray(doc.records) || doc.records.length > 5000)
        throw Error('Payrollの収入ファイル形式が不正です。');
    const seen = new Set();
    const entries = doc.records.map((item) => {
        if (!obj(item) || !Number.isSafeInteger(item.id) || item.id <= 0 || seen.has(item.id) ||
            typeof item.paymentDate !== 'string' || typeof item.targetMonth !== 'string' ||
            !(['main', 'side'].includes(String(item.job))) || !(['salary', 'bonus'].includes(String(item.kind))) ||
            (item.employerId !== undefined && (typeof item.employerId !== 'string' || !/^emp_[0-9a-f]{32}$/.test(item.employerId))) ||
            !Number.isSafeInteger(item.netPaymentYen) || item.netPaymentYen < 0 ||
            (item.grossPaymentYen !== undefined && (!Number.isSafeInteger(item.grossPaymentYen) || item.grossPaymentYen < 0)) ||
            (item.taxablePaymentYen !== undefined && (!Number.isSafeInteger(item.taxablePaymentYen) || item.taxablePaymentYen < 0)) ||
            !Number.isSafeInteger(item.revision) || item.revision < 1)
            throw Error('Payrollの給与レコードに不正なデータがあります。');
        const id = item.id;
        seen.add(id);
        return { id: `pay-${id}`, employerId: (item.employerId ?? item.job),
            ...(item.employerId ? { job: item.job } : {}), payPeriod: item.targetMonth, paidOn: item.paymentDate,
            grossPay: item.grossPaymentYen === undefined ? null : item.grossPaymentYen,
            netPay: item.netPaymentYen, taxablePay: item.taxablePaymentYen === undefined ? null : item.taxablePaymentYen,
            currency: 'JPY', kind: item.kind, revision: item.revision };
    });
    return validatePayrollIncome({ format: 'payroll-income-v1', year: Number(doc.year), updatedAt: new Date(0).toISOString(), entries, deletedIds: [] });
}
export function projectPayrollAnnual(raw, expectedYear) {
    if (!obj(raw) || raw.format !== 'payroll-annual-v1' || !year.test(expectedYear) || !Array.isArray(raw.records) || raw.records.length > 10000 ||
        !Array.isArray(raw.deleted) || raw.deleted.length > 20000 || raw.deleted.some(id => !Number.isSafeInteger(id) || id <= 0))
        throw Error('Payrollの年度明細形式が不正です。');
    const seen = new Set();
    const projected = [];
    for (const row of raw.records) {
        if (!obj(row) || !Number.isSafeInteger(row.id) || row.id <= 0 || seen.has(row.id) || !obj(row.form) ||
            Object.values(row.form).some(v => typeof v !== 'string') ||
            typeof row.originalId !== 'string' || !uuid.test(row.originalId) || typeof row.originalMonth !== 'string' || !/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(row.originalMonth) ||
            !Number.isSafeInteger(row.pdfSize) || row.pdfSize < 1 || typeof row.fileName !== 'string' ||
            (row.revision !== undefined && (!Number.isSafeInteger(row.revision) || row.revision < 0)) ||
            (row.employerId !== undefined && (typeof row.employerId !== 'string' || !/^emp_[0-9a-f]{32}$/.test(row.employerId))))
            throw Error('Payrollの年度明細形式・ID・revisionが不正です。');
        const id = row.id, form = row.form;
        const date = new Date(`${form.paymentDate}T00:00:00.000Z`);
        if (typeof form.targetMonth !== 'string' || !/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(form.targetMonth) ||
            String(Number(form.targetMonth.slice(0, 4)) - (Number(form.targetMonth.slice(5)) < 4 ? 1 : 0)) !== expectedYear ||
            typeof form.paymentDate !== 'string' || !/^(19|20|21)\d{2}-\d{2}-\d{2}$/.test(form.paymentDate) ||
            !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== form.paymentDate ||
            !['main', 'side'].includes(form.job ?? '') || !['salary', 'bonus'].includes(form.kind ?? ''))
            throw Error('Payrollの年度・支給日が不正です。');
        // The authoritative records() ignores tombstones in other shards (and uses
        // the records array itself as the active set). Never globally apply deleted.
        for (const field of ['net', 'gross', 'taxable']) {
            const v = form[field];
            if (v !== undefined && v.trim() && (!Number.isSafeInteger(Number(v)) || Number(v) < 0))
                throw Error('Payrollの給与金額が不正です。');
        }
        projected.push({ id, rank: row.revision ?? 0, revision: row.revision,
            employerId: row.employerId, paymentDate: form.paymentDate, targetMonth: form.targetMonth,
            job: form.job, kind: form.kind, net: form.net, gross: form.gross, taxable: form.taxable });
        seen.add(id);
    }
    return projected;
}
function publicIncome(row) {
    // Match Phase 8A toPublicIncomeRecord: Number('') is zero for a present field;
    // an absent net/gross remains invalid, and a blank taxable is omitted.
    const net = Number(row.net), gross = Number(row.gross), taxableText = (row.taxable ?? '').trim();
    const taxable = taxableText === '' ? undefined : Number(taxableText), revision = row.revision ?? 1;
    if (!Number.isSafeInteger(net) || net < 0 || !Number.isSafeInteger(gross) || gross < 0 ||
        (taxable !== undefined && (!Number.isSafeInteger(taxable) || taxable < 0)) || !Number.isSafeInteger(revision) || revision < 1)
        throw Error('Payrollの給与金額が未設定または不正です。');
    return { id: row.id, paymentDate: row.paymentDate, targetMonth: row.targetMonth, job: row.job, kind: row.kind,
        ...(row.employerId ? { employerId: row.employerId } : {}), netPaymentYen: net, grossPaymentYen: gross,
        ...(taxable === undefined ? {} : { taxablePaymentYen: taxable }), revision };
}
export function combineAnnualProjections(groups) {
    const latest = new Map();
    for (const group of groups)
        for (const value of group) {
            const old = latest.get(value.id);
            if (!old || value.rank > old[0].rank)
                latest.set(value.id, [value]);
            else if (value.rank === old[0].rank)
                old.push(value);
        }
    const byYear = new Map();
    for (const candidates of latest.values()) {
        const row = publicIncome(candidates[0]);
        if (candidates.slice(1).some(candidate => JSON.stringify(publicIncome(candidate)) !== JSON.stringify(row)))
            throw Error('Payrollの年度間で同一revisionの収入が競合しています。');
        const y = row.paymentDate.slice(0, 4), rows = byYear.get(y) ?? [];
        rows.push(row);
        byYear.set(y, rows);
    }
    return combinePayrollIncome([...byYear].map(([year, records]) => adaptPayrollSource({ format: 'payroll-income-v1', year, records })));
}
/** An observed Payroll writer is a temporary condition, not a failed authentication. */
export class PayrollWriteBusyError extends Error {
    constructor() { super('Payrollの保存処理中です。完了後に再取得してください。'); this.name = 'PayrollWriteBusyError'; }
}
/** A read raced a writer; the previous verified projection remains valid for this session. */
export class PayrollReadChangedError extends Error {
}
/** Key is non-extractable and lives in memory until Finance is locked/closed. */
export class PayrollReadSession {
    client;
    key;
    salt;
    generation;
    indexId;
    // Only validated income projections are retained, never the full annual detail.
    // Publish this cache only after the entire read has passed the closing checks.
    verifiedYears = new Map();
    refreshing = null;
    constructor(client, key, salt, generation, indexId) {
        this.client = client;
        this.key = key;
        this.salt = salt;
        this.generation = generation;
        this.indexId = indexId;
    }
    static async open(client, passphrase) {
        const file = await client.readPayrollPublishedFile([], 'index.enc', 1_000_000);
        if (!file)
            throw Error('Payrollの暗号保管庫がOneDriveにありません。Payrollの保管庫を確認してください。');
        const head = envelope(file.text, 'index');
        if (!head.salt || head.iterations !== 310000)
            throw Error('Payrollの暗号索引のソルトが不正です。');
        const key = await keyFrom(passphrase, head.salt);
        const ix = indexCheck(await decoded(head, key, indexAAD));
        return { session: new PayrollReadSession(client, key, head.salt, ix.generation, file.id), file, ix };
    }
    static async connect(client, passphrase) {
        return (await this.open(client, passphrase)).session;
    }
    cacheIdentity() { return { indexId: this.indexId, salt: this.salt, generation: this.generation ?? null }; }
    verifiedIncomeYears(entries) {
        // Annual files are fiscal-year buckets of targetMonth; the display cache
        // groups the authenticated projection by the calendar year of payment.
        // A payment across New Year must not invalidate the whole cached projection.
        const years = new Set(this.verifiedYears.keys());
        for (const entry of entries)
            years.add(entry.paidOn.slice(0, 4));
        return [...years].sort();
    }
    static async connectAndRefresh(client, passphrase, guard, onIdentity) {
        const { session, file, ix } = await this.open(client, passphrase);
        guard();
        await onIdentity?.(session.cacheIdentity());
        guard();
        const items = await session.readIncome(file, ix);
        guard();
        return { session, items };
    }
    refresh() {
        if (this.refreshing)
            return this.refreshing;
        const job = this.refreshCurrent();
        this.refreshing = job;
        const clear = () => { if (this.refreshing === job)
            this.refreshing = null; };
        void job.then(clear, clear);
        return job;
    }
    async refreshCurrent() {
        const file = await this.client.readPayrollPublishedFile([], 'index.enc', 1_000_000);
        if (!file || file.id !== this.indexId)
            throw Error('Payrollの索引が見つかりません。保管庫を確認してください。');
        const head = envelope(file.text, 'index');
        if (head.salt !== this.salt)
            throw Error('Payroll側でパスフレーズが変更されました。再接続してください。');
        const ix = indexCheck(await decoded(head, this.key, indexAAD));
        if (ix.generation !== this.generation)
            throw Error('Payrollの保存世代が変更されました。再接続してください。');
        return this.readIncome(file, ix);
    }
    async readIncome(file, ix) {
        if (await this.client.readPayrollWriteLockMetadata())
            throw new PayrollWriteBusyError();
        const paths = ix.generation ? ['versions', ix.generation, 'statements'] : ['statements'];
        const next = new Map();
        const unchanged = (before, after) => !!before.id && !!before.etag && !!after && before.id === after.id && before.etag === after.etag;
        const years = [...ix.years].sort();
        // Bound memory and parallel requests; retain only projected income, not annual detail.
        for (let start = 0; start < years.length; start += 4) {
            const group = await Promise.all(years.slice(start, start + 4).map(async (y) => {
                const name = `${y}.enc`, cached = this.verifiedYears.get(y);
                if (cached) {
                    const remote = await this.client.readPayrollPublishedMetadata(paths, name);
                    if (!remote)
                        throw Error(`Payrollの${y}年度の明細ファイルが見つかりません。`);
                    if (unchanged(cached.version, remote))
                        return { y, value: cached };
                }
                const encrypted = await this.client.readPayrollPublishedFile(paths, name, 30_000_000);
                if (!encrypted)
                    throw Error(`Payrollの${y}年度の明細ファイルが見つかりません。`);
                const env = envelope(encrypted.text, 'year');
                if (env.salt !== this.salt || env.iterations !== 310000)
                    throw Error('Payrollの年度明細の鍵情報が一致しません。');
                const projected = await measureFinancePhase('payroll.year-decode', async () => projectPayrollAnnual(await decoded(env, this.key, annualAAD), y));
                return { y, value: { projected, version: { name, id: encrypted.id, etag: encrypted.etag } } };
            }));
            for (const { y, value } of group)
                next.set(y, value);
        }
        const versions = [...next.values()].map(x => x.version);
        for (let start = 0; start < versions.length; start += 4) {
            const checks = await Promise.all(versions.slice(start, start + 4).map(async (before) => unchanged(before, await this.client.readPayrollPublishedMetadata(paths, before.name))));
            if (checks.some(valid => !valid))
                throw new PayrollReadChangedError('Payrollの年度明細が取得中に更新されました。再取得してください。');
        }
        const closingIndex = await this.client.readPayrollPublishedMetadata([], 'index.enc');
        if (!closingIndex || closingIndex.id !== file.id)
            throw Error('Payrollの索引が取得中に更新されました。再取得してください。');
        if (!unchanged(file, closingIndex))
            throw new PayrollReadChangedError('Payrollの索引が取得中に更新されました。再取得してください。');
        if (await this.client.readPayrollWriteLockMetadata())
            throw new PayrollWriteBusyError();
        const income = combineAnnualProjections([...next.values()].map(x => x.projected));
        this.verifiedYears = next;
        return income;
    }
}
