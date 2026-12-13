import test from 'node:test';
import assert from 'node:assert/strict';
import {PayrollWriteBusyError,PayrollReadSession,adaptPayrollSource,projectPayrollAnnual,combineAnnualProjections} from '../dist/src/cloud/payroll-bridge.js';
import {validatePayrollCache} from '../dist/src/cloud/display-cache.js';
import {forecastAssets} from '../dist/src/cloud/asset-projection.js';
import {emptyAssets,mergeAssets,validateAssets} from '../dist/src/cloud/assets.js';
const crypto=globalThis.crypto,enc=new TextEncoder();
const passphrase='test-payroll-secret-1234';
const salt=Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64');
const rand=()=>crypto.getRandomValues(new Uint8Array(12));
let key;
function revisionReads(graph,files){
 if(files)graph.listPayrollYears=async(path)=>{
  const entries=await Promise.all([...files.keys()].map(async name=>{
   const ref=await graph.readPayrollPublishedMetadata(path,name);
   return ref&&{year:name.slice(0,-4),...ref,read:()=>graph.readPayrollPublishedFile(path,name,30_000_000)};
  }));return entries.filter(Boolean);
 };
 graph.readPayrollPublishedIfChanged=async(path,name,maxBytes,known)=>{
  const remote=await graph.readPayrollPublishedMetadata(path,name);
  if(!remote)return {kind:'remote',file:null};
  if(remote.id===known.id&&remote.etag===known.etag)return {kind:'unchanged'};
  return {kind:'remote',file:await graph.readPayrollPublishedFile(path,name,maxBytes)};
 };
 return graph;
}
async function setup(){
 const base=await crypto.subtle.importKey('raw',enc.encode(passphrase),'PBKDF2',false,['deriveKey']);
 key=await crypto.subtle.deriveKey({name:'PBKDF2',salt:Buffer.from(salt,'base64'),iterations:310000,hash:'SHA-256'},base,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
async function encrypted(kind,body){
 const iv=rand(),aad=enc.encode(kind==='index'?'Payroll OneDrive index v1':kind==='year'?'Payroll OneDrive annual records v1':'Payroll OneDrive income v1');
 const bytes=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,enc.encode(JSON.stringify(body)));
 return JSON.stringify({format:'payroll-cloud-envelope-v1',kind,salt,iterations:310000,iv:Buffer.from(iv).toString('base64'),data:Buffer.from(bytes).toString('base64')});
}
const record=(id,date,net,extra={})=>({id,paymentDate:date,targetMonth:date.slice(0,7),job:'main',kind:'salary',netPaymentYen:net,revision:1,...extra});
function fixture(){return {format:'payroll-income-v1',year:'2026',records:[record(101,'2026-11-27',200000),record(102,'2026-12-15',120000,{job:'side',kind:'bonus',grossPaymentYen:140000})]};}
const annualRow=(r)=>({id:r.id,revision:r.revision,employerId:r.employerId,form:{paymentDate:r.paymentDate,targetMonth:r.targetMonth,job:r.job,kind:r.kind,net:String(r.netPaymentYen),gross:String(r.grossPaymentYen??r.netPaymentYen),...(r.taxablePaymentYen===undefined?{}:{taxable:String(r.taxablePaymentYen)})},originalId:'11111111-2222-4333-8444-555555555555',originalMonth:r.targetMonth,pdfSize:100,fileName:'fixture.pdf'});
const annual=(records,deleted=[])=>({format:'payroll-annual-v1',records:records.map(annualRow),deleted});
async function client(opts={}){
 await setup();
 const index=await encrypted('index',{format:opts.v2?'payroll-index-v2':'payroll-index-v1',years:['2026'],...(opts.v2?{}:{incomeYears:['2026']}),...(opts.generation?{generation:opts.generation}:{})});
 const income=await encrypted('year',annual(opts.records??fixture().records));
 const calls=[],metadataCalls=[];let lockReads=0;
 const adapter={calls,metadataCalls,async readPayrollWriteLockMetadata(){lockReads++;return opts.lockAt===lockReads?{id:"lock",etag:"busy"}:null;},async readPayrollPublishedFile(path,name){calls.push([path,name]);if(name!=='index.enc'&&opts.missing)return null;return {text:name==='index.enc'?index:income,id:name,etag:'etag'};},
  async readPayrollPublishedMetadata(path,name){metadataCalls.push([path,name]);
   if(opts.metadataMissing===name)return null;
   return {id:opts.changedId===name?'replacement':name,etag:opts.changed===name?'updated':'etag'};
  }};
 return revisionReads(adapter);
}
test('Payroll年度正本を直接読める: 手取り・額面を維持する',async()=>{
 const graph=await client(),session=await PayrollReadSession.connect(graph,passphrase),entries=await session.refresh();
 const early=await client();const prefetched=early.readPayrollPublishedFile([],'index.enc',1_000_000);
 const overlap=await PayrollReadSession.connectAndRefresh(early,passphrase,()=>{},undefined,null,prefetched);
 assert.deepEqual(overlap.items,entries);assert.deepEqual(early.calls.map(x=>x[1]),['index.enc','2026.enc']);
 assert.deepEqual(early.metadataCalls.map(x=>x[1]),['2026.enc','index.enc']);
 const changed=await client({changed:'index.enc'});const stale=changed.readPayrollPublishedFile([],'index.enc',1_000_000);
 await assert.rejects(PayrollReadSession.connectAndRefresh(changed,passphrase,()=>{},undefined,null,stale),/索引が取得中に更新/);
 assert.equal(entries.length,2);assert.deepEqual(entries.map(x=>x.netPay),[200000,120000]);
 assert.equal(entries[0].grossPay,200000);assert.equal(entries[1].grossPay,140000);
 assert.deepEqual(graph.calls.map(x=>x[1]),['index.enc','index.enc','2026.enc']);
 assert.deepEqual(graph.metadataCalls.map(x=>x[1]),['2026.enc','index.enc']);
 const assets=emptyAssets();assets.snapshots=[{id:'snapshot-1',accountId:'rakuten-bank',balance:300000,observedAt:'2026-11-01T01:00:00Z'}];
 const none=forecastAssets(assets,'2026-12-31',[],entries,null)['rakuten-bank'];
 const bank=forecastAssets(assets,'2026-12-31',[],entries,'rakuten-bank')['rakuten-bank'];
 assert.equal(none.balance,300000);assert.equal(bank.balance,620000);assert.equal(bank.payrollDelta,320000);
 // A fiscal-year shard can contain payments in the next calendar year.
 const rollover=await client({records:[record(103,'2027-01-25',186543,{targetMonth:'2026-12'})]});
 const {session:next,items}=await PayrollReadSession.connectAndRefresh(rollover,passphrase,()=>{});
 assert.deepEqual(next.verifiedIncomeYears(items),['2026','2027']);
 assert.equal(validatePayrollCache({confirmedAt:Date.now(),assetsRef:{id:'assets',etag:'rev'},identity:next.cacheIdentity(),years:next.verifiedIncomeYears(items),entries:items}).entries[0].netPay,186543);
});
test('Payroll新世代のstatementsパスを使用',async()=>{
 const generation='11111111-2222-4333-8444-555555555555';const graph=await client({generation});
 const s=await PayrollReadSession.connect(graph,passphrase);await s.refresh();
 assert.deepEqual(graph.calls.at(-1)[0],['versions',generation,'statements']);
 assert.deepEqual(graph.metadataCalls,[[['versions',generation,'statements'],'2026.enc'],[[],'index.enc']]);
});
test('読めない年度のファイルを0円と誤認せず停止',async()=>{
 const graph=await client({missing:true});const s=await PayrollReadSession.connect(graph,passphrase);
 await assert.rejects(s.refresh(),/見つかりません/);
});
test('誤ったパスフレーズで復号しない',async()=>{
 const graph=await client();await assert.rejects(PayrollReadSession.connect(graph,'invalid-password-789'),/一致しない|破損/);
});
test('過去形式と追加額面の両方を検査・変換',()=>{
 const d=adaptPayrollSource(fixture());
 assert.deepEqual(d.entries.map(x=>x.id),['pay-101','pay-102']);
 assert.deepEqual(d.entries.map(x=>x.grossPay),[null,140000]);
 assert.throws(()=>adaptPayrollSource({...fixture(),records:[record(1,'2026-11-31',3000)]}),/不正/);
 assert.throws(()=>adaptPayrollSource({...fixture(),records:[record(1,'2026-11-27',-4)]}),/不正/);
 assert.throws(()=>adaptPayrollSource({...fixture(),records:[record(1,'2026-11-27',3000),record(1,'2026-12-27',3000)]}),/不正/);
});
test('既存資産設定の復号互換性と給与受取口座の3方向マージ',()=>{
 const old=emptyAssets();delete old.payrollDepositAccount;
 const normalized=validateAssets(old);assert.equal(normalized.payrollDepositAccount,null);
 const local={...normalized,payrollDepositAccount:'rakuten-bank'};
 const remote={...normalized};remote.recurring.push({id:'test-item-123',name:'保険',amount:3000,kind:'expense',fromAccountId:'rakuten-bank',toAccountId:null,frequency:'monthly',dayOfMonth:27,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true});
 const merged=mergeAssets(normalized,local,remote);assert.equal(merged.payrollDepositAccount,'rakuten-bank');assert.equal(merged.recurring.length,1);
});

test('Payroll同期中の索引・年度更新、ファイル差替え・消失を拒否する',async()=>{
 for(const opts of [{changed:'index.enc'},{changed:'2026.enc'},{changedId:'index.enc'},{changedId:'2026.enc'},{metadataMissing:'index.enc'},{metadataMissing:'2026.enc'}]){
  const graph=await client(opts),session=await PayrollReadSession.connect(graph,passphrase);
  await assert.rejects(session.refresh(),/取得中に更新/);
 }
});

test('複数年度をすべて取得した後で、先に取得した年度の変更も検出する',async()=>{
 await setup();
 const index=await encrypted('index',{format:'payroll-index-v1',years:['2025','2026'],incomeYears:['2025','2026']});
 const first=await encrypted('year',annual([record(201,'2025-12-27',180000)]));
 const second=await encrypted('year',annual(fixture().records));
 const calls=[];let secondRead=false;
 const graph={async readPayrollWriteLockMetadata(){return null;},async readPayrollPublishedFile(path,name){calls.push('read:'+name);if(name==='2026.enc')secondRead=true;return {id:name,etag:'old',text:name==='index.enc'?index:name==='2025.enc'?first:second};},
  async listPayrollYears(path){calls.push('list');return ['2025','2026'].map(year=>({year,id:year+'.enc',etag:year==='2025'&&secondRead?'new':'old',read:()=>this.readPayrollPublishedFile(path,year+'.enc')}));},
  async readPayrollPublishedMetadata(path,name){calls.push('check:'+name);return {id:name,etag:'old'};}};
 const session=await PayrollReadSession.connect(graph,passphrase);
 await assert.rejects(session.refresh(),/年度明細が取得中に更新/);
 assert.deepEqual(calls,['read:index.enc','read:index.enc','list','read:2025.enc','read:2026.enc','list','check:index.enc']); // Both terminal observations start; a mismatch rejects the result.
});


test('Payroll lists years twice, reads bodies in bounded groups and overlaps closing metadata',async()=>{
 await setup();
 const years=['2020','2021','2022','2023','2024','2025'];
 const index=await encrypted('index',{format:'payroll-index-v1',years,incomeYears:years});
 const files=new Map();for(const [i,y] of years.entries())files.set(`${y}.enc`,await encrypted('year',annual([record(i+1,`${y}-05-25`,100)])));
 let active=0,peak=0,lists=0,readCount=0,indexChecked=false;
 const pause=()=>new Promise(resolve=>setImmediate(resolve));
 const graph={async readPayrollWriteLockMetadata(){if(lists===2)assert.equal(indexChecked,true);return null;},async readPayrollPublishedFile(_path,name){if(name==='index.enc')return {id:name,etag:'same',text:index};
   active++;peak=Math.max(peak,active);await pause();active--;readCount++;return {id:name,etag:'same',text:files.get(name)};},
  async listPayrollYears(path){lists++;assert.equal(readCount,lists===1?0:years.length);if(lists===2){await pause();assert.equal(indexChecked,true,'closing index starts before year listing returns');}return years.map(year=>({year,id:year+'.enc',etag:'same',read:()=>this.readPayrollPublishedFile(path,year+'.enc')}));},
  async readPayrollPublishedMetadata(_path,name){assert.equal(name,'index.enc');assert.equal(readCount,years.length);assert.equal(lists,2);indexChecked=true;return {id:name,etag:'same'};}};
 const session=await PayrollReadSession.connect(graph,passphrase),entries=await session.refresh();
 assert.equal(entries.length,years.length);assert.ok(peak>1&&peak<=4);assert.equal(lists,2);
});

test('v2.2.1: immediate connect and refresh share the decrypted index, later refresh reads a new index',async()=>{
 const graph=await client();const {session,items}=await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{});
 assert.equal(items.length,2);assert.deepEqual(graph.calls.map(x=>x[1]),['index.enc','2026.enc']);
 assert.deepEqual(graph.metadataCalls.map(x=>x[1]),['2026.enc','index.enc']);
 graph.calls.length=0;await session.refresh();assert.deepEqual(graph.calls.map(x=>x[1]),['index.enc']);
});
test('v2.2.1: initial index change and revoked local operation still reject combined connection',async()=>{
 const graph=await client({changed:'index.enc'});
 await assert.rejects(PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{}),/索引が取得中に更新/);
 const other=await client();await assert.rejects(PayrollReadSession.connectAndRefresh(other,passphrase,()=>{throw Error('revoked');}),/revoked/);
 assert.deepEqual(other.calls.map(x=>x[1]),['index.enc']);
});


