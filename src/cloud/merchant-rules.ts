import {formatSettingsConflictValue} from './assets.js';
import {CARDS} from '../models/types.js';
import {validatePauses,type PausePeriod} from '../fixed-costs/contracts.js';
/** Finance-wide display aliases. Never rewrite the issuer's original merchant text. */
export type MatchMode = 'exact' | 'prefix' | 'contains';
/** Starter categories, editable/removable by the user. Their IDs stay stable. */
export const CATEGORIES = [
  {id:'food',name:'食費',defaultColor:'orange'},
  {id:'subscription',name:'サブスク',defaultColor:'violet'},
  {id:'fixed',name:'固定費',defaultColor:'blue'},
  {id:'investment',name:'資産形成',defaultColor:'green'},
  {id:'daily',name:'日用品',defaultColor:'teal'},
  {id:'transport',name:'交通費',defaultColor:'yellow'},
  {id:'housing',name:'住居・光熱',defaultColor:'amber'},
  {id:'communications',name:'通信費',defaultColor:'indigo'},
  {id:'health',name:'医療・健康',defaultColor:'pink'},
  {id:'leisure',name:'趣味・娯楽',defaultColor:'red'},
  {id:'social',name:'交際費',defaultColor:'brown'},
  {id:'other',name:'その他',defaultColor:'slate'},
] as const;
export type CategoryId = string;
export const PALETTE = [
  {id:'blue',name:'青',hex:'#4285F4'},
  {id:'indigo',name:'藍',hex:'#5C6BC0'},
  {id:'violet',name:'紫',hex:'#8E62C7'},
  {id:'pink',name:'桃',hex:'#D767A4'},
  {id:'red',name:'赤',hex:'#DB5C62'},
  {id:'orange',name:'橙',hex:'#D98245'},
  {id:'amber',name:'琥珀',hex:'#C49B26'},
  {id:'yellow',name:'黄',hex:'#B8A13C'},
  {id:'green',name:'緑',hex:'#43A778'},
  {id:'teal',name:'青緑',hex:'#2B9A9C'},
  {id:'slate',name:'灰',hex:'#718096'},
  {id:'brown',name:'茶',hex:'#9B7661'},
] as const;
export type PaletteId = typeof PALETTE[number]['id'];
const categoryIds=new Set<string>(CATEGORIES.map(item=>item.id));
const paletteIds=new Set<string>(PALETTE.map(item=>item.id));
export interface CategoryDefinition { id:CategoryId; name:string; color:PaletteId; }
/** User categories use a namespaced immutable ID. Defaults keep their original IDs. */
const customCategoryId=/^cat-[a-zA-Z0-9-]{6,80}$/;
export function validateCategory(raw:CategoryDefinition):CategoryDefinition {
  if(!raw || typeof raw!=='object' || typeof raw.id!=='string' ||
    (!categoryIds.has(raw.id) && !customCategoryId.test(raw.id)) ||
    typeof raw.name!=='string' || !raw.name.trim() || raw.name.trim().length>60 ||
    typeof raw.color!=='string' || !paletteIds.has(raw.color))
    throw new Error('カテゴリーの内容が不正です。');
  return {id:raw.id,name:raw.name.trim(),color:raw.color};
}
/** Resolves legacy v1.2.1 color overrides and new editable categories in one place. */
export function listCategories(doc:Pick<MerchantRulesDocument,'categoryColors'|'categoryDefinitions'|'deletedCategories'>):CategoryDefinition[] {
  const deleted=new Set(doc.deletedCategories??[]);
  const definitions=new Map((doc.categoryDefinitions??[]).map(item=>[item.id,item]));
  const result:CategoryDefinition[]=[];
  for(const original of CATEGORIES){
    if(deleted.has(original.id))continue;
    const edited=definitions.get(original.id);
    result.push({id:original.id,name:edited?.name??original.name,color:edited?.color??doc.categoryColors?.[original.id]??original.defaultColor});
  }
  for(const item of doc.categoryDefinitions??[]){
    if(!categoryIds.has(item.id)&&!deleted.has(item.id))result.push({...item});
  }
  return result;
}
export function categoryMeta(id:CategoryId|null|undefined,overrides?:Partial<Record<CategoryId,PaletteId>>,
  definitions?:readonly CategoryDefinition[],deleted?:readonly string[]) {
  if(!id || deleted?.includes(id))return null;
  const custom=definitions?.find(item=>item.id===id);
  const original=CATEGORIES.find(item=>item.id===id);
  if(!original&&!custom)return null;
  const color=custom?.color??overrides?.[id]??original?.defaultColor??'slate';
  return {id,name:custom?.name??original?.name??'',color,hex:PALETTE.find(item=>item.id===color)?.hex??'#718096'};
}

