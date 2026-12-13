import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { LiveVault } from './helpers/coordinated-vault.mjs';
import { GraphError } from '../dist/src/cloud/onedrive-api.js';
import {homeOverview} from '../dist/src/home/overview.js';
import {analysisYearSelection,monthlyYearSelection,describeYear} from '../dist/src/cloud/layout.js';
import {monthlyReport} from '../dist/src/summary/monthly-summary.js';
import {annualAnalytics,priorYearAnalytics} from '../dist/src/analysis/period-analytics.js';
import {bankTimeline} from '../dist/src/summary/bank-timeline.js';
import { emptyDocument } from '../dist/src/cloud/merge.js';
import { encryptDocument, deriveCloudKey, freshSalt, encryptIndex, decryptIndex, parseIndexEnvelope, decryptDocument, parseEnvelope } from '../dist/src/cloud/cloud-crypto.js';

if(!globalThis.crypto)globalThis.crypto=webcrypto;
const secret='password-of-test-12345';
const statement=(month='2026-11', merchant='base')=>({provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'web',billingMonth:month,paymentDate:null,statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'r',usedOn:'2026-11-01',merchant,amount:100}]});

class MockGraph {
  constructor(store){this.store=store;this.failYear=null;this.failIndex=false;this.calls=[];}
  file(kind,key){return this.store.files.get(`${kind}:${key}`)??null;}
  read(kind,key){const data=this.file(kind,key);if(kind==='year')this.calls.push(`read:${key}`);return data?{text:data.text,id:`${kind}-${key}`,etag:`"${data.revision}"`}:null;}
  write(kind,key,text,ref){
    const old=this.file(kind,key);
    if(ref?(!old||ref.etag!==`"${old.revision}"`):!!old)throw new GraphError(412,'etagMismatch');
    const revision=(old?.revision??0)+1;this.store.files.set(`${kind}:${key}`,{text,revision});
    this.calls.push(`${kind}:${key}`);
  }
  async readFinanceIndex(){return this.read('index','finance');}
  async writeFinanceIndex(text,ref){if(this.failIndex)throw new Error('simulated index outage');this.write('index','finance',text,ref);}
  async listYearFiles(){return [...this.store.files.keys()].filter(x=>x.startsWith('year:')).map(x=>({year:x.slice(5),id:`year-${x.slice(5)}`,etag:`"${this.file('year',x.slice(5)).revision}"`}));}
  async listYearBuckets(){return (await this.listYearFiles()).map(x=>x.year);}
  async readYearVault(year){return this.read('year',year);}
  async writeYearVault(year,text,ref){if(year===this.failYear)throw new Error('simulated year outage');this.write('year',year,text,ref);}
  async readLiveVault(){return this.read('legacy','root');}
  async writeLiveVault(text,ref){this.write('legacy','root',text,ref);}
  async ensurePayrollNamespace(){this.store.payroll=true;}
  async uploadDatedOriginal(id,text,month){const k=`${month??'undated'}:${id}`;if(this.store.originals.has(k))throw new GraphError(409,'nameAlreadyExists');this.store.originals.set(k,text);this.calls.push(`original:${k}`);}
  async downloadDatedOriginal(id,month){const value=this.store.originals.get(`${month??'undated'}:${id}`);if(!value)throw new Error('missing dated PDF');return value;}
  async uploadOriginal(id,text){this.store.legacyOriginals.set(id,text);}
  async downloadOriginal(id){const value=this.store.legacyOriginals.get(id);if(!value)throw new Error('missing legacy PDF');return value;}
}
function drivers(){const store={files:new Map(),originals:new Map(),legacyOriginals:new Map(),payroll:false};const mock=new MockGraph(store);return [new LiveVault(mock),new LiveVault(mock),mock,store];}

test('year-sharded vault creates encrypted index, and separate 2025/2026 files',async()=>{
  const [a,,mock,store]=drivers();await a.create(secret);
  assert.deepEqual([...store.files.keys()],['index:finance']);assert.equal(store.payroll,true);
  await a.saveBatch([{id:'one',statement:statement('2025-10')},{id:'two',statement:statement('2026-11')}]);
  assert.deepEqual([...store.files.keys()].sort(),['index:finance','year:2025','year:2026']);
  assert.equal(a.records().length,2);
  const newWrites=mock.calls.length;
  await a.saveBatch([{id:'two',statement:{...statement('2026-11'),statedTotal:200}}]);
  assert.ok(mock.calls.slice(newWrites).includes('year:2026'));
  assert.ok(!mock.calls.slice(newWrites).includes('year:2025'),'editing 2026 must never rewrite 2025');
  const [b]=[new LiveVault(mock)];await b.unlock(secret);
  assert.deepEqual(b.records().map(r=>r.id).sort(),['one','two']);
});

test('two clients auto-merge independent changes in the same year and across years',async()=>{
  const [a,b]=drivers();await a.create(secret);await b.unlock(secret);
  await a.saveBatch([{id:'first',statement:statement('2026-10')}]);
  await b.saveBatch([{id:'second',statement:statement('2026-11')}]);
  await a.refresh();assert.deepEqual(a.records().map(r=>r.id).sort(),['first','second']);
  await a.saveBatch([{id:'older',statement:statement('2025-01')}]);
  await b.saveBatch([{id:'newer',statement:statement('2027-03')}]);
  await a.refresh();assert.deepEqual(a.records().map(r=>r.id).sort(),['first','newer','older','second']);
});

test('same-year same-field conflict retains the losing value in encrypted audit',async()=>{
  const [a,b]=drivers();await a.create(secret);
  await a.saveBatch([{id:'one',statement:statement()}]);await b.unlock(secret);
  const sa=a.records()[0].statement,sb=b.records()[0].statement;
  sa.statedTotal=200;sb.statedTotal=300;
  await a.saveBatch([{id:'one',statement:sa}]);
  b.setStatementConflictResolver(items=>{assert.equal(items.length,1);assert.equal(items[0].path,'record.statement.statedTotal');return true;});
  await b.saveBatch([{id:'one',statement:sb}]);
  await a.refresh();assert.equal(a.records()[0].statement.statedTotal,300);assert.equal(a.conflicts(),1);
});

test('PDF originals are under immutable bill-month folder, even after correcting billing month',async()=>{
  const [a,,mock,store]=drivers();await a.create(secret);
  const bytes=new Uint8Array([37,80,68,70,1,2,3,4]);
  const pdf={...statement('2026-11'),sourceKind:'pdf'};
  await a.saveBatch([{id:'pdf',statement:pdf,source:{bytes,mime:'application/pdf'}}]);
  const files=[...store.originals.keys()];assert.equal(files.length,1);
  assert.match(files[0],/^2026-11:/);
  assert.deepEqual(await a.original('pdf'),bytes);
  const changed=a.records()[0].statement;changed.billingMonth='2027-01';
  await a.saveBatch([{id:'pdf',statement:changed}]);
  assert.deepEqual(await a.original('pdf'),bytes);
  assert.deepEqual(a.records().map(r=>r.statement.billingMonth),['2027-01']);
  assert.equal(store.originals.size,1,'the immutable PDF should not move or reupload');
  assert.equal(store.files.get('year:2026').text.includes('originalId'),false,'ciphertext must conceal metadata');
  await a.refresh();assert.equal(a.records().length,1,'no duplicate record during year move');
  assert.ok(mock.calls.includes('year:2027')&&mock.calls.includes('year:2026'));
});

test('deletions persist across stale clients without resurrection',async()=>{
  const [a,b]=drivers();await a.create(secret);
  await a.saveBatch([{id:'gone',statement:statement()}]);await b.unlock(secret);
  await a.delete('gone');await b.saveBatch([{id:'other',statement:statement('2026-10')}]);
  await a.refresh();assert.deepEqual(a.records().map(r=>r.id),['other']);
});

test('display cache mutation listener observes confirmed saves and deletions, not failed writes; refresh reuses verified shards',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  await a.saveBatch([{id:'historic',statement:statement('2025-10')}]);
  await a.refresh();const old=a.displayCacheCandidate();assert.ok(old);
  let notifications=0;
  const observed=[];a.setDisplayMutationListener(async()=>{notifications++;observed.push(a.displayCacheCandidate()?.snapshot()??null);});
  await a.saveBatch([{id:'current',statement:statement()}]);
  assert.equal(notifications,1);assert.throws(old.guard);
  assert.ok(observed[0].years.find(y=>y.year==='2026').document.records.some(r=>r.id==='current'));
  assert.ok(observed[0].years.find(y=>y.year==='2025').document.records.some(r=>r.id==='historic'));
  await a.delete('current');assert.equal(notifications,2);
  assert.deepEqual(observed[1].years.find(y=>y.year==='2026').document.records,[]);
  mock.failYear='2026';await assert.rejects(a.saveBatch([{id:'failure',statement:statement()}]));
  assert.equal(notifications,2);
});

test('passive focus checks only verified refs and detects independent year/settings changes',async()=>{
 const [a,,mock,store]=drivers();await a.create(secret);
 await a.saveBatch([{id:'old',statement:statement('2025-10')},{id:'current',statement:statement()}]);
 await a.refresh();const before=a.displayCacheCandidate();assert.ok(before);
 const metadata=[];const index=mock.readFinanceIndex.bind(mock);
 mock.readFinanceMetadata=async kind=>{metadata.push(kind);return kind==='index'?index():mock.read(kind,'settings');};
 mock.calls=[];assert.equal(await a.checkDisplayUnchanged(),true);
 assert.deepEqual(metadata.sort(),['assets','index','rules']);assert.deepEqual(mock.calls,[]);
 assert.equal(a.displayCacheCandidate(),before);
 for(const kind of ['rules','assets']){
   store.files.set(`${kind}:settings`,{revision:1,text:'changed fixture'});
   assert.equal(await a.checkDisplayUnchanged(),false);store.files.delete(`${kind}:settings`);
 }
 const original=store.files.get('year:2025');store.files.set('year:2025',{...original,revision:original.revision+1});
 assert.equal(await a.checkDisplayUnchanged(),false);assert.deepEqual(mock.calls,[]);
 assert.equal(a.displayCacheCandidate(),before); // no read-only publication
 store.files.set('year:2025',original);
 let release;const gate=new Promise(resolve=>{release=resolve;});
 mock.readFinanceMetadata=async kind=>{await gate;return kind==='index'?index():null;};
 const pending=a.checkDisplayUnchanged();a.lock();release();
 await assert.rejects(pending);assert.equal(a.unlocked,false);
});

test('cloud upload outage does not acknowledge an uncommitted record',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  mock.failYear='2026';
  await assert.rejects(a.saveBatch([{id:'new',statement:statement()}]),error=>error.name==='CloudWriteUncertainError'&&/outage/.test(String(error.reason)));
  assert.equal(a.records().length,0);
});

test('unregistered year file is recovered on next unlock after index outage',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  mock.failIndex=true;
  await assert.rejects(a.saveBatch([{id:'new',statement:statement('2026-11')}]),error=>error.name==='CloudWriteUncertainError'&&/index outage/.test(String(error.reason)));
  assert.ok(mock.file('year','2026'),'encrypted shard was saved');
  mock.failIndex=false;
  const restarted=new LiveVault(mock);
  await restarted.unlock(secret);
  assert.deepEqual(restarted.records().map(x=>x.id),['new'],'orphan year discovered from folder listing');
  await restarted.saveBatch([{id:'second',statement:statement('2026-10')}]);
  assert.ok(mock.file('index','finance'));
});

test('legacy v1 single vault and PDF are migrated and verified, never deleted',async()=>{
  const [a,,mock,store]=drivers();
  const salt=freshSalt(),key=await deriveCloudKey(secret,salt),doc=emptyDocument();
  const bytes=new Uint8Array([37,80,68,70,1]);
  const {encryptOriginal}=await import('../dist/src/cloud/cloud-crypto.js');
  const orig=await encryptOriginal(bytes,key);
  const id='12345678-1234-1234-1234-123456789abc';
  store.legacyOriginals.set(id,orig);
  doc.records.push({id:'a',statement:statement('2025-12')},{id:'b',statement:{...statement('2026-11'),sourceKind:'pdf'},originalId:id});
  doc.deleted.push('deleted-id');
  await mock.writeLiveVault(await encryptDocument(doc,key,salt),null);
  assert.equal(await a.discover(),true);assert.equal(a.needsLayoutMigration,true);
  await a.unlock(secret);
  assert.equal(a.needsLayoutMigration,false);
  assert.deepEqual(a.records().map(x=>x.id).sort(),['a','b']);
  assert.deepEqual(await a.original('b'),bytes);
  assert.ok(mock.file('legacy','root'),'legacy v1 ciphertext must remain untouched');
  assert.ok(mock.file('year','2025')&&mock.file('year','2026')&&mock.file('year','undated'));
  assert.ok(mock.file('index','finance'),'manifest published only after all shards');
  assert.ok(store.originals.has(`2026-11:${id}`));
  const newClient=new LiveVault(mock);await newClient.unlock(secret);
  assert.equal(newClient.records().length,2);
});

test('legacy migration retries after interruption without deleting old data',async()=>{
  const [a,,mock]=drivers();
  const salt=freshSalt(),key=await deriveCloudKey(secret,salt),doc=emptyDocument();
  doc.records.push({id:'a',statement:statement('2025-12')},{id:'b',statement:statement('2026-11')});
  await mock.writeLiveVault(await encryptDocument(doc,key,salt),null);
  mock.failYear='2026';
  await assert.rejects(a.unlock(secret),/year outage/);
  assert.ok(mock.file('legacy','root'));assert.equal(mock.file('index','finance'),null);
  mock.failYear=null;
  await a.unlock(secret);assert.equal(a.records().length,2);
});

test('invalid passphrase never starts migration',async()=>{
  const [a,,mock]=drivers();const salt=freshSalt(),key=await deriveCloudKey(secret,salt);
  await mock.writeLiveVault(await encryptDocument(emptyDocument(),key,salt),null);
  await assert.rejects(a.unlock('incorrect'),/パスフレーズ/);
  assert.equal(mock.file('index','finance'),null);
});

test('unknown billing month is stored under undated shard rather than lost',async()=>{
  const [a]=drivers();await a.create(secret);await a.saveBatch([{id:'bad-month',statement:statement(null)}]);
  assert.equal(a.records()[0].id,'bad-month');
});

