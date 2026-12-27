import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {forecastBankBalances,prepareBankForecast} from '../dist/src/cloud/salary-projection.js';
import {homeOverview} from '../dist/src/home/overview.js';
import {forecastAccounts} from '../dist/src/home/account-events.js';
import {homeActions,statementReviewDate} from '../dist/src/home/action-items.js';
import {monthlyReport} from '../dist/src/summary/monthly-summary.js';

const card=(id,cardId='smbc-nl',amount=20000,paymentDate='2026-11-27',confirmation='confirmed',billingMonth='2026-10')=>({
  id,statement:{provider:'smbc',cardId,sourceKind:'paste',sourceName:'sample',billingMonth,paymentDate,
    statedTotal:amount,confirmation,warnings:[],rows:[{id:`row-${id}`,usedOn:'2026-10-21',merchant:'SHOP',amount}]}
});
const snapshot=(id,accountId,balance,day='2026-11-01')=>({id,accountId,balance,observedAt:`${day}T00:00:00.000Z`});
const salary=(id,paidOn,netPay)=>({id,employerId:'main',payPeriod:paidOn.slice(0,7),paidOn,netPay,grossPay:null,taxablePay:null,currency:'JPY',kind:'salary',revision:1});
const assets=()=>({nisaCardRule:null,recurring:[],oneTime:[],snapshots:[],payrollDepositAccount:null,cardDebitAccounts:{'smbc-nl':'rakuten-bank'}});
const source=(records=[card('card-1')],rest={})=>({records,rules:[],categories:[],assets:assets(),
  payroll:{ready:true,syncedAt:Date.parse('2026-11-18T00:00:00Z'),entries:[salary('pay','2026-11-10',30000)]},currentPeriod:'2026-11',...rest});
const today='2026-11-18';

test('home reuses unchanged payment-date monthly cashflow and does not mutate input',()=>{
  const s=source();s.assets.payrollDepositAccount='rakuten-bank';s.assets.snapshots.push(snapshot('snap-1','rakuten-bank',15000));
  const before=JSON.stringify(s);
  const home=homeOverview(s,today),monthly=monthlyReport('2026-11',s);
  assert.equal(home.report.monthlyBalance,monthly.monthlyBalance);
  assert.equal(home.report.cardOutflow,20000);
  assert.equal(home.outflow,20000);
  assert.equal(home.report.income,30000);
  assert.equal(home.forecast.accounts[0].projected,55000); // Includes next-month projected salary by the 45-day horizon
  assert.equal(home.forecast.debits[0].afterBalance,25000);
  assert.equal(JSON.stringify(s),before);
});

test('missing statement month is explicitly missing even when payroll predicts positive cashflow',()=>{
  const s=source([card('prev','smbc-nl',20000,'2026-10-27','confirmed','2026-09')]);
  const home=homeOverview(s,today);
  assert.equal(home.coverage,'missing');
  assert.equal(home.outflow,null);
  assert.ok(home.actions.some(a=>a.kind==='missing-statements'));
});

test('a confirmed zero amount is never invented from an absent month',()=>{
  const home=homeOverview(source([]),today);
  assert.equal(home.coverage,'missing');
  assert.equal(home.report.cardOutflow,null);
});

test('unassigned card debit has no made-up bank account or after-balance and suggests configuration',()=>{
  const s=source();s.assets.cardDebitAccounts={};s.assets.snapshots.push(snapshot('snap-1','rakuten-bank',100000));
  const home=homeOverview(s,today);
  assert.equal(home.forecast.debits[0].accountId,null);
  assert.equal(home.forecast.debits[0].afterBalance,null);
  assert.ok(home.actions.some(a=>a.kind==='card-account'&&a.target==='settings'));
  assert.ok(!home.actions.some(a=>a.kind==='shortage'));
});

test('no snapshot means no invented forecast or balance-shortage alert',()=>{
  const home=homeOverview(source(),today);
  assert.equal(home.accounts[0].current,null);
  assert.ok(!home.accounts.some(a=>'predicted' in a));
  assert.ok(!home.actions.some(a=>a.kind==='shortage'));
});

test('warning uses daily net balance; no false alarm after same-day salary',()=>{
  const s=source();s.assets.payrollDepositAccount='rakuten-bank';s.payroll.entries=[];s.assets.snapshots.push(snapshot('snap-1','rakuten-bank',10000,'2026-11-15'));
  let home=homeOverview(s,today);
  assert.ok(home.actions.some(a=>a.kind==='shortage'));
  s.payroll.entries=[salary('same-day','2026-11-27',50000)];
  home=homeOverview(s,today);
  assert.ok(!home.actions.some(a=>a.kind==='shortage'));
  assert.equal(home.forecast.debits[0].afterBalance,40000);
});

