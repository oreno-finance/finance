/**
 * Opt-in device/browser key. Only a non-extractable Web Crypto AES-GCM CryptoKey
 * and minimum vault metadata live in the keys store. The separate display
 * store contains authenticated ciphertext only, never passwords or tokens.
 *
 * This is separate from the one-time legacy IndexedDB data import.
 */
import { countFinanceCacheState } from './performance-diagnostics.js';
import { validDataSetId, parseIndexEnvelope } from './cloud-crypto.js';
import { displayRevision, mergeDisplayCache, openDisplayCache, sealDisplayCache, openPayrollCache, sealPayrollCache } from './display-cache.js';
const DATABASE = 'finance-remembered-browser-key-v1';
const STORE = 'keys';
const DISPLAY = 'display';
const DB_VERSION = 2;
const VERSION = 1;
const LOCK_FLAG = 'finance-browser-vault-manually-locked-v1';
const RETENTION_INTENT = 'finance-browser-retention-intent-v1';
export const CROSS_TAB_LOCK_KEY = 'finance-vault-lock-event-v1';
/** Every event is unique so repeated locks also notify already-open tabs. */
export function notifyOtherFinanceTabs(storage) {
    storage.setItem(CROSS_TAB_LOCK_KEY, crypto.randomUUID());
}
const encoder = new TextEncoder();
const clientIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const saltPattern = /^[A-Za-z0-9+/]{22}==$/;
export class InvalidRememberedBrowserKeyError extends Error {
    constructor() { super('このブラウザの保存鍵が破損しています。パスフレーズで解除し、再登録してください。'); this.name = 'InvalidRememberedBrowserKeyError'; }
}
/** Opaque, account-specific store identifier. Never persist MSAL account IDs. */
async function keyId(context) {
    if (!clientIdPattern.test(context.clientId) || !context.homeAccountId || context.homeAccountId.length > 512)
        throw new Error('Microsoftアカウントの確認後に操作してください。');
    const bytes = encoder.encode(`Finance remembered browser v1\0${context.clientId.toLowerCase()}\0${context.homeAccountId}`);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
}
let databaseConnection = null;
function openDatabase() {
    if (typeof indexedDB === 'undefined')
        return Promise.reject(new Error('このブラウザでは鍵の永続保存を利用できません。'));
    const factory = indexedDB;
    if (databaseConnection?.factory === factory)
        return databaseConnection.promise;
    const connection = { factory, promise: null };
    const forget = () => { if (databaseConnection === connection)
        databaseConnection = null; };
    connection.promise = new Promise((resolve, reject) => {
        const request = factory.open(DATABASE, DB_VERSION);
        let blocked = false;
        request.onupgradeneeded = () => {
            if (!request.result.objectStoreNames.contains(STORE))
                request.result.createObjectStore(STORE, { keyPath: 'id' });
            if (!request.result.objectStoreNames.contains(DISPLAY))
                request.result.createObjectStore(DISPLAY, { keyPath: 'id' });
        };
        request.onsuccess = () => { const db = request.result; if (blocked)
            db.close();
        else {
            db.onversionchange = () => { forget(); db.close(); };
            db.onclose = forget;
            resolve(db);
        } };
        request.onerror = () => reject(request.error ?? new Error('ブラウザの鍵保存領域を開けません。'));
        request.onblocked = () => { blocked = true; reject(new Error('別のタブが鍵保存領域を使用中です。')); };
    }).catch(error => { forget(); throw error; });
    databaseConnection = connection;
    return connection.promise;
}
/** Resolve after transaction commit, not merely when the request succeeds. */
async function transaction(mode, run, guard = () => { }, onSuccess, includeDisplay = false) {
    const pending = openDatabase(), db = await pending;
    try {
        guard();
        return await new Promise((resolve, reject) => {
            let tx;
            try {
                tx = db.transaction(includeDisplay ? [STORE, DISPLAY] : STORE, mode);
            }
            catch (error) {
                reject(error);
                return;
            }
            let output;
            guard();
            const store = tx.objectStore(STORE), display = includeDisplay ? tx.objectStore(DISPLAY) : undefined, request = run(store, display);
            request.onsuccess = () => {
                output = request.result;
                try {
                    onSuccess?.(store, output, display);
                }
                catch (error) {
                    try {
                        tx.abort();
                    }
                    catch { /* Already inactive. */ }
                    reject(error);
                }
            };
            tx.oncomplete = () => { try {
                guard();
                resolve(output);
            }
            catch (error) {
                reject(error);
            } };
            tx.onerror = () => reject(tx.error ?? new Error('鍵保存処理に失敗しました。'));
            tx.onabort = () => reject(tx.error ?? new Error('鍵保存が中断されました。'));
        });
    }
    catch (error) {
        if (error instanceof DOMException && error.name === 'InvalidStateError' && databaseConnection?.promise === pending) {
            databaseConnection = null;
            db.close();
        }
        throw error;
    }
}
export function validRememberedCryptoKey(key) {
    return typeof CryptoKey !== 'undefined' && key instanceof CryptoKey &&
        key.type === 'secret' && !key.extractable && key.algorithm.name === 'AES-GCM' &&
        key.algorithm.length === 256 &&
        key.usages.includes('encrypt') && key.usages.includes('decrypt');
}
export async function readBrowserKey(context) {
    const id = await keyId(context);
    const entry = await transaction('readonly', store => store.get(id));
    if (!entry)
        return null;
    if (entry.version !== VERSION || entry.id !== id || !validRememberedCryptoKey(entry.key) ||
        !saltPattern.test(entry.salt) || (entry.dataSetId !== null && !validDataSetId(entry.dataSetId)))
        throw new InvalidRememberedBrowserKeyError();
    return { key: entry.key, salt: entry.salt, dataSetId: entry.dataSetId };
}
export async function isBrowserRemembered(context) {
    return (await readBrowserKey(context)) !== null;
}
export async function rememberBrowserKey(context, record, guard = () => { }) {
    const id = await keyId(context);
    if (!validRememberedCryptoKey(record.key) || !saltPattern.test(record.salt) ||
        (record.dataSetId !== null && !validDataSetId(record.dataSetId)))
        throw new Error('保存できない復号鍵です。');
    const operationId = crypto.randomUUID();
    const entry = { id, version: VERSION, key: record.key, salt: record.salt, dataSetId: record.dataSetId, operationId };
    let issued = false;
    try {
        await transaction('readwrite', (store, display) => { display.delete(id); display.delete(`raw:${id}`); display.delete(`payroll:${id}`); const request = store.put(entry); issued = true; return request; }, guard, undefined, true);
    }
    catch (error) {
        // The guard may fail after commit. Clean up only our own write in one
        // readwrite transaction: a newer remember operation must never be deleted.
        if (issued)
            try {
                await transaction('readwrite', store => store.get(id), () => { }, (store, current, display) => {
                    if (current?.operationId === operationId) {
                        store.delete(id);
                        display.delete(id);
                        display.delete(`raw:${id}`);
                        display.delete(`payroll:${id}`);
                    }
                }, true);
            }
            catch { /* Shared lock/intent still prevents auto-unlock if cleanup fails. */ }
        throw error;
    }
}
export async function forgetBrowserKey(context, guard = () => { }) {
    const id = await keyId(context);
    await transaction('readwrite', (store, display) => { display.delete(id); display.delete(`raw:${id}`); display.delete(`payroll:${id}`); return store.delete(id); }, guard, undefined, true);
}
function sameKeyEntry(a, b) {
    return !!a && !!b && a.id === b.id && a.version === VERSION && b.version === VERSION && a.operationId === b.operationId && a.salt === b.salt && a.dataSetId === b.dataSetId;
}
function validCacheKey(entry, id) {
    return !!entry && entry.id === id && entry.version === VERSION && validRememberedCryptoKey(entry.key) && saltPattern.test(entry.salt) && (entry.dataSetId === null || validDataSetId(entry.dataSetId));
}
/** Both stores are read within one transaction. Recheck the same key and
 * ciphertext revision before publishing after asynchronous cryptography. */