/** Card recurring settings live with the rule; amounts are never stored here. */
export interface PreviousFixedRoute {key:string;additionalKeys?:string[];mode?:MatchMode;through:string;startOn?:string;frequency?:RuleFixedCost['frequency'];pauses?:PausePeriod[]}
export interface RuleFixedCost {
  /** Absent means the existing recurring single-charge calculation. */
  aggregation?:'usage';
  frequency:'monthly'|'yearly'|'weekly';
  state:'active'|'paused'|'ended';
  startOn:string;
  /** Dated legacy lifecycle is preserved until an explicit state change. */
  endOn?:string|null;
  pauses?:PausePeriod[];
  previous?:PreviousFixedRoute[];
  legacyId?:string;
}
export interface MerchantRule {
  id: string;
  pattern: string;
  /** Additional alternatives sharing this rule's display name, category and priority. */
  patterns?: string[];
  mode: MatchMode;
  /** Empty string explicitly preserves each original issuer merchant name. */
  displayName: string;
  cardId: string | null;
  enabled: boolean;
  priority: number;
  categoryId?: CategoryId | null;
  fixedCost?:RuleFixedCost;
}
export interface RuleConflict {
  ruleId: string;
  field: string;
  discarded: unknown;
  chosen: unknown;
  at: string;
}
export interface MerchantRulesDocument {
  format: 'finance-merchant-rules-v1'|'finance-merchant-rules-v2'|'finance-merchant-rules-v3'|'finance-merchant-rules-v4'|'finance-merchant-rules-v5'|'finance-merchant-rules-v6';
  rules: MerchantRule[];
  deleted: string[];
  conflicts: RuleConflict[];
  categoryColors?: Partial<Record<CategoryId,PaletteId>>;
  categoryDefinitions?: CategoryDefinition[];
  deletedCategories?: string[];
  /** Monotonic migration receipts, including after a rule is deleted. */
  fixedCostMigrations?:string[];
}
export function emptyRules(): MerchantRulesDocument {
  return {format:'finance-merchant-rules-v1',rules:[],deleted:[],conflicts:[]};
}
const clone = <T>(value:T):T => structuredClone(value);
const same = (a:unknown,b:unknown) => JSON.stringify(a)===JSON.stringify(b);
const allowed = new Set<MatchMode>(['exact','prefix','contains']);
export function normalizeMerchant(value:string):string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g,' ').trim();
}
const fixedDay=(s:unknown):s is string=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
export const fixedRuleKey=(rule:Pick<MerchantRule,'cardId'|'pattern'>):string=>`${rule.cardId}|${normalizeMerchant(rule.pattern)}`;
export function fixedRuleKeys(rule:Pick<MerchantRule,'cardId'|'pattern'|'patterns'>):string[]{
  return [rule.pattern,...(rule.patterns??[])].map(pattern=>fixedRuleKey({cardId:rule.cardId,pattern}));
}
export const previousKeys=(route:PreviousFixedRoute):string[]=>[route.key,...(route.additionalKeys??[])];
export function fixedRuleEligible(rule:Pick<MerchantRule,'cardId'|'pattern'|'patterns'|'mode'>):boolean {
  return (rule.cardId===null||CARDS.some(c=>c.id===rule.cardId))&&allowed.has(rule.mode)&&fixedRuleKeys(rule).every(key=>key.length<=240&&key.length>key.indexOf('|')+1);
}
/** Keys use the normalized issuer name, never its alias. A null scope matches every card. */
export function fixedRouteMatchesKey(routeKey:string,mode:MatchMode,actualKey:string):boolean {
  const i=routeKey.indexOf('|'),j=actualKey.indexOf('|');
  if(i<1||j<1||(routeKey.slice(0,i)!=='null'&&routeKey.slice(0,i)!==actualKey.slice(0,j)))return false;
  const pattern=routeKey.slice(i+1),name=actualKey.slice(j+1);
  return matchesNormalizedMerchant(name,pattern,mode);
}
function matchesNormalizedMerchant(name:string,pattern:string,mode:MatchMode):boolean {
  return !!pattern&&!!name&&(mode==='exact'?name===pattern:mode==='prefix'?name.startsWith(pattern):name.includes(pattern));
}
export function fixedRuleMatchesKey(rule:MerchantRule,key:string):boolean {
  return fixedRuleEligible(rule)&&fixedRuleKeys(rule).some(k=>fixedRouteMatchesKey(k,rule.mode,key));
}
/** Detect routes with a known common predicate (without rejecting unrelated substring rules). */
export function fixedRulesOverlap(a:MerchantRule,b:MerchantRule):boolean {
  if(!a.fixedCost||!b.fixedCost)return false;
  const left=fixedRuleKeys(a),right=fixedRuleKeys(b);
  if(left.some(k=>right.includes(k)))return true;
  const af=a.fixedCost,bf=b.fixedCost;
  if(af.endOn&&af.endOn<bf.startOn||bf.endOn&&bf.endOn<af.startOn)return false;
  if(a.cardId&&b.cardId&&a.cardId!==b.cardId)return false;
  const cardId=a.cardId??b.cardId;
  const l=fixedRuleKeys({...a,cardId}),h=fixedRuleKeys({...b,cardId});
  return l.some(x=>h.some(y=>fixedRouteMatchesKey(x,a.mode,y)||fixedRouteMatchesKey(y,b.mode,x)));
}
function validateRuleFixedCost(rule:MerchantRule):RuleFixedCost|undefined {
  const f=rule.fixedCost;if(f===undefined)return undefined;
  if(!f||typeof f!=='object'||!fixedRuleEligible(rule)||(f.aggregation!==undefined&&(f.aggregation!=='usage'||f.frequency!=='monthly'))||!['monthly','yearly','weekly'].includes(f.frequency)||!['active','paused','ended'].includes(f.state)||!fixedDay(f.startOn)||
     (f.legacyId!==undefined&&(typeof f.legacyId!=='string'||!/^[a-zA-Z0-9-]{6,80}$/.test(f.legacyId)))||
     (f.previous!==undefined&&(!Array.isArray(f.previous)||f.previous.length>128||f.previous.some(x=>!x||typeof x.key!=='string'||x.key.length>240||!(x.key.startsWith('null|')||CARDS.some(c=>x.key.startsWith(c.id+'|')))||!x.key.slice(x.key.indexOf('|')+1)||normalizeMerchant(x.key.slice(x.key.indexOf('|')+1))!==x.key.slice(x.key.indexOf('|')+1)||(x.mode!==undefined&&!allowed.has(x.mode))||!fixedDay(x.through)))))throw new Error('カード固定費には有効な利用先条件を指定してください。');
  if(f.endOn!==undefined&&f.endOn!==null&&(!fixedDay(f.endOn)||(f.endOn<f.startOn&&f.state!=='ended')))throw new Error('固定費の終了日が不正です。');
  const pauses=f.pauses===undefined?undefined:validatePauses(f.pauses,f.startOn,f.endOn??null);
  const previous=f.previous?.map((x,i)=>{
    const extra=x.additionalKeys;
    const prefix=x.key.slice(0,x.key.indexOf('|')+1);
    if(extra!==undefined&&(!Array.isArray(extra)||extra.length>19||
      extra.some(k=>typeof k!=='string'||k.length>240||!k.startsWith(prefix)||k.length===prefix.length||normalizeMerchant(k.slice(prefix.length))!==k.slice(prefix.length))||
      new Set([x.key,...extra]).size!==extra.length+1))throw new Error('固定費の旧利用先条件が不正です。');
    const keys={key:x.key,...(extra?.length?{additionalKeys:[...extra]}:{})};
    if(x.startOn===undefined&&x.frequency===undefined&&x.pauses===undefined)return {...keys,through:x.through,...(x.mode&&x.mode!=='exact'?{mode:x.mode}:{})};
    if(!fixedDay(x.startOn)||x.startOn>=x.through||!x.frequency||!['monthly','yearly','weekly'].includes(x.frequency)||!Array.isArray(x.pauses)||x.through>f.startOn||(i>0&&x.startOn<f.previous![i-1]!.through))throw new Error('固定費の旧支払期間が不正です。');
    const end=new Date(Date.parse(x.through+'T00:00:00Z')-86400000).toISOString().slice(0,10);
    const pauses=validatePauses(x.pauses,x.startOn,end);
    if(pauses.some(p=>p.endOn===null||p.endOn>end))throw new Error('固定費の旧停止期間が不正です。');
    return {...keys,through:x.through,...(x.mode&&x.mode!=='exact'?{mode:x.mode}:{}),startOn:x.startOn,frequency:x.frequency,pauses};
  });
  return {...(f.aggregation==='usage'?{aggregation:'usage' as const}:{}),frequency:f.frequency,state:f.state,startOn:f.startOn,...(f.endOn!==undefined?{endOn:f.endOn}:{}),...(pauses?.length?{pauses}:{}),...(f.previous?.length?{previous}:{}),...(f.legacyId?{legacyId:f.legacyId}:{})};
}
export function validateRule(rule:MerchantRule): MerchantRule {
  if(!rule || typeof rule!=='object' || typeof rule.id!=='string' || !/^[a-zA-Z0-9-]{6,80}$/.test(rule.id) ||
    typeof rule.pattern!=='string' || !normalizeMerchant(rule.pattern) || rule.pattern.length>200 ||
    !allowed.has(rule.mode) || typeof rule.displayName!=='string' || (rule.displayName!==''&&!rule.displayName.trim()) || rule.displayName.length>120 ||
    (rule.cardId!==null && (typeof rule.cardId!=='string' || !/^[a-z0-9-]{1,60}$/.test(rule.cardId))) ||
    typeof rule.enabled!=='boolean' || !Number.isSafeInteger(rule.priority) || rule.priority<0 || rule.priority>1000 ||
    (rule.categoryId !== undefined && rule.categoryId !== null && !categoryIds.has(rule.categoryId) && !customCategoryId.test(rule.categoryId)))
    throw new Error('利用先ルールの内容が不正です。');
  // Backward compatible: old encrypted rules have only `pattern`. /* finance-v147 */
  const extra=rule.patterns;
  if(extra!==undefined && (!Array.isArray(extra)||extra.length>19||
      extra.some(p=>typeof p!=='string'||!normalizeMerchant(p)||p.length>200)))
    throw new Error('利用先の追加条件が不正です。');
  const list=[rule.pattern,...(extra??[])];
  if(new Set(list.map(normalizeMerchant)).size!==list.length)
    throw new Error('同じ利用先条件は1度だけ登録してください。');
  const fixedCost=validateRuleFixedCost(rule);
  return {...rule,...(fixedCost?{fixedCost}:{}),pattern:rule.pattern.trim(),
    ...(extra!==undefined?{patterns:extra.map(p=>p.trim())}:{}),
    displayName:rule.displayName.trim()};
}
/** The prior public client accepts only exact, single-card fixed rules with
 * normalized names of at most 160 characters. Preserve that contract when possible. */
