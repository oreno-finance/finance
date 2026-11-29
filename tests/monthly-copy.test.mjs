import test from 'node:test';
import assert from 'node:assert/strict';
import {monthlyCopyText} from '../dist/src/summary/monthly-copy.js';
import {monthlyReport} from '../dist/src/summary/monthly-summary.js';
import {CARDS,createManualZeroStatement} from '../dist/src/models/types.js';
import {emptyAssets} from '../dist/src/cloud/assets.js';

const period='2027-01';
const source=(records=[],assets={},entries=[])=>({records,rules:[],categories:[{id:'synthetic-category',name:'分類テスト',color:'blue'}],
  assets:{...emptyAssets(),...assets},payroll:{ready:true,entries,syncedAt:1},currentPeriod:period,currentDay:'2027-01-25'});
const statement=(id,cardId,rows,rest={})=>({id,statement:{provider:CARDS.find(c=>c.id===cardId).provider,cardId,sourceKind:'paste',sourceName:'private-filename-test',billingMonth:'2026-12',paymentDate:'2027-01-10',statedTotal:rows.reduce((n,r)=>n+r.amount,0),confirmation:'confirmed',rows,warnings:[],...rest}});
const row=(id,merchant,amount,rest={})=>({id,usedOn:'2026-12-03',merchant,amount,...rest});
const recurring=(id,name,kind,amount,fromAccountId,toAccountId,rest={})=>({id,name,kind,amount,fromAccountId,toAccountId,frequency:'monthly',dayOfMonth:15,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true,...rest});
const once=(id,name,kind,amount,fromAccountId,toAccountId,status='done',rest={})=>({id,name,kind,amount,fromAccountId,toAccountId,status,date:'2027-01-15',...rest});
const cash={id:'cash-fixture',name:'現金契約',payment:'cash',cardId:null,merchantKey:null,categoryId:null,frequency:'monthly',dayOfMonth:15,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,amount:1000,priceKind:'fixed',pricing:[{effectiveOn:'2026-01-01',amount:1000}],pauses:[],note:'現金契約メモ',updatedAt:'2026-01-01T00:00:00Z'};
const pay=(id,job,kind,netPay,rest={})=>({id,job,employerId:'synthetic-employer-id',payPeriod:'2026-12',paidOn:'2027-01-20',netPay,grossPay:netPay+1000,taxablePay:null,currency:'JPY',kind,revision:1,...rest});
const zero=(cardId)=>({id:`zero-${cardId}`,statement:createManualZeroStatement(cardId,period,period)});

test('支払月基準・個別明細・返金・カード正式名・手動0円・楽天0円PDF',()=>{
  const s=source([
    statement('private-id-test','smbc-nl',[row('a','STORE',1200),row('b','STORE',500),row('c','STORE',-300),row('d','original',200,{merchantOverride:'別名利用先',description:'立替購入'})]),
    statement('other','amazon',[row('e','STORE',700)],{confirmation:'provisional'}),
    statement('unknown','goldpoint',[row('f','利用先A',100)],{confirmation:'unknown'}),
    statement('previous','smbc-nl',[row('g','前月のみ',900)],{billingMonth:'2026-11',paymentDate:'2026-12-10'}),
    zero('bic-suica'),{id:'issuer-zero',originalId:'private-original-id',statement:{...createManualZeroStatement('rakuten-etc',period,period),sourceKind:'pdf'}}
  ],{cardPreferences:{'smbc-nl':{name:'普段使い'}}});
  s.rules=[{id:'rule-1',pattern:'STORE',mode:'exact',displayName:'架空商店',cardId:null,enabled:true,priority:100,categoryId:'synthetic-category'}];
  const before=JSON.stringify(s),out=monthlyCopyText(period,s);
  assert.equal(JSON.stringify(s),before);
  assert.ok(out.includes('【普段使い（三井住友カード NL）／基本還元率0.5%】\n架空商店（分類テスト） | 1200\n架空商店（分類テスト） | 500\n架空商店（分類テスト） | -300\n別名利用先（メモ：立替購入） | 200'));
  assert.ok(out.includes('【Amazonカード／基本還元率1.0%】\n架空商店（分類テスト） | 700'));
  assert.ok(out.includes('【GOLD POINT CARD+／基本還元率1.0%】\n利用先A | 100'));
  assert.match(out,/登録済み：5\/7枚/);
  assert.match(out,/未登録：みずほ楽天カード、リクルートカード（JCB）/);
  assert.match(out,/請求なし：楽天カード、ビックカメラSuicaカード/);
  assert.equal(out.match(/明細形式：内容 \| 金額/g).length,1);
  assert.doesNotMatch(out,/確定明細|暫定明細|確定状態不明|支払方法・入出金口座/);

  assert.equal(monthlyReport(period,s).cardOutflow,2400);
  for(const forbidden of ['前月のみ','private-','カテゴリー','日本円','円','JPY','2026-12-03','2027-01-10'])assert.ok(!out.includes(forbidden),forbidden);
});

