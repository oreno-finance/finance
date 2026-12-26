import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyAssets} from '../dist/src/cloud/assets.js';
import {emptyRules,validateRules,mergeRules,displayMerchant,matchingRule} from '../dist/src/cloud/merchant-rules.js';
import {encryptRules,decryptRules,freshSalt,deriveCloudKey} from '../dist/src/cloud/cloud-crypto.js';
import {fixedCostRuleViews,fixedCostCalculationAssets,prepareFixedCostCalculation,prepareCardFixedRule,editRuleFixedDraft,latestFixedEvidence,legacyRuleFixedCost} from '../dist/src/fixed-costs/rule-fixed-costs.js';
import {detectCardSubscriptions,pendingCardSubscriptions} from '../dist/src/subscriptions/detect.js';
import {cardFixedForecast,estimatedCardFixedBills,estimatedMizuhoFunding} from '../dist/src/cloud/card-fixed-estimates.js';
import {reconcileBalance} from '../dist/src/cloud/balance-reconciliation.js';
import {monthlyReport} from '../dist/src/summary/monthly-summary.js';
import {forecastAccounts} from '../dist/src/home/account-events.js';
import {forecastBankBalances} from '../dist/src/cloud/salary-projection.js';
import {bankTimeline} from '../dist/src/summary/bank-timeline.js';
const today='2026-11-26';
const record=(p,amount=1490,cardId='smbc-nl',confirmation='confirmed',merchant='SERVICE')=>({id:`${p}-${cardId}`,statement:{provider:'smbc',cardId,sourceKind:'paste',sourceName:'synthetic',billingMonth:p,paymentDate:`${p}-27`,statedTotal:amount,confirmation,warnings:[],rows:[{id:`row-${p}-${cardId}`,usedOn:`${p}-01`,merchant,amount}]}});
const rule=(extra={})=>({id:'synthetic-rule',pattern:'SERVICE',mode:'exact',displayName:'Service',cardId:'smbc-nl',enabled:true,priority:100,categoryId:null,fixedCost:{frequency:'monthly',state:'active',startOn:'2026-08-01'},...extra});
const source=(records=[],rules=[],assets=emptyAssets(),fixedCostMigrations=[])=>({records,rules,assets,fixedCostMigrations,categories:[],payroll:{ready:false,syncedAt:null,entries:[]},currentPeriod:'2026-11'});
const legacy={id:'synthetic-legacy',name:'Service',payment:'card',cardId:'smbc-nl',merchantKey:'smbc-nl|service',categoryId:null,frequency:'monthly',dayOfMonth:1,monthOfYear:null,weekday:null,startOn:'2026-08-01',endOn:null,amount:1200,priceKind:'fixed',pricing:[{effectiveOn:'2026-08-01',amount:1200}],pauses:[],note:'',updatedAt:'2026-08-01T00:00:00Z'};
test('fixed cost is independent of category and updates from latest confirmed actual without changing accounting',()=>{
  const records=[record('2026-09',1500),record('2026-10',2000),record('2026-11',2500)];
  const base=source(records),withRule=source(records,[rule()]);
  assert.equal(fixedCostRuleViews(withRule,today)[0].charge.amount,2500);
  assert.equal(fixedCostRuleViews(withRule,today)[0].categoryId,null);
  assert.equal(fixedCostRuleViews(source(records,[rule({fixedCost:undefined,categoryId:'fixed'})]),today).length,0);
  assert.equal(fixedCostCalculationAssets(withRule,today).fixedCosts[0].amount,2500);
  assert.equal(withRule.assets.fixedCosts?.length??0,0);
  assert.equal(monthlyReport('2026-10',base).cardOutflow,monthlyReport('2026-10',withRule).cardOutflow);
});
test('provisional, refunds, multiple latest rows and missing evidence never create a new price',()=>{
  assert.equal(fixedCostRuleViews(source([record('2026-10',1500),record('2026-11',2500,'smbc-nl','provisional')],[rule()]),today)[0].charge.amount,1500);
  const refund=record('2026-11',-2500);
  assert.equal(fixedCostRuleViews(source([record('2026-10',1500),refund],[rule()]),today)[0].charge,null);
  const ambiguous=record('2026-11',3000);ambiguous.statement.rows[0].amount=1500;ambiguous.statement.rows.push({...ambiguous.statement.rows[0],id:'second',usedOn:'2026-11-02'});
  assert.equal(fixedCostRuleViews(source([ambiguous],[rule()]),today)[0].charge,null);
  assert.equal(fixedCostCalculationAssets(source([],[rule()]),today).fixedCosts.length,0);
});
test('candidate inherits category and uses same rule; previous card is fallback after route change',()=>{
  const records=['2026-07','2026-08','2026-09','2026-10'].map(p=>record(p));
  const existing=rule({fixedCost:undefined,categoryId:'food'}),s=source(records,[existing]);
  const candidate=detectCardSubscriptions(s,'2026-11')[0];assert.ok(candidate);
  const draft=prepareCardFixedRule(s,today,{candidate});assert.equal(draft.rule.id,existing.id);assert.equal(draft.rule.categoryId,'food');
  const next=rule({cardId:'amazon'});next.fixedCost=editRuleFixedDraft(next,draft.fixed,draft.key,'active','monthly',today,s);
  assert.equal(fixedCostRuleViews(source(records,[next]),today)[0].charge.amount,1490);
  const newCard=record('2026-11',2300,'amazon');
  assert.equal(fixedCostRuleViews(source([...records,newCard],[next]),today)[0].charge.amount,1490);
  newCard.statement.rows[0].usedOn=today;
  assert.equal(fixedCostRuleViews(source([...records,newCard],[next]),today)[0].charge.amount,2300);
  assert.equal(pendingCardSubscriptions(source(records,[next]),'2026-11').length,0);
});
test('migration receipts preserve original assets but prevent resurrection after removal; manual cash remains',()=>{
  const assets=emptyAssets();assets.fixedCosts=[legacy,{...legacy,id:'synthetic-cash',payment:'cash',cardId:null,merchantKey:null}];
  assert.equal(fixedCostCalculationAssets(source([],[],assets),today).fixedCosts[0].amount,1200);
  const linked=rule({fixedCost:{...rule().fixedCost,legacyId:legacy.id}});
  const doc=validateRules({...emptyRules(),rules:[linked]});assert.equal(doc.format,'finance-merchant-rules-v2');
  assert.deepEqual(doc.fixedCostMigrations,[legacy.id]);
  const next=mergeRules(doc,{...doc,rules:[],deleted:[linked.id]},doc);
  assert.deepEqual(next.fixedCostMigrations,[legacy.id]);
  assert.deepEqual(fixedCostCalculationAssets(source([],[],assets,next.fixedCostMigrations),today).fixedCosts.map(x=>x.id),['synthetic-cash']);
  assert.equal(assets.fixedCosts.length,2);
});
test('unflagging a migrated fixed cost preserves its rule and migration receipt without restoring the old contract',async()=>{
  const assets=emptyAssets();assets.fixedCosts=[legacy,{...legacy,id:'synthetic-cash',payment:'cash',cardId:null,merchantKey:null}];
  const linked=rule({categoryId:'food',fixedCost:{...rule().fixedCost,legacyId:legacy.id}});
  const doc=validateRules({...emptyRules(),rules:[linked]});
  const {fixedCost:removed,...ordinary}=linked;
  const next=mergeRules(doc,{...doc,rules:[ordinary]},doc);
  const salt=freshSalt(),key=await deriveCloudKey('synthetic-test-passphrase',salt);
  const reopened=await decryptRules(await encryptRules(next,key,salt),key,salt);
  assert.deepEqual(reopened.rules,[ordinary]);assert.deepEqual(reopened.fixedCostMigrations,[legacy.id]);
  assert.deepEqual(reopened.deleted,[]);
  const records=[record('2026-11',1500)],after=source(records,reopened.rules,assets,reopened.fixedCostMigrations);
  assert.equal(fixedCostRuleViews(after,today).length,0);
  assert.deepEqual(fixedCostCalculationAssets(after,today).fixedCosts.map(x=>x.id),['synthetic-cash']);
  assert.equal(monthlyReport('2026-11',after).cardOutflow,monthlyReport('2026-11',source(records,[linked],assets)).cardOutflow);
});
test('future card bill uses the latest actual; imported statement wins; paused and ended do not project',()=>{
  const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};
  const records=[record('2026-10',2000),record('2026-11',2500)];
  const projected=fixedCostCalculationAssets(source(records,[rule()],assets),today);
  assert.equal(estimatedCardFixedBills(projected,records,'2026-11-26','2026-12-31').find(x=>x.paymentDate==='2026-12-28').amount,2500);
  assert.equal(estimatedCardFixedBills(projected,[...records,record('2026-12',3100)],'2026-12-01','2026-12-31').length,0);
  for(const state of ['paused','ended'])assert.equal(fixedCostCalculationAssets(source(records,[rule({fixedCost:{...rule().fixedCost,state}})],assets),today).fixedCosts.length,0);
});
test('v2 encrypted rule round-trip, no amount, duplicate fixed keys rejected',async()=>{
  const r=rule();const doc=validateRules({...emptyRules(),rules:[r]});
  const salt=freshSalt(),key=await deriveCloudKey('synthetic-test-passphrase',salt),cipher=await encryptRules(doc,key,salt);
  assert.deepEqual(await decryptRules(cipher,key,salt),doc);assert.equal('amount' in doc.rules[0].fixedCost,false);
  assert.throws(()=>validateRules({...doc,rules:[r,{...r,id:'synthetic-other'}]}));
  assert.equal(validateRules({...doc,rules:[{...r,cardId:null}]}).format,'finance-merchant-rules-v4');
  assert.throws(()=>validateRules({...doc,rules:[{...r,mode:'regex'}]}));
  const multi=validateRules({...doc,rules:[{...r,patterns:['OTHER']}]});
  assert.equal(multi.format,'finance-merchant-rules-v6');
  assert.deepEqual(await decryptRules(await encryptRules(multi,key,salt),key,salt),multi);
  assert.throws(()=>validateRules({...doc,rules:[...multi.rules,rule({id:'second-rule',pattern:'other'})]}),/重複/);
  assert.equal(validateRules({...doc,rules:[{...r,mode:'contains'}]}).format,'finance-merchant-rules-v3');
});
test('weekly recurring prices accept separate usage days, not ambiguous same-day charges',()=>{
  const rows=[{usedOn:'2026-11-01',paymentDate:'2026-11-27',period:'2026-11',amount:100},{usedOn:'2026-11-08',paymentDate:'2026-11-27',period:'2026-11',amount:120}];
  assert.equal(latestFixedEvidence(rows,'weekly').amount,120);assert.equal(latestFixedEvidence(rows,'monthly'),null);assert.equal(latestFixedEvidence([...rows,rows[1]],'weekly'),null);
});