export function fixedRuleFormat(rule:MerchantRule):2|3|4|5|6 {
  if(!rule.fixedCost)return 2;
  if(rule.patterns?.length||rule.fixedCost.previous?.some(p=>p.additionalKeys?.length))return 6;
  if(rule.fixedCost.aggregation==='usage')return 5;
  if(rule.cardId===null||rule.fixedCost.previous?.some(p=>p.key.startsWith('null|')))return 4;
  if(rule.mode!=='exact'||normalizeMerchant(rule.pattern).length>160||rule.fixedCost.previous?.some(p=>p.mode&&p.mode!=='exact'))return 3;
  return 2;
}
export function validateRules(raw:unknown):MerchantRulesDocument {
  if(!raw || typeof raw!=='object')throw new Error('利用先ルールの形式が不正です。');
  const doc=raw as MerchantRulesDocument;
  if(!['finance-merchant-rules-v1','finance-merchant-rules-v2','finance-merchant-rules-v3','finance-merchant-rules-v4','finance-merchant-rules-v5','finance-merchant-rules-v6'].includes(doc.format) || !Array.isArray(doc.rules) || !Array.isArray(doc.deleted) || !Array.isArray(doc.conflicts) ||
      doc.rules.length>500 || doc.deleted.length>2000 || doc.conflicts.length>500)throw new Error('利用先ルールの形式が不正です。');
  const ids=new Set<string>();
  const rules=doc.rules.map(item=>{
    const validated=validateRule(item);
    if(ids.has(validated.id))throw new Error('利用先ルールIDが重複しています。');
    ids.add(validated.id);return validated;
  });
  if(doc.deleted.some(id=>typeof id!=='string'||!/^[a-zA-Z0-9-]{6,80}$/.test(id)))throw new Error('利用先ルール削除情報が不正です。');
  if(doc.conflicts.some(c=>!c || typeof c.ruleId!=='string' || typeof c.field!=='string' || typeof c.at!=='string'))throw new Error('利用先ルール競合履歴が不正です。');
  let categoryColors:Partial<Record<CategoryId,PaletteId>>|undefined;
  if(doc.categoryColors!==undefined){
    if(!doc.categoryColors || typeof doc.categoryColors!=='object' || Array.isArray(doc.categoryColors))throw new Error('カテゴリーの色設定が不正です。');
    categoryColors={};
    for(const [id,color] of Object.entries(doc.categoryColors)){
      if(!categoryIds.has(id)||!paletteIds.has(color as string))throw new Error('カテゴリーの色設定が不正です。');
      categoryColors[id as CategoryId]=color as PaletteId;
    }
  }
  let categoryDefinitions:CategoryDefinition[]|undefined;
  if(doc.categoryDefinitions!==undefined){
    if(!Array.isArray(doc.categoryDefinitions)||doc.categoryDefinitions.length>160)throw new Error('カテゴリー設定が不正です。');
    const defined=new Set<string>();
    categoryDefinitions=doc.categoryDefinitions.map(raw=>{
      const value=validateCategory(raw);
      if(defined.has(value.id))throw new Error('カテゴリーIDが重複しています。');
      defined.add(value.id);return value;
    });
  }
  let deletedCategories:string[]|undefined;
  if(doc.deletedCategories!==undefined){
    if(!Array.isArray(doc.deletedCategories)||doc.deletedCategories.length>300 ||
      doc.deletedCategories.some(id=>typeof id!=='string'||(!categoryIds.has(id)&&!customCategoryId.test(id))))
      throw new Error('カテゴリー削除情報が不正です。');
    deletedCategories=[...new Set(doc.deletedCategories)];
  }
  if(categoryDefinitions?.some(item=>deletedCategories?.includes(item.id)))throw new Error('削除されたカテゴリーが残っています。');
  const available=new Set(listCategories({categoryColors,categoryDefinitions,deletedCategories}).map(item=>item.id));
  if(rules.some(item=>item.categoryId && !available.has(item.categoryId)))
    throw new Error('利用先ルールに存在しないカテゴリーが設定されています。');
  const legacyIds=new Set<string>(),fixedRules:MerchantRule[]=[];
  for(const rule of rules){if(!rule.fixedCost)continue;
    if(fixedRules.some(other=>fixedRulesOverlap(other,rule)))throw new Error('固定費の利用先条件が重複しています。');fixedRules.push(rule);
    if(rule.fixedCost.legacyId){if(legacyIds.has(rule.fixedCost.legacyId))throw new Error('固定費の移行先が重複しています。');legacyIds.add(rule.fixedCost.legacyId);}}
  const receipts=doc.fixedCostMigrations;
  if(receipts!==undefined&&(!Array.isArray(receipts)||receipts.length>2000||receipts.some(id=>typeof id!=='string'||!/^[a-zA-Z0-9-]{6,80}$/.test(id))))throw new Error('固定費の移行情報が不正です。');
  const migrations=[...new Set([...(receipts??[]),...legacyIds])].sort();
  if(migrations.length>2000)throw new Error('固定費の移行情報が多すぎます。');
  // Use the oldest safe rule format. Keep v2 migration receipts and never mislabel unsupported fixed routes.
  const format=fixedRules.some(r=>fixedRuleFormat(r)===6)?'finance-merchant-rules-v6':fixedRules.some(r=>fixedRuleFormat(r)===5)?'finance-merchant-rules-v5':fixedRules.some(r=>fixedRuleFormat(r)===4)?'finance-merchant-rules-v4':
    fixedRules.some(r=>fixedRuleFormat(r)===3)?'finance-merchant-rules-v3':
    doc.format!=='finance-merchant-rules-v1'||fixedRules.length||migrations.length?'finance-merchant-rules-v2':'finance-merchant-rules-v1';
  return {format,rules,deleted:[...new Set(doc.deleted)],conflicts:clone(doc.conflicts),...(migrations.length?{fixedCostMigrations:migrations}:{}),
    ...(categoryColors?{categoryColors}:{}),...(categoryDefinitions?{categoryDefinitions}:{}),...(deletedCategories?{deletedCategories}:{})};
}
const modeRank:Record<MatchMode,number>={exact:3,prefix:2,contains:1};
export function sortedRules(rules:readonly MerchantRule[]):MerchantRule[] {
  return [...rules].sort((a,b)=> b.priority-a.priority || modeRank[b.mode]-modeRank[a.mode] ||
    Math.max(...[b.pattern,...(b.patterns??[])].map(p=>normalizeMerchant(p).length))-
    Math.max(...[a.pattern,...(a.patterns??[])].map(p=>normalizeMerchant(p).length)) || a.id.localeCompare(b.id));
}
export function matchingRule(original:string, cardId:string|null, rules:readonly MerchantRule[]):MerchantRule|undefined {
  return matchingSortedRule(original,cardId,sortedRules(rules));
}
/** Match rules already ordered by sortedRules; callers may reuse a render-local snapshot. */
export function matchingSortedRule(original:string,cardId:string|null,rules:readonly MerchantRule[]):MerchantRule|undefined {
  const merchant=normalizeMerchant(original);
  if(!merchant)return undefined;
  return rules.find(rule=>{
    if(!rule.enabled || (rule.cardId && rule.cardId!==cardId))return false;
    return [rule.pattern,...(rule.patterns??[])].some(term=>{
      const pattern=normalizeMerchant(term);
      return matchesNormalizedMerchant(merchant,pattern,rule.mode);
    });
  });
}
export function displayMerchant(original:string,cardId:string|null,rules:readonly MerchantRule[],override?:string):string {
  return override?.trim() || matchingRule(original,cardId,rules)?.displayName || original;
}
export interface RuleEditCollision { label?:string; localLabel?:string; remoteLabel?:string; ruleId:string; field:string; local:unknown; remote:unknown }
export function labelRuleEditCollisions(items:readonly RuleEditCollision[],...docs:MerchantRulesDocument[]):RuleEditCollision[] {
  const categories=docs.flatMap(doc=>listCategories(doc));
  const rules=docs.flatMap(doc=>doc.rules);
  return items.map(item=>{
    const category=categories.find(c=>`category:${c.id}`===item.ruleId);
    const rule=rules.find(r=>r.id===item.ruleId);
    const valueLabel=(value:unknown,doc?:MerchantRulesDocument)=>formatSettingsConflictValue(item.field,value,id=>(doc?listCategories(doc):[]).find(c=>c.id===id)?.name??categories.find(c=>c.id===id)?.name??'削除済みカテゴリー');
    return {...item,label:category?`カテゴリー「${category.name}」`:rule?`利用先「${rule.displayName||rule.pattern}」`:'利用先・カテゴリー設定',localLabel:valueLabel(item.local,docs[0]),remoteLabel:valueLabel(item.remote,docs[1])};
  });
}
/** Three-way merge of independent rules and fields. Saving editor wins same-field ties,
 * and the other value is retained in the encrypted conflict log. Deletions use tombstones. */