test('定期・単発・現金・貯金・給与・投資・振替の区分と楽天からみずほへの送金除外',()=>{
  const s=source([statement('card','rakuten-mizuho',[row('purchase','架空ショップ',500),row('invest','投資先ABC',20000)])],{
    nisaCardRule:{cardId:'rakuten-mizuho',merchantContains:'投資先ABC',enabled:true},payrollDepositAccount:'rakuten-bank',
    recurring:[recurring('bill','銀行引落','expense',1000,'rakuten-bank',null),recurring('regular-income','定期入金','income',2000,null,'cash-savings'),recurring('funding','除外する定期送金','transfer',3000,'rakuten-bank','mizuho-bank'),recurring('salary','本業給与','income',100000,null,'rakuten-bank'),recurring('paid','実行済み契約','expense',1200,'rakuten-bank',null)],
    fixedCosts:[cash,{...cash,id:'card-contract',name:'カード固定費は別加算しない',payment:'card',cardId:'rakuten-mizuho',merchantKey:'架空ショップ'}],
    oneTime:[once('saving','貯金専用口座支出','expense',400,'cash-savings',null),once('bank','単発銀行支出','expense',600,'mizuho-bank',null),once('future','未実行支出','expense',900,'rakuten-bank',null,'planned'),once('income','単発入金','income',300,null,'rakuten-bank'),once('atm','ATM','withdrawal',5000,'rakuten-bank',null),once('save','貯金','transfer',10000,'rakuten-bank','cash-savings'),once('fund1','除外する送金済み','transfer',5000,'rakuten-bank','mizuho-bank'),once('fund2','除外する送金予定','transfer',6000,'rakuten-bank','mizuho-bank','planned'),once('reverse','逆方向の送金','transfer',100,'mizuho-bank','rakuten-bank'),once('paid1','実行済み契約','expense',1200,'rakuten-bank',null)]
  },[pay('p1','main','salary',150000),pay('p2','side','bonus',40000)]);
  const out=monthlyCopyText(period,s);
  for(const expected of ['【みずほ楽天カード／基本還元率2.0%】\n架空ショップ | 500','【楽天銀行／定期予定】\n銀行引落（固定費） | 1000','【現金／定期予定】\n現金契約（固定費／メモ：現金契約メモ） | 1000','【現金貯金専用口座／実行済み】\n貯金専用口座支出 | 400','【みずほ銀行／実行済み】\n単発銀行支出 | 600','【楽天銀行／未実行予定】\n未実行支出 | 900','【現金貯金専用口座／定期予定】\n定期入金 | 2000','【楽天銀行／実行済み】\n単発入金 | 300','【楽天銀行／実績】\n本業給与 | 150000\n副業賞与 | 40000','【みずほ楽天カード／基本還元率2.0%】\n投資先ABC | 20000','【楽天銀行 → 現金（引出）／実行済み】\nATM | 5000','【楽天銀行 → 現金貯金専用口座／実行済み】\n貯金 | 10000','【みずほ銀行 → 楽天銀行／実行済み】\n逆方向の送金 | 100'])assert.ok(out.includes(expected),expected);

  for(const forbidden of ['除外する','楽天銀行 → みずほ銀行','カード固定費は別加算しない','本業給与 | 100000','synthetic-employer-id'])assert.ok(!out.includes(forbidden),forbidden);
  assert.equal(out.split('\n').filter(l=>l.startsWith('実行済み契約（固定費） |')).length,1);
  const report=monthlyReport(period,s);
  const section=out.split('■ 支出\n')[1].split('\n\n')[0];
  let planned=false,actual=0;for(const line of section.split('\n')){if(line.startsWith('【'))planned=line.includes('未実行予定');else if(!planned&&line.includes(' | '))actual+=Number(line.split(' | ')[1]);}
  assert.equal(actual,report.livingOutflow+report.recurringExpense+report.oneTimeExpense);
});

test('不正明細・競合・集計不能と未同期・設定結果未確認を明記し、情報は出力しない',()=>{
  const s=source([statement('bad','amazon',[row('x','対象外商店',999)],{statedTotal:100}),statement('duplicate-a','smbc-nl',[row('a','重複商店',500)]),statement('duplicate-b','smbc-nl',[row('b','重複商店',600)])]);
  s.settingsUnconfirmed=true;s.payroll.ready=false;s.payroll.loading=true;s.payroll.entries=[pay('old','main','salary',99999)];
  const out=monthlyCopyText(period,s);
  assert.match(out,/要確認のカード明細 3件は集計対象外/);assert.match(out,/設定の保存結果未確認/);assert.match(out,/Payroll未同期/);assert.match(out,/給与データ読み込み中/);
  assert.doesNotMatch(out,/対象外商店|重複商店|99999/);
  assert.match(out,/登録済み：2\/7枚/);assert.match(out,/集計対象外の明細あり：三井住友カード NL、Amazonカード/);
});