async function withCachePair(id, mode, guard, run, cacheId = id, includePayroll = false) {
    const pending = openDatabase(), db = await pending;
    try {
        guard();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction([STORE, DISPLAY], mode), store = tx.objectStore(DISPLAY);
            let result;
            tx.oncomplete = () => { try {
                guard();
                resolve(result);
            }
            catch (error) {
                reject(error);
            } };
            tx.onerror = () => reject(tx.error ?? Error('表示キャッシュの処理に失敗しました。'));
            tx.onabort = () => reject(tx.error ?? Error('表示キャッシュの処理が中断されました。'));
            const key = tx.objectStore(STORE).get(id), display = store.get(cacheId);
            const payroll = includePayroll ? store.get(`payroll:${id}`) : undefined;
            let ready = 0;
            const received = () => { if (++ready !== (payroll ? 3 : 2))
                return; try {
                guard();
                result = run({ key: key.result, display: display.result, payroll: payroll?.result }, store);
            }
            catch (error) {
                try {
                    tx.abort();
                }
                catch { /* Already inactive. */ }
                reject(error);
            } };
            key.onsuccess = received;
            display.onsuccess = received;
            if (payroll)
                payroll.onsuccess = received;
        });
    }
    catch (error) {
        if (error instanceof DOMException && error.name === 'InvalidStateError' && databaseConnection?.promise === pending) {
            databaseConnection = null;
            db.close();
        }
        throw error;
    }
}
/** Optional cache writes never grant a new key or change the remote vault.
 * The caller supplies the existing account/lock/vault guard. */
