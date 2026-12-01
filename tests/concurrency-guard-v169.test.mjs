import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {LiveVault,CloudWriteUncertainError,CloudEditCancelledError} from './helpers/coordinated-vault.mjs';
import {GraphError} from '../dist/src/cloud/onedrive-api.js';
import {emptyDocument,detectDocumentEditCollisions} from '../dist/src/cloud/merge.js';
import {emptyRules,detectRuleEditCollisions} from '../dist/src/cloud/merchant-rules.js';
import {emptyAssets,describeAssetsEditCollisions,detectAssetsEditCollisions} from '../dist/src/cloud/assets.js';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const password='only-test-credentials-a-long-password';
const statement=(amount=100,merchant='Shop',month='2026-11')=>({provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'paste',billingMonth:month,paymentDate:null,statedTotal:amount,confirmation:'confirmed',warnings:[],rows:[{id:'row-a',usedOn:'2026-11-18',merchant,amount},{id:'row-b',usedOn:'2026-11-17',merchant:'Other',amount:0}]});
const rule=(displayName='Base',pattern='SHOP',id='rule-a')=>({id,pattern,displayName,mode:'contains',cardId:null,enabled:true,priority:100});
const bucket=year=>`year:${year}`;
class Graph {
  constructor(state){this.state=state;this.failNextList=false;this.failYear=null;}
  read(name){const f=this.state.get(name);return f?{text:f.text,id:name,etag:`"${f.rev}"`}:null;}
  write(name,text,ref){const old=this.state.get(name);
    if(old?(!ref||ref.etag!==`"${old.rev}"`):!!ref)throw new GraphError(412,'etags differ');
    const rev=(old?.rev??0)+1;this.state.set(name,{text,rev});return {id:name,etag:`"${rev}"`};
  }
  async readFinanceIndex(){return this.read('index');}
  async writeFinanceIndex(t,r){return this.write('index',t,r);}
  async readLiveVault(){return null;}
  async ensurePayrollNamespace(){}
  async listYearFiles(){if(this.failNextList){this.failNextList=false;throw new Error('refresh failed after commit');}
    return [...this.state.keys()].filter(x=>x.startsWith('year:')).map(x=>({year:x.slice(5),id:x,etag:this.read(x).etag}));}
  async readYearVault(year){return this.read(bucket(year));}
  async writeYearVault(year,t,r){if(year===this.failYear)throw new Error('temporary year failure');return this.write(bucket(year),t,r);}
  async readMerchantRules(){return this.read('rules');}
  async writeMerchantRules(t,r){return this.write('rules',t,r);}
  async readAssetSettings(){return this.read('assets');}
  async writeAssetSettings(t,r){return this.write('assets',t,r);}
}
async function pair(){const state=new Map(),aGraph=new Graph(state),bGraph=new Graph(state);
 const a=new LiveVault(aGraph),b=new LiveVault(bGraph);await a.create(password);return {state,a,b,aGraph,bGraph};}

test('detects same-row amount, date and delete/edit; independent row edits stay mergeable',()=>{
 const base={...emptyDocument(),records:[{id:'stmt',statement:statement()}]},left=structuredClone(base),right=structuredClone(base);
 left.records[0].statement.rows[0].amount=120;
 right.records[0].statement.rows[1].usedOn='2026-11-16';
 assert.deepEqual(detectDocumentEditCollisions(base,left,right),[]);
 right.records[0].statement.rows[0].amount=150;
 assert.deepEqual(detectDocumentEditCollisions(base,left,right).map(x=>x.path),['record.statement.rows[row-a].amount']);
 left.records=[];left.deleted=['stmt'];
 assert.deepEqual(detectDocumentEditCollisions(base,left,right).map(x=>x.path),['record']);
});

