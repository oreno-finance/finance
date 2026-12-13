/** Read only Payroll annual records; project income in memory, never persist payroll detail. */
import type {PayrollCacheIdentity,PayrollCacheSnapshot} from './display-cache.js';
import {measureFinancePhase} from './performance-diagnostics.js';
import type {OneDriveTestClient} from './onedrive-api.js';
import {combinePayrollIncome,validatePayrollIncome,type PayrollIncomeEntry,type PayrollIncomeDocument} from './payroll-income.js';
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
const indexAAD=encoder.encode('Payroll OneDrive index v1');
const annualAAD=encoder.encode('Payroll OneDrive annual records v1');
const maxYears=300;
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const year=/^(19|20|21)\d{2}$/;
interface Envelope{format:'payroll-cloud-envelope-v1';kind:'index'|'year';salt?:string;iterations?:number;iv:string;data:string}
interface PayrollIndex{format:'payroll-index-v1'|'payroll-index-v2';years:string[];generation?:string;rotation?:unknown}
interface SourceIncome {format:'payroll-income-v1';year:string;records:Array<{id:number;paymentDate:string;targetMonth:string;job:string;kind:string;employerId?:string;netPaymentYen:number;grossPaymentYen?:number;taxablePaymentYen?:number;revision:number}>}
function obj(raw:unknown):raw is Record<string,unknown>{return raw!==null&&typeof raw==='object'&&!Array.isArray(raw);}
function b64(value:unknown,limit=30_000_000):Uint8Array<ArrayBuffer>{
 if(typeof value!=='string'||value.length>Math.ceil(limit*4/3)+8||value.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}(?![\s\S])/.test(value))throw Error('Payroll暗号データの形式が不正です。');
 const plain=atob(value);if(plain.length>limit)throw Error('Payroll暗号データが容量上限を超えています。');
 return Uint8Array.from(plain,c=>c.charCodeAt(0));
}
function envelope(text:string,kind:Envelope['kind']):Envelope{
 let raw:unknown;
 try{raw=JSON.parse(text.replace(/^\uFEFF/,''));}catch{throw Error('Payrollの暗号ファイルがJSONではありません。');}
 if(!obj(raw)||raw.format!=='payroll-cloud-envelope-v1'||raw.kind!==kind||typeof raw.data!=='string'||
    b64(raw.iv,32).length!==12||(raw.salt!==undefined&&(raw.iterations!==310000||b64(raw.salt,32).length!==16)))
    throw Error('Payrollの暗号ファイルの形式が一致しません。');
 return raw as unknown as Envelope;
}
async function keyFrom(passphrase:string,salt:string):Promise<CryptoKey>{
 if([...passphrase].length<12)throw Error('Payrollのパスフレーズは12文字以上が必要です。');
 const raw=await crypto.subtle.importKey('raw',encoder.encode(passphrase),'PBKDF2',false,['deriveKey']);
 return crypto.subtle.deriveKey({name:'PBKDF2',salt:b64(salt,32),iterations:310000,hash:'SHA-256'},raw,{name:'AES-GCM',length:256},false,['decrypt']);
}
async function decoded<T>(e:Envelope,key:CryptoKey,aad:Uint8Array):Promise<T>{
 let bytes:ArrayBuffer;
 try{bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64(e.iv,32),additionalData:new Uint8Array(aad)},key,b64(e.data));}
 catch{throw Error('Payrollのパスフレーズが一致しないか、暗号ファイルが破損しています。');}
 try{return JSON.parse(decoder.decode(bytes)) as T;}
 catch{throw Error('Payrollの復号内容がJSONとして読み取れません。');}
}
function indexCheck(raw:unknown):PayrollIndex{
 if(!obj(raw)||!['payroll-index-v1','payroll-index-v2'].includes(String(raw.format))||!Array.isArray(raw.years)||
    (raw.format==='payroll-index-v1'&&(!Array.isArray(raw.incomeYears)||raw.incomeYears.length>maxYears||raw.incomeYears.some(y=>typeof y!=='string'||!year.test(y))))||
    (raw.format==='payroll-index-v2'&&raw.incomeYears!==undefined&&(!Array.isArray(raw.incomeYears)||raw.incomeYears.length!==0))||
    raw.years.length>maxYears||raw.years.some(y=>typeof y!=='string'||!year.test(y))||new Set(raw.years).size!==raw.years.length||
    (raw.generation!==undefined&&(typeof raw.generation!=='string'||!uuid.test(raw.generation)))||raw.rotation!==undefined)
    throw Error('Payrollの索引が不正またはパスフレーズ変更中です。');
 return {format:raw.format as PayrollIndex['format'],years:[...raw.years] as string[],...(raw.generation?{generation:raw.generation as string}:{})};
}
export function adaptPayrollSource(doc:unknown):PayrollIncomeDocument{
 if(!obj(doc)||doc.format!=='payroll-income-v1'||typeof doc.year!=='string'||!year.test(doc.year)||
    !Array.isArray(doc.records)||doc.records.length>5000)throw Error('Payrollの収入ファイル形式が不正です。');
 const seen=new Set<number>();
 const entries=doc.records.map((item:unknown)=>{
  if(!obj(item)||!Number.isSafeInteger(item.id)||(item.id as number)<=0||seen.has(item.id as number)||
     typeof item.paymentDate!=='string'||typeof item.targetMonth!=='string'||
     !(['main','side'].includes(String(item.job)))||!(['salary','bonus'].includes(String(item.kind)))||
     (item.employerId!==undefined&&(typeof item.employerId!=='string'||!/^emp_[0-9a-f]{32}$/.test(item.employerId)))||
     !Number.isSafeInteger(item.netPaymentYen)||(item.netPaymentYen as number)<0||
     (item.grossPaymentYen!==undefined&&(!Number.isSafeInteger(item.grossPaymentYen)||(item.grossPaymentYen as number)<0))||
     (item.taxablePaymentYen!==undefined&&(!Number.isSafeInteger(item.taxablePaymentYen)||(item.taxablePaymentYen as number)<0))||
     !Number.isSafeInteger(item.revision)||(item.revision as number)<1)
     throw Error('Payrollの給与レコードに不正なデータがあります。');
  const id=item.id as number;seen.add(id);
  return {id:`pay-${id}`,employerId:(item.employerId??item.job) as string,
   ...(item.employerId?{job:item.job as 'main'|'side'}:{}),payPeriod:item.targetMonth as string,paidOn:item.paymentDate as string,
   grossPay:item.grossPaymentYen===undefined?null:item.grossPaymentYen as number,
   netPay:item.netPaymentYen as number,taxablePay:item.taxablePaymentYen===undefined?null:item.taxablePaymentYen as number,
   currency:'JPY',kind:item.kind as 'salary'|'bonus',revision:item.revision as number};
 });
 return validatePayrollIncome({format:'payroll-income-v1',year:Number(doc.year),updatedAt:new Date(0).toISOString(),entries,deletedIds:[]});
}
// Only the fields used by Payroll's toPublicIncomeRecord survive annual parsing.
// Rank the raw revisions before applying the public revision default of 1.
type AnnualProjection={id:number;rank:number;revision:number|undefined;employerId:string|undefined;
 paymentDate:string;targetMonth:string;job:string;kind:string;net:string|undefined;gross:string|undefined;taxable:string|undefined};
