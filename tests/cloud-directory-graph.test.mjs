import test from 'node:test';
import assert from 'node:assert/strict';
import { OneDriveTestClient } from '../dist/src/cloud/onedrive-api.js';
import {financePerformanceReport} from '../dist/src/cloud/performance-diagnostics.js';
import { GraphError } from '../dist/src/cloud/onedrive-api.js';

const root='https://graph.microsoft.com/v1.0';
const uuid='12345678-1234-1234-1234-123456789abc';
const response=(obj,status=200)=>Response.json(obj,{status});

/** A small fake Microsoft Graph tree to assert real request paths, metadata, ETags and token scope. */
function drive() {
  const entries=new Map([['approot',{id:'approot',name:'Apps',folder:true,children:new Map()}]]);
  const uploads=new Map();const calls=[];
  let count=0;
  function child(parent,name){return entries.get(parent)?.children?.get(name)??null;}
  function create(parent,name,folder,text=''){
    const id=`node-${++count}`;
    const node={id,name,folder,children:folder?new Map():undefined,text,revision:1};
    entries.set(id,node);entries.get(parent).children.set(name,id);return node;
  }
  const http=async (url,init={})=>{
    calls.push({url,init});
    if(url.startsWith('https://upload.test/')) {
      assert.equal(init.headers?.Authorization,undefined,'bearer must NOT be sent to upload URL');
      assert.equal(init.credentials,'omit');
      const id=url.split('/').at(-1);const upload=uploads.get(id);
      if(!upload)return response({},404);
      if(upload.etag&&upload.existing.revision!==Number(upload.etag.replaceAll('"','')))return response({},412);
      const content=new TextDecoder().decode(init.body);
      if(upload.existing){upload.existing.text=content;upload.existing.revision++;return response({id:upload.existing.id,eTag:`"${upload.existing.revision}"`});}
      const item=create(upload.parent,upload.name,false,content);return response({id:item.id,eTag:'"1"'});
    }
    if(url.startsWith('https://download.test/')) {
      assert.equal(init.headers?.Authorization,undefined);
      const id=url.split('/').at(-1);return new Response(entries.get(id)?.text??'',{status:entries.has(id)?200:404});
    }
    assert.ok(url.startsWith(root));
    assert.equal(init.headers?.Authorization,'Bearer token');
    const path=url.slice(root.length);
    if(path==='/me/drive/special/approot')return response({id:'approot'});
    const match=path.match(/^\/me\/drive\/items\/([^/?]+)(?::\/([^?:]+))?(?::)?(\/createUploadSession|\/children)?(?:\?.*)?$/);
    if(!match)throw Error('unexpected graph path '+path);
    const [,id,name,suffix]=match;
    const parent=entries.get(decodeURIComponent(id));
    if(!parent)return response({error:{code:'itemNotFound'}},404);
    if(suffix==='/children'&&init.method==='POST'){
      const body=JSON.parse(init.body);
      if(child(parent.id,body.name))return response({error:{code:'nameAlreadyExists'}},409);
      return response(create(parent.id,body.name,true),201);
    }
    if(suffix==='/children')return response({value:[...parent.children.values()].map(childId=>({id:childId,name:entries.get(childId).name,folder:entries.get(childId).folder?{}:undefined,eTag:`\"${entries.get(childId).revision}\"`}))});
    if(suffix==='/createUploadSession'){
      const target=name? (child(parent.id,decodeURIComponent(name))?entries.get(child(parent.id,decodeURIComponent(name))):null):parent;
      if(name&&target)return response({error:{code:'nameAlreadyExists'}},409);
      if(!name&&init.headers?.['If-Match']!==`"${target.revision}"`)return response({error:{code:'preconditionFailed'}},412);
      const key=`upload-${++count}`;
      uploads.set(key,{parent:parent.id,name:name?decodeURIComponent(name):null,existing:name?null:target,etag:init.headers?.['If-Match']});
      return response({uploadUrl:`https://upload.test/${key}`});
    }
    if(name){const target=child(parent.id,decodeURIComponent(name));return target?response({id:target,eTag:`"${entries.get(target).revision}"`}):response({error:{code:'itemNotFound'}},404);}
    if(init.headers?.['If-None-Match']===`"${parent.revision}"`)return new Response(null,{status:304});
    return response({id:parent.id,size:parent.text?.length??0,eTag:`"${parent.revision}"`,'@microsoft.graph.downloadUrl':`https://download.test/${parent.id}`});
  };
  return {client:new OneDriveTestClient('token',http),calls,entries,http};
}

test('Finance index lives at Apps/Finance/finance/index.enc, not app root',async()=>{
  const {client,calls}=drive();
  assert.equal(await client.readFinanceIndex(),null);
  await client.writeFinanceIndex('cipher-index',null);
  const file=await client.readFinanceIndex();
  assert.equal(file.text,'cipher-index');
  assert.ok(calls.some(c=>c.url===root+'/me/drive/items/approot:/finance'));
  assert.ok(calls.some(c=>c.url.includes(':/index.enc:/createUploadSession')));
  assert.equal(calls.some(c=>c.url.includes('finance-v1-vault.enc')),false);
});