test('cloud statement concurrent edit stops before write, then prompts and can approve',async()=>{
 const {a,b,state}=await pair();
 await a.saveBatch([{id:'stmt',statement:statement()}]);
 await b.unlock(password);
 await a.saveBatch([{id:'stmt',statement:statement(120)}]);
 const before=state.get(bucket('2026'));
 await assert.rejects(b.saveBatch([{id:'stmt',statement:statement(150)}]),/別端末|同時編集|停止しました/);
 assert.equal(state.get(bucket('2026')),before);
 let calls=0;
 b.setStatementConflictResolver(items=>{calls++;assert.equal(items[0].recordId,'stmt');assert.ok(items.some(item=>item.path==='record.statement.rows[row-a].amount'));return false;});
 await assert.rejects(b.saveBatch([{id:'stmt',statement:statement(150)}]),/保存を中止/);
 assert.equal(state.get(bucket('2026')),before);
 b.setStatementConflictResolver(()=>true);
 await b.saveBatch([{id:'stmt',statement:statement(150)}]);
 assert.equal(calls,1);
 const c=new LiveVault(new Graph(state));await c.unlock(password);
 assert.equal(c.records()[0].statement.rows[0].amount,150);
});

test('independent statement changes auto-merge without prompting, even within one record',async()=>{
 const {a,b,state}=await pair();await a.saveBatch([{id:'stmt',statement:statement()}]);await b.unlock(password);
 const aEntry=a.records()[0].statement;aEntry.paymentDate='2026-11-27';await a.saveBatch([{id:'stmt',statement:aEntry}]);
 b.setStatementConflictResolver(()=>{throw new Error('should not ask');});
 const bEntry=b.records()[0].statement;bEntry.rows[1].amount=42;
 await b.saveBatch([{id:'stmt',statement:bEntry}]);
 const c=new LiveVault(new Graph(state));await c.unlock(password);
 assert.equal(c.records()[0].statement.paymentDate,'2026-11-27');
 assert.equal(c.records()[0].statement.rows[1].amount,42);
});

test('rule and category same-field changes need approval, other updates continue',async()=>{
 const {a,b,state}=await pair();await a.upsertMerchantRule(rule());await b.unlock(password);
 await a.upsertMerchantRule(rule('Mac'));
 const prior=state.get('rules');
 await assert.rejects(b.upsertMerchantRule(rule('Galaxy')),/別端末|停止しました/);
 assert.equal(state.get('rules'),prior);
 b.setRuleConflictResolver(items=>{assert.equal(items[0].field,'displayName');return false;});
 await assert.rejects(b.upsertMerchantRule(rule('Galaxy')),/中止/);
 assert.equal(state.get('rules'),prior);
 b.setRuleConflictResolver(()=>true);
 await b.upsertMerchantRule(rule('Galaxy'));
 const c=new LiveVault(new Graph(state));await c.unlock(password);
 assert.equal(c.merchantRules()[0].displayName,'Galaxy');
 await c.upsertCategory({id:'food',name:'食費A',color:'orange'});
 const d=new LiveVault(new Graph(state));await d.unlock(password);
 await c.upsertCategory({id:'food',name:'食費B',color:'orange'});
 await assert.rejects(d.upsertCategory({id:'food',name:'食費C',color:'orange'}),/別端末|停止しました/);
});

test('unflagging a saved fixed cost persists through vault reopen and preserves independent rule edits',async()=>{
 const {a,b,state}=await pair();
 const original={...rule(),cardId:'rakuten-mizuho',mode:'exact',categoryId:'food',fixedCost:{frequency:'monthly',state:'active',startOn:'2026-08-01'}};
 await a.upsertMerchantRule(original);await b.unlock(password);
 const editor=b.captureRuleEditBase();
 await a.upsertMerchantRule({...original,displayName:'Remote name'});
 const {fixedCost:removed,...ordinary}=original;
 b.setRuleConflictResolver(()=>{throw new Error('independent rule edits must merge');});
 await b.upsertMerchantRule(ordinary,editor);
 const fresh=new LiveVault(new Graph(state));await fresh.unlock(password);
 assert.deepEqual(fresh.merchantRules(),[{...ordinary,displayName:'Remote name'}]);
 await fresh.upsertMerchantRule({...fresh.merchantRules()[0],fixedCost:original.fixedCost},fresh.captureRuleEditBase());
 await a.refresh();assert.deepEqual(a.merchantRules()[0].fixedCost,original.fixedCost);
});
test('rule edit baseline survives refresh before typing and merges independent remote fields',async()=>{
 const {a,b,state}=await pair();await a.upsertMerchantRule(rule());await b.unlock(password);
 const original=b.merchantRules()[0],editor=b.captureRuleEditBase();
 await a.upsertMerchantRule({...rule(),priority:250});await b.refresh();
 assert.equal(b.merchantRules()[0].priority,250);assert.equal(editor.document.rules[0].priority,100);
 b.setRuleConflictResolver(()=>{throw new Error('independent fields must not prompt');});
 await b.upsertMerchantRule({...original,displayName:'Local'},editor);
 const fresh=new LiveVault(new Graph(state));await fresh.unlock(password);
 assert.equal(fresh.merchantRules()[0].priority,250);assert.equal(fresh.merchantRules()[0].displayName,'Local');
});