export function projectPayrollAnnual(raw:unknown,expectedYear:string):AnnualProjection[]{
 if(!obj(raw)||raw.format!=='payroll-annual-v1'||!year.test(expectedYear)||!Array.isArray(raw.records)||raw.records.length>10000||
    !Array.isArray(raw.deleted)||raw.deleted.length>20000||raw.deleted.some(id=>!Number.isSafeInteger(id)||id<=0))
    throw Error('Payrollの年度明細形式が不正です。');
 const seen=new Set<number>();const projected:AnnualProjection[]=[];
 for(const row of raw.records){
  if(!obj(row)||!Number.isSafeInteger(row.id)||(row.id as number)<=0||seen.has(row.id as number)||!obj(row.form)||
     Object.values(row.form).some(v=>typeof v!=='string')||
     typeof row.originalId!=='string'||!uuid.test(row.originalId)||typeof row.originalMonth!=='string'||! /^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(row.originalMonth)||
     !Number.isSafeInteger(row.pdfSize)||(row.pdfSize as number)<1||typeof row.fileName!=='string'||
     (row.revision!==undefined&&(!Number.isSafeInteger(row.revision)||(row.revision as number)<0))||
     (row.employerId!==undefined&&(typeof row.employerId!=='string'||!/^emp_[0-9a-f]{32}$/.test(row.employerId))))
     throw Error('Payrollの年度明細形式・ID・revisionが不正です。');
  const form=row.form as Record<string,string>;
  const value=validateAnnualProjection({id:row.id,rank:row.revision??0,revision:row.revision,employerId:row.employerId,
   paymentDate:form.paymentDate,targetMonth:form.targetMonth,job:form.job,kind:form.kind,net:form.net,gross:form.gross,taxable:form.taxable},expectedYear);
  projected.push(value);seen.add(value.id);
 }
 return projected;
}
/** The cache retains even losing revisions, using the same field checks as annual reads. */
function validateAnnualProjection(raw:unknown,expectedYear:string):AnnualProjection{
 if(!obj(raw)||!Number.isSafeInteger(raw.id)||(raw.id as number)<=0||
    (raw.revision!==undefined&&(!Number.isSafeInteger(raw.revision)||(raw.revision as number)<0))||raw.rank!==(raw.revision??0)||
    (raw.employerId!==undefined&&(typeof raw.employerId!=='string'||!/^emp_[0-9a-f]{32}$/.test(raw.employerId))))throw Error('Payrollの給与投影が不正です。');
 const date=new Date(`${raw.paymentDate}T00:00:00.000Z`);
 if(typeof raw.targetMonth!=='string'||!/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(raw.targetMonth)||
    String(Number(raw.targetMonth.slice(0,4))-(Number(raw.targetMonth.slice(5))<4?1:0))!==expectedYear||
    typeof raw.paymentDate!=='string'||!/^(19|20|21)\d{2}-\d{2}-\d{2}$/.test(raw.paymentDate)||
    !Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==raw.paymentDate||
    (raw.job!=='main'&&raw.job!=='side')||(raw.kind!=='salary'&&raw.kind!=='bonus'))throw Error('Payrollの年度・支給日が不正です。');
 for(const field of ['net','gross','taxable']){
   const v=raw[field];if(v!==undefined&&(typeof v!=='string'||(v.trim()&&(!Number.isSafeInteger(Number(v))||Number(v)<0))))throw Error('Payrollの給与金額が不正です。');
 }
 return {id:raw.id as number,rank:raw.rank as number,revision:raw.revision as number|undefined,employerId:raw.employerId as string|undefined,
   paymentDate:raw.paymentDate,targetMonth:raw.targetMonth,job:raw.job,kind:raw.kind,net:raw.net as string|undefined,gross:raw.gross as string|undefined,taxable:raw.taxable as string|undefined};
}
export type PayrollAnnualCache={year:string;id:string;etag:string;projected:AnnualProjection[]};
export function validatePayrollAnnualCache(raw:unknown):PayrollAnnualCache[]{
 if(!Array.isArray(raw)||raw.length>maxYears)throw Error('Payrollの年度キャッシュが不正です。');
 const years=new Set<string>();
 return raw.map(value=>{
  if(!obj(value)||typeof value.year!=='string'||!year.test(value.year)||years.has(value.year)||
     typeof value.id!=='string'||!value.id||value.id.length>4096||typeof value.etag!=='string'||!value.etag||value.etag.length>4096||
     !Array.isArray(value.projected)||value.projected.length>10000)throw Error('Payrollの年度キャッシュが不正です。');
  years.add(value.year);const ids=new Set<number>();const fiscal=value.year;
  const projected=value.projected.map(row=>{const p=validateAnnualProjection(row,fiscal);if(ids.has(p.id))throw Error('Payrollの年度キャッシュのIDが重複しています。');ids.add(p.id);return p;});
  return {year:fiscal,id:value.id,etag:value.etag,projected};
 });
}
function publicIncome(row:AnnualProjection):SourceIncome['records'][number]{
 // Match Phase 8A toPublicIncomeRecord: Number('') is zero for a present field;
 // an absent net/gross remains invalid, and a blank taxable is omitted.
 const net=Number(row.net),gross=Number(row.gross),taxableText=(row.taxable??'').trim();
 const taxable=taxableText===''?undefined:Number(taxableText),revision=row.revision??1;
 if(!Number.isSafeInteger(net)||net<0||!Number.isSafeInteger(gross)||gross<0||
    (taxable!==undefined&&(!Number.isSafeInteger(taxable)||taxable<0))||!Number.isSafeInteger(revision)||revision<1)
    throw Error('Payrollの給与金額が未設定または不正です。');
 return {id:row.id,paymentDate:row.paymentDate,targetMonth:row.targetMonth,job:row.job,kind:row.kind,
   ...(row.employerId?{employerId:row.employerId}:{}),netPaymentYen:net,grossPaymentYen:gross,
   ...(taxable===undefined?{}:{taxablePaymentYen:taxable}),revision};
}
export function combineAnnualProjections(groups:readonly AnnualProjection[][]):PayrollIncomeEntry[]{
 const latest=new Map<number,AnnualProjection[]>();
 for(const group of groups)for(const value of group){
   const old=latest.get(value.id);
   if(!old||value.rank>old[0]!.rank)latest.set(value.id,[value]);
   else if(value.rank===old[0]!.rank)old.push(value);
 }
 const byYear=new Map<string,SourceIncome['records']>();
 for(const candidates of latest.values()){
   const row=publicIncome(candidates[0]!);
   if(candidates.slice(1).some(candidate=>JSON.stringify(publicIncome(candidate))!==JSON.stringify(row)))
     throw Error('Payrollの年度間で同一revisionの収入が競合しています。');
   const y=row.paymentDate.slice(0,4),rows=byYear.get(y)??[];rows.push(row);byYear.set(y,rows);
 }
 return combinePayrollIncome([...byYear].map(([year,records])=>adaptPayrollSource({format:'payroll-income-v1',year,records})));
}
/** An observed Payroll writer is a temporary condition, not a failed authentication. */
export class PayrollWriteBusyError extends Error {
 constructor(){super('Payrollの保存処理中です。完了後に再取得してください。');this.name='PayrollWriteBusyError';}
}
/** A read raced a writer; the previous verified projection remains valid for this session. */
export class PayrollReadChangedError extends Error {}
export type PayrollIndexPrefetch=Promise<{text:string;id:string;etag:string}|null|undefined>;
type VerifiedAnnual={projected:AnnualProjection[];version:{name:string;id:string;etag:string}};
/** Key is non-extractable and lives in memory until Finance is locked/closed. */
export class PayrollReadSession {
 // Only validated income projections are retained, never the full annual detail.
 // Publish this cache only after the entire read has passed the closing checks.
 private verifiedYears=new Map<string,VerifiedAnnual>();
 private refreshing:Promise<PayrollIncomeEntry[]>|null=null;
 private constructor(private readonly client:OneDriveTestClient,private readonly key:CryptoKey,private readonly salt:string,private readonly generation:string|undefined,private readonly indexId:string){}
 private static async open(client:OneDriveTestClient,passphrase:string,prefetched?:PayrollIndexPrefetch){
  const prepared=await prefetched;
  const file=prepared===undefined?await measureFinancePhase('payroll.index',()=>client.readPayrollPublishedFile([],'index.enc',1_000_000)):prepared;
  if(!file)throw Error('Payrollの暗号保管庫がOneDriveにありません。Payrollの保管庫を確認してください。');
  const head=envelope(file.text,'index');if(!head.salt||head.iterations!==310000)throw Error('Payrollの暗号索引のソルトが不正です。');
  const key=await measureFinancePhase('payroll.key-derive',()=>keyFrom(passphrase,head.salt!));
  const ix=indexCheck(await decoded<PayrollIndex>(head,key,indexAAD));
  return {session:new PayrollReadSession(client,key,head.salt,ix.generation,file.id),file,ix};
 }
 static async connect(client:OneDriveTestClient,passphrase:string):Promise<PayrollReadSession>{
  return (await this.open(client,passphrase)).session;
 }
 cacheIdentity():PayrollCacheIdentity{return {indexId:this.indexId,salt:this.salt,generation:this.generation??null};}
 verifiedIncomeYears(entries:readonly PayrollIncomeEntry[]):string[]{
  // Annual files are fiscal-year buckets of targetMonth; the display cache
  // groups the authenticated projection by the calendar year of payment.
  // A payment across New Year must not invalidate the whole cached projection.
  const years=new Set(this.verifiedYears.keys());
  for(const entry of entries)years.add(entry.paidOn.slice(0,4));
  return [...years].sort();
 }
 verifiedAnnualCache():PayrollAnnualCache[]{return [...this.verifiedYears].map(([year,{version,projected}])=>({year,id:version.id,etag:version.etag,projected}));}
 static async connectAndRefresh(client:OneDriveTestClient,passphrase:string,guard:()=>void,onIdentity?:(identity:PayrollCacheIdentity)=>void|Promise<void>,cached?:PayrollCacheSnapshot|null,prefetched?:PayrollIndexPrefetch):Promise<{session:PayrollReadSession;items:PayrollIncomeEntry[]}>{
  const {session,file,ix}=await this.open(client,passphrase,prefetched);guard();await onIdentity?.(session.cacheIdentity());guard();
  const identity=session.cacheIdentity();
  if(cached?.shards&&cached.identity.indexId===identity.indexId&&cached.identity.salt===identity.salt&&cached.identity.generation===identity.generation){
   session.verifiedYears=new Map(cached.shards.map(({year,id,etag,projected})=>[year,{version:{name:`${year}.enc`,id,etag},projected}]));
  }
  const items=await session.readIncome(file,ix);guard();
  return {session,items};
 }
 refresh():Promise<PayrollIncomeEntry[]>{
  if(this.refreshing)return this.refreshing;
  const job=this.refreshCurrent();
  this.refreshing=job;
  const clear=()=>{if(this.refreshing===job)this.refreshing=null;};
  void job.then(clear,clear);
  return job;
 }
 private async refreshCurrent():Promise<PayrollIncomeEntry[]>{
  const file=await measureFinancePhase('payroll.index',()=>this.client.readPayrollPublishedFile([],'index.enc',1_000_000));
  if(!file||file.id!==this.indexId)throw Error('Payrollの索引が見つかりません。保管庫を確認してください。');
  const head=envelope(file.text,'index');
  if(head.salt!==this.salt)throw Error('Payroll側でパスフレーズが変更されました。再接続してください。');
  const ix=indexCheck(await decoded<PayrollIndex>(head,this.key,indexAAD));
  if(ix.generation!==this.generation)throw Error('Payrollの保存世代が変更されました。再接続してください。');
  return this.readIncome(file,ix);
 }
 private async readIncome(file:{id:string;etag:string},ix:PayrollIndex):Promise<PayrollIncomeEntry[]>{
  const paths=ix.generation?['versions',ix.generation,'statements']:['statements'];
  const next=new Map<string,VerifiedAnnual>();
  const unchanged=(before:{id:string;etag:string},after:{id:string;etag:string}|null)=>
    !!before.id&&!!before.etag&&!!after&&before.id===after.id&&before.etag===after.etag;
  const years=[...ix.years].sort();
  // A single year already requires only two metadata observations.
  let listed:Awaited<ReturnType<OneDriveTestClient['listPayrollYears']>>|null=null;
  try{
  listed=years.length>1?await measureFinancePhase('payroll.year-read',()=>this.client.listPayrollYears(paths,true)):null;
  const listedByYear=new Map(listed?.map(item=>[item.year,item]));
  // Bound memory and parallel requests; retain only projected income, not annual detail.
  for(let start=0;start<years.length;start+=4){
   const group=await Promise.all(years.slice(start,start+4).map(async y=>{
    const name=`${y}.enc`,cached=this.verifiedYears.get(y);
    let encrypted:{text:string;id:string;etag:string}|null;
    if(listed){
     const item=listedByYear.get(y);
     if(!item)throw Error(`Payrollの${y}年度の明細ファイルが見つかりません。`);
     if(cached&&unchanged(cached.version,item))return {y,value:cached};
     encrypted=await measureFinancePhase('payroll.year-read',()=>item.read());
    }else if(cached){
     const remote=await measureFinancePhase('payroll.year-read',()=>this.client.readPayrollPublishedIfChanged(paths,name,30_000_000,cached.version));
     if(remote.kind==='unchanged')return {y,value:cached};
     encrypted=remote.file;
    }else encrypted=await measureFinancePhase('payroll.year-read',()=>this.client.readPayrollPublishedFile(paths,name,30_000_000));
    if(!encrypted)throw Error(`Payrollの${y}年度の明細ファイルが見つかりません。`);
    const env=envelope(encrypted.text,'year');
    if(env.salt!==this.salt||env.iterations!==310000)throw Error('Payrollの年度明細の鍵情報が一致しません。');
    const projected=await measureFinancePhase('payroll.year-decode',async()=>projectPayrollAnnual(await decoded<unknown>(env,this.key,annualAAD),y));
    return {y,value:{projected,version:{name,id:encrypted.id,etag:encrypted.etag}}};
   }));
   for(const {y,value} of group)next.set(y,value);
  }
  }catch(error){
   // Only a failed body read needs this extra observation. If a writer is
   // actually present, preserve the existing bounded busy-retry path.
   const busy=await this.client.readPayrollWriteLockMetadata().catch(()=>null);
   if(busy)throw new PayrollWriteBusyError();
   throw error;
  }
  // A lock-free boundary after the body reads is necessary before parallel
  // closing observations: otherwise a writer could complete between them.
  if(await this.client.readPayrollWriteLockMetadata())throw new PayrollWriteBusyError();
  await measureFinancePhase('payroll.closing-check',async()=>{
  const verifyYears=async()=>{
   const versions=[...next.values()].map(x=>x.version);
   if(listed){
    const closing=new Map((await this.client.listPayrollYears(paths)).map(item=>[item.year,item]));
    if([...next].some(([y,value])=>!unchanged(value.version,closing.get(y)??null)))throw new PayrollReadChangedError('Payrollの年度明細が取得中に更新されました。再取得してください。');
   }else for(let start=0;start<versions.length;start+=4){
    const checks=await Promise.all(versions.slice(start,start+4).map(async before=>
     unchanged(before,await this.client.readPayrollPublishedMetadata(paths,before.name))));
    if(checks.some(valid=>!valid))throw new PayrollReadChangedError('Payrollの年度明細が取得中に更新されました。再取得してください。');
   }
  };
  const [,closingIndex]=await Promise.all([verifyYears(),this.client.readPayrollPublishedMetadata([],'index.enc')]);
  if(!closingIndex||closingIndex.id!==file.id)throw Error('Payrollの索引が取得中に更新されました。再取得してください。');
  if(!unchanged(file,closingIndex))throw new PayrollReadChangedError('Payrollの索引が取得中に更新されました。再取得してください。');
  if(await this.client.readPayrollWriteLockMetadata())throw new PayrollWriteBusyError();
  });
  const income=combineAnnualProjections([...next.values()].map(x=>x.projected));
  this.verifiedYears=next;
  return income;
 }
}