test('Finance year shards are independent resources with If-Match on update',async()=>{
  const {client,calls}=drive();
  await client.writeYearVault('2025','encrypted-year-2025',null);
  await client.writeYearVault('2026','encrypted-year-2026',null);
  const year=await client.readYearVault('2026');
  assert.equal(year.text,'encrypted-year-2026');
  await client.writeYearVault('2026','edited-year-2026',{id:year.id,etag:year.etag});
  assert.equal((await client.readYearVault('2025')).text,'encrypted-year-2025');
  assert.equal((await client.readYearVault('2026')).text,'edited-year-2026');
  assert.deepEqual(await client.listYearBuckets(),['2025','2026']);
  assert.ok(calls.some(c=>c.url===root+`/me/drive/items/${year.id}/createUploadSession`&&c.init.headers['If-Match']===year.etag));
});

test('PDF original goes to originals/YYYY/MM/UUID.enc and its payload remains private',async()=>{
  const {client,calls}=drive();
  const receipt=await client.uploadDatedOriginal(uuid,'encrypted pdf bytes','2026-11');
  assert.ok(receipt.id);assert.equal(receipt.etag,'"1"');
  assert.equal(await client.downloadDatedOriginal(uuid,'2026-11'),'encrypted pdf bytes');
  assert.ok(calls.some(c=>c.url.includes(':/2026')));
  assert.ok(calls.some(c=>c.url.includes(':/11')));
  assert.ok(calls.some(c=>c.url.includes(`:/${uuid}.enc:/createUploadSession`)));
  await assert.rejects(client.uploadDatedOriginal(uuid,'second blob','2026-11'),error=>error instanceof GraphError&&error.status===409);
});

test('the future Payroll namespace is separate and never stores card records',async()=>{
  const {client,calls}=drive();
  await client.ensurePayrollNamespace();
  assert.ok(calls.some(c=>c.url.includes(':/payroll')));
  assert.equal(await client.readFinanceIndex(),null);
});

test('directory cache removes repeated app-root and ancestor lookups',async()=>{
  const {client,calls}=drive();
  await client.writeYearVault('2026','cipher-1',null);
  calls.length=0;
  assert.equal((await client.readYearVault('2026')).text,'cipher-1');
  assert.equal((await client.readYearVault('2026')).text,'cipher-1');
  assert.equal(calls.filter(c=>c.url.endsWith('/me/drive/special/approot')).length,0);
  assert.equal(calls.filter(c=>c.url.endsWith(':/finance')||c.url.endsWith(':/statements')).length,0);
  assert.equal(calls.filter(c=>c.url.includes(':/2026.enc')).length,2);
  const existing=await client.readYearVault('2026');calls.length=0;
  await client.writeYearVault('2026','cipher-2',{id:existing.id,etag:existing.etag});
  assert.equal(calls.filter(c=>c.url.startsWith(root)&&(!c.init.method||c.init.method==='GET')).length,0,'warm existing-file write needs no ancestor GET');
});

test('concurrent PDF saves share ancestor creation and preserve immutable originals',async()=>{
  const {client,calls}=drive();
  const other='87654321-4321-4321-4321-cba987654321';
  await Promise.all([
    client.uploadDatedOriginal(uuid,'cipher-a','2026-11'),
    client.uploadDatedOriginal(other,'cipher-b','2026-11'),
  ]);
  assert.equal(await client.downloadDatedOriginal(uuid,'2026-11'),'cipher-a');
  assert.equal(await client.downloadDatedOriginal(other,'2026-11'),'cipher-b');
  assert.equal(calls.filter(c=>c.init.method==='POST'&&c.url.endsWith('/children')&&c.init.body?.includes('"name":"11"')).length,1);
  assert.equal(calls.filter(c=>c.url.endsWith('/me/drive/special/approot')).length,1);
});

test('listed-year read avoids named-path lookup and uses newest metadata ETag',async()=>{
  const {client,calls}=drive();
  await client.writeYearVault('2026','encrypted-one',null);
  const [file]=await client.listYearFiles();
  calls.length=0;
  const result=await client.readListedYearVault(file);
  assert.equal(result.text,'encrypted-one');
  assert.equal(result.etag,'"1"');
  assert.equal(calls.filter(c=>c.url.startsWith(root)).length,1,'single item metadata request');
  assert.equal(calls.filter(c=>c.url.startsWith('https://download.test/')).length,1);
});

test('Graph completion returns the committed ETag, including on update',async()=>{
  const {client}=drive();
  const initial=await client.writeYearVault('2026','cipher-1',null);
  assert.deepEqual(initial&&{id:initial.id,etag:initial.etag},{id:initial?.id,etag:'"1"'});
  const updated=await client.writeYearVault('2026','cipher-2',initial);
  assert.equal(updated?.etag,'"2"');
  await assert.rejects(client.writeYearVault('2026','outdated',initial),error=>error instanceof GraphError&&error.status===412);
  assert.equal((await client.readYearVault('2026')).text,'cipher-2');
});