export function mergeRules(base:MerchantRulesDocument, local:MerchantRulesDocument, remote:MerchantRulesDocument, now=new Date().toISOString(), collisionSink?:RuleEditCollision[],preferLocalDeletes=false):MerchantRulesDocument {
  const collided=(ruleId:string,field:string,local:unknown,remote:unknown):void=>{
    collisionSink?.push({ruleId,field,local:clone(local),remote:clone(remote)});
  };
  const b=new Map(base.rules.map(r=>[r.id,r]));
  const l=new Map(local.rules.map(r=>[r.id,r]));
  const r=new Map(remote.rules.map(r=>[r.id,r]));
  const deleted=new Set([...base.deleted,...local.deleted,...remote.deleted]);
  const conflicts:RuleConflict[]=[...remote.conflicts];
  for(const c of local.conflicts)if(!conflicts.some(x=>same(x,c)))conflicts.push(clone(c));
  const result:MerchantRule[]=[];
  const missing=Symbol('missing');
  const field=(id:string,path:string,bv:unknown,lv:unknown,rv:unknown):unknown=>{
    if(same(lv,bv))return rv===missing?missing:clone(rv);
    if(same(rv,bv)||same(lv,rv))return lv===missing?missing:clone(lv);
    if(lv===missing && rv!==missing) {
      collided(id,path,'削除',rv);
      if(preferLocalDeletes){
        conflicts.push({ruleId:id,field:path,discarded:clone(rv),chosen:'削除',at:now});return missing;
      }
      conflicts.push({ruleId:id,field:path,discarded:'削除',chosen:clone(rv),at:now});return clone(rv);
    }
    if(rv===missing && lv!==missing) {
      collided(id,path,lv,'削除');
      conflicts.push({ruleId:id,field:path,discarded:'削除',chosen:clone(lv),at:now});return clone(lv);
    }
    collided(id,path,lv,rv);
    conflicts.push({ruleId:id,field:path,discarded:clone(rv),chosen:clone(lv),at:now});return clone(lv);
  };
  for(const id of new Set([...b.keys(),...r.keys(),...l.keys(),...deleted])) {
    const bv=b.get(id),lv=l.get(id),rv=r.get(id);
    if(!lv && !rv) {deleted.add(id);continue;}
    // Treat an entire rule as the unit for delete-vs-edit conflicts.
    if(bv && !lv && local.deleted.includes(id)) {
      if(!rv || same(rv,bv)){deleted.add(id);continue;}
      collided(id,'rule','削除',rv);
      if(preferLocalDeletes){
        conflicts.push({ruleId:id,field:'rule',discarded:clone(rv),chosen:'削除',at:now});
        deleted.add(id);continue;
      }
      conflicts.push({ruleId:id,field:'rule',discarded:'削除',chosen:clone(rv),at:now});
      result.push(clone(rv));deleted.delete(id);continue;
    }
    if(bv && !rv && remote.deleted.includes(id)) {
      if(!lv || same(lv,bv)){deleted.add(id);continue;}
      collided(id,'rule',lv,'削除');
      conflicts.push({ruleId:id,field:'rule',discarded:'削除',chosen:clone(lv),at:now});
      result.push(clone(lv));deleted.delete(id);continue;
    }
    if(!bv && lv && !rv){result.push(clone(lv));deleted.delete(id);continue;}
    if(!bv && rv && !lv){result.push(clone(rv));deleted.delete(id);continue;}
    const merged:Record<string,unknown>={};
    for(const key of ['id','pattern','patterns','mode','displayName','cardId','enabled','priority','categoryId','fixedCost'] as const){
      const value=field(id,key,bv?bv[key]:missing,lv?lv[key]:missing,rv?rv[key]:missing);
      if(value!==missing)merged[key]=value;
    }
    if(!merged.id)continue;
    result.push(validateRule(merged as unknown as MerchantRule));deleted.delete(id);
  }
  // Independently merge each category's color, not the entire palette map.
  const colors:Partial<Record<CategoryId,PaletteId>>={};
  for(const category of CATEGORIES){
    const id=category.id;
    const value=field(`category:${id}`,'color',base.categoryColors?.[id]??missing,
      local.categoryColors?.[id]??missing,remote.categoryColors?.[id]??missing);
    if(value!==missing)colors[id]=value as PaletteId;
  }
  // Merge editable category definitions by stable ID and field, including concurrent additions.
  const defaults=new Map<string,CategoryDefinition>(CATEGORIES.map(item=>[item.id,{id:item.id,name:item.name,color:item.defaultColor as PaletteId}]));
  const definitions=(doc:MerchantRulesDocument)=>new Map((doc.categoryDefinitions??[]).map(item=>[item.id,item]));
  const cb=definitions(base),cl=definitions(local),cr=definitions(remote);
  const allIds=new Set([...defaults.keys(),...cb.keys(),...cl.keys(),...cr.keys(),
    ...(base.deletedCategories??[]),...(local.deletedCategories??[]),...(remote.deletedCategories??[])]);
  const categoryDefinitions:CategoryDefinition[]=[];
  const deletedCategories=new Set([...(base.deletedCategories??[]),...(local.deletedCategories??[]),...(remote.deletedCategories??[])]);
  for(const id of allIds){
    const initial=defaults.get(id), bDef=cb.get(id)??initial, lDef=cl.get(id)??(local.deletedCategories?.includes(id)?undefined:initial),
      rDef=cr.get(id)??(remote.deletedCategories?.includes(id)?undefined:initial);
    const deletedL=!!local.deletedCategories?.includes(id),deletedR=!!remote.deletedCategories?.includes(id);
    // Delete wins over an unmodified other device; simultaneous edits are retained with audit history.
    if(deletedL || deletedR){
      const survivor=deletedL?rDef:lDef,original=bDef;
      if(!survivor || same(survivor,original)){deletedCategories.add(id);continue;}
      collided(`category:${id}`,'delete',deletedL?'削除':survivor,deletedR?'削除':survivor);
      if(deletedL&&preferLocalDeletes){
        conflicts.push({ruleId:`category:${id}`,field:'delete',discarded:clone(survivor),chosen:'削除',at:now});
        deletedCategories.add(id);continue;
      }
      conflicts.push({ruleId:`category:${id}`,field:'delete',discarded:'削除',chosen:clone(survivor),at:now});
      deletedCategories.delete(id);
    }
    const left=deletedL?missing:(cl.get(id)??initial??missing);
    const right=deletedR?missing:(cr.get(id)??initial??missing);
    const middle=bDef??missing;
    if(left===missing && right===missing){if(!initial)deletedCategories.add(id);continue;}
    const merged:Record<string,unknown>={id};
    for(const key of ['name','color'] as const){
      const value=field(`category:${id}`,key,middle===missing?missing:middle[key],
        left===missing?missing:left[key],right===missing?missing:right[key]);
      if(value!==missing)merged[key]=value;
    }
    if(typeof merged.name!=='string'||typeof merged.color!=='string')continue;
    const category=validateCategory(merged as unknown as CategoryDefinition);
    if(!initial || !same(category,initial))categoryDefinitions.push(category);
    deletedCategories.delete(id);
  }
  const effective=new Set(listCategories({categoryColors:colors,categoryDefinitions,deletedCategories:[...deletedCategories]}).map(item=>item.id));
  for(const rule of result){
    if(rule.categoryId && !effective.has(rule.categoryId)){
      collided(rule.id,'categoryId',null,rule.categoryId);
      conflicts.push({ruleId:rule.id,field:'categoryId',discarded:rule.categoryId,chosen:null,at:now});
      rule.categoryId=null;
    }
  }
  const hasColors=Object.keys(colors).length>0;
  const fixedCostMigrations=[...new Set([...(base.fixedCostMigrations??[]),...(local.fixedCostMigrations??[]),...(remote.fixedCostMigrations??[])])];
  return validateRules({format:[base,local,remote].some(d=>d.format==='finance-merchant-rules-v5')?'finance-merchant-rules-v5':[base,local,remote].some(d=>d.format==='finance-merchant-rules-v4')?'finance-merchant-rules-v4':[base,local,remote].some(d=>d.format==='finance-merchant-rules-v3')?'finance-merchant-rules-v3':[base,local,remote].some(d=>d.format==='finance-merchant-rules-v2')?'finance-merchant-rules-v2':'finance-merchant-rules-v1',rules:result,deleted:[...deleted],conflicts:conflicts.slice(-300),...(fixedCostMigrations.length?{fixedCostMigrations}:{}),
    ...(hasColors?{categoryColors:colors}:{}),
    ...(categoryDefinitions.length?{categoryDefinitions}:{}),
    ...(deletedCategories.size?{deletedCategories:[...deletedCategories]}:{})});
}

/** Same-field/category collision detector; disjoint additions and edits pass freely. */
export function detectRuleEditCollisions(base:MerchantRulesDocument,local:MerchantRulesDocument,remote:MerchantRulesDocument):RuleEditCollision[] {
  const collisions:RuleEditCollision[]=[];
  mergeRules(base,local,remote,new Date().toISOString(),collisions);
  return collisions;
}