test('new blank rule form does not create a fictitious previous card route',()=>{
  const data=source([record('2026-11',1500)]);const draft=prepareCardFixedRule(data,today);
  const r=rule();r.fixedCost=editRuleFixedDraft(r,draft.fixed,'null|','active','monthly',today,data);
  assert.equal(r.fixedCost.previous,undefined);assert.doesNotThrow(()=>validateRules({...emptyRules(),rules:[r]}));
});

test('M04: monthly and annual evidence follows usage cycles and rejects refunds in the latest cycle',()=>{
 const a={usedOn:'2026-10-31',paymentDate:'2026-11-27',period:'2026-11',amount:100};
 const b={...a,usedOn:'2026-11-01',amount:200};
 assert.equal(latestFixedEvidence([a,b],'monthly').amount,200);
 assert.equal(latestFixedEvidence([b,{...b,paymentDate:'2026-12-27',period:'2026-12'}],'monthly'),null);
 assert.equal(latestFixedEvidence([a,b],'yearly'),null);
 assert.equal(latestFixedEvidence([b,{...b,usedOn:'2026-11-02',amount:-200}],'monthly'),null);
 assert.equal(latestFixedEvidence([a,{...b,usedOn:'2027-11-01'}],'yearly').amount,200);
});

test('M01: changing A to B and back to A does not treat the former A period as new evidence',()=>{
 const a=rule(),b=rule({cardId:'amazon'}),back=rule();
 b.fixedCost=editRuleFixedDraft(b,a.fixedCost,'smbc-nl|service','active','monthly','2026-10-10');
 back.fixedCost=editRuleFixedDraft(back,b.fixedCost,'amazon|service','active','monthly','2026-11-10');
 const records=[record('2026-09',1000),record('2026-10',2000,'amazon')];records[1].statement.rows[0].usedOn='2026-10-10';
 assert.equal(fixedCostRuleViews(source(records,[back]),today)[0].charge.amount,2000);
 const next=record('2026-11',3000);next.statement.rows[0].usedOn='2026-11-10';
 assert.equal(fixedCostRuleViews(source([...records,next],[back]),today)[0].charge.amount,3000);
 assert.equal(back.fixedCost.previous.length,2);
 assert.doesNotThrow(()=>validateRules({...emptyRules(),rules:[back]}));
});

test('M02: inferred card price never replaces registered history or explicit future price',()=>{
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};
 assets.cardPreferences={'smbc-nl':{payment:{monthOffset:1,day:27}}};
 const pricing=[{effectiveOn:'2026-08-01',amount:1000},{effectiveOn:'2026-10-01',amount:1500},{effectiveOn:'2027-01-01',amount:3000}];
 const contract={...legacy,amount:3000,pricing};Object.freeze(pricing);pricing.forEach(Object.freeze);Object.freeze(contract);
 assets.fixedCosts=Object.freeze([contract]);Object.freeze(assets);
 const records=[record('2026-11',2000)];const view=fixedCostCalculationAssets(source(records,[],assets),today);
 assert.deepEqual(view.fixedCosts[0].pricing,pricing);assert.equal(view.fixedCosts[0].amount,3000);
 assert.equal(estimatedCardFixedBills(view,records,'2027-01-01','2027-01-31')[0].amount,2000);
 assert.equal(estimatedCardFixedBills(view,records,'2027-02-01','2027-03-02')[0].amount,3000);
 const linked=rule({fixedCost:{...rule().fixedCost,legacyId:legacy.id}});
 const migrated=fixedCostCalculationAssets(source(records,[linked],assets),today);
 assert.deepEqual(migrated.fixedCosts[0].pricing,pricing);
 assert.equal(estimatedCardFixedBills(migrated,records,'2027-02-01','2027-03-02')[0].amount,3000);
 assert.deepEqual(fixedCostCalculationAssets(source(records,[rule()]),today).fixedCosts[0].pricing,[]);
});

