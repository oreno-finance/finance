import test from 'node:test';
import assert from 'node:assert/strict';
import { statementBucket, originalParts, emptyIndex, validateIndex, describeYear, indexWithCoverage, selectYearBuckets, unverifiedYearBuckets, homeYearSelection, accountYearSelection, analysisYearSelection, monthlyYearSelection } from '../dist/src/cloud/layout.js';
import { encryptIndex, decryptIndex, deriveCloudKey, freshSalt, parseIndexEnvelope } from '../dist/src/cloud/cloud-crypto.js';

test('billing-year path rejects malformed months and routes undated records safely',()=>{
  assert.equal(statementBucket('2026-11'),'2026');
  assert.equal(statementBucket('2026-13'),'undated');
  assert.equal(statementBucket(null),'undated');
  assert.deepEqual(originalParts('2026-11'),['2026','11']);
  assert.deepEqual(originalParts(null),['undated','00']);
});
test('encrypted index is authenticated and never contains raw year list as plaintext',async()=>{
  const salt=freshSalt(),key=await deriveCloudKey('safe-passphrase-for-test',salt);
  const index={...emptyIndex(),years:['2025','2026']};
  const text=await encryptIndex(index,key,salt);
  assert.ok(!text.includes('2025'));
  assert.deepEqual(await decryptIndex(parseIndexEnvelope(text),key),index);
  const wrong=await deriveCloudKey('wrong-passphrase',salt);
  await assert.rejects(decryptIndex(parseIndexEnvelope(text),wrong),/パスフレーズ/);
  const changed=JSON.parse(text);changed.iv=changed.iv.replace(/^./,changed.iv[0]==='A'?'B':'A');
  await assert.rejects(decryptIndex(parseIndexEnvelope(JSON.stringify(changed)),key),/破損/);
});
test('cloud index rejects unsafe folder keys and duplicate years',()=>{
  assert.throws(()=>validateIndex({format:'finance-cloud-index-v1',years:['2026','2026']}),/重複/);
  assert.throws(()=>validateIndex({format:'finance-cloud-index-v1',years:['../payroll']}),/不正/);
  assert.throws(()=>validateIndex({format:'finance-cloud-index-v1',years:['2026/11']}),/不正/);
});

test('writer v4 index authenticates its format and generation, and keeps old indexes readable',async()=>{
 const salt=freshSalt(),key=await deriveCloudKey('safe-passphrase-for-test',salt),generation=crypto.randomUUID();
 const index={...emptyIndex(),years:['2026']};
 for(const coordinated of [false,true,'v4']){
  const text=await encryptIndex(index,key,salt,generation,coordinated);const env=parseIndexEnvelope(text);
  assert.deepEqual(await decryptIndex(env,key),index);
  if(coordinated==='v4'){
   assert.equal(env.format,'finance-cloud-index-envelope-v4');
   await assert.rejects(decryptIndex({...env,format:'finance-cloud-index-envelope-v3'},key),/破損/);
   await assert.rejects(decryptIndex({...env,dataSetId:crypto.randomUUID()},key),/破損/);
  }
 }
});