test('multi-year partial save retries with the same IDs and no duplicate records',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  const first=statement('2025-11'),second=statement('2026-11');
  mock.failYear='2026';
  await assert.rejects(a.saveBatch([{statement:first},{statement:second}]),error=>error.name==='CloudWriteUncertainError'&&/year outage/.test(String(error.reason)));
  assert.equal(a.records().length,1,'one year committed, no false all-success state');
  mock.failYear=null;
  await assert.rejects(a.saveBatch([{statement:first},{statement:second}]), /保存を再開/);
  const ids=await a.resumePendingYearBatch();
  assert.equal(new Set(ids).size,2);
  await a.refresh();
  assert.deepEqual(a.records().map(x=>x.id).sort(),ids.sort());
});

test('refresh checks unchanged years with ETag and avoids their ciphertext downloads',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  await a.saveBatch([{id:'old',statement:statement('2025-12')},{id:'new',statement:statement('2026-11')}]);
  mock.calls.length=0;
  await a.saveBatch([{id:'new',statement:{...statement('2026-11'),statedTotal:200}}]);
  assert.ok(mock.calls.includes('read:2026'));
  assert.equal(mock.calls.includes('read:2025'),false,'2025 must only be checked by ETag, not downloaded');
});

test('committed ETag skips redundant read-back while preserving conflict merge and refresh',async()=>{
  const [a,b,mock]=drivers();
  // Emulate real Graph upload-session completion, which returns file ID and ETag.
  mock.writeYearVault=async function(year,text,ref){
    this.write('year',year,text,ref);
    return {id:`year-${year}`,etag:`"${this.file('year',year).revision}"`};
  };
  await a.create(secret);
  mock.calls.length=0;
  await a.saveBatch([{id:'first',statement:statement('2026-11')}]);
  assert.equal(mock.calls.filter(x=>x==='read:2026').length,1,'read remote once; no immediate read-back');
  await b.unlock(secret);
  await a.saveBatch([{id:'second',statement:statement('2026-10')}]);
  await b.saveBatch([{id:'third',statement:statement('2026-09')}]);
  await a.refresh();
  assert.deepEqual(a.records().map(x=>x.id).sort(),['first','second','third']);
});

test('newly opened vault downloads annual shards concurrently, at most four at a time',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  const years=['2022','2023','2024','2025','2026','2027'];
  await a.saveBatch(years.map(year=>({id:year,statement:statement(`${year}-11`)})));
  const read=mock.readYearVault.bind(mock);
  let active=0,peak=0;
  mock.readYearVault=async year=>{
    active++;peak=Math.max(active,peak);
    try{await new Promise(resolve=>setTimeout(resolve,8));return read(year);}
    finally{active--;}
  };
  const other=new LiveVault(mock);await other.unlock(secret);
  assert.equal(other.records().length,6);
  assert.equal(peak,4,'four annual shards should be in flight concurrently');
});

test('conditional 304 fast-path keeps all concurrent edits and tombstones',async()=>{
  const [a,b,mock]=drivers();
  mock.readYearVaultForSave=async function(year,ref){
    const current=this.file('year',year);
    if(current&&ref?.etag===`"${current.revision}"`)return {kind:'unchanged'};
    return {kind:'remote',file:this.read('year',year)};
  };
  mock.writeYearVault=async function(year,text,ref){
    this.write('year',year,text,ref);
    return {id:`year-${year}`,etag:`"${this.file('year',year).revision}"`};
  };
  await a.create(secret);
  await a.saveBatch([{id:'first',statement:statement()}]);
  await b.unlock(secret);
  mock.calls.length=0;
  await a.saveBatch([{id:'second',statement:statement('2026-10')}]);
  assert.equal(mock.calls.includes('read:2026'),false,'unchanged shard requires no ciphertext GET');
  await b.saveBatch([{id:'third',statement:statement('2026-09')}]);
  await a.delete('first');
  await b.refresh();
  assert.deepEqual(b.records().map(r=>r.id).sort(),['second','third']);
});

test('v1.6.16: year retry checks remote files and skips already confirmed years',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  const items=[{id:'confirmed-year',statement:statement('2025-04')},{id:'pending-year',statement:statement('2026-04')}];
  mock.failYear='2026';
  await assert.rejects(a.saveBatch(items),error=>error.name==='CloudWriteUncertainError');
  assert.equal(a.hasPendingYearBatch,true);
  mock.failYear=null;
  const earlier=mock.calls.filter(x=>x==='year:2025').length;
  const ids=await a.resumePendingYearBatch();
  assert.deepEqual(ids,['confirmed-year','pending-year']);
  assert.equal(mock.calls.filter(x=>x==='year:2025').length,earlier,'confirmed year is not uploaded again');
  assert.equal(a.hasPendingYearBatch,false);
  assert.deepEqual(a.records().map(x=>x.id).sort(),ids.sort());
});

test('v1.6.16: ambiguous year upload response is reconciled without repeating write',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  const original=mock.writeYearVault.bind(mock);
  let triggered=false;
  mock.writeYearVault=async(year,text,ref)=>{
    const value=await original(year,text,ref);
    if(!triggered){triggered=true;throw new Error('lost response after commit');}
    return value;
  };
  await assert.rejects(a.saveBatch([{id:'idempotent',statement:statement('2025-08')}]),/保存済みの可能性/);
  const count=mock.calls.filter(x=>x==='year:2025').length;
  assert.equal(count,1);
  await a.resumePendingYearBatch();
  assert.equal(mock.calls.filter(x=>x==='year:2025').length,count);
  assert.equal(a.records().length,1);
});

test('v1.6.16: year retry refuses to overwrite a concurrent edit',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  mock.failYear='2026';
  await assert.rejects(a.saveBatch([{id:'shared',statement:statement('2026-05','intended')}]),/保存済みの可能性/);
  mock.failYear=null;
  const other=new LiveVault(mock);
  await other.unlock(secret);
  await other.saveBatch([{id:'shared',statement:statement('2026-05','other-device')}]);
  await assert.rejects(a.resumePendingYearBatch(),/他の端末で明細が更新/);
  assert.equal(a.hasPendingYearBatch,true);
  await a.refresh();
  assert.equal(a.records().find(r=>r.id==='shared').statement.rows[0].merchant,'other-device');
});

test('v1.6.16: resuming a move to an earlier year removes the stale old-year copy',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  await a.saveBatch([{id:'move',statement:statement('2027-10')}]);
  mock.failYear='2027';
  await assert.rejects(a.saveBatch([{id:'move',statement:statement('2026-10')}]),/保存済みの可能性/);
  mock.failYear=null;
  assert.equal((await a.inspectPendingYearBatch())[0].status,'cleanup');
  await a.resumePendingYearBatch();
  assert.equal(a.records().length,1);
  assert.equal(a.records()[0].statement.billingMonth,'2026-10');
  const {decryptDocument,deriveCloudKey}=await import('../dist/src/cloud/cloud-crypto.js');
  const index=await mock.readFinanceIndex();
  const {parseIndexEnvelope}=await import('../dist/src/cloud/cloud-crypto.js');
  const key=await deriveCloudKey(secret,parseIndexEnvelope(index.text).salt);
  const stale=await decryptDocument((await import('../dist/src/cloud/cloud-crypto.js')).parseEnvelope(mock.read('year','2027').text),key);
  assert.equal(stale.records.length,0);
  assert.ok(stale.deleted.includes('move'));
});

test('v1.6.16: definitively rejected first-year write is not treated as partial success',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  mock.writeYearVault=async()=>{throw new GraphError(403,'accessDenied');};
  await assert.rejects(a.saveBatch([{id:'not-committed',statement:statement('2025-10')}]),error=>error instanceof GraphError&&error.status===403);
  assert.equal(a.hasPendingYearBatch,false);
});

test('CSV v1.9.2: simultaneous independent IDs for the same card/month are rejected at OneDrive commit',async()=>{
  const [a,b,mock]=drivers();
  await a.create(secret);await b.unlock(secret);
  await a.saveBatch([{id:'text-original',statement:{...statement('2026-11','テキスト明細'),cardId:'smbc-nl',provider:'smbc'}}]);
  await assert.rejects(
    b.saveBatch([{id:'different-id',statement:{...statement('2026-11','CSV明細'),cardId:'smbc-nl',provider:'smbc',sourceKind:'csv'}}]),
    /同じカード・請求月/,
  );
  const fresh=new LiveVault(mock);await fresh.unlock(secret);
  assert.deepEqual(fresh.records().map(record=>record.id),['text-original']);
  // A legitimate same-ID revision is still allowed and remains one record.
  await a.saveBatch([{id:'text-original',statement:{...a.records()[0].statement,sourceKind:'csv'}}]);
  await fresh.refresh();
  assert.equal(fresh.records().length,1);
  assert.equal(fresh.records()[0].statement.sourceKind,'csv');
});

test('Phase 6B: ロック中に保存再開が失敗しても平文の再開情報を復活させない',async()=>{
 for(const reopen of [false,true]){
  const [a,,mock]=drivers();await a.create(secret);
  const remembered=a.verifiedBrowserKey();mock.failYear='2026';
  await assert.rejects(a.saveBatch([{id:'pending',statement:statement('2026-10','pending-data')}]),/保存済みの可能性/);
  assert.equal(a.pendingYearBatchEntries().length,1);
  let entered,release;
  const started=new Promise(resolve=>{entered=resolve;});
  const write=mock.writeYearVault.bind(mock);
  mock.writeYearVault=async()=>{entered();await new Promise(resolve=>{release=resolve;});throw new Error('retry interrupted');};
  const retry=a.resumePendingYearBatch();const rejected=assert.rejects(retry,error=>error.name==='CloudWriteUncertainError');
  await started;a.lock();
  if(reopen)await a.unlockBrowserKey(remembered);
  release();await rejected;
  assert.equal(a.unlocked,reopen);assert.equal(a.hasPendingYearBatch,false);assert.deepEqual(a.pendingYearBatchEntries(),[]);
  if(reopen)assert.equal(a.records().length,0);else assert.throws(()=>a.records(),/ロック/);
  mock.writeYearVault=write;mock.failYear=null;
  if(!reopen)await a.unlock(secret);
  await a.saveBatch([{id:'fresh',statement:statement('2026-11')}]);assert.equal(a.records()[0].id,'fresh');
 }
});
test('Phase 6B: 同じブラウザ鍵で再解除した後の新しい再開計画を旧処理が上書きしない',async()=>{
 const [a,,mock]=drivers();await a.create(secret);const remembered=a.verifiedBrowserKey();mock.failYear='2026';
 await assert.rejects(a.saveBatch([{id:'old',statement:statement('2026-10')}]),/保存済みの可能性/);
 let entered,release;const started=new Promise(resolve=>{entered=resolve;});
 const write=mock.writeYearVault.bind(mock);
 mock.writeYearVault=async()=>{entered();await new Promise(resolve=>{release=resolve;});throw new Error('old retry interrupted');};
 const retry=a.resumePendingYearBatch();const rejected=assert.rejects(retry,error=>error.name==='CloudWriteUncertainError');
 await started;a.lock();await a.unlockBrowserKey(remembered);mock.writeYearVault=write;
 await assert.rejects(a.saveBatch([{id:'new',statement:statement('2026-11')}]),/別の保存処理|操作中/);
 assert.equal(a.hasPendingYearBatch,false);
 release();await rejected;assert.equal(a.hasPendingYearBatch,false);
 await assert.rejects(a.saveBatch([{id:'new',statement:statement('2026-11')}]),/保存済みの可能性/);
 assert.deepEqual(a.pendingYearBatchEntries().map(x=>x.id),['new']);
 mock.failYear=null;assert.deepEqual(await a.resumePendingYearBatch(),['new']);assert.equal(a.records()[0].id,'new');
});
test('Phase 6B: 同じ解除状態で通信が失敗した場合は再開計画を維持する',async()=>{
 const [a,,mock]=drivers();await a.create(secret);mock.failYear='2026';
 await assert.rejects(a.saveBatch([{id:'pending',statement:statement('2026-11')}]),/保存済みの可能性/);
 await assert.rejects(a.resumePendingYearBatch(),error=>error.name==='CloudWriteUncertainError');
 assert.deepEqual(a.pendingYearBatchEntries().map(x=>x.id),['pending']);
 mock.failYear=null;assert.deepEqual(await a.resumePendingYearBatch(),['pending']);assert.equal(a.hasPendingYearBatch,false);
});
test('Phase 6B: ロックと同一鍵の再解除をまたぐ旧refreshは読込結果を公開しない',async()=>{
 const [a,,mock]=drivers();await a.create(secret);const remembered=a.verifiedBrowserKey();
 let entered,release;const started=new Promise(resolve=>{entered=resolve;});
 const read=mock.listYearFiles.bind(mock);let once=true;
 mock.listYearFiles=async()=>{const result=await read();if(once){once=false;entered();await new Promise(resolve=>{release=resolve;});}return result;};
 const refresh=a.refresh();const rejected=assert.rejects(refresh,/世代|保管庫|変更/);
 await started;a.lock();await a.unlockBrowserKey(remembered);
 await a.saveBatch([{id:'new',statement:statement('2026-10')}]);
 release();await rejected;assert.deepEqual(a.records().map(r=>r.id),['new']);
});

test('Phase 6C: PDF原本の取得は同じブラウザ鍵で再解除しても旧要求に返さない',async()=>{
 const [a,,mock]=drivers();await a.create(secret);const bytes=new Uint8Array([37,80,68,70,1,2,3,4]);
 await a.saveBatch([{id:'pdf',statement:{...statement('2026-11'),sourceKind:'pdf'},source:{bytes,mime:'application/pdf'}}]);
 const remembered=a.verifiedBrowserKey(),read=mock.downloadDatedOriginal.bind(mock);let entered,release;const started=new Promise(r=>{entered=r;});
 mock.downloadDatedOriginal=async(...args)=>{const result=await read(...args);entered();await new Promise(r=>{release=r;});return result;};
 const pending=a.original('pdf'),rejected=assert.rejects(pending,/保管庫|ロック|変更/);await started;a.lock();await a.unlockBrowserKey(remembered);release();await rejected;
 mock.downloadDatedOriginal=read;assert.deepEqual(await a.original('pdf'),bytes);
});


