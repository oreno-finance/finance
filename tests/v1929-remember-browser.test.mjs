import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {LiveVault, BrowserKeyGenerationChangedError} from './helpers/coordinated-vault.mjs';
import {encryptIndex, freshSalt, deriveCloudKey} from '../dist/src/cloud/cloud-crypto.js';
import {readBrowserKey, rememberBrowserKey, forgetBrowserKey, applyBrowserRetentionChoice, isBrowserRemembered, InvalidRememberedBrowserKeyError,
  setManualLock, clearManualLock, isManuallyLocked} from '../dist/src/cloud/remembered-browser.js';

const clientId='78a9834b-ab02-4123-ad31-37ad28ee2050';
const alpha={clientId,homeAccountId:'msal.account-ALPHA'};
const beta={clientId,homeAccountId:'msal.account-BETA'};
const salt=btoa(String.fromCharCode(...new Uint8Array(16).fill(6)));
const previousIndexedDb=globalThis.indexedDB;
const database=new Map(),displayDatabase=new Map();
const fauxDb={
  objectStoreNames:{contains:name=>name==='keys'||name==='display'},
  createObjectStore:()=>{},close:()=>{},
  transaction:()=>{
    const tx={};let pending=0,aborted=false;
    tx.abort=()=>{aborted=true;queueMicrotask(()=>tx.onabort?.());};
    const issue=(op)=>{
      const request={};pending++;
      queueMicrotask(()=>{
        if(aborted)return;
        try {request.result=op();request.onsuccess?.();}
        catch(error){aborted=true;request.error=error;tx.onerror?.();}
        finally{if(--pending===0&&!aborted)queueMicrotask(()=>{if(!pending&&!aborted)tx.oncomplete?.();});}
      });
      return request;
    };
    tx.objectStore=name=>{const records=name==='display'?displayDatabase:database;return {
      get:id=>issue(()=>records.get(id)),
      put:entry=>issue(()=>{records.set(entry.id,structuredClone(entry));return entry.id;}),
      delete:id=>issue(()=>{records.delete(id);return undefined;}),
    };};
    return tx;
  },
};
let opens=0;
globalThis.indexedDB={open:()=>{
  opens++;const request={result:fauxDb};
  queueMicrotask(()=>request.onsuccess?.());
  return request;
}};
after(()=>{if(previousIndexedDb===undefined)delete globalThis.indexedDB;else globalThis.indexedDB=previousIndexedDb;});
const secret=()=>crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
const storage=()=>{
  const m=new Map();return {getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k)};
};
const mockClient=()=>{
  const files=new Map();
  const read=key=>files.get(key)??null;
  const put=(key,text)=>{files.set(key,{id:key,etag:'"1"',text});};
  return {files,readFinanceIndex:async()=>read('index'),readLiveVault:async()=>null,
    writeFinanceIndex:async text=>put('index',text),listYearFiles:async()=>[],ensurePayrollNamespace:async()=>{},
    setVaultDataSet:()=>{}};
};

test('non-extractable key survives IndexedDB serialization and simulated browser restart without expiry',async()=>{
  const key=await secret();
  assert.equal(key.extractable,false);
  await rememberBrowserKey(alpha,{key,salt,dataSetId:null});
  const reread=await readBrowserKey(alpha);
  assert.equal(reread.key.extractable,false);
  assert.equal(await isBrowserRemembered(alpha),true);
  assert.equal(opens,1,'reuse the open DB but read a fresh committed key for each operation');
  const plain=new TextEncoder().encode('Financial data stays in OneDrive');
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv},reread.key,plain);
  const afterRestart=await readBrowserKey(alpha);
  assert.deepEqual(new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv},afterRestart.key,encrypted)),plain);
  assert.equal(database.size,1,'only the wrapped key metadata is persisted; no password, statements or tokens');
  const entry=[...database.values()][0];
  assert.equal(entry.key.extractable,false);
  assert.ok(!('passphrase'in entry)&&!('accessToken'in entry)&&!('statements'in entry));
  assert.ok(!JSON.stringify(entry).includes('account-ALPHA'),'raw account IDs are not persisted');
});