test('M03: ended rule retains only pending charges within its known active interval',()=>{
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};
 assets.cardPreferences={'smbc-nl':{payment:{monthOffset:1,day:27}}};
 const r=rule();const records=[record('2026-10',1500)];records[0].statement.rows[0].usedOn='2026-10-10';
 r.fixedCost=editRuleFixedDraft(r,r.fixedCost,'smbc-nl|service','ended','monthly',today);
 assert.equal(r.fixedCost.endOn,today);
 const view=fixedCostCalculationAssets(source(records,[r],assets),today);
 assert.equal(fixedCostRuleViews(source(records,[r],assets),today)[0].status,'ended');
 const bills=estimatedCardFixedBills(view,records,'2026-12-01','2027-01-31');
 assert.deepEqual(bills.map(b=>[b.paymentDate,b.amount]),[['2026-12-28',1500]]);
 const actual=record('2026-11',2000);actual.statement.paymentDate='2026-12-28';
 assert.equal(estimatedCardFixedBills(view,[...records,actual],'2026-12-01','2027-01-31').length,0);
 const afterEnd=record('2026-11',9000);afterEnd.statement.rows[0].usedOn='2026-11-27';
 assert.equal(fixedCostRuleViews(source([...records,afterEnd],[r],assets),'2026-11-30')[0].charge.amount,1500);
});

test('M03: pause retains earlier unpaid charges, same-day resume and repeated pauses preserve valid intervals',()=>{
 const r=rule(),key='smbc-nl|service',edit=(state,day)=>{r.fixedCost=editRuleFixedDraft(r,r.fixedCost,key,state,'monthly',day);assert.doesNotThrow(()=>validateRules({...emptyRules(),rules:[r]}));};
 edit('paused',today);assert.deepEqual(r.fixedCost.pauses,[{startOn:'2026-11-27',endOn:null}]);
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};assets.cardPreferences={'smbc-nl':{payment:{monthOffset:1,day:27}}};
 const view=fixedCostCalculationAssets(source([record('2026-10',1500)],[r],assets),today);
 assert.equal(estimatedCardFixedBills(view,[],'2026-12-01','2027-01-31').length,1);
 edit('active',today);assert.deepEqual(r.fixedCost.pauses,[]);
 edit('paused',today);edit('active','2026-12-05');edit('paused','2026-12-20');
 assert.deepEqual(r.fixedCost.pauses,[{startOn:'2026-11-27',endOn:'2026-12-04'},{startOn:'2026-12-21',endOn:null}]);
 edit('ended','2026-12-23');assert.equal(r.fixedCost.endOn,'2026-12-23');
 assert.deepEqual(r.fixedCost.pauses,[{startOn:'2026-11-27',endOn:'2026-12-04'},{startOn:'2026-12-21',endOn:'2026-12-23'}]);
 const scheduled=rule({fixedCost:{...rule().fixedCost,startOn:'2027-01-01'}});
 scheduled.fixedCost=editRuleFixedDraft(scheduled,scheduled.fixedCost,key,'ended','monthly',today);
 assert.doesNotThrow(()=>validateRules({...emptyRules(),rules:[scheduled]}));
 assert.equal(fixedCostCalculationAssets(source([record('2026-10')],[scheduled],assets),today).fixedCosts.length,0);
});


