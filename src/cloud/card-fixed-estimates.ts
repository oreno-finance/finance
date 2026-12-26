import {fixedRouteMatchesKey} from './merchant-rules.js';
import {fixedCostsForCalculation} from '../fixed-costs/payment-history.js';
/** Conservative, read-only card debit estimates built from actual fixed-cost contracts.
 * Never creates a statement or persists a bill. An imported statement takes precedence for its card and billing month.
 * Manual no-use markers retain their payment-month semantics. */
import {cardDebitAccountOnDay,DEFAULT_MIZUHO_PLAN,cardRecurringKey,type AssetsDocument,type AssetAccountId} from './assets.js';
import {mizuhoTransferForBill,type MizuhoPlannedTransfer} from './mizuho-transfer.js';
import {confirmedRecords} from '../importers/batch-policy.js';
import type {CloudRecord} from './merge.js';
import {cardForecastPriceOnDay,cardForecastKeys,cardForecastMatchMode,fixedCostOccurrences,pausedOnDay,type PausePeriod,type CostFrequency} from '../fixed-costs/contracts.js';
import {cardPaymentDate,paymentTimingForMonth, type CardPaymentTiming} from '../importers/payment-date.js';
import {CARDS,statementPeriod} from '../models/types.js';

export interface EstimatedCardFixedBill {id:string;cardId:string;name:string;paymentDate:string;amount:number;contractIds:string[];estimated:true}
const month=(day:string)=>day.slice(0,7);
const index=(m:string)=>Number(m.slice(0,4))*12+Number(m.slice(5,7))-1;
const fromIndex=(i:number)=>`${Math.floor(i/12)}-${String(i%12+1).padStart(2,'0')}`;
function paymentTiming(cardId:string,billingMonth:string,doc:AssetsDocument,verified:readonly CloudRecord[]):CardPaymentTiming|null {
  const pref=doc.cardPreferences?.[cardId];
  if(pref?.paymentHistory||pref?.payment)return paymentTimingForMonth(pref,billingMonth);
  const latest=verified.filter(r=>r.statement.cardId===cardId&&r.statement.paymentDate&&r.statement.billingMonth)
    .sort((a,b)=>b.statement.paymentDate!.localeCompare(a.statement.paymentDate!))[0];
  if(!latest)return null;
  const payment=latest.statement.paymentDate!,billing=latest.statement.billingMonth!;
  const offset=index(month(payment))-index(billing);
  if(offset!==0&&offset!==1)return null;
  return {monthOffset:offset,day:Number(payment.slice(8,10))};
}
type UsageForecast={id:string;cardId:string;amount:number;startOn:string;endOn:string|null;pauses:PausePeriod[]};
const usageForecasts=new WeakMap<AssetsDocument,UsageForecast[]>();
export function withUsageForecast(doc:AssetsDocument,items:UsageForecast[]):AssetsDocument {usageForecasts.set(doc,items);return doc;}
const usageCycle=(day:string,frequency:CostFrequency)=>frequency==='weekly'?day:frequency==='yearly'?day.slice(0,4):month(day);
/** Future estimate needs a configured/observed payment-day rule and a source contract. */
export function cardFixedForecast(doc:AssetsDocument,records:readonly CloudRecord[],fromDay:string,toDay:string):{bills:EstimatedCardFixedBill[];unknownTimingCards:Set<string>;unknownTimingFrom:Map<string,string>}{
  const unknownTimingCards=new Set<string>(),unknownTimingFrom=new Map<string,string>();
  if(toDay<fromDay||!/^20\d\d-\d\d-\d\d$/.test(fromDay)||!/^20\d\d-\d\d-\d\d$/.test(toDay))return {bills:[],unknownTimingCards,unknownTimingFrom};
  const months=new Set<string>();
  for(let i=index(month(fromDay))-2;i<=index(month(toDay))&&months.size<=7;i++)months.add(fromIndex(i));
  const seen=new Set(records.filter(r=>r.statement.cardId&&statementPeriod(r.statement)&&(r.statement.sourceKind==='manual'||!r.statement.billingMonth))
    .map(r=>`${r.statement.cardId}|${statementPeriod(r.statement)}`));
  const seenBilling=new Set(records.filter(r=>r.statement.cardId&&r.statement.billingMonth&&r.statement.sourceKind!=='manual').map(r=>`${r.statement.cardId}|${r.statement.billingMonth}`));
  const observedMonths=new Set(records.flatMap(r=>{const p=statementPeriod(r.statement);return p?[p]:[];}));
  const contracts=fixedCostsForCalculation(doc).filter(c=>c.payment==='card'&&c.cardId);
  const usage=usageForecasts.get(doc)??[];
  if(!contracts.length&&!usage.length)return {bills:[],unknownTimingCards,unknownTimingFrom};
  const billed=(cardId:string,m:string)=>seenBilling.has(`${cardId}|${m}`);
  const covered=(cardId:string,due:string)=>seen.has(`${cardId}|${month(due)}`)||!!doc.cardNoUseMonths?.includes(month(due))&&!observedMonths.has(month(due));
  // An unknown date is not a guessed cash event. Mark uncertainty only if a
  // possible due date intersects the requested window and is not covered.
  const possibleDates=new Map<string,string[]>();
  const unknown=(cardId:string,m:string,active:(due:string)=>boolean=()=>true)=>{
    if(unknownTimingFrom.get(cardId)===fromDay)return;
    let dates=possibleDates.get(m);
    if(!dates){
      // Use the bounds of the possible schedule; do not fabricate a debit date.
      try{const first=cardPaymentDate(m,{monthOffset:0,day:1}),last=cardPaymentDate(m,{monthOffset:1,day:31});
        dates=[];for(let ms=Math.max(Date.parse(first),Date.parse(fromDay));ms<=Math.min(Date.parse(last),Date.parse(toDay));ms+=86400000)dates.push(new Date(ms).toISOString().slice(0,10));
      }catch{dates=[];}
      possibleDates.set(m,dates);
    }
    const first=dates.find(due=>active(due)&&!covered(cardId,due));
    if(first){unknownTimingCards.add(cardId);const previous=unknownTimingFrom.get(cardId);if(!previous||first<previous)unknownTimingFrom.set(cardId,first);}
  };
  type WatchedRoute={key:string;mode:ReturnType<typeof cardForecastMatchMode>;frequency:CostFrequency};
  const exact=new Map<string,WatchedRoute[]>(),broad=new Map<string,WatchedRoute[]>();
  for(const contract of contracts){
    if(!contract.merchantKey||!contract.cardId)continue;
    const mode=cardForecastMatchMode(contract);
    for(const key of cardForecastKeys(contract)){
      const allCards=key.startsWith('null|'),lookup=mode==='exact'&&!allCards?exact:broad,lookupKey=allCards?'null':mode==='exact'?key:contract.cardId;
      const routes=lookup.get(lookupKey)??[];
      if(!routes.some(r=>r.key===key&&r.mode===mode&&r.frequency===contract.frequency))routes.push({key,mode,frequency:contract.frequency});
      lookup.set(lookupKey,routes);
    }
  }
  const verified=confirmedRecords(records);
  const observedCycles=new Map<string,Set<string>>();
  for(const {statement} of verified){
    if(!statement.cardId)continue;
    for(const row of statement.rows){
      if(row.amount===0)continue;
      const key=cardRecurringKey(statement.cardId,row.merchant);
      for(const route of [...(exact.get(key)??[]),...[...(broad.get(statement.cardId)??[]),...(broad.get('null')??[])].filter(r=>fixedRouteMatchesKey(r.key,r.mode,key))]){
        const cycleKey=JSON.stringify([route.key,route.mode,route.frequency,usageCycle(row.usedOn,route.frequency)]);
        const days=observedCycles.get(cycleKey)??new Set<string>();
        days.add(row.usedOn);observedCycles.set(cycleKey,days);
      }
    }
  }
  const buckets=new Map<string,EstimatedCardFixedBill>();
  const dueDates=new Map<string,string|null>();
  const dueFor=(cardId:string,m:string)=>{
    const key=`${cardId}|${m}`;
    if(!dueDates.has(key)){
      const timing=paymentTiming(cardId,m,doc,verified);
      let due:string|null=null;
      if(timing)try{due=cardPaymentDate(m,timing);}catch{/* unknown schedule */}
      dueDates.set(key,due);
    }
    return dueDates.get(key)??null;
  };
  for(const contract of contracts){
    if(!contract.cardId)continue;
    for(const m of months){
      if(billed(contract.cardId,m))continue;
      const due=dueFor(contract.cardId,m);
      for(const occurrence of fixedCostOccurrences(m,[contract])){
        // A known usage cycle already appears in a verified statement. A changed
        // payment schedule must not create another estimated debit for that cycle.
        if(cardForecastKeys(contract).some(key=>{
          const known=observedCycles.get(JSON.stringify([key,cardForecastMatchMode(contract),contract.frequency,usageCycle(occurrence.date,contract.frequency)]));
          return known&&[...known].some(day=>day>=contract.startOn&&(!contract.endOn||day<=contract.endOn));
        }))continue;
        const amount=cardForecastPriceOnDay(contract,occurrence.date);
        if(amount===null)continue;
        if(!due){if(amount>0)unknown(contract.cardId,m);continue;}
        if(!cardDebitAccountOnDay(doc,contract.cardId,due)||due<fromDay||due>toDay||covered(contract.cardId,due))continue;
        const key=`${contract.cardId}|${due}`;
        const previous=buckets.get(key);
        const next=(previous?.amount??0)+amount;
        if(!Number.isSafeInteger(next))throw new Error('カード固定費の請求見込みが大きすぎます。');
        const name=doc.cardPreferences?.[contract.cardId]?.name??CARDS.find(c=>c.id===contract.cardId)?.name??'カード';
        buckets.set(key,{id:`estimate:${key}`,cardId:contract.cardId,name:`${name}（固定費から推定）`,paymentDate:due,
          amount:next,contractIds:[...(previous?.contractIds??[]),contract.id],estimated:true});
      }
    }
  }
  for(const item of usage){
    for(const m of months){
      if(billed(item.cardId,m))continue;
      const active=(due:string)=>due>=item.startOn&&(!item.endOn||due<=item.endOn)&&!pausedOnDay(item.pauses,due);
      const due=dueFor(item.cardId,m);
      if(!due){unknown(item.cardId,m,active);continue;}
      if(due<fromDay||due>toDay||!active(due)||!cardDebitAccountOnDay(doc,item.cardId,due)||covered(item.cardId,due))continue;
      const key=`${item.cardId}|${due}`,previous=buckets.get(key),amount=(previous?.amount??0)+item.amount;
      if(!Number.isSafeInteger(amount))throw new Error('カード固定費の請求見込みが大きすぎます。');
      const name=doc.cardPreferences?.[item.cardId]?.name??CARDS.find(c=>c.id===item.cardId)?.name??'カード';
      buckets.set(key,{id:`estimate:${key}`,cardId:item.cardId,name:`${name}（固定費から推定）`,paymentDate:due,amount,contractIds:[...(previous?.contractIds??[]),item.id],estimated:true});
    }
  }
  return {bills:[...buckets.values()].sort((a,b)=>a.paymentDate.localeCompare(b.paymentDate)||a.cardId.localeCompare(b.cardId)),unknownTimingCards,unknownTimingFrom};
}
export function estimatedCardFixedBills(doc:AssetsDocument,records:readonly CloudRecord[],fromDay:string,toDay:string):EstimatedCardFixedBill[]{
  return cardFixedForecast(doc,records,fromDay,toDay).bills;
}