for(const removed of [false,true])test(`rule editor after refresh detects remote ${removed?'deletion':'same-field change'} without overwriting on cancel`,async()=>{
 const {a,b,state}=await pair();await a.upsertMerchantRule(rule());await b.unlock(password);
 const original=b.merchantRules()[0],editor=b.captureRuleEditBase();
 if(removed)await a.removeMerchantRule(original.id);else await a.upsertMerchantRule(rule('Remote'));
 await b.refresh();const before=state.get('rules');let calls=0;
 b.setRuleConflictResolver(items=>{calls++;assert.ok(items.some(x=>x.field===(removed?'rule':'displayName')));return false;});
 await assert.rejects(b.upsertMerchantRule({...original,displayName:'Local'},editor),/中止/);
 assert.equal(calls,1);assert.equal(state.get('rules'),before);
});

test('rule collisions match exact field; independent rule changes are harmless',()=>{
 const base={...emptyRules(),rules:[rule()]},left=structuredClone(base),right=structuredClone(base);
 left.rules[0].displayName='A';right.rules[0].priority=99;
 assert.deepEqual(detectRuleEditCollisions(base,left,right),[]);
 right.rules[0].displayName='B';
 assert.deepEqual(detectRuleEditCollisions(base,left,right).map(x=>x.field),['displayName']);
});

test('a confirmed year write followed by refresh outage is success-with-warning, not failure',async()=>{
 const {a,b,state,aGraph}=await pair();await a.saveBatch([{id:'stmt',statement:statement()}]);
 // Fault must occur after the actual write, not in the new pre-write scope check.
 const write=aGraph.writeYearVault.bind(aGraph);aGraph.writeYearVault=async(...args)=>{const receipt=await write(...args);aGraph.failNextList=true;return receipt;};
 const ids=await a.saveBatch([{id:'stmt',statement:statement(199)}]);
 assert.deepEqual(ids,['stmt']);
 assert.match(a.takeMutationWarning(),/保存は確認できました/);
 const c=new LiveVault(new Graph(state));await c.unlock(password);assert.equal(c.records()[0].statement.rows[0].amount,199);
 await b.unlock(password);
 await a.delete('stmt');
 assert.match(a.takeMutationWarning(),/削除は確認できました/);
 await b.refresh();assert.equal(b.records().length,0);
});

test('multi-year save with later failure reports outcome unknown, not definite failure',async()=>{
 const {a,state,aGraph}=await pair();aGraph.failYear='2027';
 await assert.rejects(a.saveBatch([
  {id:'first',statement:statement(100,'one','2026-11')},
  {id:'second',statement:statement(200,'two','2027-01')},
 ]),CloudWriteUncertainError);
 assert.ok(state.has(bucket('2026')));
});

test('asset conflict details show record/date and values, but redact credentials',()=>{
 const base={...emptyAssets(),oneTime:[{id:'once-test-a',date:'2026-11-18',name:'食費',amount:3000,kind:'expense',status:'done',fromAccountId:'rakuten-bank',toAccountId:null}]};
 const local=structuredClone(base),remote=structuredClone(base);
 local.oneTime[0].amount=4000;remote.oneTime[0].amount=5000;
 const collisions=detectAssetsEditCollisions(base,local,remote);
 const details=describeAssetsEditCollisions(base,local,remote,collisions);
 assert.equal(details[0].label,'2026-11-18・食費');
 assert.equal(details[0].localValue,'4,000円');assert.equal(details[0].remoteValue,'5,000円');
 const secret1={...emptyAssets(),payrollAutoPassphrase:'SENSITIVE SECRET A'},secret2={...emptyAssets(),payrollAutoPassphrase:'SENSITIVE SECRET B'};
 const hidden=describeAssetsEditCollisions(emptyAssets(),secret1,secret2,detectAssetsEditCollisions(emptyAssets(),secret1,secret2));
 assert.equal(JSON.stringify(hidden).includes('SENSITIVE SECRET'),false);
});