export async function writeRememberedDisplayCache(context, record, createSnapshot, guard, payrollRebind, verifiedRevision) {
    const id = await keyId(context);
    guard();
    const previous = await withCachePair(id, 'readonly', guard, pair => pair, id, !!payrollRebind);
    if (!validCacheKey(previous.key, id) || previous.key.salt !== record.salt || previous.key.dataSetId !== record.dataSetId)
        return false;
    let old;
    if (previous.display?.keyOperationId === (previous.key.operationId ?? null)) {
        try {
            old = await openDisplayCache(previous.display, id, previous.key);
        }
        catch { /* Corrupt cache is replaceable; the remembered key is not. */ }
    }
    // Compare authenticated refs and exact loaded coverage, not plaintext storage
    // metadata. An invalidated entry must be replaced even if the refs match.
    if (old && verifiedRevision && !payrollRebind && previous.display?.invalidatedAt === undefined && displayRevision(old) === verifiedRevision) {
        return withCachePair(id, 'readonly', guard, pair => sameKeyEntry(pair.key, previous.key) && pair.display?.revision === previous.display?.revision && pair.display?.invalidatedAt === undefined);
    }
    let snapshot = createSnapshot();
    if (previous.display?.invalidatedAt !== undefined && snapshot.confirmedAt <= previous.display.invalidatedAt)
        return false;
    if (old)
        snapshot = mergeDisplayCache(snapshot, old);
    guard();
    // A confirmed unchanged Payroll credential may advance the assets binding,
    // but never its actual verification time or income contents. Both envelopes
    // commit together, conditional on the same remembered key and revisions.
    let incomeCipher;
    if (payrollRebind && snapshot.payrollConfigured && snapshot.assetsRef?.id === payrollRebind.to.id && snapshot.assetsRef.etag === payrollRebind.to.etag && previous.payroll && previous.payroll.invalidatedAt === undefined && previous.payroll.keyOperationId === (previous.key.operationId ?? null))
        try {
            const income = await openPayrollCache(previous.payroll, id, previous.key);
            if (income.assetsRef.id === payrollRebind.from.id && income.assetsRef.etag === payrollRebind.from.etag)
                incomeCipher = await sealPayrollCache({ ...income, assetsRef: payrollRebind.to }, id, record);
        }
        catch { /* An optional income cache is independently replaceable. */ }
    const cipher = await sealDisplayCache(snapshot, id, record);
    guard();
    return withCachePair(id, 'readwrite', guard, (pair, store) => {
        if (!sameKeyEntry(pair.key, previous.key) || pair.display?.revision !== previous.display?.revision)
            return false;
        store.put({ id, revision: crypto.randomUUID(), keyOperationId: previous.key.operationId ?? null, ...cipher });
        if (incomeCipher && pair.payroll?.revision === previous.payroll?.revision)
            store.put({ id: `payroll:${id}`, revision: crypto.randomUUID(), keyOperationId: previous.key.operationId ?? null, ...incomeCipher });
        return true;
    }, id, !!payrollRebind);
}
/** A missing, corrupt or inaccessible display cache is a cache miss, not an
 * authentication failure. The caller must enforce the existing manual lock. */