test('一括保存の準備件数と年度書込みを区別し通知失敗でも保存を妨げない',async()=>{
  const [vault]=drivers();await vault.create(secret);const progress=[];
  const ids=await vault.saveBatch([{id:'first',statement:statement('2025-10')},{id:'second',statement:statement('2026-11')}],(phase,done,total)=>{progress.push([phase,done,total]);if(done===1)throw new Error('UI callback failure');});
  assert.deepEqual(ids,['first','second']);assert.equal(vault.records().length,2);
  assert.ok(progress.some(([phase,done,total])=>phase==='原本の暗号化・送信と明細準備'&&done===2&&total===2));
  assert.ok(progress.some(([phase,done,total])=>phase==='年度データ保存・原本検証'&&done===2&&total===2));
  assert.equal(progress.at(-1)[0],'保存結果の同期確認');
});


test('45件の一括保存で準備件数を追跡し年度保存の前に成功扱いしない',async()=>{
 const [vault,,mock]=drivers();await vault.create(secret);const progress=[];let earlyWrite=false;
 const items=Array.from({length:45},(_,i)=>({id:'batch-'+i,statement:{...statement(`${2020+Math.floor(i/12)}-${String(i%12+1).padStart(2,'0')}`),sourceKind:'pdf'},source:{mime:'application/pdf',bytes:new Uint8Array([37,80,68,70,i])}}));
 // Real crypto and fixture Graph: no live account, no actual personal statement.
 const result=await vault.saveBatch(items,(phase,done,total)=>{progress.push([phase,done,total]);if(phase==='原本の暗号化・送信と明細準備'&&mock.calls.some(x=>x.startsWith('year:')))earlyWrite=true;});
 assert.equal(earlyWrite,false);assert.equal(result.length,45);assert.equal(vault.records().length,45);assert.ok(progress.some(([p,d,t])=>p==='原本の暗号化・送信と明細準備'&&d===45&&t===45));
});

 test('確定差し替えは同じIDと新原本を保持し、再取込した暫定を保存層で拒否する',async()=>{
 const [a,b,mock,store]=drivers();await a.create(secret);
 const old={...statement(),confirmation:'provisional',sourceKind:'pdf',paymentDate:'2026-11-27'};
 const source=bytes=>({bytes:new Uint8Array(bytes),mime:'application/pdf'});
 await a.saveBatch([{id:'same-bill',statement:old,source:source([1,2])}]);await b.unlock(secret);
 const final={...old,confirmation:'confirmed',rows:[{...old.rows[0],merchant:'FINAL'}]};
 await a.saveBatch([{id:'same-bill',statement:final,source:source([3,4]),replace:true}]);
 const committed=structuredClone(a.records()[0]);assert.equal(committed.id,'same-bill');assert.equal(committed.statement.confirmation,'confirmed');assert.deepEqual(await a.original('same-bill'),new Uint8Array([3,4]));
 const writes=mock.calls.filter(x=>x==='year:2026').length;
 await assert.rejects(a.saveBatch([{id:'same-bill',statement:old,source:source([1,2]),replace:true}]),/確定明細/);
 b.setStatementConflictResolver(()=>true);await assert.rejects(b.saveBatch([{id:'same-bill',statement:{...old,rows:[{...old.rows[0],merchant:'STALE'}]},source:source([5,6]),replace:true}]),/確定明細/);
 await a.refresh();assert.deepEqual(a.records()[0],committed);assert.equal(mock.calls.filter(x=>x==='year:2026').length,writes);assert.ok(store.originals.size>=2);
 await assert.rejects(a.saveBatch([{id:'same-bill',statement:old,source:source([3,4]),replace:true,allowConfirmationRegression:true}]),/確定明細/);
 await a.saveBatch([{id:'same-bill',statement:old,source:source([1,2]),replace:true,allowConfirmationRegression:true}]);assert.equal(a.records()[0].statement.confirmation,'provisional');assert.deepEqual(await a.original('same-bill'),new Uint8Array([1,2]));
 });
 test('別端末の確定版に古い確定版の原本・取引を混合しない。独立明細は残る',async()=>{
 const [a,b,mock]=drivers();await a.create(secret);const original={...statement(),sourceKind:'pdf',paymentDate:'2026-11-27'};
 const source=n=>({bytes:new Uint8Array([n]),mime:'application/pdf'});
 await a.saveBatch([{id:'same-bill',statement:original,source:source(1)}]);await b.unlock(secret);
 const newer={...original,rows:[{...original.rows[0],merchant:'NEW'}]};await a.saveBatch([{id:'same-bill',statement:newer,source:source(2),replace:true}]);
 b.setStatementConflictResolver(()=>true);await assert.rejects(b.saveBatch([{id:'same-bill',statement:{...original,sourceName:'other'},source:source(3),replace:true}]),/差し替え元/);
 await assert.rejects(b.saveBatch([{id:'same-bill',statement:{...original,rows:[{...original.rows[0],merchantOverride:'STALE'}]}}]),/差し替え元/);
 await b.refresh();assert.deepEqual(await b.original('same-bill'),new Uint8Array([2]));assert.equal(b.records()[0].statement.rows[0].merchant,'NEW');
 await b.saveBatch([{id:'other-bill',statement:statement('2026-10')}]);await a.refresh();assert.equal(a.records().length,2);assert.deepEqual(await a.original('same-bill'),new Uint8Array([2]));
 });

 test('保存再開は同一明細のPDF原本差し替えも照合し、旧原本だけでは成功扱いしない',async()=>{
 const [a,,mock]=drivers();await a.create(secret);const bill={...statement(),sourceKind:'pdf',paymentDate:'2026-11-27'};const source=n=>({bytes:new Uint8Array([n]),mime:'application/pdf'});
 await a.saveBatch([{id:'same-bill',statement:bill,source:source(1)}]);mock.failYear='2026';
 await assert.rejects(a.saveBatch([{id:'same-bill',statement:bill,source:source(2),replace:true}]),/保存済みの可能性/);assert.equal(a.hasPendingYearBatch,true);assert.deepEqual(await a.original('same-bill'),new Uint8Array([1]));
 mock.failYear=null;assert.equal((await a.inspectPendingYearBatch())[0].status,'unsaved');await a.resumePendingYearBatch();assert.equal(a.hasPendingYearBatch,false);assert.deepEqual(await a.original('same-bill'),new Uint8Array([2]));assert.equal(a.records().length,1);
 });

test('PDF batch checks generation under its lock and both boundaries of final sync',async()=>{
  const [vault,,mock]=drivers();await vault.create(secret);
  await vault.saveBatch([{id:'existing',statement:statement('2026-10')}]);
  const reads=[];const read=mock.readFinanceIndex.bind(mock);
  mock.readFinanceIndex=async(fresh)=>{reads.push(fresh);return read();};
  await vault.saveBatch([{id:'pdf-new',statement:{...statement(),sourceKind:'pdf'},source:{bytes:new Uint8Array([37,80,68,70,1]),mime:'application/pdf'}}]);
  assert.deepEqual(reads,[true,true,true,true,true]); // Locked index feeds cross-year scope; writer upgrade and closing reads remain.
  assert.equal(vault.records().length,2);
});

test('generation is checked after lock acquisition before original upload',async()=>{
  const store={files:new Map(),originals:new Map(),legacyOriginals:new Map()};const mock=new MockGraph(store);
  const other=drivers();await other[0].create(secret);let switchAtAcquire=false;
  mock.acquireVaultMutation=async()=>{if(switchAtAcquire)mock.readFinanceIndex=()=>other[2].readFinanceIndex();return async()=>{};};
  const vault=new LiveVault(mock);await vault.create(secret);const read=mock.readFinanceIndex.bind(mock);switchAtAcquire=true;
  try{await assert.rejects(vault.saveBatch([{id:'new',statement:{...statement(),sourceKind:'pdf'},source:{bytes:new Uint8Array([37,80,68,70]),mime:'application/pdf'}}]),/現行世代/);}
  finally{mock.readFinanceIndex=read;}
  assert.equal(store.originals.size,0);assert.equal(vault.hasPendingYearBatch,false);
});

for(const count of [45,100])test(`Phase 3A-2: ${count}件の部分成功を読取りで分類し、完了年度を再送しない`,async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  const items=Array.from({length:count},(_,i)=>({id:`batch-${i}`,statement:statement(`${2018+Math.floor(i/12)}-${String(i%12+1).padStart(2,'0')}`)}));
  mock.failYear='2020';
  await assert.rejects(a.saveBatch(items),error=>error.name==='CloudWriteUncertainError');
  const writes=()=>mock.calls.filter(x=>!x.startsWith('read:'));
  const before=writes();const result=await a.inspectPendingYearBatch();
  assert.deepEqual(result.map(x=>x.id),items.map(x=>x.id));
  assert.equal(result.filter(x=>x.status==='saved').length,24);
  assert.equal(result.filter(x=>x.status==='unsaved').length,count-24);
  assert.deepEqual(writes(),before);assert.equal(a.hasPendingYearBatch,true);
  mock.failYear=null;await a.resumePendingYearBatch();
  assert.equal(a.records().length,count);assert.equal(a.hasPendingYearBatch,false);
  for(const year of ['2018','2019'])assert.equal(writes().filter(x=>x===`year:${year}`).length,1);
});

test('Phase 3A-2: 応答消失後の全件確認は書込みもロック取得もせず再開完了',async()=>{
  const [a,,mock]=drivers();await a.create(secret);const write=mock.writeYearVault.bind(mock);
  mock.writeYearVault=async(...args)=>{await write(...args);throw new Error('lost response');};
  await assert.rejects(a.saveBatch([{id:'saved',statement:statement()}]),error=>error.name==='CloudWriteUncertainError');
  const writes=mock.calls.filter(x=>!x.startsWith('read:'));
  assert.deepEqual((await a.inspectPendingYearBatch()).map(x=>x.status),['saved']);
  assert.equal(a.hasPendingYearBatch,true);
  // Another client holds the operation right: a read-only completion needs no write.
  const release=await mock.acquireVaultMutation();
  try{assert.deepEqual(await a.resumePendingYearBatch(),['saved']);}finally{await release();}
  assert.deepEqual(mock.calls.filter(x=>!x.startsWith('read:')),writes);
});

test('Phase 3A-2: 初回照合後に別端末が更新した明細はロック後の再照合で拒否',async()=>{
  const [a,b,mock]=drivers();await a.create(secret);await b.unlock(secret);
  mock.failYear='2026';await assert.rejects(a.saveBatch([{id:'race',statement:statement()}]),error=>error.name==='CloudWriteUncertainError');mock.failYear=null;
  const inspect=a.inspectPendingYearBatch.bind(a);let changed=false;
  a.inspectPendingYearBatch=async()=>{const result=await inspect();if(!changed){changed=true;await b.saveBatch([{id:'race',statement:statement('2026-11','other')}]);}return result;};
  await assert.rejects(a.resumePendingYearBatch(),/他の端末で明細が更新/);
  assert.equal(a.hasPendingYearBatch,true);assert.equal(a.records()[0].statement.rows[0].merchant,'other');
  assert.equal((await inspect())[0].status,'conflict');
});

test('Phase 3A-2: 書込み後に削除された新規IDは再送対象にしない',async()=>{
  const [a,b,mock]=drivers();await a.create(secret);const write=mock.writeYearVault.bind(mock);
  mock.writeYearVault=async(...args)=>{await write(...args);throw new Error('lost response');};
  await assert.rejects(a.saveBatch([{id:'deleted',statement:statement()}]),error=>error.name==='CloudWriteUncertainError');
  mock.writeYearVault=write;await b.unlock(secret);await b.delete('deleted');
  assert.equal((await a.inspectPendingYearBatch())[0].status,'conflict');
  await assert.rejects(a.resumePendingYearBatch(),/他の端末で明細が更新/);assert.equal(a.records().length,0);
});

test('Phase 3A-2: 照合の読取り失敗は再開情報を維持する',async()=>{
  const [a,,mock]=drivers();await a.create(secret);mock.failYear='2026';
  await assert.rejects(a.saveBatch([{id:'pending',statement:statement()}]),error=>error.name==='CloudWriteUncertainError');
  const read=mock.readFinanceIndex.bind(mock);mock.readFinanceIndex=async()=>{throw new Error('offline');};
  await assert.rejects(a.inspectPendingYearBatch(),/offline/);assert.equal(a.hasPendingYearBatch,true);
  mock.readFinanceIndex=read;mock.failYear=null;assert.equal((await a.inspectPendingYearBatch())[0].status,'unsaved');
  await a.resumePendingYearBatch();assert.equal(a.records().length,1);
});

// Synthetic timing and storage-call counts; no real Graph endpoints or financial data.
for(const count of [1,45,100])test(`Phase 4A: ${count}件の新規PDFと年度変更の保存呼出し`,async t=>{
  const [a,,mock,store]=drivers();await a.create(secret);
  const write=mock.writeYearVault.bind(mock);
  mock.writeYearVault=async(year,text,ref)=>{await write(year,text,ref);const file=mock.file('year',year);return {id:`year-${year}`,etag:`"${file.revision}"`};};
  const upload=mock.uploadDatedOriginal.bind(mock);
  mock.uploadDatedOriginal=async(...args)=>{await upload(...args);return {id:args[0],etag:'verified'};};
  const calls={index:0,list:0,read:0,write:0,upload:0,download:0};
  for(const [name,k] of Object.entries({readFinanceIndex:'index',listYearFiles:'list',readYearVault:'read',writeYearVault:'write',uploadDatedOriginal:'upload',downloadDatedOriginal:'download'})){
    const original=mock[name].bind(mock);mock[name]=async(...args)=>{calls[k]++;return original(...args);};
  }
  const measure=async(items)=>{for(const k of Object.keys(calls))calls[k]=0;const start=performance.now();await a.saveBatch(items);return {...calls,ms:Math.round(performance.now()-start)};};
  const items=Array.from({length:count},(_,i)=>({id:`perf-${i}`,statement:{...statement(`${2010+Math.floor(i/12)}-${String(i%12+1).padStart(2,'0')}`),sourceKind:'pdf'},source:{bytes:new Uint8Array([37,80,68,70,i]),mime:'application/pdf'}}));
  const inserted=await measure(items);
  const moved=await measure(a.records().map(r=>({id:r.id,statement:{...r.statement,billingMonth:String(Number(r.statement.billingMonth.slice(0,4))+20)+r.statement.billingMonth.slice(4)}})));
  const years=Math.ceil(count/12);t.diagnostic(JSON.stringify({count,inserted,moved}));
  assert.equal(inserted.write,years);assert.equal(inserted.upload,count);assert.equal(inserted.download,0);
  assert.equal(moved.write,years*2);assert.equal(moved.upload,0);assert.equal(moved.download,count);
  assert.equal(a.records().length,count);assert.equal(store.originals.size,count);
  for(const item of items)assert.deepEqual(await a.original(item.id),item.source.bytes);
  for(const [year,shard] of a.shards)if(Number(year)<2030){assert.equal(shard.document.records.length,0);assert.equal(shard.document.deleted.length,items.filter(x=>x.statement.billingMonth.startsWith(year)).length);}
});

