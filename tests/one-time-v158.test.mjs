import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import {emptyAssets,validateAssets,validateOneTime,mergeAssets,recurringCoveredByOneTime} from '../dist/src/cloud/assets.js';
import {forecastAssets} from '../dist/src/cloud/asset-projection.js';
import {forecastBankBalances} from '../dist/src/cloud/salary-projection.js';
import {bankTimeline} from '../dist/src/summary/bank-timeline.js';
import {monthlyReport} from '../dist/src/summary/monthly-summary.js';
import {mizuhoTransferForBill} from '../dist/src/cloud/mizuho-transfer.js';
import {LiveVault} from './helpers/coordinated-vault.mjs';
import {GraphError} from '../dist/src/cloud/onedrive-api.js';
import {encryptAssets,decryptAssets,freshSalt,deriveCloudKey} from '../dist/src/cloud/cloud-crypto.js';
import {readFileSync} from 'node:fs';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const secret='secure test passphrase for one-off cloud records';
const once=(id='once-1',extra={})=>({id,date:'2026-11-20',name:'現金で支払った',amount:5000,kind:'expense',status:'done',fromAccountId:'rakuten-bank',toAccountId:null,...extra});
const snap=(id,account,balance,date='2026-11-16T10:00:00+09:00')=>({id,accountId:account,balance,observedAt:date});
const entry=(id='rec-1')=>({id,name:'定期保険',amount:6000,kind:'expense',fromAccountId:'rakuten-bank',toAccountId:null,frequency:'monthly',dayOfMonth:20,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true});
const doc=()=>({...emptyAssets(),snapshots:[snap('bank-r','rakuten-bank',100000),snap('bank-m','mizuho-bank',0),snap('bank-n','nisa',10000)]});
const source=(assets,records=[])=>({assets:records.length?assets:{...assets,cardNoUseMonths:['2026-11']},records,rules:[],categories:[],payroll:{ready:true,syncedAt:1,entries:[{id:'pay-1',employerId:'main',kind:'salary',paidOn:'2026-11-27',payPeriod:'2026-11',netPay:200000,grossPay:null,taxablePay:null,currency:'JPY',revision:1}]},currentPeriod:'2026-11'});
class Graph {
  constructor(data){this.data=data;this.fail=false;}
  read(k){const x=this.data.get(k);return x?{text:x.text,id:k,etag:`"${x.rev}"`}:null;}
  write(k,text,ref){if(this.fail)throw new Error('simulated save failure');const before=this.data.get(k);if(before&&(!ref||ref.etag!==`"${before.rev}"`))throw new GraphError(412,'conflict');if(!before&&ref)throw new GraphError(412,'conflict');const rev=(before?.rev??0)+1;this.data.set(k,{text,rev});return {id:k,etag:`"${rev}"`};}
  async readFinanceIndex(){return this.read('index');}
  async writeFinanceIndex(text,ref){return this.write('index',text,ref);}
  async readLiveVault(){return null;}
  async ensurePayrollNamespace(){}
  async listYearFiles(){return [];}
  async readMerchantRules(){return this.read('rules');}
  async writeMerchantRules(text,ref){return this.write('rules',text,ref);}
  async readAssetSettings(){return this.read('assets');}
  async writeAssetSettings(text,ref){return this.write('assets',text,ref);}
}