test('M03: pending ended charge reaches bank forecast and Mizuho funding only until replaced',async()=>{
 const {forecastBankBalances}=await import('../dist/src/cloud/salary-projection.js');
 const {forecastAccounts}=await import('../dist/src/home/account-events.js');
 const {bankTimeline}=await import('../dist/src/summary/bank-timeline.js');
 const card='rakuten-mizuho',key=card+'|service';
 const assets=emptyAssets();assets.cardDebitAccounts={[card]:'mizuho-bank'};
 assets.cardPreferences={[card]:{payment:{monthOffset:1,day:27}}};
 assets.mizuhoTransferPlan={enabled:true,leadDays:3,extraForSmallBills:false};
 assets.snapshots=[{id:'snapshot-r',accountId:'rakuten-bank',balance:100000,observedAt:'2026-11-26T00:00:00Z'},{id:'snapshot-m',accountId:'mizuho-bank',balance:5000,observedAt:'2026-11-26T00:00:00Z'}];
 const observation=record('2026-10',1500,card);observation.statement.provider='rakuten';observation.statement.rows[0].usedOn='2026-10-10';
 const r=rule({cardId:card});r.fixedCost=editRuleFixedDraft(r,r.fixedCost,key,'ended','monthly',today);
 const s=source([observation],[r],assets),view=fixedCostCalculationAssets(s,today);
 assert.equal(estimatedCardFixedBills(view,s.records,'2026-12-01','2026-12-31')[0].amount,1500);
 const funding=estimatedMizuhoFunding(view,s.records,today,'2026-12-31');assert.equal(funding.length,1);assert.equal(funding[0].amount,5000);
 const projected=forecastBankBalances(view,'2026-12-31',s.records,[],null,today);
 assert.equal(projected.fixedCostCardEstimatesByAccount['mizuho-bank'],1500);
 assert.equal(projected.estimatedTransferByAccount['rakuten-bank'],-5000);
 s.payroll={ready:true,syncedAt:Date.parse(today+'T00:00:00Z'),entries:[]};
 const planned=forecastAccounts(s,today).debits.find(d=>d.estimated);assert.equal(planned.amount,1500);assert.deepEqual(planned.balanceIssues,[]);
 assert.equal(projected.accounts['mizuho-bank'].warning,null);assert.equal(projected.accounts['rakuten-bank'].warning,null);
 const late=forecastAccounts({...s,payroll:{...s.payroll,syncedAt:Date.parse('2026-12-26T00:00:00Z')}},'2026-12-26').debits.find(d=>d.estimated);
 assert.ok(late.balanceIssues.some(issue=>issue.reason==='unrecorded-funding'&&issue.date==='2026-12-25'));
 const afterFunding={...s,assets:{...assets,snapshots:assets.snapshots.map(x=>({...x,observedAt:'2026-12-25T00:00:00Z'}))},payroll:{...s.payroll,syncedAt:Date.parse('2026-12-26T00:00:00Z')}};
 assert.deepEqual(forecastAccounts(afterFunding,'2026-12-26').debits.find(d=>d.estimated).balanceIssues,[]);
 assert.match(bankTimeline('2026-12',s,'2026-12-26').warning,/送金予定日が経過/);
 assert.doesNotMatch(bankTimeline('2026-12',afterFunding,'2026-12-26').warning??'',/送金予定日が経過/);
 assert.ok(bankTimeline('2026-12',s,today).days.some(d=>d.date===funding[0].date&&d.items.some(x=>x.kind==='transfer'&&x.amount===-5000)));
 assert.equal(estimatedMizuhoFunding({...view,oneTime:[{id:'manual-funding',date:funding[0].date,kind:'transfer',status:'done',amount:5000,fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank',cardFunding:true}]},s.records,today,'2026-12-31').length,0);
 assert.equal(estimatedCardFixedBills({...view,cardNoUseMonths:['2026-12']},s.records,'2026-12-01','2026-12-31').length,0);
 assert.equal(estimatedCardFixedBills({...view,cardPreferences:undefined},[],'2026-12-01','2026-12-31').length,0);
});


test('M03: a previous non-overlapping contract usage is not treated as the new contract debit',()=>{
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};assets.cardPreferences={'smbc-nl':{payment:{monthOffset:1,day:27}}};
 assets.fixedCosts=[{...legacy,startOn:'2026-11-15',dayOfMonth:20,pricing:[{effectiveOn:'2026-11-15',amount:1200}]}];
 const previousBill=record('2026-10',1000);previousBill.statement.paymentDate='2026-11-27';previousBill.statement.rows[0].usedOn='2026-10-31';
 const records=[previousBill];
 const view=fixedCostCalculationAssets(source(records,[],assets),today);
 assert.equal(estimatedCardFixedBills(view,records,'2026-12-01','2026-12-31')[0].amount,1200);
});

test('INT-03: card change keeps the old route unpaid usage, original cadence and past suspension',async()=>{
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank',amazon:'mizuho-bank'};
 assets.cardPreferences={'smbc-nl':{payment:{monthOffset:1,day:27}},amazon:{payment:{monthOffset:1,day:27}}};
 const old=rule({fixedCost:{...rule().fixedCost,pauses:[{startOn:'2026-09-01',endOn:'2026-09-30'}]}});
 const next=rule({cardId:'amazon'});
 next.fixedCost=editRuleFixedDraft(next,old.fixedCost,'smbc-nl|service','active','monthly',today);
 assert.deepEqual(next.fixedCost.previous,[{key:'smbc-nl|service',through:today,startOn:'2026-08-01',frequency:'monthly',pauses:old.fixedCost.pauses}]);
 const doc=validateRules({...emptyRules(),rules:[next]});
 const salt=freshSalt(),key=await deriveCloudKey('synthetic-test-passphrase',salt);
 assert.deepEqual(await decryptRules(await encryptRules(doc,key,salt),key,salt),doc);
 const observation=record('2026-10',1500);observation.statement.rows[0].usedOn='2026-10-10';
 const s=source([observation],[next],assets);
 const view=fixedCostCalculationAssets(s,today);
 assert.deepEqual(estimatedCardFixedBills(view,s.records,'2026-12-01','2027-01-31').map(b=>[b.cardId,b.paymentDate,b.amount]),[['smbc-nl','2026-12-28',1500],['amazon','2027-01-27',1500]]);
 const actual=record('2026-12',1500);actual.statement.rows[0].usedOn='2026-11-10';
 assert.deepEqual(estimatedCardFixedBills(view,[observation,actual],'2026-12-01','2027-01-31').map(b=>b.cardId),['amazon']);
 // A later contract on the old card must not disqualify earlier observations.
 const later=rule({id:'synthetic-later',fixedCost:{...rule().fixedCost,startOn:'2026-12-01'}});
 assert.equal(fixedCostRuleViews(source([observation],[next,later],assets),today)[0].charge.amount,1500);
});

test('INT-03: changing card while paused preserves the open pause and prevents old paused usage',()=>{
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank',amazon:'mizuho-bank'};
 assets.cardPreferences={'smbc-nl':{payment:{monthOffset:1,day:27}},amazon:{payment:{monthOffset:1,day:27}}};
 const old=rule({fixedCost:{...rule().fixedCost,state:'paused',pauses:[{startOn:'2026-11-01',endOn:null}]}});
 const next=rule({cardId:'amazon'});
 next.fixedCost=editRuleFixedDraft(next,old.fixedCost,'smbc-nl|service','paused','monthly',today);
 assert.deepEqual(next.fixedCost.pauses,[{startOn:today,endOn:null}]);
 assert.deepEqual(next.fixedCost.previous[0].pauses,[{startOn:'2026-11-01',endOn:'2026-11-25'}]);
 assert.doesNotThrow(()=>validateRules({...emptyRules(),rules:[next]}));
 const observation=record('2026-10',1500);observation.statement.rows[0].usedOn='2026-10-10';
 assert.equal(estimatedCardFixedBills(fixedCostCalculationAssets(source([observation],[next],assets),today),[observation],'2026-12-01','2027-01-31').length,0);
});


test('M03: ended legacy rule and ended route change preserve a known final valid day',()=>{
 const cancelled={...legacy,startOn:'2026-12-01',endOn:'2026-11-26',pricing:[{effectiveOn:'2026-12-01',amount:legacy.amount}]};
 const fixed=legacyRuleFixedCost(cancelled);
 assert.equal(fixed.state,'ended');
 const cancelledRule=rule({fixedCost:fixed});
 assert.doesNotThrow(()=>validateRules({...emptyRules(),rules:[cancelledRule]}));
 assert.equal(fixedCostRuleViews(source([record('2026-10')],[cancelledRule]),today)[0].charge,null);
 const old=rule({fixedCost:{...rule().fixedCost,state:'ended',endOn:'2026-11-10'}});
 const next=rule({cardId:'amazon'});
 next.fixedCost=editRuleFixedDraft(next,old.fixedCost,'smbc-nl|service','ended','monthly',today);
 assert.equal(next.fixedCost.endOn,'2026-11-10');
 assert.equal(next.fixedCost.state,'ended');
 assert.deepEqual(next.fixedCost.previous,[{key:'smbc-nl|service',through:'2026-11-11',startOn:'2026-08-01',frequency:'monthly',pauses:[]}]);
 assert.doesNotThrow(()=>validateRules({...emptyRules(),rules:[next]}));
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank',amazon:'mizuho-bank'};
 assets.cardPreferences={'smbc-nl':{payment:{monthOffset:1,day:27}},amazon:{payment:{monthOffset:1,day:27}}};
 const observation=record('2026-10',1500);observation.statement.rows[0].usedOn='2026-10-10';
 const s=source([observation],[next],assets);
 assert.deepEqual(estimatedCardFixedBills(fixedCostCalculationAssets(s,today),s.records,'2026-12-01','2027-01-31').map(b=>[b.cardId,b.paymentDate,b.amount]),[['smbc-nl','2026-12-28',1500]]);
});


test('fixed-cost prefix and substring use the saved predicate across changing issuer date suffixes',async()=>{
 const records=[record('2026-09',1000,'smbc-nl','confirmed','SERVICE 9月11日'),record('2026-10',1200,'smbc-nl','confirmed','SERVICE 10月11日'),record('2026-11',1500,'smbc-nl','confirmed','SERVICE 11月11日'),record('2026-11',8000,'amazon','confirmed','SERVICE 11月11日')];
 for(const mode of ['prefix','contains']){
  const r=rule({mode,displayName:'サービス'}),s=source(records,[r]);
  const doc=validateRules({...emptyRules(),rules:[r]});assert.equal(doc.format,'finance-merchant-rules-v3');
  const salt=freshSalt(),key=await deriveCloudKey('synthetic-test-passphrase',salt);
  assert.deepEqual(await decryptRules(await encryptRules(doc,key,salt),key,salt),doc);
  assert.equal(fixedCostRuleViews(s,today)[0].charge.amount,1500);
  assert.equal(fixedCostCalculationAssets(s,today).fixedCosts[0].amount,1500);
  assert.equal(displayMerchant('SERVICE 11月11日','smbc-nl',s.rules),'サービス');
  assert.equal(displayMerchant('SERVICE 11月11日','amazon',s.rules),'SERVICE 11月11日');
  assert.equal(displayMerchant('SERVICE 11月11日','smbc-nl',[{...r,displayName:''}]),'SERVICE 11月11日');
  assert.equal(monthlyReport('2026-11',s).cardOutflow,9500);
  assert.equal(fixedCostRuleViews(source([record('2026-11',1000,'smbc-nl','confirmed','別 SERVICE 11月11日')],[r]),today)[0].charge?.amount??null,mode==='contains'?1000:null);
 }
 assert.equal(fixedCostRuleViews(source(records,[rule()]),today)[0].charge,null);
 assert.throws(()=>validateRules({...emptyRules(),rules:[rule({mode:'prefix'}),rule({id:'other-fixed-rule',pattern:'SERVICE 11月11日'})]}),/重複/);
 const ambiguous=record('2026-11',3000,'smbc-nl','confirmed','SERVICE 11月11日');ambiguous.statement.rows[0].amount=1500;ambiguous.statement.rows.push({...ambiguous.statement.rows[0],id:'second',merchant:'SERVICE 11月20日',usedOn:'2026-11-20'});
 assert.equal(fixedCostRuleViews(source([ambiguous],[rule({mode:'prefix'})]),today)[0].charge,null);
});

test('correcting a dated exact predicate to a prefix preserves the contract and price; a real card change retains the former match mode',async()=>{
 const old=rule({pattern:'SERVICE 10月11日'}),next={...old,pattern:'SERVICE',mode:'prefix'};
 next.fixedCost=editRuleFixedDraft(next,old.fixedCost,'smbc-nl|service 10月11日','active','monthly',today,null,'exact');
 assert.equal(next.fixedCost.startOn,old.fixedCost.startOn);assert.equal(next.fixedCost.previous,undefined);
 const records=[record('2026-10',1200,'smbc-nl','confirmed','SERVICE 10月11日'),record('2026-11',1500,'smbc-nl','confirmed','SERVICE 11月11日')];
 assert.equal(fixedCostRuleViews(source(records,[next]),today)[0].charge.amount,1500);
 const moved={...next,cardId:'amazon'};moved.fixedCost=editRuleFixedDraft(moved,next.fixedCost,'smbc-nl|service','active','monthly',today,null,'prefix');
 assert.equal(moved.fixedCost.previous[0].mode,'prefix');assert.equal(fixedCostRuleViews(source(records,[moved]),today)[0].charge.amount,1500);
 const doc=validateRules({...emptyRules(),rules:[moved]});const salt=freshSalt(),key=await deriveCloudKey('synthetic-test-passphrase',salt);
 assert.deepEqual(await decryptRules(await encryptRules(doc,key,salt),key,salt),doc);
 const ordinary={...next,fixedCost:undefined};const candidate={key:'smbc-nl|service 11月11日',cardId:'smbc-nl',merchant:'SERVICE 11月11日',frequency:'monthly'};
 const draft=prepareCardFixedRule(source(records,[ordinary]),today,{candidate});assert.equal(draft.rule.id,ordinary.id);assert.equal(draft.rule.mode,'prefix');assert.equal(draft.rule.pattern,'SERVICE');assert.equal(draft.key,'smbc-nl|service');
 const shared={...ordinary,id:'aaa-shared',cardId:null,displayName:'共通'};const specific={...ordinary,id:'zzz-specific',displayName:'カード専用'};
 // Preserve the established ID tie-break, regardless of card scope or fixed-cost flag.
 assert.equal(matchingRule('SERVICE 11月11日','smbc-nl',[shared,specific]).id,shared.id);
 assert.equal(matchingRule('SERVICE 11月11日','smbc-nl',[shared,{...specific,fixedCost:next.fixedCost}]).id,shared.id);
 assert.equal(matchingRule('SERVICE 11月11日','amazon',[shared,specific]).id,shared.id);
 const sharedDraft=prepareCardFixedRule(source(records,[shared]),today,{candidate});assert.equal(sharedDraft.rule.mode,'prefix');assert.equal(sharedDraft.rule.pattern,'SERVICE');assert.equal(sharedDraft.rule.cardId,null);assert.equal(sharedDraft.rule.id,shared.id);
 const ended=rule({id:'ended-exact-demo',pattern:'SERVICE 9月11日',fixedCost:{...old.fixedCost,state:'ended',endOn:'2026-09-30'}});
 assert.doesNotThrow(()=>validateRules({...emptyRules(),rules:[ended,{...next,fixedCost:{...next.fixedCost,startOn:'2026-10-01'}}]}));
});

test('prefix fixed-cost estimates skip an observed usage cycle even when the issuer suffix changes',()=>{
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};assets.cardPreferences={'smbc-nl':{payment:{monthOffset:1,day:27}}};
 const r=rule({mode:'prefix',patterns:['BILLING']}),oct=record('2026-10',1500,'smbc-nl','confirmed','SERVICE 10月11日');oct.statement.rows[0].usedOn='2026-10-11';
 const nov=record('2026-11',2000,'smbc-nl','confirmed','BILLING 11月11日');nov.statement.rows[0].usedOn='2026-11-11';
 const projected=fixedCostCalculationAssets(source([oct,nov],[r],assets),today);
 const estimates=estimatedCardFixedBills(projected,[oct,nov],'2026-12-01','2027-01-31');
 assert.equal(estimates.some(x=>x.paymentDate==='2026-12-28'),false);assert.equal(estimates.some(x=>x.paymentDate.startsWith('2027-01')&&x.amount===2000),true);
});


test('all-card fixed rule follows confirmed card changes, retains classifications, forecasts once and rejects overlap',async()=>{
  const r=rule({cardId:null,pattern:'SERVICE',mode:'prefix',categoryId:'food'});
  const records=[record('2026-09',1200,'smbc-nl','confirmed','SERVICE 9月11日'),record('2026-10',1300,'smbc-nl','confirmed','SERVICE 10月11日'),record('2026-11',1500,'amazon','confirmed','SERVICE 11月11日')];
  const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank','amazon':'rakuten-bank'};
  const doc=validateRules({...emptyRules(),rules:[r]});assert.equal(doc.format,'finance-merchant-rules-v4');
  const salt=freshSalt(),key=await deriveCloudKey('synthetic-test-passphrase',salt);assert.deepEqual(await decryptRules(await encryptRules(doc,key,salt),key,salt),doc);
  assert.equal(mergeRules(doc,doc,doc).format,doc.format);
  for(const record of records)assert.equal(displayMerchant(record.statement.rows[0].merchant,record.statement.cardId,[r]),'Service');
  const s=source(records,[r],assets),views=fixedCostRuleViews(s,today);assert.equal(views.length,1);assert.equal(views[0].charge.cardId,'amazon');assert.equal(views[0].charge.amount,1500);
  assert.equal(views[0].categoryId,'food');const projected=fixedCostCalculationAssets(s,today);assert.equal(projected.fixedCosts.length,1);assert.equal(projected.fixedCosts[0].cardId,'amazon');
  const bills=estimatedCardFixedBills(projected,records,'2026-11-26','2026-12-31');assert.ok(bills.length);assert.ok(bills.every(b=>b.cardId==='amazon'&&b.amount===1500));
  assert.equal(pendingCardSubscriptions(s,'2026-11').length,0);
  const before=rule({pattern:'SERVICE',mode:'prefix'});const edited=editRuleFixedDraft(r,before.fixedCost,'smbc-nl|service','active','monthly',today,s,'prefix');assert.equal(edited.startOn,before.fixedCost.startOn);assert.equal(edited.previous,undefined);
  assert.throws(()=>validateRules({...doc,rules:[r,{...before,id:'other-fixed-rule'}]}),/重複/);
  const ambiguous=source([...records,record('2026-11',2000,'smbc-nl','confirmed','SERVICE 11月12日')],[r],assets);assert.equal(fixedCostRuleViews(ambiguous,today)[0].charge,null);assert.equal(fixedCostCalculationAssets(ambiguous,today).fixedCosts.length,0);
  for(const mode of ['exact','contains']){
    const other=rule({cardId:null,mode,pattern:'SERVICE'});
    const actuals=[record('2026-10',1200,'smbc-nl'),record('2026-11',1500,'amazon','confirmed',mode==='contains'?'NEW SERVICE PAYMENT':'SERVICE')];
    const data=source(actuals,[other],assets);assert.equal(fixedCostRuleViews(data,today)[0].charge.cardId,'amazon');assert.equal(fixedCostCalculationAssets(data,today).fixedCosts[0].cardId,'amazon');
  }
  const candidate={key:'smbc-nl|service',cardId:'smbc-nl',merchant:'SERVICE',frequency:'monthly'};const fresh=prepareCardFixedRule(source([record('2026-11')]),today,{candidate});assert.equal(fresh.rule.cardId,null);assert.equal(fresh.isNew,true);
  const narrow=rule({cardId:'amazon',pattern:'SERVICE',mode:'prefix'});narrow.fixedCost=editRuleFixedDraft(narrow,r.fixedCost,'null|service','active','monthly',today,s,'prefix');assert.equal(narrow.fixedCost.previous[0].key,'null|service');assert.equal(validateRules({...emptyRules(),rules:[narrow]}).format,'finance-merchant-rules-v4');
});


test('rule format returns to v2 only when no current or historical extended route requires v3/v4',async()=>{
 const broad=rule({cardId:null,mode:'prefix',fixedCost:{...rule().fixedCost,legacyId:legacy.id}});
 const doc=validateRules({...emptyRules(),rules:[broad]});assert.equal(doc.format,'finance-merchant-rules-v4');
 const {fixedCost,...ordinary}=broad;
 const local={...doc,rules:[ordinary]};
 const unrelated=rule({id:'synthetic-unrelated',pattern:'OTHER',mode:'contains',fixedCost:undefined});
 const remote={...doc,rules:[broad,unrelated]};
 const merged=mergeRules(doc,local,remote);assert.equal(merged.format,'finance-merchant-rules-v2');
 assert.deepEqual(merged.fixedCostMigrations,[legacy.id]);assert.equal(merged.rules.length,2);assert.equal(merged.rules.find(r=>r.id===ordinary.id).fixedCost,undefined);
 const salt=freshSalt(),key=await deriveCloudKey('synthetic-test-passphrase',salt);
 assert.deepEqual(await decryptRules(await encryptRules(merged,key,salt),key,salt),JSON.parse(JSON.stringify(merged)));
 const stillBroad=rule({id:'synthetic-other-fixed',pattern:'OTHER',mode:'prefix'});
 assert.equal(mergeRules(doc,local,{...doc,rules:[broad,stillBroad]}).format,'finance-merchant-rules-v3');
 const history=rule({fixedCost:{...rule().fixedCost,previous:[{key:'null|other',through:'2026-08-01'}]}});
 assert.equal(validateRules({...doc,rules:[history]}).format,'finance-merchant-rules-v4');
 const priorPrefix=rule({fixedCost:{...rule().fixedCost,previous:[{key:'smbc-nl|other',mode:'prefix',through:'2026-08-01'}]}});
 assert.equal(validateRules({...doc,rules:[priorPrefix]}).format,'finance-merchant-rules-v3');
 assert.equal(validateRules({...doc,rules:[rule({pattern:'A'.repeat(161)})]}).format,'finance-merchant-rules-v3');
});

test('fixed-cost category uses the actual charge predicate and card, including prior-route evidence',()=>{
 const fixed=rule({mode:'prefix',cardId:null,categoryId:'food'});
 const exact=rule({id:'specific-category',pattern:'SERVICE 11月11日',mode:'exact',cardId:'amazon',categoryId:'transport',fixedCost:undefined});
 const records=[record('2026-11',1500,'amazon','confirmed','SERVICE 11月11日')];
 const data=source(records,[fixed,exact]);const view=fixedCostRuleViews(data,today)[0];
 assert.equal(view.categoryId,'transport');assert.equal(fixedCostCalculationAssets(data,today).fixedCosts[0].categoryId,'transport');
 assert.equal(fixedCostRuleViews(source([],[fixed,exact]),today)[0].categoryId,'food');
 const moved=rule({pattern:'NEW SERVICE',cardId:'smbc-nl',categoryId:'food',fixedCost:{...fixed.fixedCost,startOn:today,previous:[{key:'null|service',mode:'prefix',through:today}]}});
 const fallback=fixedCostRuleViews(source(records,[moved,exact]),today)[0];assert.equal(fallback.charge.previousRoute,true);assert.equal(fallback.categoryId,'transport');
});

test('usage fixed cost sums confirmed payment months, counts explicit zero and excludes missing data',async()=>{
 const usageRule=rule({fixedCost:{...rule().fixedCost,aggregation:'usage'}});
 const a=record('2026-09',2000),b=record('2026-10',500,'smbc-nl','confirmed','OTHER');
 const c=record('2026-11',1500);c.statement.rows=Array.from({length:3},(_,i)=>({id:`usage-row-${i}`,usedOn:`2026-10-${10+i}`,merchant:'SERVICE',amount:500}));
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};assets.cardPreferences={'smbc-nl':{payment:{monthOffset:0,day:27}}};
 const s=source([a,b,c],[usageRule],assets),day='2026-12-01';
 const usage=fixedCostRuleViews(s,day)[0].usage;
 assert.deepEqual(usage.months.map(m=>[m.period,m.amount,m.count]),[['2026-09',2000,1],['2026-10',0,0],['2026-11',1500,3]]);
 assert.equal(usage.average,1167);assert.equal(usage.sampleCount,3);
 const view=fixedCostCalculationAssets(s,day);assert.equal(view.fixedCosts.length,0);
 const future=estimatedCardFixedBills(view,s.records,day,'2026-12-31');assert.deepEqual(future.map(x=>[x.cardId,x.amount]),[['smbc-nl',1167]]);
 const december=record('2026-12',500);assert.equal(estimatedCardFixedBills(view,[...s.records,december],day,'2026-12-31').length,0);
 const missing=fixedCostRuleViews(source([a,c],[usageRule],assets),day)[0].usage;
 assert.equal(missing.months[1].amount,null);assert.equal(missing.average,1750);assert.equal(missing.sampleCount,2);
 const provisional={...b,statement:{...b.statement,confirmation:'provisional'}};
 assert.equal(fixedCostRuleViews(source([a,provisional,c],[usageRule],assets),day)[0].usage.months[1].amount,null);
 const zeroAssets={...assets,cardNoUseMonths:['2026-10']};assert.equal(fixedCostRuleViews(source([a,c],[usageRule],zeroAssets),day)[0].usage.average,1167);
 assert.equal(fixedCostRuleViews(source([],[usageRule],assets),day)[0].usage.average,null);
 assert.equal(fixedCostRuleViews(source([b],[usageRule],assets),day)[0].usage.average,0);
 assert.equal(monthlyReport('2026-11',s).cardOutflow,monthlyReport('2026-11',source(s.records,[],assets)).cardOutflow);
 const doc=validateRules({...emptyRules(),rules:[usageRule]});assert.equal(doc.format,'finance-merchant-rules-v5');
 const salt=freshSalt(),key=await deriveCloudKey('synthetic-test-passphrase',salt);
 const restored=await decryptRules(await encryptRules(doc,key,salt),key,salt);assert.deepEqual(restored.rules,doc.rules);
 const regular={...usageRule,fixedCost:{...usageRule.fixedCost}};delete regular.fixedCost.aggregation;
 assert.equal(validateRules({...doc,rules:[regular]}).format,'finance-merchant-rules-v2');
 assert.throws(()=>validateRules({...doc,rules:[{...usageRule,fixedCost:{...usageRule.fixedCost,frequency:'yearly'}}]}));
 assert.equal(fixedCostRuleViews(source([a,b,c],[regular],assets),day)[0].charge,null); // existing single-charge mode unchanged
});
test('usage fixed cost follows the latest card and does not invent missing or duplicate spending',()=>{
 const r=rule({cardId:null,mode:'prefix',fixedCost:{...rule().fixedCost,aggregation:'usage'}}),day='2026-12-01';
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank',amazon:'mizuho-bank'};assets.cardPreferences={'smbc-nl':{payment:{monthOffset:0,day:27}},amazon:{payment:{monthOffset:0,day:27}}};
 const records=[record('2026-09',1000,'smbc-nl'),record('2026-09',100,'amazon','confirmed','OTHER'),record('2026-10',1000,'smbc-nl'),record('2026-10',100,'amazon','confirmed','OTHER'),record('2026-11',100,'smbc-nl','confirmed','OTHER'),record('2026-11',2500,'amazon','confirmed','SERVICE 11/11')];
 const s=source(records,[r],assets),usage=fixedCostRuleViews(s,day)[0].usage;
 assert.equal(usage.average,1500);assert.deepEqual(usage.cards,[{cardId:'amazon',amount:1500}]);
 const view=fixedCostCalculationAssets(s,day);assert.deepEqual(estimatedCardFixedBills(view,records,day,'2026-12-31').map(x=>[x.cardId,x.amount]),[['amazon',1500]]);
 const missing=source(records.filter(x=>x.id!=='2026-11-smbc-nl'),[r],assets);assert.equal(fixedCostRuleViews(missing,day)[0].usage.months[2].amount,null);
 const paused={...r,fixedCost:{...r.fixedCost,state:'paused',pauses:[{startOn:day,endOn:null}]}};
 assert.equal(estimatedCardFixedBills(fixedCostCalculationAssets(source(records,[paused],assets),day),records,day,'2026-12-31').length,0);
});

test('dated card timing changes forecasts by billing month without rewriting posted debits or reconciliation',()=>{
 const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};
 assets.cardPreferences={'smbc-nl':{paymentHistory:[{effectiveMonth:'2026-08',timing:{monthOffset:0,day:10}},{effectiveMonth:'2026-12',timing:{monthOffset:1,day:27}}]}};
 assets.snapshots=[{id:'old',accountId:'rakuten-bank',balance:10000,observedAt:'2026-11-01T12:00:00Z'},{id:'new',accountId:'rakuten-bank',balance:8500,observedAt:'2026-11-30T12:00:00Z'}];
 const nov=record('2026-11',1500);nov.statement.paymentDate='2026-11-10';
 const s=source([nov],[rule()],assets),calc=fixedCostCalculationAssets(s,today);
 assert.deepEqual(estimatedCardFixedBills(calc,[nov],'2026-12-01','2027-01-31').map(x=>[x.paymentDate,x.amount]),[['2027-01-27',1500]]);
 assert.equal(monthlyReport('2026-11',s).cardOutflow,1500);
 assert.equal(reconcileBalance(assets,'rakuten-bank',[nov],[],null,true,'2026-11-30').predicted,8500);
 const prior={...assets,cardPreferences:{'smbc-nl':{payment:{monthOffset:0,day:10}}}};
 assert.equal(reconcileBalance(prior,'rakuten-bank',[nov],[],null,true,'2026-11-30').predicted,reconcileBalance(assets,'rakuten-bank',[nov],[],null,true,'2026-11-30').predicted);
 assert.equal(monthlyReport('2026-11',source([nov],[rule()],prior)).cardOutflow,monthlyReport('2026-11',s).cardOutflow);
 const corrected=structuredClone(nov);corrected.statement.paymentDate='2026-12-01';
 assert.equal(monthlyReport('2026-11',source([corrected],[],assets)).cardOutflow,null);
 assert.equal(monthlyReport('2026-12',source([corrected],[],assets)).cardOutflow,1500);
 assert.equal(reconcileBalance(assets,'rakuten-bank',[corrected],[],null,true,'2026-11-30').predicted,10000);
 assert.equal(nov.statement.paymentDate,'2026-11-10');
});


test('both fixed-cost types distinguish billing cycles from debit months and respect manual no-use markers',()=>{
 const day='2026-12-01',assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};
 assets.cardPreferences={'smbc-nl':{paymentHistory:[{effectiveMonth:'2026-08',timing:{monthOffset:1,day:10}},{effectiveMonth:'2026-12',timing:{monthOffset:0,day:27}}]}};
 const past=['2026-08','2026-09','2026-10'].map((p,i)=>{const r=record(p,1500);r.statement.paymentDate=`2026-${String(9+i).padStart(2,'0')}-10`;return r;});
 const nov=record('2026-11',1500);nov.statement.paymentDate='2026-12-10';
 for(const aggregation of [undefined,'usage']){
  const r=rule({fixedCost:{...rule().fixedCost,aggregation}}),records=[...past,nov];
  const calc=fixedCostCalculationAssets(source(records,[r],assets),day);
  assert.deepEqual(estimatedCardFixedBills(calc,records,day,'2026-12-31').map(x=>[x.paymentDate,x.amount]),[['2026-12-28',1500]]);
  const manual=record('2026-12',0);Object.assign(manual.statement,{sourceKind:'manual',sourceName:'synthetic no use',paymentDate:null,zeroUsage:true,rows:[]});
  assert.equal(estimatedCardFixedBills(calc,[...past,manual],day,'2026-12-31').length,0);
  // A manually corrected debit day does not re-create a forecast for the same bill.
  const corrected=record('2026-12',500,'smbc-nl','confirmed','OTHER');corrected.statement.paymentDate='2026-12-10';
  const movedAssets={...assets,cardPreferences:{'smbc-nl':{paymentHistory:[{effectiveMonth:'2026-08',timing:{monthOffset:1,day:10}},{effectiveMonth:'2026-12',timing:{monthOffset:1,day:27}}]}}};
  const moved=fixedCostCalculationAssets(source([...records,corrected],[r],movedAssets),day);
  assert.equal(estimatedCardFixedBills(moved,[...records,corrected],'2027-01-01','2027-01-31').length,0);
 }
});