// A grouped cleanup failure keeps the verified destinations and all unfinished old copies.
test('Phase 4A: 旧年度の一括整理を再開しても移動先を再送しない',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  const items=Array.from({length:5},(_,i)=>({id:`move-${i}`,statement:statement(`2025-0${i+1}`)}));
  await a.saveBatch(items);mock.failYear='2025';
  await assert.rejects(a.saveBatch(items.map(item=>({...item,statement:{...item.statement,billingMonth:item.statement.billingMonth.replace('2025','2026')}}))),/保存済みの可能性/);
  assert.deepEqual((await a.inspectPendingYearBatch()).map(r=>r.status),Array(5).fill('cleanup'));
  mock.failYear=null;mock.calls.length=0;await a.resumePendingYearBatch();
  assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2025']);
  assert.equal(a.shards.get('2025').document.records.length,0);
  assert.equal(a.shards.get('2025').document.deleted.length,5);
  assert.equal(a.records().length,5);assert.equal(a.hasPendingYearBatch,false);
});

// Phase 4B: count full editable snapshots, not just the wall-clock runtime.
test('Phase 4B: 保存準備・原本閲覧で全明細の編集用コピーを作らない',async t=>{
  const [a]=drivers();await a.create(secret);
  const bytes=new Uint8Array([37,80,68,70,4]);
  const items=Array.from({length:45},(_,i)=>({id:`copy-${i}`,statement:{...statement(`${2010+Math.floor(i/12)}-${String(i%12+1).padStart(2,'0')}`),sourceKind:'pdf',rows:Array.from({length:20},(_,j)=>({id:`r-${j}`,usedOn:'2026-11-01',merchant:'SYNTHETIC',amount:5}))},source:{bytes:new Uint8Array(bytes),mime:'application/pdf'}}));
  await a.saveBatch(items);
  const records=a.records.bind(a);let copies=0,rows=0;
  a.records=()=>{const result=records();copies++;rows+=result.reduce((n,r)=>n+r.statement.rows.length,0);return result;};
  const start=performance.now();for(let i=0;i<10;i++)assert.deepEqual(await a.original(`copy-${i}`),bytes);
  const original={copies,rows,ms:Math.round(performance.now()-start)};
  copies=0;rows=0;
  const edit={...records()[0].statement,statedTotal:100};
  await a.saveBatch([{id:'copy-0',statement:edit}]);
  const save={copies,rows};t.diagnostic(JSON.stringify({original,save}));
  assert.equal(original.copies,0);assert.equal(save.copies,1,'only the refresh return needs an editable full snapshot');
  assert.deepEqual(await a.original('copy-0'),bytes);
});

test('Phase 4B: 変更なしの同期は不変明細ビューを再利用し、更新・ロックで破棄する',async()=>{
  const [a,b]=drivers();await a.create(secret);await a.saveBatch([{id:'stable',statement:statement()}]);
  const before=a.readonlyRecords();await a.refresh();assert.strictEqual(a.readonlyRecords(),before);
  await b.unlock(secret);await b.saveBatch([{id:'other',statement:statement('2026-10')}]);
  await a.refresh();const changed=a.readonlyRecords();assert.notStrictEqual(changed,before);assert.equal(changed.length,2);
  const editable=a.records();editable[0].statement.rows[0].amount=999;assert.equal(changed[0].statement.rows[0].amount,100);
  a.lock();assert.equal(a.recordsViewCache,null);assert.throws(()=>a.readonlyRecords(),/ロック/);
});

// v2.0.3 recovery: the user's consent applies to exact remote copies, never to
// a newly conflicting record. All data are synthetic and encrypted in memory.
test('v2.0.3: mixed saved / unsaved / cleanup / conflict recovery excludes only the approved conflict',async()=>{
  const [a,b,mock]=drivers();await a.create(secret);
  await a.saveBatch([{id:'move',statement:statement('2024-02')}]);await b.unlock(secret);
  const items=[{id:'move',statement:statement('2025-02')},{id:'already',statement:statement('2026-01')},{id:'other-edit',statement:statement('2027-01','local')},{id:'remaining',statement:statement('2028-02')}];
  mock.failYear='2027';await assert.rejects(a.saveBatch(items),/保存済みの可能性/);mock.failYear=null;
  await b.saveBatch([{id:'other-edit',statement:statement('2027-01','remote')}]);
  assert.deepEqual((await a.inspectPendingYearBatch()).map(x=>x.status),['cleanup','saved','conflict','unsaved']);
  const before=mock.calls.filter(x=>x.startsWith('year:'));
  await assert.rejects(a.resumePendingYearBatch(async()=>false),/他の端末/);
  assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),before);
  assert.equal(a.hasPendingYearBatch,true);
  let approved=0,refreshes=0;
  const refresh=a.refresh.bind(a);a.refresh=async(...args)=>{refreshes++;return refresh(...args);};
  assert.deepEqual(await a.resumePendingYearBatch(async rows=>{approved++;assert.deepEqual(rows.filter(x=>x.status==='conflict').map(x=>x.id),['other-edit']);return true;}),['move','already','remaining']);
  assert.equal(approved,1);assert.equal(refreshes,2,'initial read and final sync only');
  assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')).slice(before.length),['year:2028','year:2024']);
  assert.equal(a.hasPendingYearBatch,false);assert.equal(a.records().find(x=>x.id==='other-edit').statement.rows[0].merchant,'remote');
  await a.saveBatch([{id:'next',statement:statement('2026-03')}]);assert.equal(a.records().length,5);assert.equal(a.shards.get('2024').document.records.length,0);
});

test('v2.0.3: a new remote ID for the same month is a conflict, not an endless retry',async()=>{
  const [a,b,mock]=drivers();await a.create(secret);await b.unlock(secret);
  mock.failYear='2026';await assert.rejects(a.saveBatch([{id:'local-only',statement:statement()}]),/保存済みの可能性/);mock.failYear=null;
  await b.saveBatch([{id:'remote-only',statement:statement('2026-11','remote')}]);
  assert.equal((await a.inspectPendingYearBatch())[0].status,'conflict');
  const writes=mock.calls.filter(x=>x.startsWith('year:'));
  assert.deepEqual(await a.resumePendingYearBatch(async()=>true),[]);
  assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),writes);
  assert.equal(a.hasPendingYearBatch,false);assert.deepEqual(a.records().map(x=>x.id),['remote-only']);
});

test('v2.0.3: a changed conflict after consent requires a new confirmation, without writing',async()=>{
  const [a,b,mock]=drivers();await a.create(secret);await b.unlock(secret);
  mock.failYear='2026';await assert.rejects(a.saveBatch([{id:'race',statement:statement('2026-11','local')},{id:'remaining',statement:statement('2026-12')}]),/保存済みの可能性/);mock.failYear=null;
  await b.saveBatch([{id:'race',statement:statement('2026-11','remote')}]);
  await assert.rejects(a.resumePendingYearBatch(async()=>{await b.saveBatch([{id:'race',statement:statement('2026-11','new remote')}]);return true;}),/他の端末/);
  assert.equal(a.hasPendingYearBatch,true);assert.equal(a.records().some(x=>x.id==='remaining'),false);
  assert.deepEqual(await a.resumePendingYearBatch(async()=>true),['remaining']);
  assert.equal(a.records().find(x=>x.id==='race').statement.rows[0].merchant,'new remote');
});

test('v2.0.3: failure at final sync preserves the plan and retry never resends confirmed writes',async()=>{
  const [a,,mock]=drivers();await a.create(secret);
  mock.failYear='2026';await assert.rejects(a.saveBatch([{id:'retry',statement:statement()}]),/保存済みの可能性/);mock.failYear=null;
  const refresh=a.refresh.bind(a);let reads=0;
  a.refresh=async(...args)=>{if(++reads===2)throw new Error('synthetic final sync outage');return refresh(...args);};
  await assert.rejects(a.resumePendingYearBatch(),error=>error.name==='CloudWriteUncertainError');
  assert.equal(a.hasPendingYearBatch,true);assert.equal(mock.calls.filter(x=>x==='year:2026').length,1);
  a.refresh=refresh;assert.deepEqual(await a.resumePendingYearBatch(),['retry']);
  assert.equal(mock.calls.filter(x=>x==='year:2026').length,1);assert.equal(a.hasPendingYearBatch,false);
});

test('v2.0.3: a deleted pending ID can be explicitly excluded and is never resurrected',async()=>{
  const [a,b,mock]=drivers();await a.create(secret);const write=mock.writeYearVault.bind(mock);
  mock.writeYearVault=async(...args)=>{await write(...args);throw new Error('lost response');};
  await assert.rejects(a.saveBatch([{id:'gone',statement:statement()}]),error=>error.name==='CloudWriteUncertainError');
  mock.writeYearVault=write;await b.unlock(secret);await b.delete('gone');
  assert.deepEqual(await a.resumePendingYearBatch(async rows=>{assert.equal(rows[0].status,'conflict');return true;}),[]);
  assert.equal(a.records().length,0);assert.equal(a.hasPendingYearBatch,false);
});

test('Phase B: upload without a receipt still requires original download and decrypt',async()=>{
  const [a,,mock,store]=drivers();await a.create(secret);
  const bytes=new Uint8Array([37,80,68,70]);const item={id:'no-receipt',statement:{...statement(),sourceKind:'pdf'},source:{bytes,mime:'application/pdf'}};
  const download=mock.downloadDatedOriginal.bind(mock);let reads=0;
  mock.downloadDatedOriginal=async()=>{reads++;throw new Error('original not available');};
  await assert.rejects(a.saveBatch([item]),/PDF原本の存在と復号/);assert.equal(a.records().length,0);assert.equal(store.files.has('year:2026'),false);assert.equal(reads,1);
  mock.downloadDatedOriginal=async(...args)=>{reads++;return download(...args);};
  await a.saveBatch([item]);assert.equal(reads,3,'retry collision and new reference still checked');assert.deepEqual(await a.original(item.id),bytes);
});
test('Phase B: a conflicting immutable original is never accepted as an upload receipt',async()=>{
  const [a,,mock,store]=drivers();await a.create(secret);
  const upload=mock.uploadDatedOriginal.bind(mock);
  mock.uploadDatedOriginal=async(id,text,month)=>{await upload(id,text+'different',month);throw new GraphError(409,'conflict');};
  await assert.rejects(a.saveBatch([{id:'collision',statement:{...statement(),sourceKind:'pdf'},source:{bytes:new Uint8Array([1]),mime:'application/pdf'}}]),/識別子が既存ファイルと衝突/);
  assert.equal(store.files.has('year:2026'),false);
});
test('Phase B: upload proof is not reused in a later operation when moving a PDF reference',async()=>{
  const [a,,mock,store]=drivers();await a.create(secret);
  const upload=mock.uploadDatedOriginal.bind(mock);
  mock.uploadDatedOriginal=async(...args)=>{await upload(...args);return {id:args[0],etag:'verified'};};
  const item={id:'scoped-proof',statement:{...statement(),sourceKind:'pdf'},source:{bytes:new Uint8Array([1,2]),mime:'application/pdf'}};
  await a.saveBatch([item]);store.originals.clear();
  await assert.rejects(a.saveBatch([{id:item.id,statement:{...item.statement,billingMonth:'2027-01'}}]),/PDF原本の存在と復号/);
  assert.equal(a.records()[0].statement.billingMonth,'2026-11');assert.equal(store.files.has('year:2027'),false);
});

test('H201: interrupted move after restart preserves both copies, excludes both and resolves the explicitly chosen year',async()=>{
 const [a,,mock,store]=drivers();await a.create(secret);
 const initial={...statement('2025-11'),paymentDate:'2025-11-27',rows:[{id:'row-a',usedOn:'2025-10-01',merchant:'SAMPLE',amount:100}]};
 await a.saveBatch([{id:'move-restart',statement:initial}]);
 const next={...initial,billingMonth:'2026-11',paymentDate:'2026-11-27',statedTotal:200,rows:[{...initial.rows[0],amount:200}]};
 mock.failYear='2025';await assert.rejects(a.saveBatch([{id:'move-restart',statement:next}]),/保存済みの可能性/);mock.failYear=null;
 a.lock();const restarted=new LiveVault(mock);await restarted.unlock(secret);
 const reviewed=restarted.yearConflictCopies('move-restart');assert.deepEqual(reviewed.map(x=>x.year),['2025','2026']);
 assert.equal(restarted.records().length,2);assert.equal(restarted.hasYearConflict('move-restart'),true);
 const {confirmedRecords}=await import('../dist/src/importers/batch-policy.js');assert.equal(confirmedRecords(restarted.readonlyRecords()).length,0);
 await assert.rejects(restarted.delete('move-restart'),/年度間/);await assert.rejects(restarted.saveBatch([{id:'move-restart',statement:next}]),/年度間/);await assert.rejects(restarted.original('move-restart'),/年度間/);
 const before=store.files.get('year:2025');
 // Unrelated edits in a reviewed shard invalidate the user's old approval.
 store.files.set('year:2025',{...before,revision:before.revision+1});const writes=mock.calls.filter(x=>x.startsWith('year:')).length;
 await assert.rejects(restarted.resolveYearConflict('move-restart','2026',reviewed),/別端末で変更/);assert.equal(mock.calls.filter(x=>x.startsWith('year:')).length,writes);
 await restarted.refresh();const current=restarted.yearConflictCopies('move-restart');
 mock.failYear='2025';await assert.rejects(restarted.resolveYearConflict('move-restart','2026',current),/復旧結果/);mock.failYear=null;
 await restarted.refresh();assert.equal(restarted.records().length,2);
 await restarted.resolveYearConflict('move-restart','2026',restarted.yearConflictCopies('move-restart'));
 assert.equal(restarted.records().length,1);assert.equal(restarted.records()[0].statement.statedTotal,200);assert.equal(restarted.hasYearConflict('move-restart'),false);
 const reopened=new LiveVault(mock);await reopened.unlock(secret);assert.deepEqual(reopened.records(),restarted.records());
});