test('another Microsoft account or Client ID cannot read the first account key',async()=>{
  assert.equal(await readBrowserKey(beta),null);
  assert.equal(await readBrowserKey({...alpha,clientId:'4e0a683d-f1cd-4e02-92cd-5bb6e66f762b'}),null);
  assert.equal(await isBrowserRemembered(alpha),true);
});

test('manual lock persists across a simulated reload and does not delete the key; explicit unlock can clear it',async()=>{
  const s=storage();
  assert.equal(isManuallyLocked(s),false);
  setManualLock(s);
  assert.equal(isManuallyLocked(s),true);
  assert.ok(await readBrowserKey(alpha));
  clearManualLock(s);
  assert.equal(isManuallyLocked(s),false);
  await forgetBrowserKey(alpha);
  assert.equal(await readBrowserKey(alpha),null);
});

test('corrupt records fail closed and can be removed, rejected extractable keys never persist',async()=>{
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},true,['encrypt','decrypt']);
  await assert.rejects(rememberBrowserKey(alpha,{key,salt,dataSetId:null}),/保存できない/);
  const id=(await (async()=>{await rememberBrowserKey(alpha,{key:await secret(),salt,dataSetId:null});return [...database.keys()][0];})());
  database.set(id,{...database.get(id),salt:'tampered'});
  await assert.rejects(readBrowserKey(alpha),InvalidRememberedBrowserKeyError);
  await forgetBrowserKey(alpha);
  assert.equal(await readBrowserKey(alpha),null);
});

test('saved browser key unlocks the real cloud crypto without any OneDrive writes',async()=>{
  const api=mockClient();
  const original=new LiveVault(api);
  await original.create('long correct 1Password phrase 2026');
  const record=original.verifiedBrowserKey();
  assert.equal(record.key.extractable,false);
  await rememberBrowserKey(alpha,record);
  const before=api.files.size;
  const clone=new LiveVault(api);
  await clone.unlockBrowserKey(await readBrowserKey(alpha));
  assert.equal(clone.unlocked,true);
  assert.deepEqual(clone.records(),[]);
  assert.equal(api.files.size,before,'restore must not upload or reencrypt anything');
  assert.equal((await api.readFinanceIndex()).text.includes('long correct 1Password'),false);
  // The same key cannot unlock a changed generation.
  const rotatedSalt=freshSalt();
  const rotatedKey=await deriveCloudKey('another very long passphrase 2027',rotatedSalt);
  await api.writeFinanceIndex(await encryptIndex({format:'finance-cloud-index-v1',years:[]},rotatedKey,rotatedSalt,crypto.randomUUID()));
  await assert.rejects(new LiveVault(api).unlockBrowserKey(await readBrowserKey(alpha)),BrowserKeyGenerationChangedError);
  await forgetBrowserKey(alpha);
});

test('UI maintains both opt-in choices, account status controls, and fail-safe handlers',async()=>{
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const main=await readFile(new URL('../src/main.ts',import.meta.url),'utf8');
  const settings=await readFile(new URL('../src/cloud/cloud-settings.ts',import.meta.url),'utf8');
  for(const name of ['vault-browser-keep','vault-retention-every-time','cloud-remember-register','cloud-remember-forget','cloud-remember-status'])
    assert.ok(html.includes(`id="${name}"`),name);
  assert.match(html,/id="vault-browser-keep" type="radio" name="vault-retention"/);
  assert.doesNotMatch(html,/id="vault-browser-keep"[^>]*checked/);
  assert.match(main,/if\(allowAutomatic&&browserContext\)/);
  assert.match(main,/setManualLock\(local\)/);
  assert.match(main,/await forgetBrowserKey\(rememberedContext,operation.check\)/);
  assert.match(main,/if\(rememberBrowser\)/);
  assert.match(main,/保管庫は解除できましたが、このブラウザを記憶できませんでした/);
  assert.match(settings,/export function activeMicrosoftAccountId/);
  assert.match(settings,/cacheLocation:'localStorage'/,'MSAL now owns the persistent auth cache; vault keys remain separate');
});

