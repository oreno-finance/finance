import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {emptyAssets} from '../dist/src/cloud/assets.js';
import {reconcileBalance} from '../dist/src/cloud/balance-reconciliation.js';
import {nearestProjectionIndex} from '../dist/src/ui/future-projection.js';

const saved=(id,balance,date)=>({id,accountId:'rakuten-bank',balance,observedAt:`${date}T12:00:00Z`});
const fixture=()=>{const d=emptyAssets();d.snapshots=[saved('prev-snapshot',50000,'2026-11-01'),saved('now-snapshot',43000,'2026-11-10')];return d;};
const recon=(d=fixture(),ready=true)=>reconcileBalance(d,'rakuten-bank',[],[],null,ready,'2026-11-22');
test('reconciliation uses the PREVIOUS snapshot and never the new balance as its own baseline',()=>{
  const d=fixture(), before=structuredClone(d);
  const r=recon(d);
  assert.ok(r);assert.equal(r.predicted,50000);assert.equal(r.actual,43000);assert.equal(r.difference,-7000);
  assert.equal(r.previous.id,'prev-snapshot');assert.equal(r.latest.id,'now-snapshot');
  assert.deepEqual(d,before,'calculation never changes the OneDrive document');
});
test('recurring bank expense changes expected balance but does not manufacture a missing entry',()=>{
  const d=fixture();
  d.recurring.push({id:'rent-001',name:'口座引落',kind:'expense',amount:5000,fromAccountId:'rakuten-bank',toAccountId:null,
    frequency:'monthly',dayOfMonth:5,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true});
  const r=recon(d);
  assert.equal(r.predicted,45000);
  assert.equal(r.difference,-2000);
});
test('planned one-off movement is flagged as a possible cause of an apparent mismatch',()=>{
  const d=fixture();
  d.oneTime=[{id:'once-001',date:'2026-11-06',name:'予定の引落',kind:'expense',amount:3000,
    status:'planned',fromAccountId:'rakuten-bank',toAccountId:null}];
  const r=recon(d);
  assert.equal(r.predicted,50000);assert.equal(r.difference,-7000);
  assert.equal(r.provisionalEntries,1);assert.equal(r.provisionalDelta,-3000);
  assert.equal(r.predicted+r.provisionalDelta,47000);
});
test('a confirmed change may match the expected value exactly',()=>{
  const d=fixture();d.snapshots[1].balance=50000;
  const r=recon(d);
  assert.equal(r.difference,0);
});
test('same-day corrections and future-dated confirmations do not produce false comparisons',()=>{
  const d=fixture();d.snapshots[0].observedAt='2026-11-10T10:00:00Z';
  assert.equal(recon(d),null);
  d.snapshots[0].observedAt='2026-11-01T12:00:00Z';
  d.snapshots[1].observedAt='2026-12-10T12:00:00Z';
  assert.equal(recon(d),null);
});
test('investment reconciliation calculation remains read-only even though the UI does not display it',()=>{
  const d=emptyAssets();d.snapshots=[{...saved('old-investment',100000,'2026-11-01'),accountId:'nisa'},
    {...saved('new-investment',107000,'2026-11-10'),accountId:'nisa'}];
  const r=reconcileBalance(d,'nisa',[],[],null,true,'2026-11-22');
  assert.equal(r.difference,7000);assert.equal(r.actual,107000);assert.equal(r.predicted,100000);
});
test('graph pointer position is clamped and consistently resolves monthly values',()=>{
  assert.equal(nearestProjectionIndex(10,10,840,13),0);
  assert.equal(nearestProjectionIndex(60,10,840,13),0);
  assert.equal(nearestProjectionIndex(824,10,840,13),12);
  assert.equal(nearestProjectionIndex(60+387,10,840,13),6);
  assert.equal(nearestProjectionIndex(900,10,840,13),12);
  assert.equal(nearestProjectionIndex(200,10,0,13),0);
  assert.equal(nearestProjectionIndex(Number.NaN,10,840,13),0);
});
test('interactive graph has filter, drag and keyboard support without touching saved assets',()=>{
  const ui=readFileSync(new URL('../src/ui/future-projection.ts',import.meta.url),'utf8');
  assert.match(ui,/future-chart-filters/);assert.match(ui,/aria-pressed/);
  assert.match(ui,/pointerdown/);assert.match(ui,/pointermove/);assert.match(ui,/ArrowRight/);
  assert.match(ui,/role:'slider'/);assert.match(ui,/chosenMonth/);
});
test('startup notification buttons shrink to their content and separator is absent',()=>{
  const css=readFileSync(new URL('../public/styles/startup-recovery.css',import.meta.url),'utf8');
  assert.match(css,/display:flex;flex-wrap:wrap;justify-content:flex-start/);
  assert.match(css,/border-top:0/);
  assert.doesNotMatch(css,/grid-column:1\/-1/);
});