test('conditional year check issues If-None-Match and skips ciphertext for HTTP 304',async()=>{
  const {client,calls}=drive();
  const original=await client.writeYearVault('2026','cipher-one',null);
  calls.length=0;
  assert.deepEqual(await client.readYearVaultForSave('2026',original),{kind:'unchanged'});
  assert.equal(calls.length,1);
  assert.equal(calls[0].init.headers['If-None-Match'],original.etag);
  assert.equal(calls.filter(c=>c.url.startsWith('https://download.test/')).length,0);
  await client.writeYearVault('2026','cipher-two',original);
  calls.length=0;
  const changed=await client.readYearVaultForSave('2026',original);
  assert.equal(changed.kind,'remote');
  assert.equal(changed.file?.text,'cipher-two');
  assert.equal(changed.file?.etag,'"2"');
  assert.equal(calls.filter(c=>c.url.startsWith('https://download.test/')).length,1);
  assert.equal(calls.filter(c=>c.url.startsWith(root)).length,1);
});

test('merchant rules use isolated finance/rules/merchants.enc and conditional ETag updates',async()=>{
  const {client,calls}=drive();
  assert.equal(await client.readMerchantRules(),null);
  const initial=await client.writeMerchantRules('encrypted-merchant-rules-v1',null);
  assert.ok(initial?.id&&initial?.etag);
  const actual=await client.readMerchantRules();
  assert.equal(actual.text,'encrypted-merchant-rules-v1');
  assert.ok(calls.some(call=>call.url.includes(':/rules')));
  assert.ok(calls.some(call=>call.url.includes(':/merchants.enc:/createUploadSession')));
  assert.equal(calls.some(call=>call.url.includes(':/statements/')),false);
  const updated=await client.writeMerchantRules('encrypted-merchant-rules-v2',initial);
  assert.notEqual(updated.etag,initial.etag);
  await assert.rejects(client.writeMerchantRules('bad-stale-version',initial),error=>error instanceof GraphError&&error.status===412);
  assert.equal((await client.readMerchantRules()).text,'encrypted-merchant-rules-v2');
});


test('asset settings live in a separate encrypted Finance settings directory with ETag writes',async()=>{
  const {client,calls}=drive();
  assert.equal(await client.readAssetSettings(),null);
  await client.writeAssetSettings('encrypted-account-data',null);
  const file=await client.readAssetSettings();
  assert.equal(file.text,'encrypted-account-data');
  assert.ok(calls.some(c=>c.url.includes(':/settings')));
  assert.ok(calls.some(c=>c.url.includes(':/assets.enc:/createUploadSession')));
  await client.writeAssetSettings('encrypted-account-data-v2',{id:file.id,etag:file.etag});
  assert.equal((await client.readAssetSettings()).text,'encrypted-account-data-v2');
  await assert.rejects(client.writeAssetSettings('stale',{id:file.id,etag:file.etag}),error=>error instanceof GraphError&&error.status===412);
  assert.equal(await client.readMerchantRules(),null);
  assert.equal(await client.readFinanceIndex(),null);
});

test('rotated generation routes all mutable files to isolated version paths while root index remains stable',async()=>{
  const {client,calls}=drive();
  await client.writeFinanceIndex('initial-index',null);
  await client.writeYearVault('2026','old-ciphertext',null);
  await client.writeMerchantRules('old-rules',null);
  await client.writeAssetSettings('old-assets',null);
  await client.uploadDatedOriginal(uuid,'old-original','2026-11');
  const next=client.forVaultDataSet(uuid);
  await next.writeYearVault('2026','new-ciphertext',null);
  await next.writeMerchantRules('new-rules',null);
  await next.writeAssetSettings('new-assets',null);
  await next.uploadDatedOriginal(uuid,'new-original','2026-11');
  assert.equal((await next.readFinanceIndex()).text,'initial-index','the index is always at the root');
  assert.equal((await next.readYearVault('2026')).text,'new-ciphertext');
  assert.equal((await next.readMerchantRules()).text,'new-rules');
  assert.equal((await next.readAssetSettings()).text,'new-assets');
  assert.equal(await next.downloadDatedOriginal(uuid,'2026-11'),'new-original');
  assert.equal((await client.readYearVault('2026')).text,'old-ciphertext','old generation not rewritten');
  assert.equal(await client.downloadDatedOriginal(uuid,'2026-11'),'old-original');
  assert.deepEqual(await next.listYearBuckets(),['2026']);
  assert.ok(calls.some(c=>c.url.includes(`:/${uuid}`)), 'generation has its own folder');
  client.setVaultDataSet(uuid);
  assert.equal((await client.readYearVault('2026')).text,'new-ciphertext');
  assert.throws(()=>client.setVaultDataSet('../finance'),/世代ID/);
});