test('switch from remembered browser to every-time input revokes the old key, including after manual lock',async()=>{
  const key=await secret();
  await applyBrowserRetentionChoice(alpha,true,{key,salt,dataSetId:null});
  assert.ok(await readBrowserKey(alpha));
  const flag=storage();
  setManualLock(flag);
  // Entering a passphrase does not imply permission to retain the earlier key.
  await applyBrowserRetentionChoice(alpha,false);
  clearManualLock(flag);
  assert.equal(isManuallyLocked(flag),false);
  assert.equal(await readBrowserKey(alpha),null,'next startup must not silently unlock');
  assert.equal(database.size,0,'stored key must actually be removed');
});

test('failed key deletion must reject every-time choice rather than claiming success',async()=>{
  const key=await secret();
  await applyBrowserRetentionChoice(alpha,true,{key,salt,dataSetId:null});
  const prior=globalThis.indexedDB;
  try {
    globalThis.indexedDB={open:()=>{throw new Error('blocked IndexedDB');}};
    await assert.rejects(applyBrowserRetentionChoice(alpha,false),/blocked IndexedDB/);
  } finally {globalThis.indexedDB=prior;}
  assert.ok(await readBrowserKey(alpha),'failed revocation must not be reported as completed');
  await forgetBrowserKey(alpha);
});

test('M202: shared lock epoch and latest retention intent supersede old async operations',async()=>{
  const {beginBrowserRetention,notifyOtherFinanceTabs,browserLockEpoch}=await import('../dist/src/cloud/remembered-browser.js');
  const shared=storage(),key=await secret();
  const old=beginBrowserRetention(shared);
  await rememberBrowserKey(alpha,{key,salt,dataSetId:null},old.check);
  notifyOtherFinanceTabs(shared);
  assert.throws(old.resume,/ロック/);assert.equal(isManuallyLocked(shared),true);
  const fresh=beginBrowserRetention(shared);await rememberBrowserKey(alpha,{key,salt,dataSetId:null},fresh.check);fresh.resume();
  assert.equal(isManuallyLocked(shared),false);
  const auto=browserLockEpoch(shared),previous=beginBrowserRetention(shared),latest=beginBrowserRetention(shared);
  await assert.rejects(forgetBrowserKey(alpha,previous.check),/中止/);
  assert.ok(await readBrowserKey(alpha));latest.resume();assert.throws(auto,/ロック/);
  notifyOtherFinanceTabs(shared);assert.equal(isManuallyLocked(shared),true,'epoch mismatch must stop auto unlock even if the manual flag is cleared');
  clearManualLock(shared);assert.equal(isManuallyLocked(shared),true);
  await forgetBrowserKey(alpha);
});

test('M202: an invalidated committed remember is removed, but a newer key is not',async()=>{
  const key=await secret();
  let checks=0;
  await assert.rejects(rememberBrowserKey(alpha,{key,salt,dataSetId:null},()=>{
    if(++checks===3)throw Error('superseded after commit');
  }),/superseded/);
  assert.equal(await readBrowserKey(alpha),null);
  const latestKey=await secret();checks=0;
  await assert.rejects(rememberBrowserKey(alpha,{key,salt,dataSetId:null},()=>{
    if(++checks===3){
      const [id,entry]=[...database.entries()][0];
      database.set(id,{...entry,key:latestKey,operationId:crypto.randomUUID()});
      throw Error('superseded by newer commit');
    }
  }),/superseded/);
  const latest=await readBrowserKey(alpha);
  const iv=new Uint8Array(12),plain=new Uint8Array([1,2,3]);
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv},latestKey,plain);
  assert.deepEqual(new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv},latest.key,encrypted)),plain);
  await forgetBrowserKey(alpha);
});

test('startup reuses discovered encrypted index; closing fence rejects a changed generation',async()=>{
  const api=mockClient(),original=new LiveVault(api);
  await original.create('synthetic passphrase for startup verification');
  const remembered=original.verifiedBrowserKey();let reads=0;
  const get=api.readFinanceIndex.bind(api);api.readFinanceIndex=async(...args)=>{reads++;return get(...args);};
  const next=new LiveVault(api),discovery=await next.discoverWithIndex();
  assert.equal(discovery.exists,true);
  await next.unlockBrowserKey(remembered,discovery.index);
  assert.equal(reads,2,'discovery plus closing fence, no duplicate opening index read');
  assert.equal(next.unlocked,true);
  const stale=new LiveVault(api),old=await stale.discoverWithIndex();
  const salt=freshSalt(),key=await deriveCloudKey('synthetic changed startup key',salt);
  api.files.set('index',{id:'index',etag:'"2"',text:await encryptIndex({format:'finance-cloud-index-v1',years:[]},key,salt,crypto.randomUUID())});
  await assert.rejects(stale.unlockBrowserKey(remembered,old.index),/取得中にOneDrive保管庫が更新/);
  assert.equal(stale.unlocked,false);
  assert.equal(remembered.key.extractable,false);
});