test('form dirty guards are independent and included in beforeunload tracking',async()=>{
 const ui=await readFile(new URL('../src/ui/assets-settings.ts',import.meta.url),'utf8');
 assert.match(ui,/let mizuhoPlanDirty=false/);
 assert.match(ui,/if\(!mizuhoPlanDirty\)/);
 assert.match(ui,/'mizuho-plan-form'\)\.addEventListener\('input'/);
 assert.doesNotMatch(ui,/setMizuhoTransferPlan\(plan\);\s*cardDebitAccountsDirty=false/);
 assert.match(ui,/isDirty:\(\)=>[^;]*mizuhoPlanDirty/);
 const cardSettings=await readFile(new URL('../src/ui/card-settings.ts',import.meta.url),'utf8');
 assert.match(cardSettings,/isDirty:\(\)=>dirty/);
});

test('explicit approval honors local deletion against a remote edited statement',async()=>{
 const {a,b,state}=await pair();await a.saveBatch([{id:'stmt',statement:statement()}]);await b.unlock(password);
 await a.saveBatch([{id:'stmt',statement:statement(120)}]);
 b.setStatementConflictResolver(items=>{assert.ok(items.some(c=>c.path==='record'));return true;});
 await b.delete('stmt');
 const c=new LiveVault(new Graph(state));await c.unlock(password);assert.equal(c.records().length,0);
});

test('explicit approval honors local rule and asset deletion against remote edits',async()=>{
 const {a,b,state}=await pair();await a.upsertMerchantRule(rule());await b.unlock(password);
 await a.upsertMerchantRule(rule('Mac'));
 b.setRuleConflictResolver(items=>{assert.ok(items.some(c=>c.field==='rule'));return true;});
 await b.removeMerchantRule('rule-a');
 const c=new LiveVault(new Graph(state));await c.unlock(password);assert.equal(c.merchantRules().length,0);
 const once={id:'once-test-a',date:'2026-11-18',name:'test',amount:1000,kind:'expense',status:'done',fromAccountId:'rakuten-bank',toAccountId:null};
 await a.upsertOneTime(once);await b.refresh();
 await a.upsertOneTime({...once,name:'Changed'});
 b.setAssetConflictResolver(items=>{assert.equal(items[0].field,'delete');return true;});
 await b.deleteOneTime(once.id);
 const d=new LiveVault(new Graph(state));await d.unlock(password);assert.equal(d.assetSettings().oneTime.length,0);
});

test('H201: a rejected batch conflict stops all years before the first write',async()=>{
 const {a,b,state}=await pair();
 await a.saveBatch([{id:'older',statement:statement(100,'a','2027-01')}]);
 await b.unlock(password);
 await a.saveBatch([{id:'older',statement:statement(120,'a','2027-01')}]);
 const before=structuredClone(state);let calls=0;
 b.setStatementConflictResolver(()=>{calls++;return false;});
 await assert.rejects(b.saveBatch([
  {id:'other',statement:statement(100,'new','2026-01')},
  {id:'older',statement:statement(140,'a','2027-01')},
 ]),CloudEditCancelledError);
 assert.equal(calls,1);assert.deepEqual(state,before);assert.equal(b.hasPendingYearBatch,false);
});

test('concurrent edits to a category definition detect name conflict, independent colors merge',()=>{
 const base={...emptyRules(),categoryDefinitions:[{id:'food',name:'Food',color:'orange'}]};
 const left=structuredClone(base),right=structuredClone(base);
 left.categoryDefinitions[0].name='食費';right.categoryDefinitions[0].color='teal';
 assert.deepEqual(detectRuleEditCollisions(base,left,right),[]);
 right.categoryDefinitions[0].name='外食';
 assert.deepEqual(detectRuleEditCollisions(base,left,right).map(c=>c.field),['name']);
});

