import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {LiveVault} from './helpers/coordinated-vault.mjs';
import {GraphError,UploadChunkTimeoutError,OneDriveTestClient} from '../dist/src/cloud/onedrive-api.js';
import {emptyAssets} from '../dist/src/cloud/assets.js';
import {emptyDocument} from '../dist/src/cloud/merge.js';
import {emptyIndex} from '../dist/src/cloud/layout.js';
import {deriveCloudKey,encryptDocument,decryptDocument,parseEnvelope,encryptIndex,encryptAssets,decryptAssets,encryptRules,decryptRules,freshSalt} from '../dist/src/cloud/cloud-crypto.js';
import {financePerformanceReport,clearFinancePerformance} from '../dist/src/cloud/performance-diagnostics.js';

if(!globalThis.crypto)globalThis.crypto=webcrypto;
const passphrase='finance-phase-two-test-only';
const recurring=(id,amount=1000)=>({id,name:'テスト用保険料',amount,kind:'expense',
  fromAccountId:'rakuten-bank',toAccountId:null,frequency:'monthly',
  dayOfMonth:27,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,
  categoryId:null,enabled:true});

async function vaultDriver(){
  const salt=freshSalt(),key=await deriveCloudKey(passphrase,salt);
  const state={index:await encryptIndex(emptyIndex(),key,salt),
    assetCipher:await encryptAssets(emptyAssets(),key,salt),etag:'"1"',writes:0,indexReads:0,
    writeConflict:false};
  const driver={
    setVaultDataSet(){},
    async readFinanceIndex(){state.indexReads++;return {text:state.index,id:'index-id',etag:'"1"'};},
    async listYearFiles(){return [];},
    async readMerchantRules(){return null;},
    async readAssetSettings(){return {text:state.assetCipher,id:'asset-id',etag:state.etag};},
    async writeAssetSettings(cipher,ref){
      assert.equal(ref?.id,'asset-id');
      assert.equal(ref?.etag,state.etag);
      if(state.writeConflict){state.writeConflict=false;throw new GraphError(412,'preconditionFailed');}
      const priorRevision=Number(state.etag.replace(/[^0-9]/g,''))||0;
      state.writes++;state.assetCipher=cipher;
      state.etag=`"${priorRevision+1}"`;
      return {id:'asset-id',etag:state.etag};
    },
  };
  const vault=new LiveVault(driver);
  await vault.unlock(passphrase);
  return {state,driver,key,salt,vault};
}

test('refresh verifies both index boundaries and still rejects cross-generation changes',async()=>{
  const {vault,state,driver,key,salt}=await vaultDriver();
  state.indexReads=0;
  await vault.refresh();
  assert.equal(state.indexReads,2,'opening index and closing metadata fence (mock read fallback)');
  const otherSalt=freshSalt();
  state.index=await encryptIndex(emptyIndex(),key,otherSalt);
  await assert.rejects(vault.refresh(),/異なる保管庫|パスフレーズ|世代/);
  assert.equal(vault.unlocked,true);
  assert.deepEqual(vault.assetSettings().recurring,[],'failed refresh must not publish partial data');
});

test('manual lock during refresh leaves the vault locked without publishing stale records',async()=>{
  const {vault,driver,state}=await vaultDriver();
  let beginReading;
  let resume;
  const started=new Promise(resolve=>{beginReading=resolve;});
  const original=driver.readAssetSettings;
  driver.readAssetSettings=async()=>{
    beginReading();
    await new Promise(resolve=>{resume=resolve;});
    return original();
  };
  const refresh=vault.refresh();
  await started;
  vault.lock();
  resume();
  await assert.rejects(refresh,/世代|保管庫|変更/);
  assert.equal(vault.unlocked,false,'manual lock must remain effective');
});

