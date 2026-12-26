import { matchingSortedRule, sortedRules, normalizeMerchant, type MerchantRule } from '../cloud/merchant-rules.js';
import type { ParsedStatement } from '../models/types.js';
export interface RecentMerchant {merchant:string;cardId:string;lastDate:string;count:number;amount:number|null;partiallyRegistered:boolean;registered?:boolean;}
const historyDate=(value:string):string=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value?value:'';
/** Raw issuer names, grouped across cards after filtering each card scope and usage date. */
export function recentMerchants(statements:readonly ParsedStatement[],options:{includeRegistered?:boolean;cardId?:string;rules?:readonly MerchantRule[];merchant?:string;period?:string}={}):RecentMerchant[] {
  const names=new Map<string,RecentMerchant>();
  const covered=new Map<string,boolean>();
  // Disabled rules are also registered; they can be edited in the existing list.
  const rules=sortedRules((options.rules??[]).map(rule=>rule.enabled?rule:{...rule,enabled:true}));
  for(const statement of statements){
    if(options.cardId&&statement.cardId!==options.cardId)continue;
    for(const row of statement.rows){
      const merchant=row.merchant.trim(),key=normalizeMerchant(merchant);
      if(!key||(options.merchant&&key!==options.merchant))continue;
      const scope=`${statement.cardId??'unknown'}\u0000${key}`;
      if(!covered.has(scope)){
        const matched=matchingSortedRule(merchant,statement.cardId,rules);
        covered.set(scope,!!matched);
      }
      const registered=covered.get(scope)===true;
      if(registered&&!options.includeRegistered)continue;
      const date=historyDate(row.usedOn);
      if(options.period&&date.slice(0,7)!==options.period)continue;
      const amount=Number.isSafeInteger(row.amount)?row.amount:null;
      // Keep a free card scope selectable when the same name is covered elsewhere.
      const group=registered?'registered:'+key:'free:'+key;
      const previous=names.get(group);
      if(previous){
        previous.count++;
        if(date>previous.lastDate){previous.merchant=merchant;previous.lastDate=date;previous.cardId=statement.cardId??'unknown';previous.amount=amount;}
        else if(date===previous.lastDate&&amount!==previous.amount)previous.amount=null;
      }else names.set(group,{...(registered?{registered:true}:{}),merchant,cardId:statement.cardId??'unknown',lastDate:date,count:1,amount,partiallyRegistered:false});
    }
  }
  // Rules are fully loaded even when historical statements are not. A rule on
  // another card is evidence of a registered scope, regardless of loaded years.
  const otherCardRules=rules.filter(rule=>rule.cardId!==null);
  for(const item of names.values())item.partiallyRegistered=otherCardRules.some(rule=>
    rule.cardId!==item.cardId&&!!matchingSortedRule(item.merchant,rule.cardId,[rule]));
  return [...names.values()].sort((a,b)=>b.lastDate.localeCompare(a.lastDate)||b.count-a.count||a.merchant.localeCompare(b.merchant,'ja'));
}