test('reconciliation lists the exact signed calculation inputs, excludes suppressed and overdue plans, and identifies same-day items',()=>{
  const d=fixture();d.payrollDepositAccount='rakuten-bank';d.cardDebitAccounts={'smbc-nl':'rakuten-bank'};
  d.recurring=[{id:'salary-plan',name:'給与予定',kind:'income',amount:10000,fromAccountId:null,toAccountId:'rakuten-bank',frequency:'monthly',dayOfMonth:5,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true},
    {id:'savings-plan',name:'貯金振替',kind:'transfer',amount:2000,fromAccountId:'rakuten-bank',toAccountId:'cash-savings',frequency:'monthly',dayOfMonth:8,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true}];
  d.oneTime=[{id:'overdue-plan',date:'2026-11-10',name:'未確認引落',kind:'expense',amount:3000,status:'planned',fromAccountId:'rakuten-bank',toAccountId:null},
    {id:'done-inflow',date:'2026-11-07',name:'単発入金',kind:'income',amount:500,status:'done',fromAccountId:null,toAccountId:'rakuten-bank'}];
  const income=[{id:'salary-fixture',employerId:'main',kind:'salary',paidOn:'2026-11-05',payPeriod:'2026-11',netPay:12000,grossPay:null,taxablePay:null,currency:'JPY',revision:1}];
  const records=[{id:'card-fixture',statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'fixture',billingMonth:'2026-10',paymentDate:'2026-11-10',statedTotal:4000,confirmation:'confirmed',warnings:[],rows:[{id:'charge-fixture',usedOn:'2026-10-10',merchant:'SHOP',amount:4000}]}}];
  const before=structuredClone(d);const r=reconcileBalance(d,'rakuten-bank',records,income,'rakuten-bank',true,'2026-11-22');
  assert.equal(r.predicted,56500);assert.equal(r.difference,-13500);
  assert.deepEqual(r.movements.filter(e=>e.included).map(e=>[e.date,e.source,e.delta]),[['2026-11-05','Payroll',12000],['2026-11-07','単発入出金',500],['2026-11-08','定期予定',-2000],['2026-11-10','カード引落',-4000]]);
  assert.equal(r.previous.balance+r.movements.filter(e=>e.included).reduce((sum,e)=>sum+e.delta,0),r.predicted);
  assert.deepEqual(r.movements.filter(e=>!e.included).map(e=>[e.name,e.delta]),[['未確認引落',-3000]]);
  assert.equal(r.provisionalEntries,1);assert.equal(r.provisionalDelta,-3000);assert.deepEqual(d,before);
  const pendingOnly=reconcileBalance({...d,recurring:[]},'rakuten-bank',[],[],null,true,'2026-11-22');
  assert.ok(!pendingOnly.movements.some(e=>e.included&&e.date===pendingOnly.latestDay),'excluded same-day plans are not included');
});


test('acknowledgement is specific to the two observations and current recomputed amount',()=>{
 const d=fixture(),r=recon(d);assert.equal(r.accepted,false);
 d.snapshots[1].reconciliationAcceptance={previousId:r.previous.id,predicted:r.predicted,actual:r.actual};
 assert.equal(recon(d).accepted,true);assert.equal(recon(d).difference,-7000);
 d.oneTime=[{id:'adjustment-fixture',date:'2026-11-05',name:'既存の支出',kind:'expense',amount:1000,status:'done',fromAccountId:'rakuten-bank',toAccountId:null}];
 assert.equal(recon(d).accepted,false);assert.equal(recon(d).difference,-6000);
 d.oneTime=[];d.snapshots.push(saved('newest-snapshot',42000,'2026-11-15'));assert.equal(recon(d).accepted,false);
});