test('unchanged asset ETag reuses verified baseline, writes with precondition, and reports saved time',async()=>{
  clearFinancePerformance();
  const {vault,state,key,salt}=await vaultDriver();
  // The server-supplied ETag is authoritative. A same-ETag document should not
  // need to be decrypted a second time during the write path.
  state.assetCipher='unreadable-ciphertext-with-unchanged-etag';
  state.indexReads=0;
  await vault.upsertRecurring(recurring('insurance-0001'));
  assert.equal(state.indexReads,1,'ordinary assets save checks generation only under the lock');
  assert.equal(state.writes,1);
  const saved=await decryptAssets(state.assetCipher,key,salt);
  assert.equal(saved.recurring.length,1);
  assert.equal(saved.recurring[0].amount,1000);
  const measurements=financePerformanceReport();
  assert.equal(measurements.phases['vault.asset-commit'].count,1);
  assert.ok(measurements.phases['vault.asset-commit'].totalMs>=0);
});

test('ordinary rules save uses one generation read; changed generation rejects both writes',async()=>{
  const {vault,state,driver,key}=await vaultDriver();
  let ruleWrites=0,ruleFile=null;driver.readMerchantRules=async()=>ruleFile;driver.writeMerchantRules=async text=>{ruleWrites++;ruleFile={text,id:'rule-id',etag:'"1"'};return ruleFile;};
  const rule={id:'rule-a',pattern:'SHOP',displayName:'SHOP',mode:'exact',priority:100,cardId:null,enabled:true,categoryId:null};
  state.indexReads=0;await vault.upsertMerchantRule(rule);assert.equal(state.indexReads,1);assert.equal(ruleWrites,1);
  // The scope hook is notified for a confirmed index change, never a write-only refusal or a transient read.
  const losses=[];vault.setScopeInvalidationListener(()=>async error=>{losses.push(error instanceof GraphError?`Graph:${error.status}`:error.name);});
  const readIndex=driver.readFinanceIndex;
  driver.readFinanceIndex=async()=>{throw new GraphError(503,'temporary');};
  await assert.rejects(vault.setBirthMonth('2000-01'),/現行世代/);assert.deepEqual(losses,[]);
  driver.readFinanceIndex=readIndex;
  const writeAsset=driver.writeAssetSettings;driver.writeAssetSettings=async()=>{throw new GraphError(403,'writeDenied');};
  await assert.rejects(vault.setBirthMonth('2000-01'));assert.deepEqual(losses,[]);driver.writeAssetSettings=writeAsset;
  state.index=await encryptIndex(emptyIndex(),key,freshSalt());
  await assert.rejects(vault.upsertMerchantRule({...rule,id:'rule-b',pattern:'OTHER'}),/現行世代|パスフレーズ/);
  await assert.rejects(vault.setBirthMonth('2000-01'),/現行世代|パスフレーズ/);
  assert.equal(ruleWrites,1);assert.equal(state.writes,0);
  assert.deepEqual(losses,['BrowserKeyGenerationChangedError','BrowserKeyGenerationChangedError']);
  driver.readFinanceIndex=async()=>null;
  await assert.rejects(vault.setBirthMonth('2000-01'),/現行世代/);
  assert.equal(losses.at(-1),'VaultIndexMissingError');
  driver.readFinanceIndex=async()=>{throw new GraphError(403,'accessDenied');};
  await assert.rejects(vault.setBirthMonth('2000-01'),/現行世代/);
  assert.equal(losses.at(-1),'Graph:403');
});

test('changed ETag always triggers remote decrypt and conflict-aware merge',async()=>{
  const {vault,state,key,salt}=await vaultDriver();
  const edited={...emptyAssets(),birthMonth:'2003-03'};
  state.assetCipher=await encryptAssets(edited,key,salt);
  state.etag='"2"';
  await vault.upsertRecurring(recurring('insurance-0002'));
  const stored=await decryptAssets(state.assetCipher,key,salt);
  assert.equal(stored.birthMonth,'2003-03','remote unrelated change must survive');
  assert.equal(stored.recurring[0].id,'insurance-0002');
  const written=state.writes;
  state.assetCipher='invalid-remote-ciphertext';state.etag='"99"';
  await assert.rejects(vault.upsertRecurring(recurring('insurance-0003')));
  assert.equal(state.writes,written,'never replace a changed but undecryptable remote file');
});