test('Phase 8: v2 index does not read retired income; v1 uses exactly the same direct path',async()=>{
 for(const v2 of [false,true]){
  const graph=await client({v2});const {items}=await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{});
  assert.equal(items.length,2);assert.deepEqual(graph.calls,[[[],'index.enc'],[['statements'],'2026.enc']]);
 }
});
test('Phase 8: observed writer lock blocks before closing or before publishing',async()=>{
 for(const lockAt of [1,2]){const graph=await client({lockAt});await assert.rejects(PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{}),PayrollWriteBusyError);if(lockAt===1)assert.equal(graph.metadataCalls.length,0);}
});
test('Phase 8: fiscal year, payment year, employer, bonus, tombstone and latest revision match public projection',()=>{
 const moved=record(10,'2027-01-25',500,{targetMonth:'2026-12',grossPaymentYen:600,taxablePaymentYen:0,revision:3,employerId:'emp_'+'a'.repeat(32)});
 const older={...moved,targetMonth:'2026-03',revision:2,netPaymentYen:400};
 const bonus=record(11,'2027-04-01',0,{targetMonth:'2027-03',job:'side',kind:'bonus',grossPaymentYen:100});
 const groups=[projectPayrollAnnual(annual([older],[]),'2025'),projectPayrollAnnual(annual([moved,bonus]),'2026')];
 const published=adaptPayrollSource({format:'payroll-income-v1',year:'2027',records:[moved,bonus]}).entries;
 assert.deepEqual(combineAnnualProjections(groups),published);
 assert.deepEqual(combineAnnualProjections([projectPayrollAnnual(annual([], [10]),'2025'),groups[1]]),published);
 assert.deepEqual(combineAnnualProjections([projectPayrollAnnual(annual([], [10,11]),'2026')]),[]);
 assert.throws(()=>projectPayrollAnnual(annual([moved]),'2027'),/年度/);
 assert.throws(()=>combineAnnualProjections([groups[1],projectPayrollAnnual(annual([{...older,revision:3}]),'2025')]),/競合/);
 const missing=annual([moved]);delete missing.records[0].form.net;assert.throws(()=>combineAnnualProjections([projectPayrollAnnual(missing,'2026')]),/未設定/);
 const legacy=annual([bonus]);delete legacy.records[0].revision;assert.equal(combineAnnualProjections([projectPayrollAnnual(legacy,'2026')])[0].revision,1);
});
test('Phase 8A: raw revision ranks before public default, superseded invalid projection is ignored',()=>{
 const old=annual([record(50,'2026-03-25',100,{targetMonth:'2026-03'})]);delete old.records[0].revision;delete old.records[0].form.gross;
 const current=annual([record(50,'2026-04-25',200,{revision:1})]);
 assert.equal(combineAnnualProjections([projectPayrollAnnual(old,'2025'),projectPayrollAnnual(current,'2026')])[0].netPay,200);
 assert.equal(combineAnnualProjections([projectPayrollAnnual(current,'2026'),projectPayrollAnnual(old,'2025')])[0].netPay,200);
 const legacy=annual([record(51,'2026-05-25',100)]);delete legacy.records[0].revision;
 legacy.records[0].form.net='';legacy.records[0].form.gross=' ';legacy.records[0].form.taxable='';
 const result=combineAnnualProjections([projectPayrollAnnual(legacy,'2026')])[0];
 assert.equal(result.revision,1);assert.equal(result.netPay,0);assert.equal(result.grossPay,0);assert.equal(result.taxablePay,null);assert.equal(result.employerId,'main');assert.equal(result.job,undefined);
});
test('Phase 8A: invalid annual structure and index contract fail closed',async()=>{
 const malformed=annual(fixture().records);delete malformed.records[0].originalId;
 assert.throws(()=>projectPayrollAnnual(malformed,'2026'),/形式/);
 for(const raw of [{format:'payroll-index-v1',years:['2026']},{format:'payroll-index-v1',years:['2026'],incomeYears:['oops']},{format:'payroll-index-v2',years:['2026'],incomeYears:['2026']},{format:'payroll-index-v2',years:['2026'],rotation:null}]){
  const graph=await client();const read=graph.readPayrollPublishedFile;const index=await encrypted('index',raw);
  graph.readPayrollPublishedFile=async(path,name)=>name==='index.enc'?{text:index,id:name,etag:'etag'}:read(path,name);
  await assert.rejects(PayrollReadSession.connect(graph,passphrase),/索引/);
 }
});
test('Phase 8A: same-key generation change requires a new session; v1 to v2 does not',async()=>{
 const graph=await client();const session=await PayrollReadSession.connect(graph,passphrase);
 const read=graph.readPayrollPublishedFile;const changed=await encrypted('index',{format:'payroll-index-v2',years:['2026'],generation:'11111111-2222-4333-8444-555555555555'});
 graph.readPayrollPublishedFile=async(path,name)=>name==='index.enc'?{text:changed,id:name,etag:'etag'}:read(path,name);
 await assert.rejects(session.refresh(),/保存世代/);
});

