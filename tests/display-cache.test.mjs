import test from 'node:test';
import assert from 'node:assert/strict';
import {displayRevision,makeDisplayCache,mergeDisplayCache,openDisplayCache,sealDisplayCache} from '../dist/src/cloud/display-cache.js';
import {emptyAssets} from '../dist/src/cloud/assets.js';
import {emptyRules} from '../dist/src/cloud/merchant-rules.js';
import {emptyDocument} from '../dist/src/cloud/merge.js';
import {LiveVault} from './helpers/coordinated-vault.mjs';
import {deriveCloudKey,encryptIndex,freshSalt} from '../dist/src/cloud/cloud-crypto.js';
const file=(year,etag='revision-one')=>({year,id:`synthetic-year-${year}`,etag});
const indexRef={id:'synthetic-index',etag:'revision-one'};
const record=async()=>({key:await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']),salt:freshSalt(),dataSetId:crypto.randomUUID()});
const sample=(files,loaded,confirmedAt=100)=>({confirmedAt,index:{format:'finance-cloud-index-v1',years:files.map(f=>f.year)},indexRef,files,years:loaded.map(year=>({year,document:emptyDocument()})),assets:emptyAssets(),assetsRef:null,rules:emptyRules(),rulesRef:null});
test('display cache authenticates account and vault generation; excludes credentials and conflict history',async()=>{
  const key=await record(),input=sample([file('2025'),file('2026')],['2026']);
  input.assets.payrollAutoPassphrase='synthetic confidential credential';
  input.assets.conflicts.push({itemId:'example-id',field:'payrollAutoPassphrase',discarded:'synthetic retired credential',chosen:'other credential',at:new Date().toISOString()});
  input.years[0].document.records.push({id:'synthetic-statement',statement:{provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'pdf',sourceName:'synthetic statement',billingMonth:'2026-01',paymentDate:'2026-01-27',statedTotal:12345,confirmation:'confirmed',warnings:[],rows:[{id:'row',usedOn:'2025-12-01',merchant:'synthetic merchant',amount:12345}]}});
  const snapshot=makeDisplayCache(input);
  assert.equal(snapshot.payrollConfigured,true);
  assert.equal('payrollAutoPassphrase' in snapshot.assets,false);
  assert.equal(snapshot.assets.conflicts.length,0);
  assert.doesNotMatch(JSON.stringify(snapshot),/confidential credential|retired credential|other credential/);
  const encrypted=await sealDisplayCache(snapshot,'opaque-account-a',key),second=await sealDisplayCache(snapshot,'opaque-account-a',key);
  assert.notDeepEqual(encrypted.iv,second.iv);
  assert.deepEqual(await openDisplayCache(encrypted,'opaque-account-a',key),snapshot);
  await assert.rejects(openDisplayCache(encrypted,'opaque-account-b',key));
  await assert.rejects(openDisplayCache(encrypted,'opaque-account-a',{...key,dataSetId:null}));
  await assert.rejects(openDisplayCache(encrypted,'opaque-account-a',{...key,key:(await record()).key}));
  new Uint8Array(encrypted.data)[0]^=1;
  await assert.rejects(openDisplayCache(encrypted,'opaque-account-a',key));
});
test('loaded-empty and unloaded years differ; old years retained only for unchanged exact revisions',()=>{
  const prior=makeDisplayCache(sample([file('2023'),file('2024'),file('2025'),file('2026')],['2023','2024','2025']));
  const next=makeDisplayCache(sample([file('2024','revision-two'),file('2025'),file('2026')],['2026'],200));
  assert.equal(displayRevision(prior),displayRevision({...prior,confirmedAt:200}));
  assert.notEqual(displayRevision(prior),displayRevision(next));
  assert.notEqual(displayRevision(prior),displayRevision({...prior,years:prior.years.slice(1)}));
  const merged=mergeDisplayCache(next,prior);
  assert.deepEqual(merged.years.map(x=>x.year),['2026','2025']);
  assert.deepEqual(merged.years[0].document.records,[]);
  assert.deepEqual(mergeDisplayCache(prior,next),next,'an older sync cannot replace a newer snapshot');
  assert.throws(()=>makeDisplayCache({...sample([file('2026')],['2025'])}),/取得範囲/);
});
test('LiveVault exposes a verified read candidate, never an unlocked substitute or a post-lock candidate',async()=>{
  const salt=freshSalt(),key=await deriveCloudKey('synthetic display source passphrase',salt),dataSetId=crypto.randomUUID();
  const index={format:'finance-cloud-index-v1',years:[]};
  const text=await encryptIndex(index,key,salt,dataSetId);
  let indexFile={...indexRef,text};
  const api={readFinanceIndex:async()=>indexFile,listYearFiles:async()=>[],readLiveVault:async()=>null,readMerchantRules:async()=>null,readAssets:async()=>null,setVaultDataSet:()=>{},readFinanceMetadata:async kind=>kind==='index'?indexRef:null};
  const vault=new LiveVault(api);
  assert.equal(vault.displayCacheCandidate(),null);
  await vault.unlockBrowserKey({key,salt,dataSetId});
  const source=vault.displayCacheCandidate();
  assert.ok(source);assert.deepEqual(source.snapshot().indexRef,indexRef);assert.deepEqual(source.snapshot().years,[]);source.guard();
  const {VaultIndexMissingError,BrowserKeyGenerationChangedError}=await import('../dist/src/cloud/live-vault.js');
  const revision=vault.displayRevision();await vault.refresh();assert.equal(vault.displayRevision(),revision);
  indexFile=null;await assert.rejects(vault.refresh(),VaultIndexMissingError);
  indexFile={...indexRef,text:await encryptIndex(index,key,salt,crypto.randomUUID())};
  await assert.rejects(vault.refresh(),BrowserKeyGenerationChangedError);
  vault.lock();assert.equal(vault.displayCacheCandidate(),null);assert.throws(source.guard);
});

test('cached read uses verified coverage, rejects missing periods and retains cross-year conflict markings',async()=>{
  const {cachedDisplayRecords}=await import('../dist/src/cloud/display-cache.js');
  const {describeYear}=await import('../dist/src/cloud/layout.js');
  const input=sample([file('2023'),file('2026')],['2026']);
  const doc=emptyDocument();
  const statement=(year)=>({provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'synthetic',billingMonth:`${year}-02`,paymentDate:`${year}-02-27`,statedTotal:12345,confirmation:'confirmed',warnings:[],rows:[{id:'row',usedOn:`${year}-02-01`,merchant:'synthetic',amount:12345}]});
  doc.records.push({id:'historic',statement:statement('2023')});
  input.years[0].document.records.push({id:'current',statement:statement('2026')});
  input.index.coverage=[describeYear(input.files[0],doc),describeYear(input.files[1],input.years[0].document)];
  const snap=makeDisplayCache(input);
  assert.equal(cachedDisplayRecords(snap,{periods:[{first:'2026-02',last:'2026-02'}]})[0].statement.statedTotal,12345);
  assert.equal(cachedDisplayRecords(snap,{periods:[{first:'2023-02',last:'2023-02'}]}),null);
  assert.deepEqual(cachedDisplayRecords(snap,{periods:[{first:'2024-02',last:'2024-02'}]}),[]);
  doc.records[0].id='current';input.index.coverage[0]=describeYear(input.files[0],doc);
  assert.equal(cachedDisplayRecords(makeDisplayCache(input),{years:['2026']}),null);
  input.years.unshift({year:'2023',document:doc});
  const conflict=cachedDisplayRecords(makeDisplayCache(input),{years:['2026']});
  assert.deepEqual(conflict.map(r=>r.storageYear),['2023','2026']);
});

test('startup cache read is independent of online unlock and rejects a late read after lock or account change',async()=>{
  const {readFileSync}=await import('node:fs');const vm=await import('node:vm');
  const main=readFileSync('dist/src/main.js','utf8');
  const restore=main.slice(main.indexOf('async function restoreStartupDisplay()'),main.indexOf('const cacheOnly ='));
  const context={clientId:'synthetic-client',homeAccountId:'synthetic-account'};
  for(const action of ['none','lock','account','online','recovery']){
    let release,rendered=0;
    const sandbox={startupDisplay:null,displayEpoch:0,lockSequence:0,liveVault:null,context,
      localStorageSafe:()=>({}),localDisplayAccountContext:()=>sandbox.context,isManuallyLocked:()=>false,
      browserLockEpoch:()=>()=>{},sameDisplayContext:(a,b)=>a?.clientId===b.clientId&&a?.homeAccountId===b.homeAccountId,
      countFinanceCacheState:()=>{},measureFinancePhase:(_name,fn)=>fn(),readRememberedDisplayCache:()=>new Promise(resolve=>{release=resolve;}),
      restorePayrollDisplay:async()=>{},refreshCardOptionLabels:()=>{},render:()=>{rendered++;},updateBrowserRememberStatus:async()=>{}};
    vm.createContext(sandbox);vm.runInContext(restore,sandbox);
    const pending=sandbox.restoreStartupDisplay();
    if(action==='lock')sandbox.lockSequence++;
    if(action==='account')sandbox.context={...context,homeAccountId:'different'};
    if(action==='online')sandbox.liveVault={unlocked:true,recoveryOnly:false};
    if(action==='recovery')sandbox.liveVault={unlocked:true,recoveryOnly:true};
    release({confirmedAt:100});await pending;
    const visible=action==='none'||action==='recovery';
    assert.equal(!!sandbox.startupDisplay,visible,action);assert.equal(rendered,visible?1:0,action);
    if(visible){sandbox.lockSequence++;assert.throws(sandbox.startupDisplay.guard);}
  }
});


test('Payroll projection cache authenticates scope, generation and coverage without serializing source details',async()=>{
  const {validatePayrollCache,sealPayrollCache,openPayrollCache,payrollCacheMatches,samePayrollIdentity}=await import('../dist/src/cloud/display-cache.js');
  const key=await record(),assetsRef={id:'assets',etag:'revision-one'},identity={indexId:'payroll-index',salt:freshSalt(),generation:crypto.randomUUID()};
  const entry={id:'salary-one',employerId:'main',job:'main',paidOn:'2026-12-01',payPeriod:'2026-11',grossPay:230000,netPay:180000,taxablePay:220000,currency:'JPY',kind:'salary',revision:1};
  const snapshot=validatePayrollCache({confirmedAt:100,assetsRef,identity,years:['2025','2026'],entries:[{...entry,fileName:'synthetic private PDF',credential:'synthetic password'}],secret:'synthetic password'});
  assert.deepEqual(snapshot.entries,[entry]);assert.deepEqual(snapshot.years,['2025','2026']);
  assert.doesNotMatch(JSON.stringify(snapshot),/synthetic password|private PDF/);
  assert.equal(payrollCacheMatches(snapshot,assetsRef),true);assert.equal(payrollCacheMatches(snapshot,{...assetsRef,etag:'new'}),false);assert.equal(payrollCacheMatches(snapshot,null),false);
  // The main read path adopts a new assets revision only with a verified
  // same-credential rebind. It must not change the income verification time.
  const {readFileSync}=await import('node:fs'),vm=await import('node:vm');
  const code=readFileSync(new URL('../dist/src/main.js',import.meta.url),'utf8');
  const cached=code.slice(code.indexOf('function cachedPayroll()'),code.indexOf('async function restorePayrollDisplay('));
  const to={...assetsRef,etag:'revision-two'};let candidate={payrollRebind:{from:assetsRef,to}},latest=to;
  const sandbox={startupPayroll:{snapshot,context:{},guard:()=>{}},canWriteOnline:()=>true,liveVault:{payrollCacheRef:()=>latest,displayCacheCandidate:()=>candidate},payrollCacheMatches};
  vm.createContext(sandbox);vm.runInContext(cached,sandbox);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.cachedPayroll())),{...snapshot,assetsRef:to});
  latest={...to,etag:'revision-three'};candidate={};assert.equal(sandbox.cachedPayroll(),null);
  latest=to;sandbox.startupPayroll.guard=()=>{throw Error('locked');};assert.equal(sandbox.cachedPayroll(),null);

  assert.equal(samePayrollIdentity(identity,{...identity,generation:null}),false);
  const cipher=await sealPayrollCache(snapshot,'account-a',key);assert.deepEqual(await openPayrollCache(cipher,'account-a',key),snapshot);
  await assert.rejects(openPayrollCache(cipher,'account-b',key));await assert.rejects(openPayrollCache(cipher,'account-a',{...key,dataSetId:null}));
  await assert.rejects(openDisplayCache(cipher,'account-a',key));
  assert.throws(()=>validatePayrollCache({...snapshot,years:['2025']}));assert.throws(()=>validatePayrollCache({...snapshot,entries:[entry,entry]}));
  assert.deepEqual(validatePayrollCache({...snapshot,entries:[]}).entries,[]);
  new Uint8Array(cipher.data)[0]^=1;await assert.rejects(openPayrollCache(cipher,'account-a',key));
});