/** Actual encrypted files and delayed approvals, no real Graph requests. */
function deferredApproval(){
 let entered,release;
 const waiting=new Promise(resolve=>{entered=resolve;});
 const answer=new Promise(resolve=>{release=resolve;});
 return {waiting,release,resolver:()=>{entered();return answer;}};
}
const onceEntry={id:'once-test-a',date:'2026-11-18',name:'test',amount:1000,kind:'expense',status:'done',fromAccountId:'rakuten-bank',toAccountId:null};
async function conflictFixture(domain){
 const f=await pair(),{a,b,state}=f;
 const initial=domain==='statement'?()=>a.saveBatch([{id:'stmt',statement:statement()}]):domain==='rules'?()=>a.upsertMerchantRule(rule()):()=>a.upsertOneTime(onceEntry);
 const remote=domain==='statement'?()=>a.saveBatch([{id:'stmt',statement:statement(120)}]):domain==='rules'?()=>a.upsertMerchantRule(rule('Remote')):()=>a.upsertOneTime({...onceEntry,amount:1200});
 const local=domain==='statement'?()=>b.saveBatch([{id:'stmt',statement:statement(150)}]):domain==='rules'?()=>b.upsertMerchantRule(rule('Local')):()=>b.upsertOneTime({...onceEntry,amount:1500});
 await initial();await b.unlock(password);await remote();
 const setResolver=domain==='statement'?fn=>b.setStatementConflictResolver(fn):domain==='rules'?fn=>b.setRuleConflictResolver(fn):fn=>b.setAssetConflictResolver(fn);
 return {...f,local,setResolver,remoteFile:domain==='statement'?bucket('2026'):domain==='rules'?'rules':'assets'};
}
test('非同期の競合承認中にロックまたは再解除しても旧編集を書き込まない',async()=>{
 for(const domain of ['statement','rules','assets'])for(const reopen of [false,true]){
  const {b,state,local,setResolver,remoteFile}=await conflictFixture(domain);
  const before=state.get(remoteFile),approval=deferredApproval();setResolver(approval.resolver);
  const operation=local();const rejected=assert.rejects(operation,/保管庫が変更|中止/);
  await approval.waiting;b.lock();if(reopen)await b.unlock(password);
  approval.release(true);await rejected;
  assert.equal(state.get(remoteFile),before);assert.equal(b.unlocked,reopen);
  assert.equal(b.hasPendingYearBatch,false);
 }
});
test('非同期の競合承認後に索引の世代を確認できなければ保存を中止する',async()=>{
 for(const domain of ['statement','rules','assets']){
  const {bGraph,state,local,setResolver,remoteFile}=await conflictFixture(domain);
  const before=state.get(remoteFile),approval=deferredApproval();setResolver(approval.resolver);
  const operation=local();const rejected=assert.rejects(operation,/現行世代を確認できません/);
  await approval.waiting;
  const otherState=new Map(),other=new LiveVault(new Graph(otherState));await other.create(password);
  bGraph.readFinanceIndex=async()=>new Graph(otherState).read('index');
  approval.release(true);await rejected;assert.equal(state.get(remoteFile),before);
 }
});
test('承認待ちの間にETagが変われば新しい競合内容の承認を要求する',async()=>{
 for(const domain of ['statement','rules','assets']){
  const {a,state,local,setResolver,remoteFile}=await conflictFixture(domain);
  const approval=deferredApproval();let calls=0;setResolver(()=>++calls===1?approval.resolver():false);
  const operation=local();const rejected=assert.rejects(operation,/中止/);await approval.waiting;
  if(domain==='statement')await a.saveBatch([{id:'stmt',statement:statement(130)}]);
  else if(domain==='rules')await a.upsertMerchantRule(rule('New remote'));
  else await a.upsertOneTime({...onceEntry,amount:1300});
  const before=state.get(remoteFile);approval.release(true);await rejected;
  assert.equal(calls,2);assert.equal(state.get(remoteFile),before);
 }
});