test('M201: final metadata detects a change to an earlier year and keeps the old snapshot',async()=>{
 const [a,b,mock,store]=drivers();await a.create(secret);await a.saveBatch([{id:'early',statement:statement('2025-11')},{id:'late',statement:statement('2026-11')}]);await b.unlock(secret);
 const original=b.readonlyRecords();const list=mock.listYearFiles.bind(mock);let calls=0;
 mock.listYearFiles=async()=>{if(++calls===2){const old=store.files.get('year:2025');store.files.set('year:2025',{...old,revision:old.revision+1});}return list();};
 await assert.rejects(b.refresh(),/取得中にOneDrive保管庫が更新/);assert.strictEqual(b.readonlyRecords(),original);
 mock.listYearFiles=list;await b.refresh();assert.equal(b.records().length,2);
});

test('M201: an active foreign save prevents ordinary refresh from publishing its intermediate snapshot',async()=>{
 const [a,b,mock]=drivers();await a.create(secret);await b.unlock(secret);const prior=b.readonlyRecords();
 mock.inspectVaultMutationLock=async()=>({state:'present',createdAt:null});
 await assert.rejects(b.refresh(),/保存操作が進行中/);assert.strictEqual(b.readonlyRecords(),prior);
 let probes=0;mock.inspectVaultMutationLock=async()=>({state:++probes===1?'present':'absent',createdAt:null});
 await b.refresh();assert.equal(probes,3);assert.equal(b.recoveryOnly,false);
});

test('M201: unlocking under a residual marker authenticates only for recovery, never publishes intermediate finances',async()=>{
 const [a,,mock]=drivers();await a.create(secret);await a.saveBatch([{id:'previous',statement:statement()}]);
 mock.inspectVaultMutationLock=async()=>({state:'present',createdAt:null});
 const reopened=new LiveVault(mock);await reopened.unlock(secret);assert.equal(reopened.unlocked,true);assert.equal(reopened.recoveryOnly,true);assert.deepEqual(reopened.records(),[]);
 const before=mock.calls.filter(x=>x.startsWith('year:')).length;
 await assert.rejects(reopened.saveBatch([{id:'blocked',statement:statement('2027-01')}]),/復旧/);
 assert.equal(mock.calls.filter(x=>x.startsWith('year:')).length,before);
 mock.inspectVaultMutationLock=async()=>({state:'absent',createdAt:null});await reopened.refresh();assert.equal(reopened.recoveryOnly,false);assert.equal(reopened.records()[0].id,'previous');
});

test('M203: encrypted originals cannot be substituted; digest survives ordinary edit and year movement',async()=>{
  const [a,b,,store]=drivers();await a.create(secret);
  const bytes=new Uint8Array([37,80,68,70,11]),other=new Uint8Array([37,80,68,70,22]);
  await a.saveBatch([{id:'pdf-a',statement:{...statement('2026-11'),sourceKind:'pdf'},source:{bytes,mime:'application/pdf'}},{id:'pdf-b',statement:{...statement('2026-10'),sourceKind:'pdf'},source:{bytes:other,mime:'application/pdf'}}]);
  const first=a.records().find(r=>r.id==='pdf-a'),second=a.records().find(r=>r.id==='pdf-b');
  assert.match(first.originalSha256,/^[a-f0-9]{64}$/);assert.notEqual(first.originalSha256,second.originalSha256);
  assert.ok(!store.files.get('year:2026').text.includes(first.originalSha256));
  const key=`${first.originalMonth}:${first.originalId}`,otherKey=`${second.originalMonth}:${second.originalId}`,original=store.originals.get(key);
  store.originals.set(key,store.originals.get(otherKey));
  await assert.rejects(a.original('pdf-a'),/一致しません/);assert.equal(store.originals.size,2);
  store.originals.set(key,original);
  const edited=structuredClone(first.statement);edited.billingMonth='2027-01';
  await a.saveBatch([{id:'pdf-a',statement:edited}]);await b.unlock(secret);
  assert.equal(b.records().find(r=>r.id==='pdf-a').originalSha256,first.originalSha256);
  assert.deepEqual(await b.original('pdf-a'),bytes);
});

test('M203: refresh refuses known PDF digest downgrade by an old writer in the same session',async()=>{
  const [a,,,store]=drivers();await a.create(secret);
  await a.saveBatch([{id:'pdf',statement:{...statement(),sourceKind:'pdf'},source:{bytes:new Uint8Array([7,8]),mime:'application/pdf'}}]);
  const record=a.records()[0],key=a.verifiedBrowserKey();
  const old=structuredClone(record);delete old.originalSha256;
  const cipher=await encryptDocument({...emptyDocument(),records:[old]},key.key,key.salt);
  const remote=store.files.get('year:2026');store.files.set('year:2026',{text:cipher,revision:remote.revision+1});
  await assert.rejects(a.refresh(),/検証情報が変更または消失/);
  assert.equal(a.records()[0].originalSha256,record.originalSha256);
});

test('H201 integration: stale clients cannot edit or delete an ID with a remote cross-year conflict',async()=>{
  const [a,b,mock,store]=drivers();await a.create(secret);
  const old=statement('2025-11');await a.saveBatch([{id:'stale-move',statement:old}]);await b.unlock(secret);
  mock.failYear='2025';await assert.rejects(a.saveBatch([{id:'stale-move',statement:statement('2026-11')}]),/保存済みの可能性/);mock.failYear=null;
  const before=structuredClone(store.files),writes=mock.calls.filter(x=>x.startsWith('year:')).length;
  await assert.rejects(b.saveBatch([{id:'stale-move',statement:{...old,sourceName:'stale edit'}}]),/年度間/);
  await assert.rejects(b.delete('stale-move'),/年度間/);
  assert.equal(mock.calls.filter(x=>x.startsWith('year:')).length,writes);assert.deepEqual(store.files,before);
  await b.refresh();assert.equal(b.yearConflictCopies('stale-move').length,2);
});
test('H201 integration: a stale move must not remove a remotely edited source or resurrect a completed move',async()=>{
  const [a,b,mock,store]=drivers();await a.create(secret);
  const old=statement('2025-11');await a.saveBatch([{id:'move-guard',statement:old}]);await b.unlock(secret);
  await a.saveBatch([{id:'move-guard',statement:{...old,sourceName:'remote edit'}}]);
  const before=structuredClone(store.files);
  await assert.rejects(b.saveBatch([{id:'move-guard',statement:statement('2026-11')}]),/移動元の明細/);
  assert.deepEqual(store.files,before);await a.saveBatch([{id:'move-guard',statement:statement('2026-11')}]);
  const after=structuredClone(store.files);
  b.setStatementConflictResolver(()=>true);
  await assert.rejects(b.saveBatch([{id:'move-guard',statement:{...old,sourceName:'stale edit'}}]),/年度間/);
  await assert.rejects(b.delete('move-guard'),/年度間/);
  assert.deepEqual(store.files,after);await b.refresh();assert.equal(b.records().length,1);assert.equal(b.records()[0].statement.billingMonth,'2026-11');
});

test('M203 integration: writer compatibility fence upgrades only on new metadata and is retained across year registration',async()=>{
 const [a,b,mock,store]=drivers();await a.create(secret);
 const initial=await mock.readFinanceIndex();assert.equal(JSON.parse(initial.text).format,'finance-cloud-index-envelope-v3');
 await b.unlock(secret);await b.refresh();assert.deepEqual(await mock.readFinanceIndex(),initial);
 await a.saveBatch([{id:'new-digest',statement:{...statement(),sourceKind:'pdf'},source:{bytes:new Uint8Array([37,80,68,70]),mime:'application/pdf'}}]);
 const upgraded=await mock.readFinanceIndex();assert.equal(JSON.parse(upgraded.text).format,'finance-cloud-index-envelope-v4');
 // A client implementing the preceding index format cannot proceed through its generation guard.
 const oldIndexParser=text=>{const v=JSON.parse(text);if(!['finance-cloud-index-envelope-v1','finance-cloud-index-envelope-v2','finance-cloud-index-envelope-v3'].includes(v.format))throw new Error('old format');return v;};
 assert.throws(()=>oldIndexParser(upgraded.text),/old format/);
 const writes=mock.calls.filter(x=>x==='index:finance').length;
 await b.saveBatch([{id:'other-year',statement:statement('2027-01')}]);assert.equal(JSON.parse((await mock.readFinanceIndex()).text).format,'finance-cloud-index-envelope-v4');
 assert.equal(mock.calls.filter(x=>x==='index:finance').length,writes+1,'only register the new year; do not repeat the compatibility upgrade');
 const reopened=new LiveVault(mock);await reopened.unlock(secret);assert.equal(reopened.records().length,2);assert.equal(store.originals.size,1);
});

test('H201: denied ordinary edit in mixed PDF batch never uploads the new original',async()=>{
 const [a,b,mock,store]=drivers();await a.create(secret);
 const initial=statement('2027-01','initial');await a.saveBatch([{id:'conflict-edit',statement:initial}]);await b.unlock(secret);
 await a.saveBatch([{id:'conflict-edit',statement:statement('2027-01','remote')}]);
 const before=structuredClone(store.files),originals=structuredClone(store.originals);let called=0;
 b.setStatementConflictResolver(()=>{called++;return false;});
 await assert.rejects(b.saveBatch([{id:'new-pdf',statement:{...statement('2026-11'),sourceKind:'pdf'},source:{bytes:new Uint8Array([37,80,68,70]),mime:'application/pdf'}},{id:'conflict-edit',statement:statement('2027-01','local')}]),/中止/);
 assert.equal(called,1);assert.deepEqual(store.files,before);assert.deepEqual(store.originals,originals);assert.equal(b.hasPendingYearBatch,false);
});


test('v2.2.1: existing-year edit and delete reuse the locked scope and retain the final metadata fence',async()=>{
 const [a,b,mock,store]=drivers();await a.create(secret);
 await a.saveBatch([{id:'old',statement:statement('2025-10')},{id:'edit',statement:statement('2026-11')}]);
 // Inspect via production vault's operation lease.
 const calls=[];const list=mock.listYearFiles.bind(mock),index=mock.readFinanceIndex.bind(mock);
 mock.listYearFiles=async()=>{calls.push(['list',!!a.activeMutation]);return list();};
 mock.readFinanceIndex=async(...args)=>{calls.push(['index',!!a.activeMutation]);return index(...args);};
 mock.inspectVaultMutationLock=async()=>{calls.push(['lock-inspect',!!a.activeMutation]);return {state:'absent',createdAt:null};};
 mock.readFinanceMetadata=async kind=>{calls.push([`metadata:${kind}`,!!a.activeMutation]);return kind==='index'?index():null;};
 mock.writeYearVault=async function(year,text,ref){this.write('year',year,text,ref);return {id:`year-${year}`,etag:`"${this.file('year',year).revision}"`};};
 await b.unlock(secret);await b.saveBatch([{id:'remote',statement:statement('2025-12')}]);calls.length=0;
 await a.saveBatch([{id:'edit',statement:statement('2026-11','changed')}]);
 assert.deepEqual(a.records().map(x=>x.id).sort(),['edit','old','remote']);
 assert.equal(calls.filter(([kind])=>kind==='list').length,2); // scope + closing fence; no second body read
 assert.equal(calls.filter(([kind])=>kind==='index').length,2); // preflight + locked generation; no third body read
 assert.equal(calls.filter(([kind])=>kind==='lock-inspect').length,0);
 assert.deepEqual(calls.filter(([kind])=>kind.startsWith('metadata:')), [['metadata:index',true],['metadata:rules',true],['metadata:assets',true]]);
 calls.length=0;await a.delete('edit');assert.deepEqual(a.records().map(x=>x.id).sort(),['old','remote']);
 assert.equal(calls.filter(([kind])=>kind==='list').length,2);assert.equal(calls.filter(([kind])=>kind==='lock-inspect').length,0);
 assert.ok(store.files.has('year:2026'));
});

test('v2.2.1: changed unrelated shard during closing fence is not published as a successful sync',async()=>{
 const [a,,mock,store]=drivers();await a.create(secret);
 await a.saveBatch([{id:'old',statement:statement('2025-10')},{id:'edit',statement:statement('2026-11')}]);
 const original=a.records().find(x=>x.id==='old');const list=mock.listYearFiles.bind(mock);let count=0;
 mock.listYearFiles=async()=>{if(++count===2){const old=store.files.get('year:2025');store.files.set('year:2025',{...old,revision:old.revision+1});}return list();};
 await a.saveBatch([{id:'edit',statement:statement('2026-11','changed')}]);
 assert.match(a.takeMutationWarning(),/保存は確認できましたが/);
 assert.deepEqual(a.records().find(x=>x.id==='old'),original);assert.equal(a.records().find(x=>x.id==='edit').statement.rows[0].merchant,'changed');
});