test('412 conflict retries with a fresh remote read rather than blind overwrite',async()=>{
  const {vault,state,key,salt}=await vaultDriver();
  state.writeConflict=true;
  await vault.upsertRecurring(recurring('insurance-0004'));
  const saved=await decryptAssets(state.assetCipher,key,salt);
  assert.equal(saved.recurring.length,1);
  assert.equal(state.writes,1);
});

test('encrypted uploads retain If-Match upload sessions and record upload chunks',async()=>{
  clearFinancePerformance();
  const graph='https://graph.microsoft.com/v1.0';
  const seen=[];
  const fake=async(url,init={})=>{
    seen.push({url,method:init.method??'GET',headers:init.headers??{}});
    if(url===graph+'/me/drive/special/approot')return Response.json({id:'root'});
    if(url===graph+'/me/drive/items/root:/finance')return Response.json({id:'finance-folder',folder:{}});
    if(url===graph+'/me/drive/items/finance-folder:/index.enc:/createUploadSession'){
      assert.equal(init.method,'POST');
      return Response.json({uploadUrl:'https://example.test/upload-session'});
    }
    if(url==='https://example.test/upload-session'){
      assert.equal(init.method,'PUT');
      assert.equal(init.credentials,'omit');
      assert.equal(init.headers?.Authorization,undefined);
      return Response.json({id:'encrypted-index',eTag:'"1"'});
    }
    throw new Error('Unexpected URL type');
  };
  const client=new OneDriveTestClient('fake-token',fake);
  await client.writeFinanceIndex('encrypted-only',null);
  assert.equal(seen.filter(x=>x.method==='POST').length,1);
  assert.equal(seen.filter(x=>x.method==='PUT').length,1);
  assert.equal(financePerformanceReport().requests['graph.upload-chunk'],1);
  assert.equal(financePerformanceReport().phases['vault.encrypted-upload'].count,1);
  assert.ok(!seen.some(x=>x.url.endsWith('/content')),'no unverified direct content PUT');
});

test('phase two never disables generation checks, encryption, write uncertainty or merge protections',()=>{
  const source=readFileSync(new URL('../src/cloud/live-vault.ts',import.meta.url),'utf8');
  const api=readFileSync(new URL('../src/cloud/onedrive-api.ts',import.meta.url),'utf8');
  assert.match(source,/private async assertActiveGeneration\(\)/);
  assert.match(source,/const collisions=detectAssetsEditCollisions\(base,local,current\)/);
  assert.match(source,/const collisions=detectRuleEditCollisions\(base,local,remoteDoc\)/);
  assert.match(source,/this\.uncertainWrite\('assets',error(?:,|\))/);
  assert.match(source,/this\.uncertainWrite\('rules',error(?:,|\))/);
  assert.match(source,/const encrypted=await encryptDocument\(expected,key,salt\);guard\(\);await this\.client\.writeYearVault\(year,encrypted,null\)/);
  assert.match(api,/uploadSession\(path,bytes,existing\?\.etag,existing\?\.id\)/);
  assert.match(api,/'If-Match':etag/);
});