export async function readRememberedDisplayCache(context, guard) {
    try {
        const id = await keyId(context);
        guard();
        const pair = await withCachePair(id, 'readonly', guard, p => p);
        if (!validCacheKey(pair.key, id)) {
            countFinanceCacheState('restore-key-missing');
            return null;
        }
        if (!pair.display || pair.display.id !== id || pair.display.keyOperationId !== (pair.key.operationId ?? null)) {
            countFinanceCacheState('restore-record-missing');
            return null;
        }
        if (pair.display.invalidatedAt !== undefined) {
            countFinanceCacheState('restore-invalidated');
            return null;
        }
        const snapshot = await openDisplayCache(pair.display, id, pair.key);
        guard();
        const valid = await withCachePair(id, 'readonly', guard, p => sameKeyEntry(p.key, pair.key) && p.display?.revision === pair.display?.revision);
        if (!valid)
            countFinanceCacheState('restore-revision-changed');
        return valid ? snapshot : null;
    }
    catch {
        countFinanceCacheState('restore-storage-or-decrypt-error');
        return null;
    }
}
/** Hide a superseded display snapshot while retaining encrypted matching years
 * for the next fenced read. A stale writer cannot clear this revision barrier. */
export async function invalidateRememberedDisplayCache(context, record, guard) {
    const id = await keyId(context);
    guard();
    return withCachePair(id, 'readwrite', guard, (pair, store) => {
        if (!validCacheKey(pair.key, id) || pair.key.salt !== record.salt || pair.key.dataSetId !== record.dataSetId)
            return false;
        const keyOperationId = pair.key.operationId ?? null, previous = pair.display?.keyOperationId === keyOperationId ? pair.display : undefined;
        store.put({ iv: new Uint8Array(0), data: new ArrayBuffer(0), ...previous, id, keyOperationId, revision: crypto.randomUUID(), invalidatedAt: Math.max(Date.now(), previous?.invalidatedAt ?? 0) });
        return true;
    });
}
/** Remove display data without changing the existing key-retention policy. */
export async function forgetDisplayCache(context, guard = () => { }, onlyDisplay = false) {
    const id = await keyId(context);
    await transaction('readwrite', (_store, display) => { if (!onlyDisplay) {
        display.delete(`raw:${id}`);
        display.delete(`payroll:${id}`);
    } return display.delete(id); }, guard, undefined, true);
}
// Separate authenticated envelope binds original bytes AND the ID/ETag mapping.
// No filenames, revisions, account identifiers or financial data in plaintext.
const RAW_LIMIT = 8 * 1024 * 1024;
const rawAAD = (id, key) => encoder.encode(JSON.stringify(['Finance verified encrypted files v1', id, key.salt, key.dataSetId]));
function validateRawFiles(raw, salt, dataSetId) {
    if (!Array.isArray(raw) || raw.length > 12)
        throw Error('暗号ファイルキャッシュの形式が不正です。');
    const seen = new Set();
    return raw.map((entry) => {
        if (!entry || typeof entry.slot !== 'string' || !(/^(?:19|20|21)\d{2}$|^undated$|^rules$|^index$/.test(entry.slot)) || seen.has(entry.slot) || typeof entry.id !== 'string' || !entry.id || entry.id.length > 4096 || typeof entry.etag !== 'string' || !entry.etag || entry.etag.length > 4096 || typeof entry.text !== 'string' || entry.text.length > RAW_LIMIT)
            throw Error('暗号ファイルキャッシュの参照が不正です。');
        seen.add(entry.slot);
        const env = JSON.parse(entry.text);
        if (entry.slot === 'index') {
            const index = parseIndexEnvelope(entry.text);
            if (index.salt !== salt || (index.dataSetId ?? null) !== dataSetId || typeof index.data !== 'string')
                throw Error('暗号索引キャッシュの世代が不正です。');
        }
        else if (env?.format !== (entry.slot === 'rules' ? 'finance-cloud-rules-envelope-v1' : 'finance-cloud-envelope-v1') || env.salt !== salt || typeof env.iv !== 'string' || typeof env.data !== 'string')
            throw Error('暗号ファイルキャッシュの内容が不正です。');
        return { slot: entry.slot, id: entry.id, etag: entry.etag, text: entry.text };
    });
}
export async function readRememberedEncryptedFiles(context, record, guard) {
    try {
        const id = await keyId(context), cacheId = `raw:${id}`;
        guard();
        const pair = await withCachePair(id, 'readonly', guard, p => p, cacheId);
        if (!validCacheKey(pair.key, id) || pair.key.salt !== record.salt || pair.key.dataSetId !== record.dataSetId || !pair.display || pair.display.id !== cacheId || pair.display.keyOperationId !== (pair.key.operationId ?? null) || !(pair.display.iv instanceof Uint8Array) || pair.display.iv.length !== 12 || !(pair.display.data instanceof ArrayBuffer) || pair.display.data.byteLength > RAW_LIMIT + 16)
            return [];
        const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: pair.display.iv, additionalData: rawAAD(id, record) }, record.key, pair.display.data);
        guard();
        const files = validateRawFiles(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), record.salt, record.dataSetId);
        return await withCachePair(id, 'readonly', guard, p => sameKeyEntry(p.key, pair.key) && p.display?.revision === pair.display?.revision, cacheId) ? files : [];
    }
    catch {
        return [];
    }
}
export async function writeRememberedEncryptedFiles(context, record, files, guard) {
    const id = await keyId(context), cacheId = `raw:${id}`;
    guard();
    const previous = await withCachePair(id, 'readonly', guard, p => p, cacheId);
    if (!validCacheKey(previous.key, id) || previous.key.salt !== record.salt || previous.key.dataSetId !== record.dataSetId)
        return false;
    const bytes = encoder.encode(JSON.stringify(validateRawFiles(files, record.salt, record.dataSetId)));
    if (bytes.byteLength > RAW_LIMIT)
        return false;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: rawAAD(id, record) }, record.key, bytes);
    guard();
    return withCachePair(id, 'readwrite', guard, (pair, store) => {
        if (!sameKeyEntry(pair.key, previous.key) || pair.display?.revision !== previous.display?.revision)
            return false;
        store.put({ id: cacheId, revision: crypto.randomUUID(), keyOperationId: previous.key.operationId ?? null, iv, data });
        return true;
    }, cacheId);
}
/** Exactly one policy for unlock: save a non-extractable browser key, or revoke any earlier one. */
export async function applyBrowserRetentionChoice(context, remember, record, guard = () => { }) {
    if (remember) {
        if (!record)
            throw new Error('記憶する鍵がありません。');
        await rememberBrowserKey(context, record, guard);
    }
    else {
        await forgetBrowserKey(context, guard);
    }
}
/** Manual lock survives reload/browser restart without storing any sensitive data. */
export function isManuallyLocked(storage) {
    try {
        const flag = storage.getItem(LOCK_FLAG), intent = storage.getItem(RETENTION_INTENT);
        if (intent === null)
            return flag === '1'; // legacy browser data
        return flag !== `ready:${intent}:${storage.getItem(CROSS_TAB_LOCK_KEY) ?? ''}`;
    }
    catch {
        return true;
    }
}
export function setManualLock(storage) { storage.setItem(LOCK_FLAG, '1'); }
export function clearManualLock(storage) { storage.removeItem(LOCK_FLAG); }
/** Shared intent and lock event contain random tokens only. Start by disabling
 * automatic unlock, and permit clearing that flag only for the latest intent. */