test('display storage remains optional, account-bound, and revoked with the key',async()=>{
  const {writeRememberedDisplayCache,readRememberedDisplayCache,invalidateRememberedDisplayCache,forgetDisplayCache,browserLockEpoch}=await import('../dist/src/cloud/remembered-browser.js');
  const {makeDisplayCache,displayRevision}=await import('../dist/src/cloud/display-cache.js');
  const {emptyAssets}=await import('../dist/src/cloud/assets.js');
  const {emptyRules}=await import('../dist/src/cloud/merchant-rules.js');
  const key=await secret(),record={key,salt,dataSetId:null},shared=storage(),guard=browserLockEpoch(shared);
  const input={confirmedAt:100,index:{format:'finance-cloud-index-v1',years:[]},indexRef:{id:'index',etag:'revision'},files:[],years:[],assets:emptyAssets(),assetsRef:null,rules:emptyRules(),rulesRef:null};
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(input),guard),false);
  await rememberBrowserKey(alpha,record);
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(input),guard),true);
  assert.equal(displayDatabase.size,1);
  assert.equal((await readRememberedDisplayCache(alpha,guard)).confirmedAt,100);
  assert.equal(await readRememberedDisplayCache(beta,guard),null);
  const storedRevision=[...displayDatabase.values()][0].revision;
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>{throw Error('unchanged snapshot must not be regenerated');},guard,undefined,displayRevision(input)),true);
  assert.equal([...displayDatabase.values()][0].revision,storedRevision);
  assert.equal((await readRememberedDisplayCache(alpha,guard)).confirmedAt,100);
  const newer={...input,confirmedAt:200};
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(newer),guard),true);
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(input),guard),true);
  assert.equal((await readRememberedDisplayCache(alpha,guard)).confirmedAt,200);
  // Confirmed write invalidates the previous snapshot until a newer fenced read.
  assert.equal(await invalidateRememberedDisplayCache(alpha,record,guard),true);
  assert.equal(await readRememberedDisplayCache(alpha,guard),null);
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(newer),guard,undefined,displayRevision(newer)),false);
  assert.equal(await readRememberedDisplayCache(alpha,guard),null);
  const updated={...newer,confirmedAt:Date.now()+1000};
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(updated),guard,undefined,displayRevision(updated)),true);
  assert.equal((await readRememberedDisplayCache(alpha,guard)).confirmedAt,updated.confirmedAt);
  assert.equal(await invalidateRememberedDisplayCache(beta,record,guard),false);
  const [id,cipher]=[...displayDatabase][0];
  new Uint8Array(cipher.data)[0]^=1;
  assert.equal(await readRememberedDisplayCache(alpha,guard),null);
  assert.ok(await readBrowserKey(alpha),'cache corruption must not revoke the key');
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(newer),guard),true);
  setManualLock(shared);
  assert.equal(await readRememberedDisplayCache(alpha,guard),null);
  await assert.rejects(writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(newer),guard),/ロック/);
  await forgetDisplayCache(alpha);assert.equal(displayDatabase.size,0);assert.ok(await readBrowserKey(alpha));
  clearManualLock(shared);
  const currentGuard=browserLockEpoch(shared);
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(input),currentGuard),true);
  const {writeRememberedPayrollCache,readRememberedPayrollCache,invalidateRememberedPayrollCache}=await import('../dist/src/cloud/remembered-browser.js');
  const from={id:'synthetic-assets',etag:'original'},to={id:from.id,etag:'confirmed'};
  const linked={...input,confirmedAt:Date.now(),assets:{...emptyAssets(),payrollAutoPassphrase:'synthetic passphrase'},assetsRef:from};
  const income={confirmedAt:Date.now(),assetsRef:from,identity:{indexId:'synthetic-payroll-index',salt,generation:null},years:['2026'],entries:[]};
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(linked),currentGuard),true);
  assert.equal(await writeRememberedPayrollCache(alpha,record,income,currentGuard),true);
  const updatedLink={...linked,confirmedAt:Date.now()+1,assetsRef:to};
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache(updatedLink),currentGuard,{from,to}),true);
  assert.deepEqual(await readRememberedPayrollCache(alpha,currentGuard),{...income,assetsRef:to});
  assert.deepEqual((await readRememberedDisplayCache(alpha,currentGuard)).assetsRef,to);
  await invalidateRememberedPayrollCache(alpha,record,currentGuard);
  assert.equal(await writeRememberedDisplayCache(alpha,record,()=>makeDisplayCache({...updatedLink,confirmedAt:Date.now()+2}),currentGuard,{from,to}),true);
  assert.equal(await readRememberedPayrollCache(alpha,currentGuard),null,'revoked income must not return through a settings update');
  await forgetBrowserKey(alpha);assert.equal(displayDatabase.size,0);assert.equal(await readBrowserKey(alpha),null);
  assert.ok(!displayDatabase.has(id));
});