// Gate precisely the first read after invocation, without timers. Capture the
// response before blocking so a delayed refresh really contains stale data.
function pauseNextRead(graph,method){
 const original=graph[method].bind(graph);let entered,release;
 const waiting=new Promise(resolve=>{entered=resolve;});
 const proceed=new Promise(resolve=>{release=resolve;});
 graph[method]=async(...args)=>{graph[method]=original;const result=await original(...args);entered();await proceed;return result;};
 return {waiting,release};
}
async function settingsRaceFixture(domain){
 const f=await pair(),{a,b}=f;
 if(domain==='assets')await a.setBirthMonth('2000-01');else await a.upsertMerchantRule(rule());
 await b.unlock(password);
 const changeRemote=()=>domain==='assets'?a.setBirthMonth('2001-02'):a.upsertMerchantRule(rule('Remote'));
 const saveLocal=()=>domain==='assets'?b.setPayrollDepositAccount('rakuten-bank'):b.upsertMerchantRule(rule('Added','OTHER','rule-b'));
 const check=v=>{
   if(domain==='assets'){
     assert.equal(v.assetSettings().birthMonth,'2001-02');
     assert.equal(v.assetSettings().payrollDepositAccount,'rakuten-bank');
   }else{
     assert.equal(v.merchantRules().find(r=>r.id==='rule-a')?.displayName,'Remote');
     assert.equal(v.merchantRules().find(r=>r.id==='rule-b')?.displayName,'Added');
   }
 };
 return {...f,changeRemote,saveLocal,check,readMethod:domain==='assets'?'readAssetSettings':'readMerchantRules',file:domain};
}
for(const domain of ['assets','rules']){
 test(`最終監査: ${domain} の保存開始後に先行refreshが完了しても別端末の変更を失わない`,async()=>{
   const {a,b,bGraph,state,changeRemote,saveLocal,check,readMethod}=await settingsRaceFixture(domain);
   await changeRemote();
   const read=pauseNextRead(bGraph,readMethod);
   const refresh=b.refresh();const rejected=assert.rejects(refresh,/取得中に設定の保存/);await read.waiting;
   const index=pauseNextRead(bGraph,'readFinanceIndex');
   const save=saveLocal();await index.waiting;
   try{
     read.release();await rejected;
     await assert.rejects(b.refresh(),/設定を保存中/);
     await assert.rejects(saveLocal(),/保存中/);
   }finally{index.release();}
   await save;check(b);await a.refresh();check(a);
   const fresh=new LiveVault(new Graph(state));await fresh.unlock(password);check(fresh);
 });
 test(`最終監査: ${domain} の保存完了より遅いrefreshで保存済み状態を巻き戻さない`,async()=>{
   const {a,b,bGraph,changeRemote,saveLocal,check,readMethod}=await settingsRaceFixture(domain);
   const read=pauseNextRead(bGraph,readMethod);
   const refresh=b.refresh();const rejected=assert.rejects(refresh,/取得中に設定の保存/);await read.waiting;
   try{await changeRemote();await saveLocal();check(b);}finally{read.release();}
   await rejected;check(b);await a.refresh();check(a);
 });
 test(`最終監査: ${domain} の旧refreshで保存結果未確認の再保存禁止を解除しない`,async()=>{
   const {b,bGraph,state,changeRemote,saveLocal,check,readMethod,file}=await settingsRaceFixture(domain);
   await changeRemote();
   const read=pauseNextRead(bGraph,readMethod);
   const refresh=b.refresh();const rejected=assert.rejects(refresh,/取得中に設定の保存/);await read.waiting;
   const method=domain==='assets'?'writeAssetSettings':'writeMerchantRules';
   const original=bGraph[method].bind(bGraph);
   bGraph[method]=async(...args)=>{await original(...args);throw new Error('test response lost');};
   try{await assert.rejects(saveLocal(),CloudWriteUncertainError);}finally{read.release();bGraph[method]=original;}
   await rejected;
   const committed=state.get(file);await assert.rejects(saveLocal(),CloudWriteUncertainError);assert.equal(state.get(file),committed);
   await b.refresh();check(b);
 });
}

 test('H201: failure of pre-write cross-year scope verification stops without changing ciphertext',async()=>{
 const {a,state,aGraph}=await pair();await a.saveBatch([{id:'stmt',statement:statement()}]);
 const before=structuredClone(state);aGraph.failNextList=true;
 await assert.rejects(a.saveBatch([{id:'stmt',statement:statement(199)}]),/最新の年度明細/);
 assert.deepEqual(state,before);aGraph.failNextList=true;await assert.rejects(a.delete('stmt'),/最新の年度明細/);assert.deepEqual(state,before);
 });