test('existing-year batch reuses locked index and scope but keeps closing fence',async()=>{
 const [a,,mock,store]=drivers();await a.create(secret);
 await a.saveBatch([{id:'a',statement:statement('2025-10')},{id:'b',statement:statement('2026-11')}]);
 const calls={index:0,list:0,fence:0},index=mock.readFinanceIndex.bind(mock),list=mock.listYearFiles.bind(mock);
 mock.readFinanceIndex=async()=>{calls.index++;return index();};
 mock.listYearFiles=async()=>{calls.list++;return list();};
 mock.readFinanceMetadata=async kind=>{if(kind==='index'){calls.fence++;return index();}return null;};
 mock.writeYearVault=async function(year,text,ref){this.write('year',year,text,ref);return {id:`year-${year}`,etag:`"${this.file('year',year).revision}"`};};
 await a.saveBatch([{id:'a',statement:statement('2025-10','edit-a')},{id:'b',statement:statement('2026-11','edit-b')}]);
 assert.deepEqual(calls,{index:1,list:2,fence:1});
 assert.deepEqual(a.records().map(x=>x.statement.rows[0].merchant).sort(),['edit-a','edit-b']);
 calls.index=calls.list=calls.fence=0;
 mock.listYearFiles=async()=>{if(++calls.list===2){const old=store.files.get('year:2025');store.files.set('year:2025',{...old,revision:old.revision+1});}return list();};
 await a.saveBatch([{id:'a',statement:statement('2025-10','edit-a2')},{id:'b',statement:statement('2026-11','edit-b2')}]);
 assert.match(a.takeMutationWarning(),/保存は確認できましたが/);assert.equal(calls.fence,1);
});

const perfPdf=(id,month,bytes=new Uint8Array([37,80,68,70,Number(month.slice(-2))]))=>({id,statement:{...statement(month),sourceKind:'pdf',paymentDate:month+'-27'},source:{bytes,mime:'application/pdf'}});
const perfDeferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};

test('PDF batch overlaps at most two independent uploads, then commits in order and reuses shared original',async()=>{
 const [a,,mock,store]=drivers();await a.create(secret);
 const items=[perfPdf('p1','2026-01'),perfPdf('p2','2026-02'),perfPdf('p3','2026-03')];
 const shared=perfPdf('p4','2026-04',items[0].source.bytes);items.push(shared);
 const firstTwo=perfDeferred(),release=perfDeferred();let active=0,max=0,started=0;
 const upload=mock.uploadDatedOriginal.bind(mock);mock.uploadDatedOriginal=async(...args)=>{
   const order=++started;max=Math.max(max,++active);if(started===2)firstTwo.resolve();
   try{if(order<=2)await release.promise;await upload(...args);return {id:args[0],etag:'verified'};}finally{active--;}
 };
 const write=mock.writeYearVault.bind(mock);mock.writeYearVault=async(...args)=>{assert.equal(active,0);assert.equal(started,3);return write(...args);};
 const saving=a.saveBatch(items);await firstTwo.promise;assert.equal(active,2);assert.equal(store.files.has('year:2026'),false);
 release.resolve();assert.deepEqual(await saving,items.map(x=>x.id));assert.equal(max,2);assert.equal(store.originals.size,3);
 for(const item of items)assert.deepEqual(await a.original(item.id),item.source.bytes);
});

test('failed parallel PDF upload stops dispatch and waits for the other upload before releasing the lock',async()=>{
 const [a,b,mock,store]=drivers();await a.create(secret);await b.unlock(secret);
 const both=perfDeferred(),fail=perfDeferred(),finish=perfDeferred(),failed=perfDeferred();let started=0;
 const upload=mock.uploadDatedOriginal.bind(mock);mock.uploadDatedOriginal=async(...args)=>{
   const i=++started;if(i===2)both.resolve();
   if(i===1){await fail.promise;failed.resolve();throw Error('synthetic upload failure');}
   await finish.promise;await upload(...args);return {id:args[0],etag:'verified'};
 };
 const items=[perfPdf('p1','2026-01'),perfPdf('p2','2026-02'),perfPdf('p3','2026-03')];
 const saving=a.saveBatch(items);const rejected=assert.rejects(saving,/synthetic upload failure/);
 await both.promise;fail.resolve();await failed.promise;await new Promise(r=>setTimeout(r,0));
 assert.equal(started,2);assert.ok(a.activeMutation);assert.equal(store.files.has('year:2026'),false);
 finish.resolve();await rejected;assert.equal(a.activeMutation,null);assert.equal(started,2);assert.equal(a.records().length,0);
 mock.uploadDatedOriginal=upload;await a.saveBatch(items);assert.equal(store.originals.size,3);assert.equal(a.records().length,3);
});

test('cold unlock and refresh retain the lock-free boundary and final metadata fence',async()=>{
 const [a,b,mock]=drivers();await a.create(secret);await a.saveBatch([{id:'saved',statement:statement()}]);
 const events=[];const list=mock.listYearFiles.bind(mock);
 mock.listYearFiles=async(fresh,download)=>{events.push(download?'cold-list':'closing-list');return list();};
 mock.inspectVaultMutationLock=async()=>{events.push('lock');return {state:'absent',createdAt:null};};
 await b.unlock(secret);assert.deepEqual(events,['cold-list','lock','closing-list','lock']);
 events.length=0;await b.refresh();assert.deepEqual(events,['closing-list','lock','closing-list','lock']);
 let probes=0;mock.inspectVaultMutationLock=async()=>({state:++probes===2?'present':'absent',createdAt:null});
 await b.refresh();assert.equal(probes,4);assert.equal(b.records()[0].id,'saved');
 // Reuse a prefetched index only for the first attempt. A new year is committed while waiting.
 const savedKey=b.verifiedBrowserKey(),initial=await mock.readFinanceIndex();b.lock();
 let checks=0;const inspect=async()=>{
  if(++checks===1){
   mock.inspectVaultMutationLock=async()=>({state:'absent',createdAt:null});
   try{await a.saveBatch([{id:'new-year',statement:statement('2027-01')}]);}finally{mock.inspectVaultMutationLock=inspect;}
   return {state:'present',createdAt:null};
  }
  return {state:'absent',createdAt:null};
 };mock.inspectVaultMutationLock=inspect;
 await b.unlockBrowserKey(savedKey,initial);assert.equal(b.recoveryOnly,false);assert.deepEqual(b.records().map(x=>x.id).sort(),['new-year','saved']);
 assert.equal(checks,3);
});

test('existing-year PDF batch reuses the asset verification performed in its own write lease',async()=>{
 const [a,,mock]=drivers();await a.create(secret);await a.saveBatch([perfPdf('initial','2026-01')]);
 const calls={assets:0,rules:0,fence:0};mock.readAssetSettings=async()=>{calls.assets++;return null;};mock.readMerchantRules=async()=>{calls.rules++;return null;};
 const index=mock.readFinanceIndex.bind(mock);
 mock.readFinanceMetadata=async kind=>{if(kind==='assets')calls.fence++;return kind==='index'?index():null;};
 await a.saveBatch([perfPdf('next','2026-02'),perfPdf('more','2026-03')]);
 assert.deepEqual(calls,{assets:1,rules:0,fence:1});assert.equal(a.records().length,3);
});

test('targeted post-save sync reads changed rules and repeats the metadata fence, not unchanged asset bodies',async()=>{
 const [a,,mock]=drivers();await a.create(secret);await a.saveBatch([perfPdf('initial','2026-01')]);
 const {encryptRules}=await import('../dist/src/cloud/cloud-crypto.js');
 const {emptyRules}=await import('../dist/src/cloud/merchant-rules.js');
 const remote={...emptyRules(),rules:[{id:'external-rule',pattern:'SHOP',displayName:'REMOTE',mode:'exact',priority:100,enabled:true,cardId:null,categoryId:null}]};
 const file={id:'rules-file',etag:'2',text:await encryptRules(remote,a.key,a.salt)};
 const calls={assets:0,rules:0,fence:0};mock.readMerchantRules=async()=>{calls.rules++;return file;};mock.readAssetSettings=async()=>{calls.assets++;return null;};
 const index=mock.readFinanceIndex.bind(mock);mock.readFinanceMetadata=async kind=>{if(kind==='index'){calls.fence++;return index();}return kind==='rules'?file:null;};
 await a.saveBatch([perfPdf('next','2026-02'),perfPdf('more','2026-03')]);
 assert.deepEqual(calls,{assets:1,rules:1,fence:2});assert.equal(a.merchantRules()[0].displayName,'REMOTE');assert.equal(a.takeMutationWarning(),null);
});

test('confirmation-only save reuses its locked year snapshot, keeps closing fence and leaves original rows intact',async()=>{
 const [a,b,mock]=drivers();await a.create(secret);
 const prior={...statement(),paymentDate:'2026-11-27',confirmation:'provisional'};
 await a.saveBatch([{id:'confirm-only',statement:prior}]);
 const calls={index:0,list:0,year:0,fence:0,assets:0};const index=mock.readFinanceIndex.bind(mock),list=mock.listYearFiles.bind(mock),read=mock.readYearVault.bind(mock);
 mock.readFinanceIndex=async()=>{calls.index++;return index();};mock.listYearFiles=async()=>{calls.list++;if(calls.list===1){await Promise.resolve();assert.equal(calls.assets,1,"asset and year observations overlap under the lease");}return list();};mock.readYearVault=async year=>{calls.year++;return read(year);};
 mock.readAssetSettings=async()=>{calls.assets++;return null;};
 mock.readFinanceMetadata=async kind=>{if(kind==='index'){calls.fence++;return index();}return null;};
 mock.writeYearVault=async function(year,text,ref){this.write('year',year,text,ref);return {id:`year-${year}`,etag:`"${this.file('year',year).revision}"`};};
 const confirmed={...prior,confirmation:'confirmed'};
 await a.saveBatch([{id:'confirm-only',statement:confirmed}]);
 assert.deepEqual(calls,{index:1,list:2,year:0,fence:1,assets:1});
 assert.deepEqual(a.records()[0].statement,confirmed);
 await b.unlock(secret);assert.deepEqual(b.records()[0].statement,confirmed);
});

test('confirmation-only rejects a conditional write conflict without reusing a stale locked snapshot',async()=>{
 const [a,,mock]=drivers();await a.create(secret);
 const prior={...statement(),confirmation:'provisional'};await a.saveBatch([{id:'confirm-conflict',statement:prior}]);
 let attempts=0;mock.writeYearVault=async()=>{attempts++;throw new GraphError(412,'preconditionFailed');};
 await assert.rejects(a.saveBatch([{id:'confirm-conflict',statement:{...prior,confirmation:'confirmed'}}]),/確定する明細が更新/);
 assert.equal(attempts,1);assert.equal(a.records()[0].statement.confirmation,'provisional');assert.equal(a.hasPendingYearBatch,false);
});

// Real encryption/decryption and the production reader, with a synthetic Graph
// directory. The SPA remains full-read until its consumers are scope-aware.
test('scoped year reader: cold legacy discovery, selective reads, stale hints and all-year closing fence',async()=>{
 const [, ,mock]=drivers();
 const salt=freshSalt(),key=await deriveCloudKey(secret,salt);
 const years=Array.from({length:10},(_,i)=>String(2017+i));
 const docFor=(year,changes={})=>({...emptyDocument(),records:[{id:`bill-${year}`,statement:{...statement(`${year}-07`),paymentDate:`${year}-07-27`,rows:[{id:'r',usedOn:`${year}-06-15`,merchant:'fixture',amount:100}],...changes}}]});
 for(const year of years)await mock.writeYearVault(year,await encryptDocument(docFor(year),key,salt),null);
 await mock.writeFinanceIndex(await encryptIndex({format:'finance-cloud-index-v1',years},key,salt),null);
 const selection={years:['2025','2026'],periods:[{first:'2025-01',last:'2026-12'}]};
 const cold=new LiveVault(mock);mock.calls=[];
 const legacy=await cold.readYearSnapshot(key,salt,undefined,()=>{},selection);
 assert.equal(legacy.documents.size,10);assert.equal(legacy.index.coverage.length,10);
 assert.equal(mock.calls.filter(x=>x.startsWith('read:')).length,10);
 // Viewing a legacy index reconstructs authenticated hints in memory without any write.
 await cold.unlock(secret);mock.calls=[];
 const same=cold.readDisplayYears(selection),parallel=cold.readDisplayYears(selection);
 assert.equal(same,parallel);
 const view=await same;assert.equal(view.availableYears.length,10);assert.equal(view.loadedYears.length,2);
 assert.equal(cold.records().length,10);assert.ok(Object.isFrozen(view.records[0].statement));
 assert.deepEqual(mock.calls,[]);
 const persisted=await decryptIndex(parseIndexEnvelope((await mock.readFinanceIndex()).text),key);
 assert.equal(persisted.coverage,undefined);
 // Seed authenticated hints to exercise cold selective reads independently.
 await mock.writeFinanceIndex(await encryptIndex(legacy.index,key,salt),await mock.readFinanceIndex());
 mock.calls=[];const cached=await cold.readDisplayYears(selection);
 assert.deepEqual(cached.loadedYears,['2025','2026']);assert.equal(cached.records.length,2);
 assert.deepEqual(mock.calls,[]);assert.equal(cold.records().length,10);
 // A display-only read can observe a newer remote year without silently
 // advancing the existing full editor baseline; subsequent reads reuse it.
 const beforeEdit=cold.records().find(r=>r.id==='bill-2025');
 const ref2025=await mock.readYearVault('2025');
 await mock.writeYearVault('2025',await encryptDocument(docFor('2025',{confirmation:'provisional'}),key,salt),ref2025);
 const latest=await cold.readDisplayYears(selection);
 assert.equal(latest.records.find(r=>r.id==='bill-2025').statement.confirmation,'provisional');
 assert.deepEqual(cold.records().find(r=>r.id==='bill-2025'),beforeEdit);
 mock.calls=[];await cold.readDisplayYears(selection);
 assert.ok(!mock.calls.some(x=>x.startsWith('read:')));
 // Restore the fixture so subsequent cold coverage assertions remain independent.
 const updated2025=await mock.readYearVault('2025');
 await mock.writeYearVault('2025',await encryptDocument(docFor('2025'),key,salt),updated2025);
 const restored2025=await mock.readYearVault('2025');
 const restoredCoverage=legacy.index.coverage.map(h=>h.year==='2025'?{...h,id:restored2025.id,etag:restored2025.etag}:h);
 await mock.writeFinanceIndex(await encryptIndex({...legacy.index,coverage:restoredCoverage},key,salt),await mock.readFinanceIndex());
 const next=new LiveVault(mock);mock.calls=[];
 const selected=await next.readYearSnapshot(key,salt,undefined,()=>{},selection);
 assert.deepEqual([...selected.documents.keys()],['2025','2026']);
 assert.equal(selected.files.size,10);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('read:')).sort(),['read:2025','read:2026']);
 await next.readClosingYearMetadata(selected.indexRef,selected.files,()=>{});
 assert.equal(next.unlocked,false,'scoped read cannot silently publish a writable vault');
 // Older writer updates a skipped shard with a payment in the selected range.
 await mock.writeYearVault('2017',await encryptDocument(docFor('2017',{paymentDate:'2026-03-27'}),key,salt),await mock.readYearVault('2017'));
 await assert.rejects(next.readClosingYearMetadata(selected.indexRef,selected.files,()=>{}),/更新/);
 mock.calls=[];
 const changed=await next.readYearSnapshot(key,salt,undefined,()=>{},selection);
 assert.deepEqual([...changed.documents.keys()],['2017','2025','2026']);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('read:')).sort(),['read:2017','read:2025','read:2026']);
 assert.equal(changed.index.coverage.find(c=>c.year==='2017').payment.last,'2026-03');
 // The ordinary write/management reader remains complete, including tombstones.
 const full=await next.readCurrent(key,salt);
 assert.equal(full.shards.size,10);
 // An indexed but missing unselected year is a recovery error, not empty data.
 mock.store.files.delete('year:2018');
 await assert.rejects(next.readYearSnapshot(key,salt,undefined,()=>{},selection),/2018.*ありません/);
});