test('verified original cache binds file revisions, scope and generation, and is erased on retention changes',async()=>{
  const {writeRememberedEncryptedFiles,readRememberedEncryptedFiles,forgetDisplayCache}=await import('../dist/src/cloud/remembered-browser.js');
  const {encryptDocument,encryptIndex}=await import('../dist/src/cloud/cloud-crypto.js');
  const {emptyDocument}=await import('../dist/src/cloud/merge.js');
  const c={...alpha,homeAccountId:'synthetic-original-cache'},record={key:await secret(),salt,dataSetId:null},guard=()=>{};
  const file={slot:'2026',id:'synthetic-file',etag:'synthetic-revision',text:await encryptDocument(emptyDocument(),record.key,salt)};
  assert.equal(await writeRememberedEncryptedFiles(c,record,[file],guard),false);
  await rememberBrowserKey(c,record);
  assert.equal(await writeRememberedEncryptedFiles(c,record,[file],guard),true);
  assert.deepEqual(await readRememberedEncryptedFiles(c,record,guard),[file]);
  const index={slot:'index',id:'synthetic-index',etag:'index-rev',text:await encryptIndex({format:'finance-cloud-index-v1',years:['2026']},record.key,salt)};
  assert.equal(await writeRememberedEncryptedFiles(c,record,[file,index],guard),true);
  assert.deepEqual(await readRememberedEncryptedFiles(c,record,guard),[file,index]);
  const otherGeneration={...index,text:await encryptIndex({format:'finance-cloud-index-v1',years:[]},record.key,salt,crypto.randomUUID())};
  await assert.rejects(writeRememberedEncryptedFiles(c,record,[otherGeneration],guard),/世代/);
  assert.deepEqual(await readRememberedEncryptedFiles(beta,record,guard),[]);
  assert.deepEqual(await readRememberedEncryptedFiles(c,{...record,dataSetId:crypto.randomUUID()},guard),[]);
  assert.deepEqual(await readRememberedEncryptedFiles(c,record,()=>{throw Error('locked');}),[]);
  await assert.rejects(writeRememberedEncryptedFiles(c,record,[{...file,slot:'assets'}],guard));
  const stored=[...displayDatabase.values()].find(v=>v.id.startsWith('raw:'));
  assert.ok(stored);assert.doesNotMatch(JSON.stringify(stored),/synthetic-file|synthetic-revision/);
  new Uint8Array(stored.data)[0]^=1;
  assert.deepEqual(await readRememberedEncryptedFiles(c,record,guard),[]);
  await writeRememberedEncryptedFiles(c,record,[file],guard);
  await forgetDisplayCache(c);
  assert.deepEqual(await readRememberedEncryptedFiles(c,record,guard),[]);
  await writeRememberedEncryptedFiles(c,record,[file],guard);
  await rememberBrowserKey(c,record);
  assert.deepEqual(await readRememberedEncryptedFiles(c,record,guard),[]);
  await writeRememberedEncryptedFiles(c,record,[file],guard);
  await forgetBrowserKey(c);
  assert.equal([...displayDatabase.keys()].some(k=>k.startsWith('raw:')),false);
});