test('split uploads abort a stalled intermediate chunk, retry safely, and preserve final-write uncertainty',async()=>{
  const realSetTimeout=globalThis.setTimeout;
  globalThis.setTimeout=(fn,ms,...args)=>realSetTimeout(fn,ms===120000?10:ms,...args);
  try{
    let stall='middle',parts=[],signal;
    const bytes=new Uint8Array(3276801);
    const client=new OneDriveTestClient('test-token',async(url,init)=>{
      if(url.startsWith('https://graph.microsoft.com/'))return Response.json({uploadUrl:'https://upload.test/session'});
      const final=init.headers['Content-Range'].startsWith('bytes 3276800-');parts.push(final?'final':'middle');
      signal=init.signal;assert.ok(signal);assert.equal(init.credentials,'omit');assert.equal(init.headers.Authorization,undefined);
      if(stall===(final?'final':'middle'))return new Promise(()=>{});
      return final?Response.json({id:'encrypted-file',eTag:'"2"'}):Response.json({}, {status:202});
    });
    const lease={guard(){},uncertain:false,released:false};client.mutationLease=lease;
    await assert.rejects(client.uploadSession('/synthetic',bytes),UploadChunkTimeoutError);
    assert.deepEqual(parts,['middle']);assert.equal(signal.aborted,true);assert.equal(lease.uncertain,false);
    stall=null;parts=[];assert.equal((await client.uploadSession('/synthetic',bytes)).id,'encrypted-file');
    assert.deepEqual(parts,['middle','final']);assert.equal(lease.uncertain,false);
    stall='final';parts=[];await assert.rejects(client.uploadSession('/synthetic',bytes),/保存応答/);
    assert.deepEqual(parts,['middle','final']);assert.equal(signal.aborted,true);assert.equal(lease.uncertain,true);
  }finally{globalThis.setTimeout=realSetTimeout;}
});

test('pre-final timeout leaves settings editable and allows the existing safe retry',async()=>{
  const {vault,driver,state}=await vaultDriver();
  const write=driver.writeAssetSettings;
  driver.writeAssetSettings=async()=>{throw new UploadChunkTimeoutError();};
  await assert.rejects(vault.upsertRecurring(recurring('insurance-retry')),UploadChunkTimeoutError);
  assert.equal(state.writes,0);
  driver.writeAssetSettings=write;
  await vault.upsertRecurring(recurring('insurance-retry'));
  assert.equal(state.writes,1);
  assert.equal(vault.assetSettings().recurring[0].id,'insurance-retry');
});

test('uncertain asset save reconciles exact original target without resending; unchanged ETag allows retry',async()=>{
 for(const committed of [true,false]){
  const {vault,driver,state}=await vaultDriver();const write=driver.writeAssetSettings.bind(driver);
  const entry={id:'test-recovery-balance',accountId:'rakuten-bank',balance:123456,observedAt:'2026-11-28T00:00:00.000Z'};
  driver.writeAssetSettings=async(...args)=>{if(committed)await write(...args);throw new Error('fixture lost response');};
  let failed;try{await vault.addBalanceSnapshot(entry);}catch(e){failed=e;}
  assert.equal(failed?.name,'CloudWriteUncertainError');
  let blocked;try{await vault.addBalanceSnapshot({...entry,id:'test-other-balance'});}catch(e){blocked=e;}
  assert.equal(vault.registerSettingsDraftRecovery(blocked,'assets','口座設定',()=>true,()=>{}),false);
  let adopted=0;assert.equal(vault.registerSettingsDraftRecovery(failed,'assets','口座設定',()=>true,()=>adopted++),true);
  assert.equal(vault.recoverableSettingsDraft,'口座設定');
  await assert.rejects(vault.refreshSettingsDraft(()=>false),/編集中/);
  const before=state.writes;await vault.refreshSettingsDraft(()=>true);
  assert.equal(state.writes,before);assert.equal(adopted,committed?1:0);
  assert.equal(vault.assetSettings().snapshots.length,committed?1:0);
  assert.equal(vault.recoverableSettingsDraft,null);
  if(!committed){driver.writeAssetSettings=write;await vault.addBalanceSnapshot(entry);assert.equal(vault.assetSettings().snapshots.length,1);}
 }
});
test('a missing new ID after a divergent revision cannot be resent; latest adoption is explicit',async()=>{
 const {vault,driver,state,key,salt}=await vaultDriver();
 driver.writeAssetSettings=async()=>{throw new Error('fixture lost response');};
 let failed;try{await vault.upsertRecurring(recurring('insurance-uncertain'));}catch(e){failed=e;}
 assert.equal(failed?.name,'CloudWriteUncertainError');let adopted=0;
 vault.registerSettingsDraftRecovery(failed,'assets','口座設定',()=>true,()=>adopted++);
 const remote=emptyAssets();remote.recurring=[recurring('other-device')];state.assetCipher=await encryptAssets(remote,key,salt);state.etag='"2"';
 await vault.refreshSettingsDraft(()=>true); // automatic read: no write and no new baseline for the affected editor
 assert.equal(adopted,0);assert.equal(vault.assetSettings().recurring.length,0);
 assert.equal(vault.hasSettingsWriteRecovery,true);
 await assert.rejects(vault.upsertRecurring(recurring('another-id')),e=>e.name==='CloudWriteUncertainError');
 await vault.refreshSettingsDraft(()=>true,async review=>{assert.equal(review.canRetry,false);return 'local';});
 assert.equal(adopted,0);assert.equal(vault.hasSettingsWriteRecovery,true);
 await vault.refreshSettingsDraft(()=>true,async review=>{assert.equal(review.canRetry,false);return 'remote';});
 assert.equal(adopted,1);assert.equal(vault.hasSettingsWriteRecovery,false);
 assert.deepEqual(vault.assetSettings().recurring.map(x=>x.id),['other-device']);
 assert.equal(state.writes,0);
 vault.lock();assert.equal(vault.recoverableSettingsDraft,null);
});