test('unknown fixed-cost timing marks only affected balances, without inventing debit dates',()=>{
 const day='2026-12-01',end='2026-12-31';const assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'rakuten-bank'};assets.payrollDepositAccount='rakuten-bank';
 assets.snapshots=['rakuten-bank','mizuho-bank','cash-savings'].map(accountId=>({id:'snap-'+accountId,accountId,balance:1000,observedAt:'2026-12-01T00:00:00Z'}));
 assets.cardPreferences={'smbc-nl':{paymentHistory:[{effectiveMonth:'2026-08',timing:{monthOffset:0,day:27}},{effectiveMonth:'2026-12',timing:null}]}};
 const records=['2026-09','2026-10','2026-11'].map(m=>record(m,1500));
 for(const aggregation of [undefined,'usage']){
  const r=rule({fixedCost:{...rule().fixedCost,aggregation}}),s=source(records,[r],assets);s.payroll={ready:true,syncedAt:Date.parse(day+'T00:00:00Z'),entries:[]};
  const calc=fixedCostCalculationAssets(s,day);const result=cardFixedForecast(calc,records,day,end);
  assert.deepEqual(result.bills,[]);assert.deepEqual([...result.unknownTimingCards],['smbc-nl']);
  const h=forecastAccounts(s,day,30);assert.deepEqual(h.accounts.map(a=>a.reason),['unknown-fixed-date',null,null]);assert.equal(h.accounts[0].projected,1000);
  assert.match(bankTimeline('2026-12',s,day).warning,/引落日が不明/);
  const b=forecastBankBalances(calc,end,records,[],assets.payrollDepositAccount,day);assert.match(b.accounts['rakuten-bank'].warning,/引落日が不明/);assert.ok(!b.accounts['cash-savings'].warning?.includes('引落日が不明'));
  const known={...assets,cardPreferences:{'smbc-nl':{paymentHistory:[{effectiveMonth:'2026-08',timing:{monthOffset:0,day:27}}]}}};
  const resolved=source(records,[r],known);resolved.payroll=s.payroll;assert.equal(forecastAccounts(resolved,day,30).accounts[0].projected,-500);
  const actual=record('2026-12',1500);assert.equal(cardFixedForecast(calc,[...records,actual],day,end).unknownTimingCards.size,0);
 }
});