async function multiYearApprovalFixture(){
 const f=await pair(),{a,b}=f;
 await a.saveBatch([{id:'older',statement:statement(100,'a','2027-01')}]);await b.unlock(password);
 await a.saveBatch([{id:'older',statement:statement(120,'a','2027-01')}]);
 const items=[{id:'other',statement:statement(100,'new','2026-01')},{id:'older',statement:statement(140,'a','2027-01')}];
 return {...f,items};
}
test('H201: batch approval outside lock preserves independent changes and applies reviewed edits once',async()=>{
 const {a,b,state,items}=await multiYearApprovalFixture(),approval=deferredApproval();let calls=0;
 b.setStatementConflictResolver(items=>{calls++;assert.ok(items.every(c=>c.recordId==='older'));return approval.resolver();});
 const operation=b.saveBatch(items);await approval.waiting;
 assert.equal(state.has(bucket('2026')),false);
 // A second device can obtain the same lock while the user is considering the review.
 await a.saveBatch([{id:'unrelated',statement:statement(90,'other','2028-01')}]);
 approval.release(true);await operation;assert.equal(calls,1);
 await a.refresh();assert.deepEqual(a.records().map(r=>r.id).sort(),['older','other','unrelated']);
 assert.equal(a.records().find(r=>r.id==='older').statement.statedTotal,140);
});
test('H201: batch approval cannot be reused after the approved revision changes',async()=>{
 const {a,b,state,items}=await multiYearApprovalFixture(),approval=deferredApproval();
 b.setStatementConflictResolver(approval.resolver);
 const operation=b.saveBatch(items);const rejected=assert.rejects(operation,/承認した競合内容が変更/);
 await approval.waiting;await a.saveBatch([{id:'older',statement:statement(130,'a','2027-01')}]);
 const before=structuredClone(state);approval.release(true);await rejected;
 assert.deepEqual(state,before);assert.equal(b.hasPendingYearBatch,false);
});
test('H201: locking and unlocking during batch approval invalidates old edit',async()=>{
 const {b,state,items}=await multiYearApprovalFixture(),approval=deferredApproval();
 b.setStatementConflictResolver(approval.resolver);
 const operation=b.saveBatch(items);const rejected=assert.rejects(operation,/保管庫が変更/);
 await approval.waiting;b.lock();await b.unlock(password);const before=structuredClone(state);
 approval.release(true);await rejected;assert.deepEqual(state,before);assert.equal(b.hasPendingYearBatch,false);
});
test('H201: after approval a later year write failure keeps the first committed year recoverable',async()=>{
 const {b,bGraph,state,items}=await multiYearApprovalFixture();b.setStatementConflictResolver(()=>true);bGraph.failYear='2027';
 await assert.rejects(b.saveBatch(items),CloudWriteUncertainError);assert.ok(state.has(bucket('2026')));assert.equal(b.hasPendingYearBatch,true);
 bGraph.failYear=null;const result=await b.inspectPendingYearBatch();assert.equal(result.find(r=>r.id==='other').status,'saved');assert.equal(result.find(r=>r.id==='older').status,'conflict');
 await b.resumePendingYearBatch(()=>true);assert.equal(b.hasPendingYearBatch,false);
});

test('H201: changing the local draft while approval is pending requires a new review',async()=>{
 const {b,state,items}=await multiYearApprovalFixture(),approval=deferredApproval();
 b.setStatementConflictResolver(approval.resolver);
 const operation=b.saveBatch(items);const rejected=assert.rejects(operation,/承認中に編集内容が変更/);
 await approval.waiting;items[0].statement.sourceName='changed draft';const before=structuredClone(state);
 approval.release(true);await rejected;assert.deepEqual(state,before);assert.equal(b.hasPendingYearBatch,false);
});