export function beginBrowserRetention(storage) {
    const epoch = storage.getItem(CROSS_TAB_LOCK_KEY), token = crypto.randomUUID();
    storage.setItem(RETENTION_INTENT, token);
    setManualLock(storage);
    const check = () => {
        if (storage.getItem(CROSS_TAB_LOCK_KEY) !== epoch || storage.getItem(RETENTION_INTENT) !== token)
            throw new Error('別のタブでロックまたは鍵記憶の変更がありました。操作を中止しました。');
    };
    return { check, resume: () => {
            check();
            storage.setItem(LOCK_FLAG, `ready:${token}:${epoch ?? ''}`);
            // Never overwrite the latest intent on completion. A concurrent lock or
            // newer intent makes this acknowledgement invalid even before its event arrives.
            check();
        } };
}
export function browserLockEpoch(storage) {
    const epoch = storage.getItem(CROSS_TAB_LOCK_KEY), intent = storage.getItem(RETENTION_INTENT);
    return () => { if (storage.getItem(CROSS_TAB_LOCK_KEY) !== epoch || storage.getItem(RETENTION_INTENT) !== intent || isManuallyLocked(storage))
        throw new Error('別のタブで保管庫がロックされました。'); };
}
/** Payroll is independent of the Finance display revision. Both share the
 * remembered key's account scope, revocation and transaction fences. */