test('uncertain balance already present by ID is confirmed despite unrelated asset updates',async()=>{
 const {vault,driver,state,key,salt}=await vaultDriver(),write=driver.writeAssetSettings.bind(driver);
 const entry={id:'recovery-balance-id',accountId:'rakuten-bank',balance:123456,observedAt:'2026-11-28T00:00:00.000Z'};
 driver.writeAssetSettings=async(...args)=>{await write(...args);throw new Error('fixture lost response');};
 let failed;try{await vault.addBalanceSnapshot(entry);}catch(e){failed=e;}
 let outcome;vault.registerSettingsDraftRecovery(failed,'assets','口座設定',()=>true,value=>outcome=value);
 const remote=await decryptAssets(state.assetCipher,key,salt);remote.recurring=[recurring('other-device')];
 state.assetCipher=await encryptAssets(remote,key,salt);state.etag='"3"';
 await vault.refreshSettingsDraft(()=>true,async()=>{assert.fail('unrelated edit must not require confirmation');});
 assert.equal(outcome,'committed');assert.equal(state.writes,1);assert.equal(vault.hasSettingsWriteRecovery,false);
 assert.equal(vault.assetSettings().snapshots[0].id,entry.id);assert.equal(vault.assetSettings().recurring[0].id,'other-device');
});

test('actual settings conflict: cancel keeps evidence, local retry preserves unrelated values, remote adoption never writes',async()=>{
 for(const choice of ['local','remote']){
  const {vault,driver,state,key,salt}=await vaultDriver(),write=driver.writeAssetSettings.bind(driver);
  await vault.setBirthMonth('1990-01');driver.writeAssetSettings=async()=>{throw new Error('fixture lost response');};
  let failed;try{await vault.setBirthMonth('1991-02');}catch(e){failed=e;}
  let outcome;vault.registerSettingsDraftRecovery(failed,'assets','口座設定',()=>true,value=>outcome=value);
  const remote=await decryptAssets(state.assetCipher,key,salt);remote.birthMonth='1992-03';remote.recurring=[recurring('other-device')];
  state.assetCipher=await encryptAssets(remote,key,salt);state.etag='"3"';driver.writeAssetSettings=write;
  const review=async info=>{assert.equal(info.conflict,true);assert.equal(info.canRetry,true);assert.equal(info.assets.length,1);assert.equal(info.assets[0].localValue,'1991-02');assert.equal(info.assets[0].remoteValue,'1992-03');};
  await vault.refreshSettingsDraft(()=>true,async info=>{await review(info);return 'cancel';});
  assert.equal(state.writes,1);assert.equal(outcome,undefined);assert.equal(vault.hasSettingsWriteRecovery,true);
  await vault.refreshSettingsDraft(()=>true,async info=>{await review(info);return choice;});
  assert.equal(outcome,choice==='local'?'committed':'remote');assert.equal(vault.hasSettingsWriteRecovery,false);
  assert.equal(state.writes,choice==='local'?2:1);
  assert.equal(vault.assetSettings().birthMonth,choice==='local'?'1991-02':'1992-03');
  assert.equal(vault.assetSettings().recurring[0].id,'other-device');
  assert.equal((await decryptAssets(state.assetCipher,key,salt)).birthMonth,choice==='local'?'1991-02':'1992-03');
 }
});