test('legacy assets remain backward-compatible without adding optional fields',()=>{
  const legacy=emptyAssets();assert.deepEqual(validateAssets(legacy),legacy);
  assert.deepEqual(mergeAssets(legacy,legacy,legacy),legacy);
});
test('one-off validation rejects unsafe amount, invalid date, same-account transfers and false funding routes',()=>{
  assert.deepEqual(validateOneTime(once()),once());
  for(const patch of [{amount:0},{amount:1.5},{date:'2026-02-30'},{name:' '},{kind:'deposit'},{status:'paid'},{id:10000000},{fromAccountId:'nonsense'},{cardFunding:true}])
    assert.throws(()=>validateOneTime(once('once-1',patch)));
  const transfer=once('once-t',{kind:'transfer',fromAccountId:'rakuten-bank',toAccountId:'rakuten-bank'});
  assert.throws(()=>validateOneTime(transfer),/別々/);
  assert.equal(validateOneTime(once('once-t',{kind:'transfer',fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank',cardFunding:true})).cardFunding,true);
});
test('one-off planned expense and done income appear after the baseline, without changing stored snapshots',()=>{
  const assets=doc();assets.oneTime=[once('once-exp',{status:'planned',date:'2026-11-18',amount:12000}),once('once-inc',{kind:'income',name:'臨時入金',status:'done',date:'2026-11-19',fromAccountId:null,toAccountId:'rakuten-bank',amount:4000})];
  const report=forecastAssets(assets,'2026-11-19');
  assert.equal(report['rakuten-bank'].balance,104000);
  assert.deepEqual(report['rakuten-bank'].overdue,{count:1,delta:-12000,debit:-12000});
  assert.equal(assets.snapshots[0].balance,100000);
  assets.snapshots.push(snap('new-bank','rakuten-bank',85000,'2026-11-19T13:00:00+09:00'));
  assert.equal(forecastAssets(assets,'2026-11-19')['rakuten-bank'].balance,85000);
  assert.equal(forecastAssets(assets,'2026-11-21')['rakuten-bank'].balance,85000);
});
test('bank-to-bank transfers change account forecasts and bank timeline, never household balance',()=>{
  const assets=doc();assets.oneTime=[once('once-t',{kind:'transfer',name:'貯金へ',amount:20000,fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank',date:'2026-11-20'})];
  const forecast=forecastBankBalances(assets,'2026-11-30',[],[],null,'2026-11-17');
  assert.equal(forecast.accounts['rakuten-bank'].balance,80000);
  assert.equal(forecast.accounts['mizuho-bank'].balance,20000);
  const timeline=bankTimeline('2026-11',source(assets,[]),'2026-11-17');
  assert.equal(timeline.endBalance,80000);
  assert.equal(timeline.days[0].delta,-20000);
  const month=monthlyReport('2026-11',source(assets));
  assert.equal(month.oneTimeExpense,0);
  assert.equal(month.monthlyBalance,200000);
});
test('cash withdrawal does not count as household consumption, explicit expense does',()=>{
  const assets=doc();assets.oneTime=[once('once-w',{kind:'withdrawal',name:'ATM引出',amount:10000}),once('once-e',{kind:'expense',name:'現金を使った',amount:3000,date:'2026-11-21'})];
  const month=monthlyReport('2026-11',source(assets));
  assert.equal(month.oneTimeExpense,3000);
  assert.equal(month.monthlyBalance,197000);
  assert.equal(forecastAssets(assets,'2026-11-30')['rakuten-bank'].balance,87000);
});
test('one-time income adds to monthly income, while transfer and withdrawal remain neutral',()=>{
  const assets=doc();assets.oneTime=[once('once-i',{kind:'income',fromAccountId:null,toAccountId:'rakuten-bank',amount:7000,name:'返金'})];
  const month=monthlyReport('2026-11',source(assets));
  assert.equal(month.oneTimeIncome,7000);
  assert.equal(month.monthlyBalance,207000);
});
test('manual matching recurrence replaces the schedule for forecasts and monthly totals',()=>{
  const assets=doc();assets.recurring=[entry()];assets.oneTime=[once('done-rec',{date:'2026-11-20',name:'定期保険',amount:6000})];
  assert.equal(recurringCoveredByOneTime(assets.recurring[0],'2026-11-20',assets.oneTime),true);
  assert.equal(forecastAssets(assets,'2026-11-25')['rakuten-bank'].balance,94000);
  const report=monthlyReport('2026-11',source(assets));
  assert.equal(report.recurringExpense,0);
  assert.equal(report.oneTimeExpense,6000);
  assert.equal(report.monthlyBalance,194000);
  assert.deepEqual(bankTimeline('2026-11',source(assets),'2026-11-17').days.map(d=>d.delta),[-6000]);
});
test('explicit Mizuho card-funding transfer prevents predicted duplicate, including later manual dates',()=>{
  const assets=doc();assets.mizuhoTransferPlan={enabled:true,leadDays:3,extraForSmallBills:true};assets.cardDebitAccounts={'rakuten-mizuho':'mizuho-bank'};
  const bill={cardId:'rakuten-mizuho',amount:24245,paymentDate:'2026-11-27'};
  assert.equal(mizuhoTransferForBill(bill,assets)?.amount,30000);
  assets.oneTime=[once('fund-1',{kind:'transfer',name:'カード代送金',date:'2026-11-25',amount:30000,fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank',cardFunding:true})];
  assert.equal(mizuhoTransferForBill(bill,assets),null);
});
test('one-time entries are encrypted, with no plaintext payee or amount visible',async()=>{
  const assets={...doc(),oneTime:[once('secret-entry',{name:'PERSONAL BANK TRANSFER',amount:76321})]};
  const salt=freshSalt(),key=await deriveCloudKey(secret,salt);
  const cipher=await encryptAssets(assets,key,salt);
  assert.equal(cipher.includes('PERSONAL BANK TRANSFER'),false);
  assert.equal(cipher.includes('76321'),false);
  assert.deepEqual(await decryptAssets(cipher,key,salt),validateAssets(assets));
});
test('concurrent devices merge independent one-time records and persist tombstones',()=>{
  const base=emptyAssets();const a={...base,oneTime:[once('left-1')]},b={...base,oneTime:[once('right-2',{amount:7000})]};
  const merged=mergeAssets(base,a,b);
  assert.deepEqual(merged.oneTime.map(x=>x.id).sort(),['left-1','right-2']);
  const removed={...merged,oneTime:merged.oneTime.filter(x=>x.id!=='left-1'),deletedOneTime:['left-1']};
  const result=mergeAssets(merged,removed,merged);
  assert.deepEqual(result.oneTime.map(x=>x.id),['right-2']);
  assert.deepEqual(result.deletedOneTime,['left-1']);
});
test('LiveVault persists, updates and deletes one-time records through encrypted assets with no statement changes',async()=>{
  const store=new Map(),graph=new Graph(store),vault=new LiveVault(graph);await vault.create(secret);
  await vault.upsertOneTime(once('once-a',{name:'SECRET WIRE TRANSFER'}));
  assert.equal(store.get('assets').text.includes('SECRET WIRE TRANSFER'),false);
  assert.equal(store.has('rules'),false);
  const b=new LiveVault(new Graph(store));await b.unlock(secret);
  assert.equal(b.assetSettings().oneTime[0].name,'SECRET WIRE TRANSFER');
  await b.upsertOneTime(once('once-a',{name:'UPDATED',status:'planned'}));
  await vault.refresh();assert.equal(vault.assetSettings().oneTime[0].name,'UPDATED');
  await vault.deleteOneTime('once-a');
  await b.refresh();assert.deepEqual(b.assetSettings().oneTime,[]);
  assert.deepEqual(b.assetSettings().deletedOneTime,['once-a']);
});
test('failed OneDrive write cannot mutate local recorded one-time entries',async()=>{
  const store=new Map(),graph=new Graph(store),vault=new LiveVault(graph);await vault.create(secret);
  graph.fail=true;
  await assert.rejects(vault.upsertOneTime(once('failed')),/failure/);
  assert.equal(vault.assetSettings().oneTime,undefined);
});
test('UI registers the modal and keeps balance rows in the full history dialog',()=>{
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  const css=readFileSync(new URL('../public/styles/cloud-gate.css',import.meta.url),'utf8');
  const ui=readFileSync(new URL('../src/ui/assets-settings.ts',import.meta.url),'utf8');
  assert.match(html,/id="assets-once-add"/);
  assert.match(html,/<dialog id="assets-once-dialog"/);
  assert.match(html,/id="assets-once-list"/);
  assert.match(ui,/history.append\(all\)/);
  assert.match(ui,/historyList.replaceChildren\(\.\.\.items.map\(rowFor\)\)/);
  assert.match(css,/assets-history-amount\{[^}]*text-align:right/);
});

test('future savings and NISA projection include a single planned transfer exactly once',async()=>{
  const {futureProjection}=await import('../dist/src/cloud/future-projection.js');
  const assets=doc();assets.snapshots.push(snap('bank-c','cash-savings',50000));
  assets.oneTime=[once('once-saving',{kind:'transfer',name:'臨時貯金',date:'2026-11-22',amount:10000,fromAccountId:'rakuten-bank',toAccountId:'cash-savings'}),
    once('once-nisa',{kind:'transfer',name:'NISAに臨時入金',date:'2026-12-03',amount:5000,fromAccountId:'rakuten-bank',toAccountId:'nisa'})];
  const options={today:'2026-11-17',targetMonth:'2026-12',changeMonth:'2026-12',savingsRuleId:null,savingsAmount:0,nisaMonthly:0,nisaAnnualReturn:0};
  const result=futureProjection(assets,[],options);
  assert.deepEqual(result.points.map(p=>[p.month,p.cash,p.nisa]),[['2026-11',60000,10000],['2026-12',60000,15000]]);
});

test('dedicated actual funding save refuses a stale second-device duplicate, preserves the first transfer and remains usable',async()=>{
 const store=new Map(),vault=new LiveVault(new Graph(store));await vault.create(secret);
 await vault.setMizuhoTransferPlan({enabled:true,leadDays:3,extraForSmallBills:true});
 const second=new LiveVault(new Graph(store));await second.unlock(secret);
 const today=new Date().toLocaleDateString('sv-SE');
 const snapshot={billId:'invoice-demo',paymentDate:today,billAmount:24245,transferAmount:30000};
 const movement=once('actual-funding-a',{date:today,kind:'transfer',name:'送金',amount:28000,fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank',cardFunding:true});
 await vault.upsertOneTime(movement,snapshot);
 const encrypted=store.get('assets').text;
 await assert.rejects(second.upsertOneTime({...movement,id:'actual-funding-b',amount:31000},snapshot),/振替が登録/);
 assert.equal(store.get('assets').text,encrypted);
 await second.refresh();assert.deepEqual(second.assetSettings().oneTime.map(e=>[e.id,e.amount]),[['actual-funding-a',28000]]);
 assert.equal(second.assetSettings().mizuhoFundingChecks,undefined);
 await second.upsertOneTime(once('independent-entry'));assert.equal(second.assetSettings().oneTime.length,2);
});

test('M301: overdue credit cannot cover unconfirmed debits; reference, alternative and home warnings agree',async()=>{
 const {homeOverview}=await import('../dist/src/home/overview.js');
 const {expenseComparable}=await import('../dist/src/summary/monthly-summary.js');
 const assets={...doc(),snapshots:[snap('bank-r','rakuten-bank',50000,'2026-11-01T00:00:00Z')],cardNoUseMonths:['2026-11']};
 assets.oneTime=[once('overdue-income',{date:'2026-11-04',status:'planned',kind:'income',fromAccountId:null,toAccountId:'rakuten-bank',amount:100000}),once('overdue-expense',{date:'2026-11-05',status:'planned',amount:60000}),once('future-expense',{date:'2026-11-27',status:'planned',amount:10000})];
 const before=structuredClone(assets),today='2026-11-20';
 const f=forecastBankBalances(assets,'2026-11-30',[],[],null,today).accounts['rakuten-bank'];
 assert.equal(f.balance,40000);assert.deepEqual(f.overdue,{count:2,delta:40000,debit:-60000});
 assert.equal(f.balance+f.overdue.delta,80000);
 const s={...source(assets),currentDay:today,payroll:{ready:true,syncedAt:Date.parse(today+'T00:00:00Z'),entries:[]}};
 const home=homeOverview(s,today),account=home.forecast.accounts.find(a=>a.accountId==='rakuten-bank');
 assert.equal(account.projected,40000);assert.equal(account.reliable,false);
 assert.ok(home.actions.some(a=>a.kind==='shortage'&&/可能性/.test(a.title)));
 assert.ok(home.actions.some(a=>a.kind==='overdue-movement'));
 const timeline=bankTimeline('2026-11',s,today);assert.equal(timeline.endBalance,40000);assert.match(timeline.warning,/80,000円/);
 const report=monthlyReport('2026-11',s);assert.equal(report.pastUnconfirmedOneTime,2);assert.equal(report.pastUnconfirmedExpense,1);assert.equal(report.oneTimeExpense,0);assert.equal(expenseComparable(report),false);
 assert.deepEqual(assets,before);
 assets.oneTime=assets.oneTime.map(e=>e.date<today?{...e,status:'done'}:e);
 const done=forecastBankBalances(assets,'2026-11-30',[],[],null,today).accounts['rakuten-bank'];assert.equal(done.balance,80000);assert.equal(done.overdue,undefined);
});

test('M301: overdue transfer respects each observation day and a unique recurring match is not replayed twice',()=>{
 const assets={...doc(),snapshots:[snap('bank-r','rakuten-bank',100000,'2026-11-01T00:00:00Z'),snap('bank-m','mizuho-bank',30000,'2026-11-10T00:00:00Z')]};
 assets.oneTime=[once('overdue-transfer',{date:'2026-11-05',kind:'transfer',status:'planned',fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank',amount:30000}),once('overdue-rec',{date:'2026-11-20',name:'定期保険',status:'planned',amount:6000})];
 assets.recurring=[entry()];
 const result=forecastAssets(assets,'2026-11-30',[],[],null,undefined,'2026-11-21');
 assert.equal(result['rakuten-bank'].balance,100000);
 assert.deepEqual(result['rakuten-bank'].overdue,{count:2,delta:-36000,debit:-36000});
 assert.equal(result['mizuho-bank'].balance,30000);assert.equal(result['mizuho-bank'].overdue,undefined);
 // Due today is still a plan and is reflected in the projection, not overdue.
 const today=forecastAssets(assets,'2026-11-30',[],[],null,undefined,'2026-11-20');
 assert.equal(today['rakuten-bank'].balance,94000);assert.equal(today['rakuten-bank'].overdue.count,1);
});

test('M301 integration: mixed done/planned matches are ambiguous in both monthly and bank calculations',async()=>{
 const {forecastAccounts}=await import('../dist/src/home/account-events.js');
 const assets=doc();assets.recurring=[entry()];assets.oneTime=[once('done-rec',{name:'定期保険',amount:6000}),once('planned-rec',{name:'定期保険',amount:6000,status:'planned'})];
 const s={...source(assets),currentDay:'2026-11-17'};
 const report=monthlyReport('2026-11',s);assert.equal(report.recurringOneTimeOverlap,1);assert.equal(report.recurringExpense,6000);assert.equal(report.oneTimeExpense,6000);
 const balance=forecastAssets(assets,'2026-11-30',[],[],null,undefined,'2026-11-17');assert.match(balance['rakuten-bank'].warning,/対応が不明/);
 assert.match(bankTimeline('2026-11',s,'2026-11-17').warning,/対応が不明/);
 const home=forecastAccounts(s,'2026-11-17');assert.equal(home.accounts.find(a=>a.accountId==='rakuten-bank').reason,'possible-duplicate');
});

test('M301 integration: an overdue debit can cause a mid-month shortage despite a positive ending balance',()=>{
 const assets=doc();assets.snapshots=[snap('bank-r','rakuten-bank',1000)];
 assets.oneTime=[once('unconfirmed-debit',{date:'2026-11-18',amount:3000,status:'planned'}),once('later-income',{date:'2026-11-25',kind:'income',fromAccountId:null,toAccountId:'rakuten-bank',amount:5000,status:'done'})];
 const timeline=bankTimeline('2026-11',{...source(assets),payroll:{ready:false,entries:[],syncedAt:null}},'2026-11-30');
 assert.equal(timeline.endBalance,6000);assert.equal(timeline.minimum,1000);assert.match(timeline.warning,/残高が不足する可能性/);
});

test('quick completion preserves the same ID, amount, date and card-funding route without duplicating entries',async()=>{
  const store=new Map(),vault=new LiveVault(new Graph(store));await vault.create(secret);
  const plan=once('planned-transfer',{status:'planned',kind:'transfer',toAccountId:'mizuho-bank',categoryId:null,cardFunding:true});
  await vault.upsertOneTime(plan);
  const before=vault.assetSettings().oneTime[0];
  await vault.completeOneTime(before);
  assert.deepEqual(vault.assetSettings().oneTime,[{...before,status:'done'}]);
  await vault.completeOneTime(before);
  const other=new LiveVault(new Graph(store));await other.unlock(secret);
  assert.deepEqual(other.assetSettings().oneTime,[{...before,status:'done'}]);
  await assert.rejects(other.completeOneTime(other.assetSettings().oneTime[0]),/予定/);
});
test('quick completion rejects a changed or deleted remote plan, while preserving unrelated changes',async()=>{
  const store=new Map(),vault=new LiveVault(new Graph(store));await vault.create(secret);
  const a=once('planned-a',{status:'planned'}),b=once('planned-b',{status:'planned'}),c=once('planned-c',{status:'planned'});
  for(const item of [a,b,c])await vault.upsertOneTime(item);
  const other=new LiveVault(new Graph(store));await other.unlock(secret);
  await other.upsertOneTime({...a,amount:8000});await other.deleteOneTime(b.id);
  await assert.rejects(vault.completeOneTime(a),/変更または削除/);
  await assert.rejects(vault.completeOneTime(b),/変更または削除/);
  await vault.completeOneTime(c);await other.refresh();
  const rows=other.assetSettings().oneTime;
  assert.equal(rows.find(x=>x.id===a.id).amount,8000);assert.equal(rows.find(x=>x.id===a.id).status,'planned');
  assert.equal(rows.some(x=>x.id===b.id),false);assert.equal(rows.find(x=>x.id===c.id).status,'done');
});
test('failed quick completion leaves the plan unchanged and can be retried after definite rejection',async()=>{
  const store=new Map(),graph=new Graph(store),vault=new LiveVault(graph);await vault.create(secret);
  const plan=once('planned-failure',{status:'planned'});await vault.upsertOneTime(plan);
  const write=graph.writeAssetSettings.bind(graph);graph.writeAssetSettings=async()=>{throw new GraphError(403,'simulated rejection');};
  await assert.rejects(vault.completeOneTime(plan));assert.equal(vault.assetSettings().oneTime[0].status,'planned');
  graph.writeAssetSettings=write;await vault.completeOneTime(plan);assert.equal(vault.assetSettings().oneTime[0].status,'done');
});