test('scoped year reader retains cross-year duplicate peers, undated and orphan shards',async()=>{
 const [, ,mock]=drivers();const salt=freshSalt(),key=await deriveCloudKey(secret,salt);
 const records=[['2019','duplicate','2019-02','2019-02-27'],['2024','other','2024-07','2026-01-27'],['2026','duplicate','2026-02','2026-02-27'],['undated','unknown',null,null],['2020','unused','2020-01','2020-01-27']];
 for(const [year,id,billingMonth,paymentDate] of records){
  const statementValue={...statement(billingMonth),paymentDate,rows:[{id:'r',usedOn:billingMonth?`${billingMonth}-01`:'unknown',merchant:'fixture',amount:100}]};
  await mock.writeYearVault(year,await encryptDocument({...emptyDocument(),records:[{id,statement:statementValue}]},key,salt),null);
 }
 // The undated shard was committed but index registration failed.
 await mock.writeFinanceIndex(await encryptIndex({format:'finance-cloud-index-v1',years:records.map(r=>r[0]).filter(y=>y!=='undated')},key,salt),null);
 const vault=new LiveVault(mock),selection={years:['2026'],periods:[{first:'2026-01',last:'2026-12'}]};
 const first=await vault.readYearSnapshot(key,salt,undefined,()=>{},selection);
 assert.ok(first.index.years.includes('undated'));
 await mock.writeFinanceIndex(await encryptIndex(first.index,key,salt),await mock.readFinanceIndex());
 mock.calls=[];
 const result=await vault.readYearSnapshot(key,salt,undefined,()=>{},selection);
 assert.deepEqual([...result.documents.keys()].sort(),['2019','2024','2026','undated']);
 assert.ok(!mock.calls.includes('read:2020'));
 await vault.readClosingYearMetadata(result.indexRef,result.files,()=>{});
});


test('scoped reads never publish optional index hints or acquire a mutation lease',async()=>{
 const [a,,mock]=drivers();await a.create(secret);
 await a.saveBatch([{id:'recent',statement:statement('2026-11')}]);
 const key=a.verifiedBrowserKey().key,salt=a.verifiedBrowserKey().salt;
 const initial=await mock.readFinanceIndex();
 assert.equal((await decryptIndex(parseIndexEnvelope(initial.text),key)).coverage.length,1);
 await mock.writeFinanceIndex(await encryptIndex({format:'finance-cloud-index-v1',years:['2026']},key,salt,null,true),initial);
 const before=await mock.readFinanceIndex();mock.failIndex=true;
 let leases=0;a.withMutation=async()=>{leases++;throw Error('unexpected write lock');};
 mock.calls=[];const result=await a.readDisplayYears({years:['2026']});assert.equal(result.records.length,1);
 assert.equal(leases,0);assert.ok(!mock.calls.some(x=>x.startsWith('index:')));
 assert.deepEqual(await mock.readFinanceIndex(),before);assert.equal(a.records()[0].id,'recent');
 assert.equal(a.activeMutation,null);mock.failIndex=false;
 a.lock();await assert.rejects(a.readDisplayYears({years:['2026']}),/解除/);
 assert.equal(a.cachedDisplayYears({years:['2026']}),null);
});

test('ordinary save never writes optional coverage, including when index writes would fail',async()=>{
 const [vault,,mock]=drivers();await vault.create(secret);
 await vault.saveBatch([{id:'old',statement:{...statement('2018-07'),paymentDate:'2018-07-27',rows:[{id:'old-row',usedOn:'2018-07-01',merchant:'old fixture',amount:100}]}},{id:'recent',statement:statement('2026-11')}]);
 const {key,salt}=vault.verifiedBrowserKey();
 const original=await mock.readFinanceIndex();
 await mock.writeFinanceIndex(await encryptIndex({format:'finance-cloud-index-v1',years:['2018','2026']},key,salt,null,true),original);
 await vault.refresh();
 const before=await mock.readFinanceIndex();
 mock.writeFinanceIndex=async()=>{throw new Error('fixture index unavailable');};
 mock.calls=[];
 await vault.saveBatch([{id:'recent',statement:statement('2026-11','confirmed fixture')}]);
 assert.equal(vault.hasPendingYearBatch,false);
 assert.deepEqual(await mock.readFinanceIndex(),before);
 assert.deepEqual(mock.calls.filter(x=>/^(year|index):/.test(x)),['year:2026']);
 assert.equal(vault.records().find(r=>r.id==='recent').statement.rows[0].merchant,'confirmed fixture');
 const cold=new LiveVault(mock);await cold.openHomeWithBrowserKey(vault.verifiedBrowserKey(),'2026-12-01');
 assert.ok(cold.readonlyRecords().some(r=>r.id==='old'),'missing coverage must not hide old records');
});

// The production Home opening APIs must keep the partial records out of the
// editable baseline and preserve Home's calculation on a long-lived vault.
test('Home opening: legacy index migration, cold selective unlock, parity and full promotion',async()=>{
 const [, ,mock]=drivers(),salt=freshSalt(),key=await deriveCloudKey(secret,salt),today='2026-12-01';
 const years=Array.from({length:10},(_,i)=>String(2017+i));
 const docFor=year=>({...emptyDocument(),records:[{id:`bill-${year}`,statement:{...statement(`${year}-07`),paymentDate:`${year}-07-27`,rows:[{id:'r',usedOn:`${year}-06-15`,merchant:'fixture',amount:100}]}}]});
 for(const year of years)await mock.writeYearVault(year,await encryptDocument(docFor(year),key,salt),null);
 await mock.writeFinanceIndex(await encryptIndex({format:'finance-cloud-index-v1',years},key,salt,null,true),null);
 const first=new LiveVault(mock);mock.calls=[];await first.openHomeWithPassphrase(secret,today);
 assert.equal(first.hasCompleteRecords,true);assert.equal(first.records().length,10);
 assert.equal(mock.calls.filter(x=>x.startsWith('read:')).length,10);
 assert.ok(!mock.calls.some(x=>x.startsWith('index:')));
 // Provide verified coverage as fixture input for the selective-read scenario.
 const refs=await mock.listYearFiles();
 const coverage=await Promise.all(refs.map(async ref=>describeYear(ref,await decryptDocument(parseEnvelope((await mock.readYearVault(ref.year)).text),key))));
 await mock.writeFinanceIndex(await encryptIndex({format:'finance-cloud-index-v1',years,coverage},key,salt,null,true),await mock.readFinanceIndex());
 const cold=new LiveVault(mock);mock.calls=[];await cold.openHomeWithBrowserKey(first.verifiedBrowserKey(),today);
 assert.equal(cold.unlocked,true);assert.equal(cold.hasCompleteRecords,false);
 assert.deepEqual(cold.scopedOpening.loadedYears,['2025','2026']);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('read:')).sort(),['read:2025','read:2026']);
 const overview=(vault,records)=>homeOverview({records,rules:vault.merchantRules(),categories:vault.merchantCategories(),assets:vault.assetSettings(),payroll:{ready:false,syncedAt:null,entries:[]}},today);
 assert.deepEqual(overview(cold,cold.scopedOpening.records),overview(first,first.readonlyRecords()));
 assert.throws(()=>cold.records(),/全年度/);assert.throws(()=>cold.readonlyRecords(),/全年度/);
 mock.calls=[];await assert.rejects(cold.saveBatch([{id:'new',statement:statement()}]),/全年度/);
 assert.ok(!mock.calls.some(x=>x.startsWith('year:')||x.startsWith('index:')));
 mock.calls=[];await cold.refreshScopedOpening(today);assert.equal(cold.hasCompleteRecords,false);assert.ok(!mock.calls.some(x=>x.startsWith('read:')));
 // Cached current-year scopes are usable immediately, while historical comparisons fetch only missing shards.
 const currentScope=analysisYearSelection('month','2026-12',6,2026,'2026-12');
 mock.calls=[];assert.ok(cold.cachedDisplayYears(currentScope));assert.deepEqual(mock.calls,[]);
 assert.deepEqual(cold.cachedDisplayYears({...currentScope,latestCardEvidence:true}).loadedYears,['2026']);assert.deepEqual(mock.calls,[]);
 const historic=analysisYearSelection('year','2021-12',6,2021,'2026-12');
 assert.equal(cold.cachedDisplayYears(historic),null);
 const readYear=mock.readYearVault.bind(mock);let releaseRead,startedRead;
 const readGate=new Promise(resolve=>{releaseRead=resolve;}),started=new Promise(resolve=>{startedRead=resolve;});
 mock.readYearVault=async year=>{if(year==='2020'){startedRead();await readGate;}return readYear(year);};
 const pendingView=cold.readDisplayYears(historic);await started;
 try{assert.deepEqual(cold.cachedDisplayYears(currentScope).loadedYears,['2026']);}
 finally{releaseRead();}
 const view=await pendingView;mock.readYearVault=readYear;
 assert.deepEqual(view.loadedYears,['2020','2021']);assert.deepEqual(mock.calls.filter(x=>x.startsWith('read:')).sort(),['read:2020','read:2021']);
 const displayCandidate=cold.displayCacheCandidate();assert.ok(displayCandidate);
 assert.deepEqual(displayCandidate.snapshot().years.map(y=>y.year).sort(),['2020','2021','2025','2026']);
 assert.equal(cold.hasCompleteRecords,false,'persisting history must not promote the edit baseline');
 const source=(records)=>({records,rules:cold.merchantRules(),categories:cold.merchantCategories(),assets:cold.assetSettings(),payroll:{ready:false,syncedAt:null,entries:[]},currentDay:today});
 assert.deepEqual(annualAnalytics(source(view.records),2021,'2026-12'),annualAnalytics(source(first.readonlyRecords()),2021,'2026-12'));
 assert.deepEqual(priorYearAnalytics(source(view.records),2021,'2026-12'),priorYearAnalytics(source(first.readonlyRecords()),2021,'2026-12'));
 mock.calls=[];assert.strictEqual(cold.cachedDisplayYears(historic),view);assert.deepEqual(mock.calls,[]);
 const monthly=monthlyYearSelection('2021-07',today,cold.assetSettings(),false);
 const monthView=cold.cachedDisplayYears(monthly);assert.ok(monthView);assert.deepEqual(mock.calls,[]);
 assert.deepEqual(monthlyReport('2021-07',source(monthView.records)),monthlyReport('2021-07',source(first.readonlyRecords())));
 assert.deepEqual(bankTimeline('2021-07',source(monthView.records),today),bankTimeline('2021-07',source(first.readonlyRecords()),today));
 assert.equal(cold.hasCompleteRecords,false);assert.throws(()=>cold.records(),/全年度/);
 // Settings writes are independent of statement coverage; their ETags and
 // existing exclusive mutation lease still protect concurrent writers.
 mock.readMerchantRules=async()=>mock.read('rules','settings');
 mock.writeMerchantRules=async(text,ref)=>{mock.write('rules','settings',text,ref);return mock.read('rules','settings');};
 mock.readAssetSettings=async()=>mock.read('assets','settings');
 mock.writeAssetSettings=async(text,ref)=>{mock.write('assets','settings',text,ref);return mock.read('assets','settings');};
 const savedYears=structuredClone([...mock.store.files].filter(([name])=>name.startsWith('year:')));
 const rule={id:'fixture-rule',pattern:'fixture shop',mode:'exact',displayName:'',cardId:null,categoryId:null,priority:100,enabled:true};
 mock.calls=[];await cold.upsertMerchantRule(rule);await cold.setBirthMonth('1990-01');
 assert.equal(cold.hasCompleteRecords,false);assert.equal(cold.merchantRules()[0].id,rule.id);assert.equal(cold.assetSettings().birthMonth,'1990-01');
 assert.ok(!mock.calls.some(x=>/^(read|year):/.test(x)));assert.deepEqual([...mock.store.files].filter(([name])=>name.startsWith('year:')),savedYears);
 mock.calls=[];await cold.setCardNoUseMonth('2026-01',true);
 assert.equal(cold.hasCompleteRecords,false);assert.ok(cold.assetSettings().cardNoUseMonths.includes('2026-01'));
 assert.ok(!mock.calls.some(x=>x.startsWith('read:')||x.startsWith('year:')));
 await assert.rejects(cold.setCardNoUseMonth('2026-07',true),/カード明細がある月/);
 await cold.setCardNoUseMonth('2026-01',false);assert.ok(!cold.assetSettings().cardNoUseMonths.includes('2026-01'));
 // An acknowledged write whose reply is lost must retain the previous edit
 // baseline until explicit recovery, even when promoting a scoped opening.
 const write=mock.writeMerchantRules;mock.writeMerchantRules=async(...args)=>{await write(...args);throw new Error('fixture lost reply');};
 await assert.rejects(cold.upsertMerchantRule({...rule,displayName:'updated fixture'}),e=>e.name==='CloudWriteUncertainError');
 assert.equal(cold.hasSettingsWriteRecovery,true);assert.equal(cold.merchantRules()[0].displayName,'');
 mock.writeMerchantRules=write;
 mock.calls=[];await cold.completeScopedOpening();assert.equal(cold.hasCompleteRecords,true);assert.equal(cold.records().length,10);
 assert.equal(mock.calls.filter(x=>x.startsWith('read:')).length,6);
 assert.equal(cold.merchantRules()[0].displayName,'');assert.equal(cold.hasSettingsWriteRecovery,true);
 await cold.refreshSettingsDraft(()=>true);
 assert.equal(cold.hasSettingsWriteRecovery,false);assert.equal(cold.merchantRules()[0].displayName,'updated fixture');
 assert.deepEqual([...mock.store.files].filter(([name])=>name.startsWith('year:')),savedYears);
 cold.lock();assert.equal(cold.scopedOpening,null);assert.equal(cold.cachedDisplayYears({years:['2026']}),null);
});