// A large but valid annual envelope must not exhaust the regexp stack.
test('Phase 8: large annual ciphertext within the size limit remains readable',async()=>{
 const graph=await client({v2:true});
 const doc=annual(fixture().records);doc.records[0].form.syntheticDetail='x'.repeat(4_000_000);
 const text=await encrypted('year',doc),read=graph.readPayrollPublishedFile;
 graph.readPayrollPublishedFile=async(path,name)=>name==='2026.enc'?{text,id:name,etag:'etag'}:read(path,name);
 const {items}=await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{});
 assert.deepEqual(items.map(x=>x.netPay),[200000,120000]);
 assert.equal(JSON.stringify(items).includes('syntheticDetail'),false);
});

// Reuse only ETag-verified projections and commit the cache after all closing checks.
test('Payroll更新は変更年度だけ復号し、競合時に未検証の年度をキャッシュしない',async()=>{
 await setup();
 const index=await encrypted('index',{format:'payroll-index-v2',years:['2025','2026']});
 const files=new Map([['2025.enc',{id:'2025',etag:'a',text:await encrypted('year',annual([record(201,'2025-12-27',180000)]))}],['2026.enc',{id:'2026',etag:'a',text:await encrypted('year',annual(fixture().records))}]]);
 const calls=[];let checks=0,race=false;
 const graph={async readPayrollWriteLockMetadata(){return null;},async readPayrollPublishedFile(_path,name){calls.push(name);return name==='index.enc'?{id:'index',etag:'ix',text:index}:files.get(name)??null;},
  async readPayrollPublishedMetadata(_path,name){if(name==='index.enc')return {id:'index',etag:'ix'};const f=files.get(name);if(!f)return null;if(name==='2026.enc'&&race&&++checks===2)return {id:f.id,etag:'raced'};return {id:f.id,etag:f.etag};}};
 revisionReads(graph,files);
 const {session,items}=await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{});
 calls.length=0;const first=session.refresh(),second=session.refresh();assert.equal(first,second);assert.deepEqual(await first,items);assert.deepEqual(calls,['index.enc']);
 files.set('2026.enc',{id:'2026',etag:'b',text:await encrypted('year',annual([record(101,'2026-11-27',300000)]))});
 race=true;calls.length=0;await assert.rejects(session.refresh(),/取得中に更新/);assert.deepEqual(calls,['index.enc','2026.enc']);
 race=false;calls.length=0;const updated=await session.refresh();assert.deepEqual(calls,['index.enc','2026.enc']);assert.deepEqual(updated.map(x=>x.netPay),[180000,300000]);
 calls.length=0;assert.deepEqual(await session.refresh(),updated);assert.deepEqual(calls,['index.enc']);
 files.delete('2025.enc');await assert.rejects(session.refresh(),/見つかりません/);
});