test('reserved versions folder is resolved by children listing without calling Graph version-history route',async()=>{
  const {client,http}=drive();
  const versioned=client.forVaultDataSet(uuid);
  await versioned.writeYearVault('2026','cipher-2026',null);
  const paths=[];
  const recovered=new OneDriveTestClient('token',async(url,init={})=>{
    paths.push({url,method:init.method??'GET'});
    if(url.endsWith(':/versions'))return new Response('{"value":[1 2]}',{status:200,headers:{'Content-Type':'application/json'}});
    return http(url,init);
  });
  recovered.setVaultDataSet(uuid);
  assert.deepEqual((await recovered.listYearFiles()).map(item=>item.year),['2026']);
  assert.equal(paths.filter(x=>x.url.endsWith(':/versions')).length,0, 'reserved route must never be requested');
  assert.ok(paths.some(x=>x.url.includes('/children?$select=id,name,folder&$top=200')));
  assert.ok(paths.every(x=>x.method==='GET'),'fallback must not write to OneDrive');
});

test('corrupted metadata and collection JSON fail safely without creating folders',async()=>{
  const {client,http}=drive();
  const versioned=client.forVaultDataSet(uuid);
  await versioned.writeYearVault('2026','cipher-2026',null);
  const paths=[];
  const unreadable=new OneDriveTestClient('token',async(url,init={})=>{
    paths.push({url,method:init.method??'GET'});
    if(url.endsWith(':/versions'))return new Response('{"id":"bad",]',{status:200,headers:{'Content-Type':'application/json'}});
    if(url.includes('/children?$select=id,name,folder&$top=200'))return new Response('[broken', {status:200,headers:{'Content-Type':'application/json'}});
    return http(url,init);
  });
  unreadable.setVaultDataSet(uuid);
  await assert.rejects(unreadable.listYearFiles(),/両方の方法で解析できません/);
  assert.ok(!paths.some(x=>x.url.endsWith(':/versions')));
  assert.ok(paths.every(x=>x.method==='GET'),'diagnosis must not mutate on failed fallback');
});

test('Payroll new generation statements uses listed versions folder and never calls the reserved route',async()=>{
  const generation='11111111-2222-4333-8444-555555555555';
  const calls=[];
  const api=new OneDriveTestClient('token',async(url,init={})=>{
    calls.push({url,method:init.method??'GET',cache:init.cache});
    if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'app'});
    if(url.endsWith('/app:/payroll'))return Response.json({id:'payroll-id',folder:{}});
    if(url.endsWith('/payroll-id/children?$select=id,name,folder&$top=200'))
      return Response.json({value:[{id:'versions-id',name:'versions',folder:{}}]});
    if(url.endsWith(':/versions'))return Response.json({error:{code:'BadRequest'}},{status:400});
    if(url.endsWith(`/versions-id:/${generation}`))return Response.json({id:'gen-id',folder:{}});
    if(url.endsWith('/gen-id:/statements'))return Response.json({id:'statements-id',folder:{}});
    if(url.endsWith('/statements-id:/2026.enc'))
      return Response.json({id:'statements-file',eTag:'etag-statements','@microsoft.graph.downloadUrl':'https://example.test/payroll-statements'});
    if(url.endsWith('https://example.test/payroll-statements'))return new Response('test-encrypted-file',{status:200});
    throw Error('Unexpected graph request '+url);
  });
  const file=await api.readPayrollPublishedFile(['versions',generation,'statements'],'2026.enc',1024);
  assert.equal(file?.text,'test-encrypted-file');
  const before=calls.length;
  assert.deepEqual(await api.readPayrollPublishedMetadata(['versions',generation,'statements'],'2026.enc'),{id:'statements-file',etag:'etag-statements'});
  assert.equal(calls.length,before+1,'metadata check must not download ciphertext');
  assert.equal(calls.at(-1).cache,'no-store');
  const beforeChanged=calls.length;
  const changed=await api.readPayrollPublishedIfChanged(['versions',generation,'statements'],'2026.enc',1024,{id:'statements-file',etag:'previous'});
  assert.equal(changed.kind,'remote');assert.equal(changed.file.text,'test-encrypted-file');
  assert.equal(calls.length,beforeChanged+1,'reuse the named-path metadata and authenticated body cache');
  const beforeSame=calls.length;
  assert.deepEqual(await api.readPayrollPublishedIfChanged(['versions',generation,'statements'],'2026.enc',1024,{id:'statements-file',etag:'etag-statements'}),{kind:'unchanged'});
  assert.equal(calls.length,beforeSame+1);
  await assert.rejects(api.readPayrollPublishedIfChanged(['originals'],'2026.enc',1024,{id:'x',etag:'y'}),/限定/);
  await assert.rejects(api.readPayrollPublishedMetadata(['originals'],'2026.enc'),/限定/);
  await assert.rejects(api.readPayrollPublishedMetadata(['versions','-'.repeat(36),'statements'],'2026.enc'),/限定/);
  await assert.rejects(api.readPayrollPublishedMetadata(['year-end-assist'],'2026.enc'),/限定/);
  await assert.rejects(api.readPayrollPublishedMetadata(['income'],'index.enc'),/不正/);
  assert.ok(!calls.some(c=>c.url.endsWith(':/versions')));
  assert.ok(calls.some(c=>c.url.includes('/payroll-id/children?$select=id,name,folder&$top=200')));
  assert.ok(calls.every(c=>c.method==='GET'));
});