test('settings conflict descriptions show dated account routes and category names, not internal identifiers',()=>{
 const base=emptyAssets(),local=structuredClone(base),remote=structuredClone(base);
 const id='custom-category-fixture';
 local.nisaCardRule={cardId:'smbc-nl',merchantContains:'FUND',enabled:true};
 remote.nisaCardRule={cardId:'amazon',merchantContains:'FUND',enabled:true};
 local.cardDebitAccounts={'smbc-nl':'rakuten-bank'};remote.cardDebitAccounts={'smbc-nl':'mizuho-bank'};
 local.cardDebitAccountHistory={'smbc-nl':[{effectiveOn:'2027-01-01',accountId:'rakuten-bank'}]};
 remote.cardDebitAccountHistory={'smbc-nl':[{effectiveOn:'2027-02-01',accountId:'mizuho-bank'}]};
 const rows=describeAssetsEditCollisions(base,local,remote,detectAssetsEditCollisions(base,local,remote),x=>x===id?'食料品':undefined);
 const visible=rows.map(x=>[x.label,x.localValue,x.remoteValue]).flat().join(' ');
 assert.match(visible,/三井住友カード/);assert.match(visible,/Amazonカード/);assert.match(visible,/2027-01-01/);assert.match(visible,/2027-02-01/);
 assert.match(visible,/楽天銀行/);assert.match(visible,/みずほ銀行/);assert.doesNotMatch(visible,/smbc-nl|rakuten-bank|mizuho-bank|nisaCardRule|effectiveOn/);
});

test('existing one-time and recurring editor baselines survive a refresh and merge independent changes',async()=>{
 const {a,b}=await pair();
 const once={id:'once-baseline',date:'2026-11-18',name:'Original',amount:1000,kind:'income',status:'planned',fromAccountId:null,toAccountId:'rakuten-bank'};
 const recurring={id:'rec-baseline',name:'Original',amount:1000,kind:'income',fromAccountId:null,toAccountId:'rakuten-bank',frequency:'monthly',dayOfMonth:20,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true};
 await a.upsertOneTime(once);await a.upsertRecurring(recurring);await b.unlock(password);
 const base=b.captureAssetEditBase();
 await a.upsertOneTime({...once,amount:2000});await a.upsertRecurring({...recurring,amount:2000});await b.refresh();
 b.setAssetConflictResolver(()=>{throw Error('independent edits should not conflict');});
 await b.upsertOneTime({...once,name:'Edited'},undefined,base);
 await b.upsertRecurring({...recurring,name:'Edited'},base);
 assert.equal(b.assetSettings().oneTime[0].amount,2000);assert.equal(b.assetSettings().oneTime[0].name,'Edited');
 assert.equal(b.assetSettings().recurring[0].amount,2000);assert.equal(b.assetSettings().recurring[0].name,'Edited');
});

test('a stale existing entry editor cannot overwrite a competing change without approval',async()=>{
 const {a,b,state}=await pair();
 const once={id:'once-baseline',date:'2026-11-18',name:'Original',amount:1000,kind:'income',status:'planned',fromAccountId:null,toAccountId:'rakuten-bank'};
 await a.upsertOneTime(once);await b.unlock(password);const base=b.captureAssetEditBase();
 await a.upsertOneTime({...once,amount:2000});await b.refresh();const before=structuredClone(state);
 let calls=0;b.setAssetConflictResolver(collisions=>{calls++;assert.ok(collisions.some(c=>c.field==='amount'));return false;});
 await assert.rejects(b.upsertOneTime({...once,amount:3000},undefined,base),CloudEditCancelledError);
 assert.equal(calls,1);assert.deepEqual(state,before);
});

test('category edit opened before refresh preserves a separate remote rename',async()=>{
 const {a,b}=await pair();
 const category={id:'cat-editor-baseline',name:'Original category',color:'blue'};
 await a.applyCategoryBatch({upserts:[category],removeIds:[]});await b.unlock(password);
 const base=b.captureRuleEditBase();
 await a.applyCategoryBatch({upserts:[{...category,name:'Remote name'}],removeIds:[]});await b.refresh();
 b.setRuleConflictResolver(()=>{throw Error('independent category edits should not conflict');});
 await b.applyCategoryBatch({upserts:[{...category,color:'green'}],removeIds:[]},base);
 assert.deepEqual(b.merchantCategories().find(x=>x.id===category.id),{...category,name:'Remote name',color:'green'});
});