test('settings conflict approval cannot be reused after another remote update or local draft change',async()=>{
 for(const race of ['remote','local']){
  const {vault,driver,state,key,salt}=await vaultDriver(),write=driver.writeAssetSettings.bind(driver);
  await vault.setBirthMonth('1990-01');driver.writeAssetSettings=async()=>{throw new Error('fixture lost response');};
  let failed;try{await vault.setBirthMonth('1991-02');}catch(e){failed=e;}
  let valid=true,adopted=0;vault.registerSettingsDraftRecovery(failed,'assets','口座設定',()=>valid,()=>adopted++);
  const remote=await decryptAssets(state.assetCipher,key,salt);remote.birthMonth='1992-03';state.assetCipher=await encryptAssets(remote,key,salt);state.etag='"3"';driver.writeAssetSettings=write;
  await assert.rejects(vault.refreshSettingsDraft(()=>true,async()=>{
    if(race==='remote'){remote.birthMonth='1993-04';state.assetCipher=await encryptAssets(remote,key,salt);state.etag='"4"';}else valid=false;
    return 'local';
  }),/変更|更新/);
  assert.equal(state.writes,1);assert.equal(adopted,0);assert.equal(vault.hasSettingsWriteRecovery,true);
 }
});

test('uncertain rule edit confirms the submitted field despite a disjoint edit and retries only its original change',async()=>{
 for(const committed of [true,false]){
  const {vault,driver,key,salt}=await vaultDriver();let file=null,writes=0;
  const rule={id:'recovery-rule-1',pattern:'SHOP',displayName:'SHOP',mode:'exact',priority:100,cardId:null,enabled:true,categoryId:null};
  driver.readMerchantRules=async()=>file;
  const write=async(text,ref)=>{assert.equal(ref?.etag??null,file?.etag??null);writes++;return file={text,id:'rule-id',etag:`"${writes}"`};};
  driver.writeMerchantRules=write;await vault.upsertMerchantRule(rule);
  driver.writeMerchantRules=async(...args)=>{if(committed)await write(...args);throw new Error('fixture lost response');};
  let failed;try{await vault.upsertMerchantRule({...rule,displayName:'新しい名前'});}catch(e){failed=e;}
  let outcome;vault.registerSettingsDraftRecovery(failed,'rules','利用先ルール',()=>true,value=>outcome=value);
  const latest=await decryptRules(file.text,key,salt);latest.rules[0].priority=101;
  file={...file,text:await encryptRules(latest,key,salt),etag:'"99"'};driver.writeMerchantRules=write;
  await vault.refreshSettingsDraft(()=>true,async review=>{assert.equal(committed,false);assert.equal(review.conflict,false);assert.equal(review.canRetry,true);return 'local';});
  assert.equal(outcome,'committed');assert.equal(writes,2);assert.equal(vault.hasSettingsWriteRecovery,false);
  const result=vault.merchantRules()[0];assert.equal(result.displayName,'新しい名前');assert.equal(result.priority,101);
 }
});