test('fresh index reads supersede older jobs without publishing stale ciphertext or joining an old request',{timeout:5000},async()=>{
  const f=drive();await f.client.writeFinanceIndex('old-index',null);
  const entry=[...f.entries.values()].find(x=>x.name==='index.enc');
  let release,started;const entered=new Promise(r=>started=r);
  let delayed=true;
  const client=new OneDriveTestClient('token',async(url,init={})=>{
    if(delayed&&url.startsWith('https://download.test/')){
      delayed=false;const old=entry.text;started();await new Promise(r=>release=r);return new Response(old);
    }
    return f.http(url,init);
  });
  const older=client.readFinanceIndex();await entered;
  entry.text='new-index';entry.revision++;
  const newer=await client.readFinanceIndex(true);
  assert.equal(newer.text,'new-index');assert.equal(newer.etag,'"2"');
  assert.ok(f.calls.some(c=>c.url.endsWith(':/index.enc')&&c.init.cache==='no-store'));
  // A normal read after a completed fresh read must not join the older job.
  assert.equal((await client.readFinanceIndex()).text,'new-index');
  release();assert.equal((await older).text,'old-index');
  assert.deepEqual([...client.encryptedReadCache.values()].map(x=>[x.text,x.etag]),[['new-index','"2"']]);
  assert.equal(client.encryptedReadJobs.size,0);
  const count=f.calls.filter(c=>c.url.startsWith('https://download.test/')).length;
  assert.equal((await client.readFinanceIndex(true)).text,'new-index');
  assert.equal(f.calls.filter(c=>c.url.startsWith('https://download.test/')).length,count,'fresh ETag match may reuse verified ciphertext');
});

test('cold year listing can supply immediate download metadata; ordinary closing listing exposes no URL',async()=>{
  const {client,calls,entries,http}=drive();
  await client.writeYearVault('2026','encrypted-year',null);
  client.http=async(url,init)=>{
    const r=await http(url,init);
    if(!url.includes('@microsoft.graph.downloadUrl')||!url.includes('/children?'))return r;
    const data=await r.json();
    for(const item of data.value){item.size=entries.get(item.id).text.length;item['@microsoft.graph.downloadUrl']=`https://download.test/${item.id}`;}
    return Response.json(data);
  };
  const [file]=await client.listYearFiles(true,true);
  assert.ok(file.download);calls.length=0;
  assert.equal((await client.readListedYearVault(file)).text,'encrypted-year');
  assert.equal(calls.filter(c=>c.url.startsWith(root)).length,0);
  assert.equal(calls.filter(c=>c.url.startsWith('https://download.test/')).length,1);
  const [closing]=await client.listYearFiles(true);
  assert.deepEqual(closing,{year:file.year,id:file.id,etag:file.etag});
});

test('cold listing falls back when the optional Graph annotation is rejected or omitted',async()=>{
  const {client,calls,http}=drive();await client.writeYearVault('2026','encrypted-year',null);
  let rejected=0;
  client.http=async(url,init)=>{
    if(url.includes('/children?')&&url.includes('@microsoft.graph.downloadUrl')){rejected++;return response({error:{code:'invalidRequest'}},400);}
    return http(url,init);
  };
  const [file]=await client.listYearFiles(true,true);assert.equal(rejected,1);assert.equal(file.download,undefined);
  calls.length=0;assert.equal((await client.readListedYearVault(file)).text,'encrypted-year');
  assert.equal(calls.filter(c=>c.url.startsWith(root)).length,1);
  client.http=http;const [omitted]=await client.listYearFiles(true,true);assert.equal(omitted.download,undefined);
});

/** Relative addressing fixture resolves from approot, not a cached directory ID. */
function relativeDrive(){
  const f=drive();let rejectStatus=0;
  const http=async(url,init={})=>{
    const path=url.startsWith(root)?url.slice(root.length):'';
    const match=path.match(/^\/me\/drive\/items\/approot:\/((?:[a-z0-9.-]+\/)+[a-z0-9.-]+)(:\/children)?(?:\?.*)?$/i);
    if(!match)return f.http(url,init);
    f.calls.push({url,init});
    assert.equal(init.method??'GET','GET');assert.equal(init.headers?.Authorization,'Bearer token');
    if(rejectStatus)return response({error:{code:'fixtureRejected'}},rejectStatus);
    let node=f.entries.get('approot');
    for(const segment of match[1].split('/'))node=f.entries.get(node?.children?.get(segment));
    if(!node)return response({error:{code:'itemNotFound'}},404);
    const metadata=item=>({id:item.id,name:item.name,parentReference:{id:[...f.entries.values()].find(p=>p.children?.get(item.name)===item.id)?.id},eTag:`"${item.revision}"`,size:item.text?.length??0,...(item.folder?{folder:{}}:{'@microsoft.graph.downloadUrl':`https://download.test/${item.id}`})});
    return match[2]?response({value:[...node.children.values()].map(id=>metadata(f.entries.get(id)))}):response(metadata(node));
  };
  return {...f,reader:()=>new OneDriveTestClient('token',http),reject(status){rejectStatus=status;}};
}