test('incomplete Payroll, provisional bills and invalid statements suppress confident shortage claims',()=>{
  const s=source();s.assets.snapshots.push(snapshot('snap-1','rakuten-bank',1));
  s.payroll.ready=false;
  const warn=()=>homeOverview(s,today).actions.find(a=>a.kind==='shortage');
  assert.equal(warn()?.severity,'medium');assert.match(warn().title,/可能性/);
  s.payroll.ready=true;s.records[0].statement.confirmation='provisional';
  assert.equal(warn()?.severity,'medium');assert.match(warn().detail,/概算/);
  s.records[0].statement.confirmation='confirmed';s.records[0].statement.statedTotal=999;
  assert.ok(!homeOverview(s,today).actions.some(a=>a.kind==='shortage'));
});

test('bank-to-bank transfer moves money but never adds household spending',()=>{
  const s=source();s.assets.snapshots.push(snapshot('snap-r','rakuten-bank',100000),snapshot('snap-m','mizuho-bank',10000));
  s.assets.oneTime=[{id:'once-transfer',date:'2026-11-20',name:'送金',amount:30000,kind:'transfer',status:'planned',
    fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank'}];
  const home=homeOverview(s,today);
  assert.equal(home.report.recurringTransfers,0);
  assert.equal(home.report.oneTimeExpense,0);
  assert.equal(home.forecast.accounts[0].projected,50000); // 100k - 30k transfer - 20k card
  assert.equal(home.forecast.accounts[1].projected,40000);
});

test('a manual bank schedule replaced by a matching one-time entry is counted once',()=>{
  const s=source([]);s.assets.snapshots.push(snapshot('snap-r','rakuten-bank',100000));
  s.assets.recurring=[{id:'repeat-1',name:'貯金',amount:10000,kind:'transfer',fromAccountId:'rakuten-bank',toAccountId:'cash-savings',
    frequency:'monthly',dayOfMonth:25,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true}];
  s.assets.oneTime=[{id:'once-1',date:'2026-11-25',name:'貯金',amount:10000,kind:'transfer',status:'done',fromAccountId:'rakuten-bank',toAccountId:'cash-savings'}];
  assert.equal(forecastAccounts(s,today,15).accounts[0].projected,90000);
});

test('issuer schedule reminders appear only after their guideline date and stop when confirmed',()=>{
  assert.equal(statementReviewDate('rakuten-mizuho','2026-11-27'),'2026-11-12');
  assert.equal(statementReviewDate('amazon','2026-11-26'),'2026-11-11');
  assert.equal(statementReviewDate('smbc-nl','2026-11-10'),'2026-10-26');
  assert.equal(statementReviewDate('bic-suica','2026-11-04'),'2026-10-17');
  assert.equal(statementReviewDate('recruit-jcb','2026-11-10'),'2026-10-25');
  assert.equal(statementReviewDate('goldpoint','2026-11-27'),'2026-11-11');
  const s=source([card('provisional','rakuten-mizuho',20000,'2026-11-27','provisional')]);
  const report=monthlyReport('2026-11',s);
  const forecast=forecastAccounts(s,today);
  assert.equal(homeActions(s,report,forecast,'2026-11-11').filter(x=>x.kind==='provisional').length,0);
  assert.equal(homeActions(s,report,forecast,'2026-11-18').filter(x=>x.kind==='provisional').length,1);
  s.records.push(card('confirmed','rakuten-mizuho',20000,'2026-11-27','confirmed'));
  assert.equal(homeActions(s,report,forecast,'2026-11-18').filter(x=>x.kind==='provisional').length,0);
});

test('uncategorized remains counted but not actionable on home; balance and payroll notices remain',()=>{
  const s=source();s.assets.snapshots.push(snapshot('snap-old','rakuten-bank',200000,'2026-09-01'));
  const overview=homeOverview(s,today),actions=overview.actions;
  assert.ok(monthlyReport(today.slice(0,7),s).unclassifiedCount>0);
  assert.ok(!actions.some(x=>x.kind==='unclassified'));
  assert.ok(actions.some(x=>x.kind==='stale-balance'&&x.target==='assets'));
  s.assets.snapshots.push(snapshot('other','mizuho-bank',1000,'2026-09-01'),snapshot('fresh','rakuten-bank',200000,today));
  assert.deepEqual(homeOverview(s,today).actions.filter(x=>x.kind==='stale-balance').map(x=>x.id),['stale:mizuho-bank']);
  s.payroll.ready=false;
  assert.ok(homeOverview(s,today).actions.some(x=>x.kind==='payroll'&&x.target==='settings'));
});

test('UI has home first on reload, locked-data protection and safe text rendering',()=>{
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  const main=readFileSync(new URL('../src/main.ts',import.meta.url),'utf8');
  const home=readFileSync(new URL('../src/ui/home.ts',import.meta.url),'utf8');
  const css=readFileSync(new URL('../public/styles/home.css',import.meta.url),'utf8');
  assert.ok(html.indexOf('id="nav-home"')<html.indexOf('id="nav-import"'));
  assert.ok(html.indexOf('id="home-view"')<html.indexOf('id="import-view"'));
  assert.match(html,/<div id="import-view" class="hidden">/);
  assert.match(main,/showView\('home'\);/);
  assert.doesNotMatch(main,/showView\(lastView/);
  assert.match(home,/if\(!source\)/);
  assert.match(home,/textContent=content/);
  assert.doesNotMatch(home,/innerHTML/);
  assert.match(css,/@media\(max-width:530px\)/);
});

test('unknown payroll deposit destination or stale payroll sync does not trigger a confident shortage',()=>{
  const s=source();s.assets.snapshots.push(snapshot('snap-1','rakuten-bank',100));
  assert.equal(homeOverview(s,today).actions.find(x=>x.kind==='shortage')?.severity,'medium');
  s.assets.payrollDepositAccount='rakuten-bank';
  s.payroll.syncedAt=Date.parse('2026-10-01T00:00:00Z');
  assert.ok(!homeOverview(s,today).actions.some(x=>x.kind==='shortage'),'stale income still covers the modeled debit');
  s.payroll.entries=[];
  assert.equal(homeOverview(s,today).actions.find(x=>x.kind==='shortage')?.severity,'medium');
});

test('10th-payment SMBC review guidance handles year rollover',()=>{
  assert.equal(statementReviewDate('smbc-nl','2027-01-10'),'2026-12-26');
  assert.equal(statementReviewDate('goldpoint','2027-01-12'),'2027-01-11');
  assert.equal(statementReviewDate('smbc-nl','2027-01-27'),'2027-01-11');
});


test('home balance cards share current balances, with NISA, zero and unavailable payroll',()=>{
  const s=source();s.assets.snapshots=[snapshot('r','rakuten-bank',100000),snapshot('m','mizuho-bank',0),snapshot('n','nisa',20000)];
  s.assets.payrollDepositAccount='rakuten-bank';s.payroll.ready=false;
  const work=prepareBankForecast(s.records,s.assets);
  const now=forecastBankBalances(s.assets,today,s.records,[],'rakuten-bank',today,work).accounts;
  const h=homeOverview(s,today);
  for(const a of h.accounts){assert.equal(a.current,now[a.id].balance);assert.ok(!('predicted' in a));}
  assert.equal(h.accounts.find(a=>a.id==='mizuho-bank').current,0);
  assert.equal(h.accounts.find(a=>a.id==='cash-savings').current,null);
  assert.equal(h.accounts.find(a=>a.id==='nisa').current,20000);
});
test('movement identity pairs only the original transfer, including a single NISA-side event',()=>{
  const s=source([]);
  s.assets.oneTime=['a','b','c'].map((id,i)=>({id,date:'2026-11-20',name:'transfer',amount:5000,kind:'transfer',status:'planned',fromAccountId:'rakuten-bank',toAccountId:i===2?'nisa':'mizuho-bank'}));
  const h=forecastAccounts(s,today);const transfers=h.upcomingMovements.filter(x=>x.transferId);
  assert.equal(transfers.length,5);
  assert.deepEqual([...new Set(transfers.map(x=>x.transferId))],['once:a','once:b','once:c']);
  assert.equal(transfers.filter(x=>x.transferId==='once:a').reduce((v,x)=>v+x.amount,0),0);
});


test('card plus direct recurring bank expense warns about shortage on the actual date',()=>{
  const s=source([card('bill','smbc-nl',150000)]);
  s.payroll.entries=[];s.assets.payrollDepositAccount='rakuten-bank';
  s.assets.snapshots=[snapshot('snap-r','rakuten-bank',190000,'2026-11-17')];
  s.assets.recurring=[{id:'direct-expense',name:'銀行引落',kind:'expense',amount:50000,fromAccountId:'rakuten-bank',toAccountId:null,
    frequency:'monthly',dayOfMonth:28,monthOfYear:null,weekday:null,startOn:'2026-11-01',endOn:'2026-11-30',categoryId:null,enabled:true}];
  let action=homeOverview(s,today).actions.find(a=>a.kind==='shortage');
  assert.equal(action.severity,'high');assert.match(action.detail,/11\/28.*-10,000円.*不足 10,000円/);
  s.records=[];s.assets.snapshots[0].balance=40000;
  action=homeOverview(s,today).actions.find(a=>a.kind==='shortage');assert.match(action.detail,/11\/28.*-10,000円/);
  s.assets.snapshots[0].balance=50000;
  assert.ok(!homeOverview(s,today).actions.some(a=>a.kind==='shortage'),'zero does not trigger a default warning');
});

test('configured floor is per bank, strict below, and detects current or future shortfalls without card events',()=>{
  const s=source([]);s.payroll.entries=[];s.assets.payrollDepositAccount='rakuten-bank';
  s.assets.snapshots=[snapshot('snap-r','rakuten-bank',190000,'2026-11-17'),snapshot('snap-m','mizuho-bank',5000,'2026-11-17')];
  s.assets.balanceWarningLimits={'rakuten-bank':50000,'mizuho-bank':5000};
  s.assets.oneTime=[{id:'once-transfer',date:'2026-11-20',name:'送金',amount:150000,kind:'transfer',status:'planned',fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank'}];
  let actions=homeOverview(s,today).actions.filter(a=>a.kind==='shortage');
  assert.equal(actions.length,1);assert.match(actions[0].title,/楽天銀行.*設定下限/);assert.match(actions[0].detail,/11\/20.*40,000円.*50,000円/);
  s.assets.balanceWarningLimits={'rakuten-bank':40000,'mizuho-bank':6000};
  actions=homeOverview(s,today).actions.filter(a=>a.kind==='shortage');
  assert.equal(actions.length,1);assert.match(actions[0].title,/みずほ銀行/);assert.match(actions[0].detail,/11\/18.*5,000円.*6,000円/);
  s.assets.snapshots[1].observedAt='2026-01-01T00:00:00Z';
  assert.ok(!homeOverview(s,today).actions.some(a=>a.kind==='shortage'),'no fabricated balance from stale snapshot');
});

test('future negative balance wins over floor warning, past dips and events outside the 45-day horizon do not warn',()=>{
  const s=source([]);s.payroll.entries=[];s.assets.payrollDepositAccount='rakuten-bank';
  s.assets.snapshots=[snapshot('snap-r','rakuten-bank',100000,'2026-11-01')];s.assets.balanceWarningLimits={'rakuten-bank':50000};
  const once=(id,date,amount,kind)=>({id,date,amount,kind,name:'架空の入出金',status:'planned',fromAccountId:kind==='expense'?'rakuten-bank':null,toAccountId:kind==='income'?'rakuten-bank':null});
  s.assets.oneTime=[{...once('past-out','2026-11-02',120000,'expense'),status:'done'},{...once('past-in','2026-11-03',120000,'income'),status:'done'},once('future-out','2027-01-03',200000,'expense')];
  assert.ok(!homeOverview(s,today).actions.some(a=>a.kind==='shortage'));
  s.assets.oneTime.push(once('floor-out','2026-11-25',60000,'expense'),once('negative-out','2026-11-26',50000,'expense'));
  const a=homeOverview(s,today).actions.filter(a=>a.kind==='shortage');assert.equal(a.length,1);assert.match(a[0].detail,/11\/26.*-10,000円/);
});

test('home balance delta uses both payment-month reports and does not invent a missing comparison',()=>{
 const records=[card('now'),card('prev','smbc-nl',10000,'2026-10-27','confirmed','2026-09')];
 const s=source(records);s.payroll.entries.push(salary('prev-pay','2026-10-10',15000));
 assert.equal(homeOverview(s,today).balanceDelta,5000);
 assert.equal(homeOverview({...s,records:[records[0]]},today).balanceDelta,null);
 assert.equal(homeOverview({...s,records:[records[1]]},today).balanceDelta,null);
 s.payroll.entries[0].netPay=10000;
 assert.equal(homeOverview(s,today).balanceDelta,-15000);
});


test('old but successfully synced Payroll is not a home action; failed sync and missing card month still are',()=>{
 const s=source([card('prev','smbc-nl',20000,'2026-10-27','confirmed','2026-09')]);
 s.payroll.syncedAt=Date.parse('2026-10-01T00:00:00Z');
 let actions=homeOverview(s,today).actions;
 assert.ok(!actions.some(a=>a.kind==='payroll'));assert.ok(actions.some(a=>a.kind==='missing-statements'));
 s.payroll.ready=false;actions=homeOverview(s,today).actions;
 assert.ok(actions.some(a=>a.id==='payroll:not-ready'));assert.ok(actions.some(a=>a.kind==='missing-statements'));
});


test('unresolved fixed cost affects configured card debit accounts, not unrelated savings',()=>{
 const s=source([]);s.payroll.entries=[];s.assets.payrollDepositAccount='rakuten-bank';
 s.assets.snapshots=['rakuten-bank','mizuho-bank','cash-savings'].map((id,i)=>snapshot('snap-'+i,id,10000));
 const fixed={id:'synthetic-unresolved',pattern:'UNOBSERVED',mode:'prefix',displayName:'',cardId:null,enabled:true,priority:100,fixedCost:{state:'active',frequency:'monthly',startOn:'2026-11-01'}};
 s.rules=[fixed];s.assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};
 const reasons=()=>Object.fromEntries(forecastAccounts(s,today).accounts.map(a=>[a.accountId,a.reason]));
 assert.deepEqual(reasons(),{'rakuten-bank':'unknown-fixed-amount','mizuho-bank':null,'cash-savings':null});
 s.assets.cardDebitAccountHistory={'smbc-nl':[{effectiveOn:'2026-11-01',accountId:'rakuten-bank'},{effectiveOn:'2026-12-01',accountId:'mizuho-bank'}]};s.assets.cardDebitAccounts={'smbc-nl':'mizuho-bank'};
 assert.deepEqual(reasons(),{'rakuten-bank':'unknown-fixed-amount','mizuho-bank':'unknown-fixed-amount','cash-savings':null});
 s.rules=[{...fixed,cardId:'amazon'}];assert.deepEqual(reasons(),{'rakuten-bank':null,'mizuho-bank':null,'cash-savings':null});
});

test('stale Payroll without usable income affects only receiving accounts; a usable cached salary does not',()=>{
 const s=source([]);s.payroll.entries=[];s.assets.payrollDepositAccount='rakuten-bank';s.assets.snapshots=['rakuten-bank','mizuho-bank','cash-savings'].map((id,i)=>snapshot('snap-'+i,id,10000));
 const before=forecastAccounts(s,today).accounts;assert.ok(before.every(a=>a.reliable));
 s.payroll.stale=true;const stale=forecastAccounts(s,today).accounts;
 assert.deepEqual(stale.map(a=>a.projected),before.map(a=>a.projected));
 assert.deepEqual(stale.map(a=>a.reason),['payroll-unavailable',null,null]);
 s.assets.payrollDepositAccount='mizuho-bank';s.assets.payrollDepositAccountHistory=[{effectiveOn:'2026-11-01',accountId:'rakuten-bank'},{effectiveOn:'2026-12-01',accountId:'mizuho-bank'}];
 assert.deepEqual(forecastAccounts(s,today).accounts.map(a=>a.reason),['payroll-unavailable','payroll-unavailable',null]);
 s.payroll.entries=[salary('cached','2026-11-10',30000)];assert.ok(forecastAccounts(s,today).accounts.every(a=>a.reliable));
 s.payroll.entries=[];s.payroll.stale=false;assert.ok(forecastAccounts(s,today).accounts.every(a=>a.reliable));
});


test('debit after-balances retain numeric estimates and limit dated reasons to their account and payment day',()=>{
 const s=source([card('first','smbc-nl',20000,'2026-11-20','confirmed','2026-10'),card('other','amazon',1000,'2026-11-19','provisional','2026-10'),card('later','smbc-nl',5000,'2026-12-10','provisional','2026-11')]);
 s.payroll.entries=[];s.assets.payrollDepositAccount='rakuten-bank';s.assets.cardDebitAccounts.amazon='mizuho-bank';
 s.assets.snapshots=[snapshot('r','rakuten-bank',100000,'2026-11-17'),snapshot('m','mizuho-bank',10000,'2026-11-17')];
 const debits=()=>Object.fromEntries(forecastAccounts(s,today).debits.map(d=>[d.id,d]));
 let d=debits();assert.equal(d.first.afterBalance,80000);assert.equal(d.first.balanceReliable,true);assert.deepEqual(d.first.balanceIssues,[]);
 assert.equal(d.other.afterBalance,9000);assert.equal(d.other.balanceReliable,true);assert.deepEqual(d.other.balanceIssues,[]);
 assert.equal(d.later.afterBalance,75000);assert.equal(d.later.balanceReliable,true);assert.deepEqual(d.later.balanceIssues,[]);
 s.assets.oneTime=[{id:'same-day',date:'2026-11-17',name:'当日の入金予定',amount:12000,kind:'income',status:'planned',fromAccountId:null,toAccountId:'rakuten-bank'}];
 d=debits();assert.equal(d.first.afterBalance,80000);assert.equal(d.first.balanceReliable,true);assert.deepEqual(d.first.balanceIssues,[]);
 assert.deepEqual(d.other.balanceIssues,[]);
 s.assets.oneTime=[];
 s.assets.snapshots[0]=snapshot('r','rakuten-bank',100000,'2026-11-20');
 const sameDay=forecastAccounts(s,'2026-11-20').debits.find(x=>x.id==='first');
 assert.equal(sameDay.afterBalance,100000);assert.equal(sameDay.balanceReliable,true);assert.deepEqual(sameDay.balanceIssues,[]);
 const next=forecastAccounts(s,'2026-11-20').debits.find(x=>x.id==='later');assert.equal(next.afterBalance,95000);
 s.assets.snapshots[0]=snapshot('r','rakuten-bank',100000,'2026-11-17');
 s.payroll.stale=true;d=debits();assert.equal(d.first.afterBalance,80000);assert.equal(d.first.balanceReliable,false);assert.ok(d.first.balanceIssues.some(x=>x.reason==='payroll-unavailable'));assert.ok(!d.other.balanceIssues.some(x=>x.reason==='payroll-unavailable'));
 s.payroll.entries=[salary('last-pay','2026-10-19',30000)];
 s.assets.recurring=[{id:'direct',name:'毎月の固定支出',amount:1000,kind:'expense',fromAccountId:'rakuten-bank',toAccountId:null,frequency:'monthly',dayOfMonth:19,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true}];
 d=debits();assert.equal(d.first.afterBalance,109000);assert.equal(d.first.balanceReliable,true);assert.deepEqual(d.first.balanceIssues,[]);
 s.assets.snapshots=s.assets.snapshots.filter(x=>x.accountId!=='rakuten-bank');d=debits();assert.equal(d.first.afterBalance,null);assert.equal(d.first.balanceIssues[0].reason,'no-snapshot');
 s.assets.cardDebitAccounts={};d=debits();assert.equal(d.first.afterBalance,null);assert.equal(d.first.balanceIssues[0].reason,'missing-card-account');
});


test('cached Payroll year gaps do not become confirmed zero-income balance projections',()=>{
  const s=source([]);s.assets.payrollDepositAccount='rakuten-bank';
  s.assets.snapshots=[snapshot('r','rakuten-bank',100000,'2026-12-20'),snapshot('m','mizuho-bank',20000,'2026-12-20')];
  s.payroll={ready:true,stale:true,syncedAt:Date.parse('2026-12-25T00:00:00Z'),years:['2026'],entries:[salary('cached','2026-12-25',30000)]};
  const h=homeOverview(s,'2027-01-15');
  assert.equal(h.report.payrollReady,false);
  assert.equal(h.accounts.find(a=>a.id==='rakuten-bank').current,null);
  assert.equal(h.accounts.find(a=>a.id==='rakuten-bank').snapshot.balance,100000);
  assert.equal(h.accounts.find(a=>a.id==='mizuho-bank').current,20000);
  assert.equal(h.monthEnd.rakuten,null);
  assert.equal(h.forecast.accounts.find(a=>a.accountId==='rakuten-bank').reliable,false);
  assert.equal(h.forecast.accounts.find(a=>a.accountId==='mizuho-bank').reliable,true);
  s.payroll.years.push('2027');assert.notEqual(homeOverview(s,'2027-01-15').accounts.find(a=>a.id==='rakuten-bank').current,null);
  s.payroll={ready:false,years:[],syncedAt:null,entries:[]};
  const missing=homeOverview(s,'2027-01-15');assert.equal(missing.accounts.find(a=>a.id==='rakuten-bank').current,null);assert.equal(missing.accounts.find(a=>a.id==='mizuho-bank').current,20000);
});