// The coverage extension is encrypted with the existing index format. Old
// readers may drop it; the new selection reader must then rebuild its hints.
test('year coverage spans actual usage/debit dates and is authenticated inside the existing index',async()=>{
 const ref={year:'2024',id:'fixture-2024',etag:'"1"'};
 const document={format:'finance-cloud-document-v1',deleted:[],conflicts:[],records:[{id:'fixture-record',statement:{provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'fixture',billingMonth:'2024-12',paymentDate:'2026-01-05',statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'row',usedOn:'2023-11-02',merchant:'fixture',amount:100}]}}]};
 const coverage=describeYear(ref,document);
 assert.deepEqual(coverage.billing,{first:'2024-12',last:'2024-12'});
 assert.deepEqual(coverage.payment,{first:'2026-01',last:'2026-01'});
 assert.deepEqual(coverage.usage,{first:'2023-11',last:'2023-11'});
 assert.equal(coverage.uncertain,false);
 const index=indexWithCoverage({format:'finance-cloud-index-v1',years:['2024']},[ref],new Map([['2024',{ref,document}]]));
 const salt=freshSalt(),key=await deriveCloudKey('coverage-fixture-passphrase',salt);
 const text=await encryptIndex(index,key,salt,null,'v4');
 assert.doesNotMatch(text,/fixture-record|2026-01|2023-11/);
 assert.deepEqual(await decryptIndex(parseIndexEnvelope(text),key),index);
 for(const month of ['2023-11','2024-12','2026-01'])assert.deepEqual(selectYearBuckets(index,[ref],{periods:[{first:month,last:month}]}),['2024']);
 assert.deepEqual(selectYearBuckets(index,[ref],{periods:[{first:'2025-06',last:'2025-06'}]}),[]);
 const revised={...ref,etag:'"2"'};
 assert.deepEqual(unverifiedYearBuckets(index,[revised]),['2024']);
 assert.deepEqual(selectYearBuckets(index,[revised],{years:['2026']}),['2024']);
 const malformed=validateIndex({...index,coverage:[{...coverage,payment:{first:'2026-13',last:'2026-01'}}]});
 assert.deepEqual(malformed,{format:'finance-cloud-index-v1',years:['2024']});
 assert.deepEqual(unverifiedYearBuckets(malformed,[ref]),['2024']);
});

test('Home scope includes recurring evidence and old balance baselines',()=>{
 assert.equal(homeYearSelection({snapshots:[]},'2026-12-01').periods[0].first,'2025-01');
 assert.equal(homeYearSelection({snapshots:[]},'2026-12-01',true).periods[0].first,'2023-10');
 assert.equal(homeYearSelection({snapshots:[{accountId:'rakuten-bank',observedAt:'2019-05-15T12:00:00Z'},{accountId:'rakuten-bank',observedAt:'2027-01-15T12:00:00Z'}]},'2026-12-01').periods[0].first,'2019-04');
});

test('Account scope retains earlier reconciliation intervals without requesting every old year',()=>{
 const snapshots=[{accountId:'rakuten-bank',observedAt:'2023-11-15T12:00:00Z'},{accountId:'rakuten-bank',observedAt:'2020-12-15T12:00:00Z'},{accountId:'rakuten-bank',observedAt:'2018-01-01T12:00:00Z'}];
 const selected=accountYearSelection({snapshots},'2026-12-01');
 assert.ok(selected.periods.some(p=>p.first==='2020-11'&&p.last==='2023-12'));
 assert.ok(!selected.periods.some(p=>p.first<'2020-11'));
});

// Analysis uses the actual reporting window, including prior-year comparison and adjacent NISA evidence.
test('report scopes cover comparisons and bounded historical bank baselines',()=>{
 assert.deepEqual(analysisYearSelection('month','2026-02',3,2026,'2026-02').periods,[{first:'2025-11',last:'2026-03'}]);
 assert.deepEqual(analysisYearSelection('year','2026-02',6,2026,'2026-02').periods,[{first:'2024-12',last:'2026-03'}]);
 const assets={snapshots:[{accountId:'rakuten-bank',observedAt:'2022-08-15T12:00:00Z'}],recurring:[],fixedCosts:[]};
 assert.deepEqual(monthlyYearSelection('2023-02','2026-12-01',assets,false).periods,[{first:'2022-07',last:'2023-04'}]);
 assert.deepEqual(monthlyYearSelection('2026-12','2026-12-01',assets,false).periods,[{first:'2026-10',last:'2027-01'}]);
 assets.snapshots=[{accountId:'rakuten-bank',observedAt:'2026-10-15T12:00:00Z'}];
 const forecast=monthlyYearSelection('2026-12','2026-12-01',assets,true);
 assert.deepEqual(forecast.years,['2025','2026']);assert.equal(forecast.latestCardEvidence,true);
 assert.deepEqual(forecast.periods,[{first:'2023-10',last:'2199-12'},{first:'2026-09',last:'2027-02'}]);
});