// A partial view can change one existing year without promoting the vault.
test('scoped existing statement edit, delete and original read retain other years and reject stale baselines',async()=>{
 const [writer,,mock,store]=drivers(),today='2026-12-01',years=Array.from({length:10},(_,i)=>String(2017+i));
 const bill=year=>({...statement(`${year}-07`),paymentDate:`${year}-07-27`,rows:[{id:'r',usedOn:`${year}-06-15`,merchant:'fixture',amount:100}]});
 await writer.create(secret);
 const bytes=new Uint8Array([37,80,68,70,1]);
 await writer.saveBatch(years.map(year=>year==='2020'?{id:`bill-${year}`,statement:{...bill(year),sourceKind:'pdf'},source:{bytes,mime:'application/pdf'}}:{id:`bill-${year}`,statement:bill(year)}));
 const first=new LiveVault(mock);await first.openHomeWithPassphrase(secret,today);
 const partial=new LiveVault(mock);await partial.openHomeWithBrowserKey(first.verifiedBrowserKey(),today);
 assert.equal(partial.hasCompleteRecords,false);
 const view=await partial.readDisplayYears({years:['2020']});const oldRecord=view.records[0],old=oldRecord.statement;
 const untouched=structuredClone([...store.files].filter(([name])=>name.startsWith('year:')&&name!=='year:2020'));
 mock.calls=[];assert.deepEqual(await partial.original('bill-2020'),bytes);assert.deepEqual(mock.calls,[]);
 const edited=structuredClone(old);edited.rows[0].merchant='edited fixture';
 mock.calls=[];await assert.rejects(partial.editDisplayedStatement('bill-2020',{...oldRecord,originalId:'stale-original'},edited,today),/更新/);assert.deepEqual(mock.calls,[]);
 mock.calls=[];await partial.editDisplayedStatement('bill-2020',oldRecord,edited,today);
 assert.equal(partial.hasCompleteRecords,false);assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2020']);
 assert.ok(mock.calls.filter(x=>x.startsWith('read:')).every(x=>x==='read:2020'));
 assert.equal(partial.cachedDisplayYears({years:['2020']}).records[0].statement.rows[0].merchant,'edited fixture');
 assert.deepEqual([...store.files].filter(([name])=>name.startsWith('year:')&&name!=='year:2020'),untouched);
 await assert.rejects(partial.editDisplayedStatement('bill-2020',oldRecord,null,today),/更新/);
 await writer.refresh();const remote=writer.records().find(r=>r.id==='bill-2020').statement;remote.rows[0].merchant='remote fixture';await writer.saveBatch([{id:'bill-2020',statement:remote}]);
 mock.calls=[];await assert.rejects(partial.editDisplayedStatement('bill-2020',{...oldRecord,statement:edited},null,today),/別端末/);assert.ok(!mock.calls.some(x=>x.startsWith('year:')));
 // A fresh view sees the updated statement; deletion must preserve tombstones and originals.
 await partial.refreshScopedOpening(today);const current=(await partial.readDisplayYears({years:['2020']})).records[0];
 assert.equal(current.statement.rows[0].merchant,'remote fixture');mock.calls=[];
 await partial.editDisplayedStatement('bill-2020',current,null,today);
 assert.equal(partial.hasCompleteRecords,false);assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2020']);
 assert.equal(partial.cachedDisplayYears({years:['2020']}).records.length,0);
 assert.deepEqual([...store.files].filter(([name])=>name.startsWith('year:')&&name!=='year:2020'),untouched);
 assert.equal(store.originals.size,1);await writer.refresh();assert.ok(!writer.records().some(r=>r.id==='bill-2020'));
 assert.ok(writer.shards.get('2020').document.deleted.includes('bill-2020'));
 // A response lost after commit is not retried from the now-invalid display baseline.
 const recent=(await partial.readDisplayYears({years:['2025']})).records[0];
 const write=mock.writeYearVault.bind(mock);mock.writeYearVault=async(...args)=>{await write(...args);throw new Error('fixture lost reply');};
 mock.calls=[];await assert.rejects(partial.editDisplayedStatement('bill-2025',recent,null,today),error=>error.name==='CloudWriteUncertainError');
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2025']);
 await assert.rejects(partial.editDisplayedStatement('bill-2025',recent,null,today),/最新データ/);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2025']);
 mock.writeYearVault=write;await partial.refreshScopedOpening(today);
 assert.equal(partial.cachedDisplayYears({years:['2025']}).records.length,0);
});

test('scoped single-bill import, new-year creation and reviewed PDF replacement preserve unrelated shards',async()=>{
 const [writer,,mock,store]=drivers(),today='2026-12-01',years=Array.from({length:10},(_,i)=>String(2017+i));
 const bill=(year,month='07')=>({...statement(`${year}-${month}`),paymentDate:`${year}-${month}-27`,rows:[{id:'r',usedOn:`${year}-${month}-01`,merchant:'fixture',amount:100}]});
 await writer.create(secret);
 await writer.saveBatch(years.map(year=>({id:`bill-${year}`,statement:bill(year)})));
 const first=new LiveVault(mock);await first.openHomeWithPassphrase(secret,today);
 const partial=new LiveVault(mock);await partial.openHomeWithBrowserKey(first.verifiedBrowserKey(),today);
 const untouched=structuredClone([...store.files].filter(([name])=>name.startsWith('year:')&&name!=='year:2020'));
 const incoming={...bill('2020','08'),sourceKind:'pdf'},source={bytes:new Uint8Array([37,80,68,70,2]),mime:'application/pdf'};
 mock.calls=[];await assert.rejects(partial.saveDisplayedImport(incoming,today),/不正な取込/);assert.deepEqual(mock.calls,[]);
 const id=await partial.saveDisplayedImport(incoming,today,undefined,source);
 assert.equal(partial.hasCompleteRecords,false);assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2020']);
 assert.ok(mock.calls.filter(x=>x.startsWith('read:')).every(x=>x==='read:2020'));
 assert.deepEqual(await partial.original(id),source.bytes);
 const reviewed=(await partial.readDisplayYears({years:['2020']})).records.find(r=>r.id===id);
 assert.ok(reviewed.originalSha256);
 const replacement={...incoming,rows:[{...incoming.rows[0],merchant:'new original'}]};
 const replacementSource={bytes:new Uint8Array([37,80,68,70,3]),mime:'application/pdf'};
 mock.calls=[];await assert.rejects(partial.saveDisplayedImport(replacement,today,undefined,replacementSource),/重複/);
 assert.ok(!mock.calls.some(x=>x.startsWith('year:')||x.startsWith('original:')));
 await assert.rejects(partial.saveDisplayedImport({...replacement,billingMonth:'2019-08'},today,reviewed,replacementSource),/年度移動/);
 mock.calls=[];assert.equal(await partial.saveDisplayedImport(replacement,today,reviewed,replacementSource),id);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2020']);
 assert.deepEqual(await partial.original(id),replacementSource.bytes);assert.equal(store.originals.size,2);
 await assert.rejects(partial.saveDisplayedImport(replacement,today,reviewed,replacementSource),/更新/);
 assert.deepEqual([...store.files].filter(([name])=>name.startsWith('year:')&&name!=='year:2020'),untouched);
 await writer.refresh();const stored=writer.records().find(r=>r.id===id);assert.equal(stored.statement.rows[0].merchant,'new original');assert.notEqual(stored.originalId,reviewed.originalId);
 // A lost reply must invalidate the selection and must not silently create a duplicate on retry.
 const write=mock.writeYearVault.bind(mock);mock.writeYearVault=async(...args)=>{await write(...args);throw new Error('fixture lost reply');};
 const uncertain=bill('2020','09');mock.calls=[];
 await assert.rejects(partial.saveDisplayedImport(uncertain,today),e=>e.name==='CloudWriteUncertainError');
 await assert.rejects(partial.saveDisplayedImport(uncertain,today),/最新データ/);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2020']);
 mock.writeYearVault=write;await partial.refreshScopedOpening(today);
 await assert.rejects(partial.saveDisplayedImport(uncertain,today),/重複/);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2020']);
 // A first statement for an absent year uses the same conditional create and index publication.
 mock.calls=[];const newId=await partial.saveDisplayedImport(bill('2016'),today);
 assert.equal(partial.hasCompleteRecords,false);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2016']);
 assert.ok(mock.calls.filter(x=>x.startsWith('read:')).every(x=>x==='read:2016'));
 assert.ok(partial.displayAvailableYears().includes('2016'));
 assert.equal((await partial.readDisplayYears({years:['2016']})).records[0].id,newId);
 // Even a definite index failure occurs AFTER the year write; never report it as a rejected bill.
 mock.failIndex=true;mock.calls=[];
 await assert.rejects(partial.saveDisplayedImport(bill('2015'),today),e=>e.name==='CloudWriteUncertainError');
 assert.ok(store.files.has('year:2015'));
 await assert.rejects(partial.saveDisplayedImport(bill('2015'),today),/最新データ/);
 mock.failIndex=false;await partial.refreshScopedOpening(today);
 assert.ok(partial.displayAvailableYears().includes('2015'));
 await assert.rejects(partial.saveDisplayedImport(bill('2015'),today),/重複/);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2015']);
 const {createManualZeroStatement}=await import('../dist/src/models/types.js');
 const manual=createManualZeroStatement('rakuten-mizuho','2020-10','2026-12');
 mock.calls=[];const manualId=await partial.saveDisplayedImport(manual,today);
 assert.equal(partial.hasCompleteRecords,false);
 assert.deepEqual(mock.calls.filter(x=>x.startsWith('year:')),['year:2020']);
 assert.equal((await partial.readDisplayYears({years:['2020']})).records.find(r=>r.id===manualId).statement.sourceKind,'manual');
 await assert.rejects(partial.saveDisplayedImport(createManualZeroStatement('rakuten-mizuho','2020-07','2026-12'),today),/支払月|重複/);
 await writer.refresh();await writer.saveBatch([{id:'cross-year-payment',statement:{...bill('2021','12'),paymentDate:'2022-01-27'}}]);
 await partial.refreshScopedOpening(today);
 await assert.rejects(partial.saveDisplayedImport(createManualZeroStatement('rakuten-mizuho','2022-01','2026-12'),today),/支払月|重複/);
});

// A monthly transfer acknowledgement is an asset setting, not an all-year edit.
test('scoped funding acknowledgement verifies the relevant bill under the mutation lease without full-year promotion',async()=>{
 const [writer,,mock,store]=drivers(),now=new Date(),prior=new Date(now.getFullYear(),now.getMonth()-1,1),month=`${prior.getFullYear()}-${String(prior.getMonth()+1).padStart(2,'0')}`,today=now.toLocaleDateString('sv-SE');
 const bill=(period,amount=100)=>({...statement(period),paymentDate:`${period}-27`,statedTotal:amount,rows:[{id:'r',usedOn:`${period}-01`,merchant:'fixture',amount}]});
 mock.readMerchantRules=async()=>mock.read('rules','settings');
 mock.readAssetSettings=async()=>mock.read('assets','settings');
 mock.writeAssetSettings=async(text,ref)=>{mock.write('assets','settings',text,ref);return mock.read('assets','settings');};
 await writer.create(secret);await writer.saveBatch([...Array.from({length:10},(_,i)=>({id:`old-${i}`,statement:bill(`${prior.getFullYear()-i-1}-07`)})),{id:'reviewed-bill',statement:bill(month)}]);
 const {emptyAssets}=await import('../dist/src/cloud/assets.js');const {encryptAssets}=await import('../dist/src/cloud/cloud-crypto.js');
 const {key,salt}=writer.verifiedBrowserKey();
 await mock.writeAssetSettings(await encryptAssets({...emptyAssets(),mizuhoTransferPlan:{enabled:true,leadDays:3,extraForSmallBills:true},cardDebitAccounts:{'rakuten-mizuho':'mizuho-bank'}},key,salt),null);
 const partial=new LiveVault(mock);await partial.openHomeWithPassphrase(secret,today);
 // The original writer published valid index hints; the cold opening remains partial.
 assert.equal(partial.hasCompleteRecords,false);
 const snapshot={billId:'reviewed-bill',billAmount:100,paymentDate:`${month}-27`,transferAmount:5000};
 const {estimateMizuhoTransferAmount}=await import('../dist/src/cloud/mizuho-transfer.js');snapshot.transferAmount=estimateMizuhoTransferAmount(snapshot.billAmount,true);
 mock.calls=[];await partial.setMizuhoFundingChecked(month,true,snapshot);
 assert.equal(partial.hasCompleteRecords,false);assert.equal(partial.assetSettings().mizuhoFundingChecks[month].done,true);
 assert.ok(mock.calls.every(x=>!x.startsWith('year:')&&(!x.startsWith('read:')||x===`read:${month.slice(0,4)}`)));
 await partial.setMizuhoFundingChecked(month,false);assert.equal(partial.assetSettings().mizuhoFundingChecks[month].done,false);
 await writer.refresh();await writer.saveBatch([{id:'reviewed-bill',statement:bill(month,200)}]);
 mock.calls=[];await assert.rejects(partial.setMizuhoFundingChecked(month,true,snapshot),/請求内容が変更|最新データ/);
 assert.ok(!mock.calls.some(x=>x==='assets:settings'||x.startsWith('year:')));
 assert.equal(partial.hasCompleteRecords,false);assert.equal(partial.assetSettings().mizuhoFundingChecks[month].done,false);
});