export async function readRememberedPayrollCache(context, guard) {
    try {
        const id = await keyId(context), cacheId = `payroll:${id}`;
        guard();
        const pair = await withCachePair(id, 'readonly', guard, p => p, cacheId);
        if (!validCacheKey(pair.key, id) || !pair.display || pair.display.id !== cacheId || pair.display.invalidatedAt !== undefined || pair.display.keyOperationId !== (pair.key.operationId ?? null))
            return null;
        const snapshot = await openPayrollCache(pair.display, id, pair.key);
        guard();
        return await withCachePair(id, 'readonly', guard, p => sameKeyEntry(p.key, pair.key) && p.display?.revision === pair.display?.revision, cacheId) ? snapshot : null;
    }
    catch {
        return null;
    }
}
export async function writeRememberedPayrollCache(context, record, snapshot, guard) {
    const id = await keyId(context), cacheId = `payroll:${id}`;
    guard();
    const previous = await withCachePair(id, 'readonly', guard, p => p, cacheId);
    if (!validCacheKey(previous.key, id) || previous.key.salt !== record.salt || previous.key.dataSetId !== record.dataSetId || snapshot.confirmedAt <= (previous.display?.invalidatedAt ?? 0))
        return false;
    if (previous.display?.keyOperationId === (previous.key.operationId ?? null))
        try {
            if ((await openPayrollCache(previous.display, id, previous.key)).confirmedAt > snapshot.confirmedAt)
                return false;
        }
        catch { /* Invalid cache can be replaced. */ }
    const cipher = await sealPayrollCache(snapshot, id, record);
    guard();
    return withCachePair(id, 'readwrite', guard, (pair, store) => {
        if (!sameKeyEntry(pair.key, previous.key) || pair.display?.revision !== previous.display?.revision)
            return false;
        store.put({ id: cacheId, revision: crypto.randomUUID(), keyOperationId: previous.key.operationId ?? null, ...cipher });
        return true;
    }, cacheId);
}
export async function invalidateRememberedPayrollCache(context, record, guard) {
    const id = await keyId(context), cacheId = `payroll:${id}`;
    guard();
    await withCachePair(id, 'readwrite', guard, (pair, store) => {
        if (!validCacheKey(pair.key, id) || pair.key.salt !== record.salt || pair.key.dataSetId !== record.dataSetId)
            return;
        store.put({ id: cacheId, revision: crypto.randomUUID(), keyOperationId: pair.key.operationId ?? null, iv: new Uint8Array(0), data: new ArrayBuffer(0), invalidatedAt: Math.max(Date.now(), pair.display?.invalidatedAt ?? 0) });
    }, cacheId);
}