test('空月・全カード0円・過去の全カード確認を区別し、給与見込みも実績と区別する',()=>{
  const empty=monthlyCopyText(period,source());assert.match(empty,/登録済み：0\/7枚/);assert.match(empty,/未登録：.*Amazonカード/);
  const all=monthlyCopyText(period,source(CARDS.map(c=>zero(c.id))));assert.match(all,/登録済み：7\/7枚/);assert.match(all,/請求なし：.*GOLD POINT CARD\+/);assert.doesNotMatch(all,/未登録：/);
  const legacy=monthlyCopyText(period,source([],{cardNoUseMonths:[period]}));assert.match(legacy,/登録済み：7\/7枚/);assert.doesNotMatch(legacy,/未登録：/);
  const estimate=monthlyCopyText(period,source([],{},[pay('old','main','salary',50000,{paidOn:'2026-12-20'})]));assert.ok(estimate.includes('【入金口座未確定／見込み】\n本業給与 | 50000'));

});

test('自由記入の利用先に区切り記号や改行があっても1取引1行',()=>{
  const out=monthlyCopyText(period,source([statement('a','amazon',[row('a','店|名\n追加',123)])]));
  assert.ok(out.includes('【Amazonカード／基本還元率1.0%】\n店｜名 追加 | 123'));
  assert.equal(out.split('\n').find(l=>l.startsWith('店')).split(' | ').length,2);
});


test('登録済み固定費とカテゴリ・補足のみ付与し、過去の利用日で契約ルートを判定する',()=>{
  const s=source([statement('a','amazon',[row('a','月額契約',1000,{description:'立替|精算\n済'}),row('b','月額契約',900,{usedOn:'2026-10-01'}),row('c','未分類店',100),row('d','停止中',200),row('e','旧契約',500)])],{fixedCosts:[{...cash,id:'legacy-card',name:'旧契約',payment:'card',cardId:'amazon',merchantKey:'amazon|旧契約',note:'旧メモ',categoryId:'synthetic-category'}]});
  s.rules=[{id:'r1',cardId:'amazon',pattern:'月額契約',mode:'exact',displayName:'月額契約',enabled:true,priority:100,categoryId:'synthetic-category',fixedCost:{frequency:'monthly',state:'active',startOn:'2026-11-01',endOn:null,pauses:[]}},{id:'r2',cardId:'amazon',pattern:'停止中',mode:'exact',displayName:'停止中',enabled:true,priority:100,fixedCost:{frequency:'monthly',state:'paused',startOn:'2026-01-01',endOn:null,pauses:[{startOn:'2026-11-01',endOn:null}]}}];
  const out=monthlyCopyText(period,s);
  assert.ok(out.includes('月額契約（分類テスト／固定費／メモ：立替｜精算 済） | 1000'));
  assert.ok(out.includes('月額契約（分類テスト） | 900'));
  assert.ok(out.includes('未分類店 | 100'));
  assert.ok(out.includes('停止中 | 200'));
  assert.ok(out.includes('旧契約（分類テスト／固定費／メモ：旧メモ） | 500'));
  assert.doesNotMatch(out,/2026-10-01|2026-12-03|legacy-card/);
});


test('基本還元率は利用日の設定履歴を再利用し、変更月は適用率ごとに分ける',()=>{
  const s=source([statement('a','rakuten-mizuho',[row('a','変更前',100,{usedOn:'2026-12-03'}),row('b','変更後',200,{usedOn:'2026-12-20'}),row('c','同率の取引',-50,{usedOn:'2026-12-25'})]),statement('b','recruit-jcb',[row('d','既定率',300)]),statement('c','amazon',[row('e','ゼロ率',400)])],{cardPreferences:{'rakuten-mizuho':{pointRatePercent:3,pointRateHistory:[{effectiveOn:'1900-01-01',ratePercent:2},{effectiveOn:'2026-12-15',ratePercent:1.25},{effectiveOn:'2027-03-01',ratePercent:3}]},amazon:{pointRatePercent:0}}});
  const text=monthlyCopyText(period,s);
  assert.ok(text.includes('【みずほ楽天カード／基本還元率2.0%】\n変更前 | 100'));
  assert.ok(text.includes('【みずほ楽天カード／基本還元率1.25%】\n変更後 | 200\n同率の取引 | -50'));
  assert.ok(text.includes('【リクルートカード（JCB）／基本還元率1.2%】\n既定率 | 300'));
  assert.ok(text.includes('【Amazonカード／基本還元率0.0%】\nゼロ率 | 400'));
  assert.doesNotMatch(text,/基本還元率3\.0%|2027-03-01/);
  assert.equal(text.match(/登録済み：3\/7枚/g).length,1);
});