/** Reuse the dated account routes for missing-timing warnings, including the funding account. */
export function unresolvedCardAffectsAccount(doc:Pick<AssetsDocument,'cardDebitAccounts'|'cardDebitAccountHistory'|'mizuhoTransferPlan'>,cards:ReadonlySet<string>,from:string,to:string,account:AssetAccountId):boolean {
  if(to<from)return false;
  const routed=(cardId:string,id:AssetAccountId)=>cardDebitAccountOnDay(doc,cardId,from)===id||cardDebitAccountOnDay(doc,cardId,to)===id||
    !!doc.cardDebitAccountHistory?.[cardId]?.some(r=>r.effectiveOn>from&&r.effectiveOn<=to&&r.accountId===id);
  return [...cards].some(cardId=>routed(cardId,account)||account==='rakuten-bank'&&cardId==='rakuten-mizuho'&&!!doc.mizuhoTransferPlan?.enabled&&routed(cardId,'mizuho-bank'));
}
export interface EstimatedMizuhoFunding extends MizuhoPlannedTransfer {id:string;estimated:true}
/** Only future funding of an estimated bill; actual statements and manual transfers
 * take precedence through the same funding rules as confirmed bills. */
export function estimatedMizuhoFunding(doc:AssetsDocument,records:readonly CloudRecord[],today:string,until:string):EstimatedMizuhoFunding[]{
  const plan=doc.mizuhoTransferPlan??DEFAULT_MIZUHO_PLAN;
  if(!plan.enabled||until<today)return [];
  const last=new Date(`${until}T00:00:00Z`);
  if(!Number.isFinite(last.getTime()))return [];
  last.setUTCDate(last.getUTCDate()+plan.leadDays);
  const results:EstimatedMizuhoFunding[]=[];
  for(const bill of estimatedCardFixedBills(doc,records,today,last.toISOString().slice(0,10))){
    const transfer=mizuhoTransferForBill(bill,doc);
    if(transfer&&transfer.date>=today&&transfer.date<=until)results.push({...transfer,id:`fund:${bill.id}`,estimated:true});
  }
  return results;
}