test('cold versioned Finance and Payroll reads skip folder walks, retain fresh metadata fences and use no writes',async()=>{
  const f=relativeDrive(),writer=f.client.forVaultDataSet(uuid);
  await f.client.writeFinanceIndex('encrypted-index',null);
  await writer.writeMerchantRules('encrypted-rules',null);
  await writer.writeAssetSettings('encrypted-assets',null);
  await writer.writeYearVault('2026','encrypted-year',null);
  // Construct fabricated published income through the fixture, not Finance's public API.
  await writer.writeNamedFile(['payroll','versions',uuid,'statements'],'2026.enc','encrypted-income',null,1024);
  const reader=f.reader();await reader.readFinanceIndex();reader.setVaultDataSet(uuid);f.calls.length=0;
  const [rules,assets,years,income]=await Promise.all([reader.readMerchantRules(true),reader.readAssetSettings(true),reader.listYearFiles(true,true),reader.readPayrollPublishedFile(['versions',uuid,'statements'],'2026.enc',1024)]);
  assert.equal(rules.text,'encrypted-rules');assert.equal(assets.text,'encrypted-assets');assert.equal(income.text,'encrypted-income');
  assert.equal((await reader.readListedYearVault(years[0])).text,'encrypted-year');
  const graph=f.calls.filter(c=>c.url.startsWith(root));assert.equal(graph.length,4,graph.map(c=>c.url).join('\n'));
  assert.ok(graph.every(c=>c.url.includes('/approot:/')&&c.init.cache==='no-store'&&(c.init.method??'GET')==='GET'));
  assert.ok(graph.some(c=>c.url.includes('/statements:/children?')));
  // Closing checks are fresh requests; a remote change is visible without downloading a body.
  const changed=await writer.writeAssetSettings('new-assets',assets);f.calls.length=0;
  const [r,a,y,p]=await Promise.all([reader.readFinanceMetadata('rules'),reader.readFinanceMetadata('assets'),reader.listYearFiles(true),reader.readPayrollPublishedMetadata(['versions',uuid,'statements'],'2026.enc')]);
  assert.deepEqual(r,{id:rules.id,etag:rules.etag});assert.deepEqual(a,{id:assets.id,etag:changed.etag});assert.notEqual(a.etag,assets.etag);
  assert.deepEqual(y,[{year:'2026',id:years[0].id,etag:years[0].etag}]);assert.deepEqual(p,{id:income.id,etag:income.etag});
  assert.equal(f.calls.length,4);assert.ok(f.calls.every(c=>c.url.startsWith(root)&&c.init.cache==='no-store'));
  assert.equal((await reader.readAssetSettings(true)).text,'new-assets');
});

test('Finance cold index uses a canonical path and reuses its parent; Payroll warm index uses one canonical metadata request',async()=>{
  const f=relativeDrive();await f.client.writeFinanceIndex('finance-index',null);await f.client.writeNamedFile(['payroll'],'index.enc','encrypted-index',null,1024);
  const cold=f.reader();f.calls.length=0;const finance=await cold.readFinanceIndex();
  assert.equal(finance.text,'finance-index');
  assert.deepEqual(f.calls.filter(c=>c.url.startsWith(root)).map(c=>c.url),[root+'/me/drive/special/approot',root+'/me/drive/items/approot:/finance/index.enc']);
  f.calls.length=0;assert.deepEqual(await cold.readFinanceMetadata('index'),{id:finance.id,etag:finance.etag});
  assert.equal(f.calls.length,1);assert.ok(f.calls[0].url.endsWith(':/index.enc'));
  f.reject(400);const fallback=f.reader();assert.equal((await fallback.readFinanceIndex()).text,'finance-index');f.reject(0);
  const reader=f.reader();await reader.appFolderId();f.calls.length=0;
  const file=await reader.readPayrollPublishedFile([],'index.enc',1024);
  assert.equal(file.text,'encrypted-index');
  assert.deepEqual(await reader.readPayrollPublishedMetadata([],'index.enc'),{id:file.id,etag:file.etag});
  const graph=f.calls.filter(c=>c.url.startsWith(root));
  assert.deepEqual(graph.map(c=>c.url),Array(2).fill(root+'/me/drive/items/approot:/payroll/index.enc'));
  assert.ok(graph.every(c=>c.init.cache==='no-store'));
  f.reject(400);
  assert.deepEqual(await reader.readPayrollPublishedMetadata([],'index.enc'),{id:file.id,etag:file.etag});
  f.reject(403);
  // A fresh client must not retry an authorization failure via an alternate route.
  const denied=f.reader();await denied.appFolderId();f.calls.length=0;
  await assert.rejects(denied.readPayrollPublishedMetadata([],'index.enc'),e=>e instanceof GraphError&&e.status===403);
  assert.equal(f.calls.length,1);
});