test('retry after a second lost response retains the same draft and does not resend on a later successful read',async()=>{
 const {vault,driver,state,key,salt}=await vaultDriver(),write=driver.writeAssetSettings.bind(driver);
 await vault.setBirthMonth('1990-01');driver.writeAssetSettings=async()=>{throw new Error('fixture lost response');};
 let failed;try{await vault.setBirthMonth('1991-02');}catch(e){failed=e;}
 let outcomes=[];vault.registerSettingsDraftRecovery(failed,'assets','口座設定',()=>true,value=>outcomes.push(value));
 const remote=await decryptAssets(state.assetCipher,key,salt);remote.birthMonth='1992-03';state.assetCipher=await encryptAssets(remote,key,salt);state.etag='"3"';
 driver.writeAssetSettings=async(...args)=>{await write(...args);throw new Error('fixture lost response again');};
 await assert.rejects(vault.refreshSettingsDraft(()=>true,async()=> 'local'),e=>e.name==='CloudWriteUncertainError');
 assert.equal(vault.recoverableSettingsDraft,'口座設定');assert.deepEqual(outcomes,[]);
 await vault.refreshSettingsDraft(()=>true,async()=>{assert.fail('confirmed retry requires no prompt');});
 assert.deepEqual(outcomes,['committed']);assert.equal(state.writes,2);assert.equal(vault.hasSettingsWriteRecovery,false);
});

test('a changed balance input does not prevent read-only confirmation of the sent ID',async()=>{
 for(const committed of [true,false]){
  const {vault,driver,state}=await vaultDriver(),write=driver.writeAssetSettings.bind(driver);
  const entry={id:'fixture-old-observation',accountId:'rakuten-bank',balance:1000,observedAt:'2026-11-28T00:00:00.000Z'};
  driver.writeAssetSettings=async(...args)=>{if(committed)await write(...args);throw new Error('fixture lost response');};
  let failed;try{await vault.addBalanceSnapshot(entry);}catch(e){failed=e;}
  let cleared=0,outcome;vault.registerSettingsDraftRecovery(failed,'assets','口座設定',()=>false,()=>cleared++);
  const count=state.writes;
  await vault.refreshSettingsDraft(()=>true,undefined,value=>outcome=value);
  assert.equal(outcome,committed?'committed':'unchanged');assert.equal(cleared,0);assert.equal(state.writes,count);
  assert.equal(vault.hasSettingsWriteRecovery,false);
  driver.writeAssetSettings=write;
  await vault.addBalanceSnapshot({...entry,id:'fixture-new-observation',balance:1200,observedAt:'2026-11-28T09:00:00.000Z'});
  assert.equal(vault.assetSettings().snapshots.length,committed?2:1);
 }
});

test('acknowledged card history is the edit base for a later edit, not the old ETag or unrelated remote fields',async()=>{
 const {vault,driver,state,key,salt}=await vaultDriver(),write=driver.writeAssetSettings.bind(driver);
 const future=`${new Date().getFullYear()+2}-01-01`,earlier=`${new Date().getFullYear()+1}-01-01`;
 const pref=(date,rate)=>({pointRatePercent:rate,pointRateHistory:[{effectiveOn:'1900-01-01',ratePercent:2},{effectiveOn:date,ratePercent:rate}]});
 await vault.setCardConfiguration({'rakuten-mizuho':pref(future,1)},{});
 driver.writeAssetSettings=async(...args)=>{await write(...args);throw new Error('fixture response lost');};
 let failed;try{await vault.setCardConfiguration({'rakuten-mizuho':pref(earlier,1)},{});}catch(e){failed=e;}
 assert.equal(failed?.name,'CloudWriteUncertainError');
 let base,cleared=0;vault.registerSettingsDraftRecovery(failed,'assets','カード設定',()=>false,()=>cleared++,(_outcome,confirmed)=>base=confirmed);
 const remote=await decryptAssets(state.assetCipher,key,salt);remote.birthMonth='2000-01';remote.cardPreferences.amazon={name:'別端末の設定'};
 state.assetCipher=await encryptAssets(remote,key,salt);state.etag='"99"';driver.writeAssetSettings=write;
 await vault.refreshSettingsDraft(()=>true,async()=>{assert.fail('confirmed submission does not need approval');});
 assert.equal(cleared,0);assert.equal(base.ref,null);assert.equal(base.document.cardPreferences['rakuten-mizuho'].pointRateHistory.at(-1).effectiveOn,earlier);
 await vault.setCardConfiguration({'rakuten-mizuho':pref(earlier,1.2)}, {},base);
 const saved=await decryptAssets(state.assetCipher,key,salt);assert.equal(saved.cardPreferences['rakuten-mizuho'].pointRatePercent,1.2);
 assert.equal(saved.cardPreferences.amazon.name,'別端末の設定');assert.equal(saved.birthMonth,'2000-01');assert.equal(state.writes,3);
});

