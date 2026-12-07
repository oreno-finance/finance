import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const js=readFileSync('dist/src/main.js','utf8');
const code=js.slice(js.indexOf('function managerScoped('),js.indexOf('function withCompleteManagedStatement('))+js.slice(js.indexOf('function clearManagerChanges('),js.indexOf('async function saveEditedStatement('));
const original=()=>({rows:[{id:'a',merchant:'SAMPLE',amount:100,usedOn:'2026-11-01'},{id:'b',merchant:'SAMPLE 2',amount:200,usedOn:'2026-11-02'}],statedTotal:300});
function fixture(){
 const saved=original(),s=structuredClone(saved);s.rows.shift();s.rows[0].merchant='EDIT';s.rows[0].usedOn='2026-11-03';s.rows.push({id:'c',merchant:'NEW',amount:50});
 const other=original(),record={id:'a',statement:saved,originalId:'pdf-id'};let rendered=0,writes=0;
 const env={JSON,structuredClone,Map,Set,cachedManagerDraft:null,cachedManagerDirty:()=>false,activeIndex:0,statements:[s,other],savedIds:new Map([[s,'a'],[other,'b']]),savedFingerprints:new Map(),scopedStatementBases:new Map(),importedSignatures:new Map(),originalSaved:new Set(),importStaged:new Set(),
  liveVault:{unlocked:true,readonlyRecords:()=>[record],saveBatch(){writes++;}},lockSequence:0,batchBusy:false,filesBusy:false,cloudRefreshing:false,revisionBusy:false,confirmationPending:()=>false,
  active:()=>env.statements[env.activeIndex],hasUnsavedChanges:()=>true,ordinaryConfirmationOwner:{},requestConfirmation:()=>{throw new Error('unexpected confirmation')},statementWorkingFingerprint:JSON.stringify,statementSignature:JSON.stringify,render:()=>rendered++,$:()=>({focus(){}}),toast(){}};
 const context=vm.createContext(env);vm.runInContext(code,context);return {env,s,other,record,saved,run:()=>context.clearManagerChanges(),rendered:()=>rendered,writes:()=>writes};
}
test('変更クリアは行追加・削除・名称・日付をまとめて復元し別明細・OneDriveを変更しない',async()=>{
 const h=fixture();h.run();assert.deepEqual(h.env.statements[0],h.saved);assert.equal(h.env.statements[1],h.other);assert.equal(h.env.savedIds.get(h.env.statements[0]),'a');assert.equal(h.env.originalSaved.has(h.env.statements[0]),true);assert.equal(h.rendered(),1);assert.equal(h.writes(),0);
});
test('変更クリアはロック・処理中・他の確認中には実行しない',()=>{
 for(const scenario of ['lock','batchBusy','filesBusy','cloudRefreshing','revisionBusy','confirmation']){const h=fixture();if(scenario==='lock')h.env.liveVault.unlocked=false;else if(scenario==='confirmation')h.env.confirmationPending=()=>true;else h.env[scenario]=true;h.run();assert.equal(h.env.statements[0],h.s);assert.equal(h.rendered(),0);assert.equal(h.writes(),0);}
});
test('変更クリアは取込待ち・未保存の新規明細を破棄しない',async()=>{
 for(const scenario of ['import','new']){const h=fixture();if(scenario==='import')h.env.importStaged.add(h.s);else h.env.savedIds.delete(h.s);await h.run();assert.equal(h.env.statements[0],h.s);assert.equal(h.writes(),0);}
});