test('relative read handles legacy layout, rejected paths, absent files and authorization errors safely',async()=>{
  const f=relativeDrive();await f.client.writeFinanceIndex('index',null);await f.client.writeAssetSettings('assets',null);await f.client.writeYearVault('2026','year',null);
  const read=async()=>{const r=f.reader();await r.readFinanceIndex();return r;};
  const reader=await read();f.calls.length=0;
  assert.equal((await reader.readAssetSettings(true)).text,'assets');assert.deepEqual((await reader.listYearFiles(true)).map(x=>x.year),['2026']);
  assert.equal(f.calls.filter(c=>c.url.startsWith(root)).length,2);
  assert.equal(await reader.readMerchantRules(true),null);
  for(const status of [400,404]){
    const fallback=await read();f.reject(status);f.calls.length=0;
    assert.equal((await fallback.readAssetSettings(true)).text,'assets');assert.deepEqual((await fallback.listYearFiles(true)).map(x=>x.year),['2026']);
    assert.ok(f.calls.some(c=>c.url.includes('/approot:/finance/settings/assets.enc')));
    assert.ok(f.calls.every(c=>(c.init.method??'GET')==='GET'));f.reject(0);
  }
  const denied=await read();f.reject(403);f.calls.length=0;
  await assert.rejects(denied.readAssetSettings(true),e=>e instanceof GraphError&&e.status===403);
  assert.equal(f.calls.length,1,'authorization errors must not trigger fallback');
});


test('existing rules save after a cold relative read skips redundant directory discovery and keeps If-Match',async()=>{
 const f=relativeDrive(),writer=f.client.forVaultDataSet(uuid);
 await f.client.writeFinanceIndex('encrypted-index',null);
 await writer.writeMerchantRules('encrypted-rules',null);
 const reader=f.reader();await reader.readFinanceIndex();reader.setVaultDataSet(uuid);
 const ref=await reader.readMerchantRules(true);
 f.calls.length=0;
 const receipt=await reader.writeMerchantRules('changed-rules',ref);
 assert.equal(receipt.id,ref.id);assert.notEqual(receipt.etag,ref.etag);
 assert.equal(f.calls.length,2,'only conditional upload-session POST and ciphertext PUT');
 assert.equal(f.calls[0].init.headers['If-Match'],ref.etag);
 assert.equal(f.calls[0].url,root+`/me/drive/items/${ref.id}/createUploadSession`);
 await assert.rejects(reader.writeMerchantRules('stale-rules',ref),error=>error instanceof GraphError&&error.status===412);
 assert.equal((await reader.readMerchantRules(true)).text,'changed-rules');
});

test('confirmed encrypted write seeds the bounded cache, but every later read checks current ETag',async()=>{
 const f=relativeDrive();await f.client.writeFinanceIndex('initial-index',null);
 const first=await f.client.writeMerchantRules('initial-rules',null);
 f.calls.length=0;assert.equal((await f.client.readMerchantRules(true)).text,'initial-rules');
 assert.equal(f.calls.filter(c=>c.url.startsWith('https://download.test/')).length,0);
 const next=await f.client.writeMerchantRules('changed-rules',first);
 f.calls.length=0;assert.equal((await f.client.readMerchantRules(true)).text,'changed-rules');
 assert.equal(f.calls.filter(c=>c.url.startsWith('https://download.test/')).length,0);
 assert.ok(f.calls.some(c=>c.url.startsWith(root)&&c.init.cache==='no-store'));
 const other=f.reader();await other.readFinanceIndex();await other.writeMerchantRules('remote-rules',next);
 assert.equal((await f.client.readMerchantRules(true)).text,'remote-rules');
 assert.ok(f.calls.some(c=>c.url.startsWith('https://download.test/')));
});


test('Phase 8: annual reads and writer lock metadata are read-only and path-limited',async()=>{
 const calls=[];let busy=true;const gen='11111111-2222-4333-8444-555555555555';
 const api=new OneDriveTestClient('token',async(url,init={})=>{
  calls.push([url,init.method??'GET']);
  if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'app'});
  if(url.endsWith('/app:/payroll-write-lock-v1.bin'))return busy?Response.json({id:'lock',name:'payroll-write-lock-v1.bin',eTag:'lock-etag'}):Response.json({error:{code:'itemNotFound'}},{status:404});
  if(url.endsWith(`/app:/payroll/versions/${gen}/statements/2026.enc`))return Response.json({id:'annual',name:'2026.enc',eTag:'annual-etag','@microsoft.graph.downloadUrl':'https://example.test/annual'});
  if(url==='https://example.test/annual')return new Response('ciphertext');
  throw Error('Unexpected request');
 });
 await api.appFolderId();assert.deepEqual(await api.readPayrollWriteLockMetadata(),{id:'lock',etag:'lock-etag'});busy=false;assert.equal(await api.readPayrollWriteLockMetadata(),null);
 assert.equal((await api.readPayrollPublishedFile(['versions',gen,'statements'],'2026.enc',1000)).text,'ciphertext');
 assert.equal((await api.readPayrollPublishedMetadata(['versions',gen,'statements'],'2026.enc')).id,'annual');
 const before=calls.length;for(const parts of [['originals'],['versions',gen,'originals'],['year-end-assist'],['statements','extra'],['income'],['versions',gen,'income']])await assert.rejects(api.readPayrollPublishedMetadata(parts,'2026.enc'),/限定/);
 assert.equal(calls.length,before);assert.ok(calls.every(([,method])=>method==='GET'));
});