// Persist the fiscal buckets, including losing revisions, not the aggregated payment years.
test('再起動時は暗号化年度投影を再利用し、訂正・削除・旧キャッシュに追従する',async()=>{
 await setup();
 const moved=record(301,'2027-01-25',500,{targetMonth:'2026-12',revision:2});
 const older={...moved,targetMonth:'2026-03',revision:1,netPaymentYen:400};
 let index=await encrypted('index',{format:'payroll-index-v2',years:['2025','2026']}),indexETag='a';
 const files=new Map([['2025.enc',{id:'old',etag:'a',text:await encrypted('year',annual([older]))}],['2026.enc',{id:'new',etag:'a',text:await encrypted('year',annual([moved]))}]]);
 const calls=[];
 const graph=revisionReads({async readPayrollWriteLockMetadata(){return null;},async readPayrollPublishedFile(_path,name){calls.push(name);return name==='index.enc'?{id:'index',etag:indexETag,text:index}:files.get(name)??null;},async readPayrollPublishedMetadata(_path,name){return name==='index.enc'?{id:'index',etag:indexETag}:files.get(name)??null;}},files);
 const first=await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{});
 const snapshot=validatePayrollCache({confirmedAt:1,assetsRef:{id:'assets',etag:'a'},identity:first.session.cacheIdentity(),years:first.session.verifiedIncomeYears(first.items),entries:first.items,shards:first.session.verifiedAnnualCache()});
 const {sealPayrollCache,openPayrollCache}=await import('../dist/src/cloud/display-cache.js');
 const remembered={key:await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']),salt,dataSetId:null};
 const cipher=await sealPayrollCache(snapshot,'account',remembered),restored=await openPayrollCache(cipher,'account',remembered);
 assert.deepEqual(restored,snapshot);assert.deepEqual(restored.years,['2025','2026','2027']);assert.equal(restored.shards.length,2);
 assert.doesNotMatch(JSON.stringify(restored),/fileName|originalId|pdfSize|fixture.pdf/);
 calls.length=0;const same=await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{},undefined,restored);
 assert.deepEqual(same.items,first.items);assert.deepEqual(calls,['index.enc']);
 files.set('2026.enc',{id:'new',etag:'b',text:await encrypted('year',annual([{...moved,revision:3,netPaymentYen:600}]))});
 calls.length=0;const changed=await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{},undefined,restored);
 assert.equal(changed.items[0].netPay,600);assert.deepEqual(calls,['index.enc','2026.enc']);
 index=await encrypted('index',{format:'payroll-index-v2',years:['2025']});indexETag='b';files.delete('2026.enc');
 calls.length=0;const removed=await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{},undefined,restored);
 assert.equal(removed.items[0].netPay,400);assert.deepEqual(calls,['index.enc']);assert.deepEqual(removed.session.verifiedIncomeYears(removed.items),['2025','2027']);
 const old=validatePayrollCache({...restored,shards:undefined});calls.length=0;await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{},undefined,old);assert.deepEqual(calls,['index.enc','2025.enc']);
 const bad=validatePayrollCache({...restored,shards:[{...restored.shards[0],etag:''}]});assert.equal(bad.shards,undefined);assert.deepEqual(bad.entries,restored.entries);
 calls.length=0;await PayrollReadSession.connectAndRefresh(graph,passphrase,()=>{},undefined,{...restored,identity:{...restored.identity,indexId:'another'}});assert.deepEqual(calls,['index.enc','2025.enc']);
});