test('unknown fixed-cost amount is shared across forecasts but scoped to the account route',()=>{
 const day='2026-12-01',assets=emptyAssets();assets.cardDebitAccounts={'smbc-nl':'mizuho-bank'};assets.payrollDepositAccount='mizuho-bank';
 assets.snapshots=['rakuten-bank','mizuho-bank'].map(accountId=>({id:'snap-'+accountId,accountId,balance:10000,observedAt:'2026-12-01T00:00:00Z'}));
 const s=source([],[rule()],assets);s.payroll={ready:true,syncedAt:Date.parse(day+'T00:00:00Z'),entries:[]};
 assert.equal(forecastAccounts(s,day,30).accounts[0].reason,null);assert.equal(bankTimeline('2026-12',s,day).warning,null);
 assets.cardDebitAccounts['smbc-nl']='rakuten-bank';
 assert.equal(forecastAccounts(s,day,30).accounts[0].reason,'unknown-fixed-amount');assert.match(bankTimeline('2026-12',s,day).warning,/カード固定費/);
});

// Out-of-window rows must not hide a duplicate ID affecting recent evidence.
test('fixed cost skips irrelevant payment periods while keeping global conflict checks',()=>{
 const recent=record('2026-11',2500),older=record('2022-01',900);
 assert.equal(fixedCostRuleViews(source([recent,older],[rule()]),today)[0].charge.amount,2500);
 const conflict={...older,id:recent.id};
 assert.equal(fixedCostRuleViews(source([recent,conflict],[rule()]),today)[0].charge,null);
});