test('settings reconciliation preserves the year edit base and a rejected card save does not create a pending batch',async()=>{
 for(const committed of [true,false]){
  const {vault,driver,state,key,salt}=await vaultDriver();
  const id=crypto.randomUUID();
  const statement={provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'fixture',billingMonth:'2026-10',paymentDate:'2026-11-27',statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'row',usedOn:'2026-10-05',merchant:'SHOP',amount:100}]};
  const document={...emptyDocument(),records:[{id,statement}]};
  state.index=await encryptIndex({...emptyIndex(),years:['2026']},key,salt);
  let file={id:'year-id',etag:'"1"',text:await encryptDocument(document,key,salt)},yearWrites=0;
  driver.listYearFiles=async()=>[{year:'2026',id:file.id,etag:file.etag}];
  driver.readYearVault=async()=>file;
  driver.writeYearVault=async(year,text,ref)=>{assert.equal(year,'2026');assert.equal(ref.etag,file.etag);yearWrites++;return file={id:file.id,etag:'"'+(yearWrites+2)+'"',text};};
  await vault.refresh();
  const write=driver.writeAssetSettings.bind(driver);
  driver.writeAssetSettings=async(...args)=>{if(committed)await write(...args);throw Error('fixture lost response');};
  let failed;try{await vault.addBalanceSnapshot({id:'fixture-balance',accountId:'rakuten-bank',balance:1000,observedAt:'2026-11-28T00:00:00Z'});}catch(e){failed=e;}
  assert.equal(vault.registerSettingsDraftRecovery(failed,'assets','口座設定',()=>true,()=>{}),true);
  const draft=structuredClone(statement);draft.rows[0].merchantOverride='LOCAL';
  const added={...statement,cardId:'rakuten-etc',rows:[{...statement.rows[0],merchant:'NEW'}]};
  await assert.rejects(vault.saveBatch([{statement:added}]),e=>e.name==='CloudEditCancelledError');
  assert.equal(vault.hasPendingYearBatch,false);assert.equal(yearWrites,0);
  const remote=structuredClone(document);remote.records[0].statement.rows[0].merchantOverride='REMOTE';
  file={...file,etag:'"2"',text:await encryptDocument(remote,key,salt)};
  driver.writeAssetSettings=write;
  let outcome;await vault.refreshSettingsDraft(()=>true,undefined,value=>outcome=value,true);
  assert.equal(outcome,committed?'committed':'unchanged');assert.equal(vault.hasSettingsWriteRecovery,false);
  assert.equal(state.writes,committed?1:0);assert.equal(vault.records()[0].statement.rows[0].merchantOverride,undefined);
  let collisions=0;vault.setStatementConflictResolver(items=>{collisions+=items.length;return false;});
  await assert.rejects(vault.saveBatch([{id,statement:draft}]),e=>e.name==='CloudEditCancelledError');
  assert.ok(collisions>0);assert.equal(yearWrites,0);assert.equal(vault.hasPendingYearBatch,false);
  vault.setStatementConflictResolver(()=>true);
  await vault.saveBatch([{id,statement:draft}]);
  await vault.saveBatch([{statement:added}]);
  const result=await decryptDocument(parseEnvelope(file.text),key);
  assert.equal(result.records.length,2);assert.equal(result.records.find(r=>r.id===id).statement.rows[0].merchantOverride,'LOCAL');
 }
});