test('restored encrypted year bodies require matching live ID and ETag; changes and new generations download normally',async()=>{
  const {client,calls,http}=drive();
  await client.writeYearVault('2026','encrypted-year-one',null);
  const [file]=await client.listYearFiles(true);
  const reader=new OneDriveTestClient('token',http);
  reader.restoreVerifiedEncryptedReads(null,[{slot:'2026',id:file.id,etag:file.etag,text:'encrypted-year-one'}]);
  calls.length=0;
  const before=financePerformanceReport().cacheStates['raw-reuse-hit']??0;
  assert.equal((await reader.readListedYearVault(file)).text,'encrypted-year-one');
  assert.equal(calls.length,0);
  assert.equal(financePerformanceReport().cacheStates['raw-reuse-hit'],before+1);
  assert.deepEqual(reader.captureVerifiedEncryptedReads([{slot:'2026',...file}]),[{slot:'2026',id:file.id,etag:file.etag,text:'encrypted-year-one'}]);
  assert.deepEqual(reader.captureVerifiedEncryptedReads([{slot:'assets',...file}]),[]);
  await client.writeYearVault('2026','encrypted-year-two',{id:file.id,etag:file.etag});
  const [changed]=await client.listYearFiles(true);calls.length=0;
  assert.notEqual(changed.etag,file.etag);
  assert.equal((await reader.readListedYearVault(changed)).text,'encrypted-year-two');
  assert.equal(calls.filter(c=>c.url.startsWith('https://download.test/')).length,1);
  assert.equal(financePerformanceReport().cacheStates['raw-reuse-hit'],before+1);
  reader.clearVerifiedEncryptedReads();calls.length=0;
  assert.equal((await reader.readListedYearVault(changed)).text,'encrypted-year-two');
  assert.equal(calls.filter(c=>c.url.startsWith('https://download.test/')).length,1);
  await client.writeFinanceIndex('index-one',null);
  const index=await client.readFinanceIndex();
  reader.restoreVerifiedEncryptedReads(null,[{slot:'index',...index}]);calls.length=0;
  assert.equal((await reader.readFinanceIndex()).text,'index-one');
  assert.equal(calls.filter(c=>c.url.startsWith('https://download.test/')).length,0);
  await client.writeFinanceIndex('index-two',index);calls.length=0;
  assert.equal((await reader.readFinanceIndex()).text,'index-two');
  assert.equal(calls.filter(c=>c.url.startsWith('https://download.test/')).length,1);
});


test('Payroll annual listing is path-limited, complete and reuses listed download URLs',async()=>{
 const calls=[],gen='11111111-2222-4333-8444-555555555555';
 const years=[{name:'2025.enc',id:'annual-a',eTag:'a','@microsoft.graph.downloadUrl':'https://download.test/annual-a'},{name:'2026.enc',id:'annual-b',eTag:'b'}];
 let page={value:[...years,{name:'unrelated.bin',id:'other',eTag:'x'}]};
 const api=new OneDriveTestClient('token',async(url,init={})=>{
  calls.push({url,init});
  if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'app'});
  if(url.includes(`/app:/payroll/versions/${gen}/statements:/children?`)||url.includes('/app:/payroll/statements:/children?'))return Response.json(page);
  if(url.endsWith('/items/annual-b'))return Response.json({...years[1],'@microsoft.graph.downloadUrl':'https://download.test/annual-b'});
  if(url.startsWith('https://download.test/annual-')){assert.equal(init.headers?.Authorization,undefined);return new Response('ciphertext');}
  throw Error('Unexpected request '+url);
 });
 await api.appFolderId();calls.length=0;
 const paths=['versions',gen,'statements'],listed=await api.listPayrollYears(paths,true);
 assert.deepEqual(listed.map(({year,id,etag})=>({year,id,etag})),[{year:'2025',id:'annual-a',etag:'a'},{year:'2026',id:'annual-b',etag:'b'}]);
 assert.equal(calls.length,1);assert.equal((await listed[0].read()).text,'ciphertext');assert.equal(calls.length,2);
 assert.equal((await listed[1].read()).text,'ciphertext');assert.equal(calls.length,4);
 const closing=await api.listPayrollYears(paths);assert.equal(closing.length,2);assert.equal(calls.length,5);
 assert.ok(calls.filter(c=>c.url.startsWith(root)).every(c=>c.init.cache==='no-store'));
 assert.equal((await api.listPayrollYears(['statements'])).length,2);
 const before=calls.length;await assert.rejects(api.listPayrollYears(['originals']),/限定/);assert.equal(calls.length,before);
 for(const invalid of [{...page,'@odata.nextLink':'https://graph.microsoft.com/next'},{value:[...years,years[0]]},{value:[...years,{name:'2027.enc',id:'annual-a',eTag:'c'}]},{value:[{...years[0],folder:{}}]},{value:[{...years[0],eTag:''}]}]){
  page=invalid;await assert.rejects(api.listPayrollYears(paths),/一覧/);
 }
});