// The production vault's read-only record arrays are deeply frozen. A settings
// edit, new date or new immutable record snapshot must invalidate the projection.
test('fixed cost projection reuses an immutable snapshot but never stale settings or mutable drafts',()=>{
  const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
  const records=freeze([record('2026-09',1500),record('2026-10',2000),record('2026-11',2500)]);
  const s=source(records,[rule()]);
  const a=prepareFixedCostCalculation(s,today),b=prepareFixedCostCalculation({...s,rules:structuredClone(s.rules),assets:structuredClone(s.assets)},today);
  assert.strictEqual(a.views,b.views);
  assert.strictEqual(a.assets.fixedCosts,b.assets.fixedCosts);
  assert.ok(Object.isFrozen(a.views[0].rule));
  assert.equal(a.assets.fixedCosts[0].amount,2500);
  assert.deepEqual(a,prepareFixedCostCalculation({...s,records:structuredClone(records)},today));
  const unrelated=prepareFixedCostCalculation({...s,assets:{...s.assets,balanceWarningLimits:{'rakuten-bank':123}}},today);
  assert.strictEqual(unrelated.views,a.views);assert.equal(unrelated.assets.balanceWarningLimits['rakuten-bank'],123);
  const revised=prepareFixedCostCalculation({...s,rules:[rule({pattern:'OTHER'})]},today);
  assert.notStrictEqual(revised.views,a.views);assert.equal(revised.views[0].charge,null);
  const earlier=prepareFixedCostCalculation(s,'2026-10-26');assert.equal(earlier.views[0].charge.amount,2000);
  const corrected=structuredClone(records);corrected[2].statement.rows[0].amount=3000;corrected[2].statement.statedTotal=3000;
  assert.equal(prepareFixedCostCalculation({...s,records:freeze(corrected)},today).views[0].charge.amount,3000);
  const draft=structuredClone(s);prepareFixedCostCalculation(draft,today);draft.records[2].statement.rows[0].amount=3500;draft.records[2].statement.statedTotal=3500;
  assert.equal(prepareFixedCostCalculation(draft,today).views[0].charge.amount,3500);
});

test('merchant alternatives count each row once and survive card changes',()=>{
  const r=rule({patterns:['OTHER','OTHER PAY'],mode:'prefix'});
  const bill=record('2026-10',900,'smbc-nl','confirmed','OTHER PAY 10');
  const data=source([bill],[r]);
  assert.equal(fixedCostRuleViews(data,today)[0].charge.amount,900);
  const next={...r,cardId:'amazon'};
  next.fixedCost=editRuleFixedDraft(next,r.fixedCost,'smbc-nl|service','active','monthly',today,data,'prefix',['smbc-nl|other','smbc-nl|other pay']);
  const restored=validateRules({...emptyRules(),rules:[next]}).rules;
  assert.equal(fixedCostRuleViews(source([bill],restored),today)[0].charge.previousRoute,true);
  bill.statement.rows.push({id:'second',usedOn:'2026-09-29',amount:600,merchant:'SERVICE'});
  bill.statement.statedTotal=1500;
  const usage=rule({...r,fixedCost:{...r.fixedCost,aggregation:'usage'}});
  const month=fixedCostRuleViews(source([bill],[usage]),today)[0].usage.months.at(-1);
  assert.equal(month.count,2);
  assert.equal(month.amount,1500);
});
