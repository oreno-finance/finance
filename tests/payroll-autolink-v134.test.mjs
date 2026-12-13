import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
import {emptyAssets,validateAssets,mergeAssets,validatePayrollAutoPassphrase} from '../dist/src/cloud/assets.js';
import {encryptAssets,decryptAssets,deriveCloudKey,freshSalt} from '../dist/src/cloud/cloud-crypto.js';
import {LiveVault} from './helpers/coordinated-vault.mjs';
import {GraphError} from '../dist/src/cloud/onedrive-api.js';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const payrollSecret='TEST ONLY payroll passphrase 2026';
const financeSecret='TEST ONLY finance passphrase 2026';
const changedSecret='TEST ONLY rotated finance passphrase 2027';
class FakeGraph{
  constructor(store,gen=null){this.store=store;this.gen=gen;}
  setVaultDataSet(v){this.gen=v;}
  forVaultDataSet(v){return new FakeGraph(this.store,v);}
  name(p){return `${this.gen??'main'}:${p}`;}
  read(p){const x=this.store.get(this.name(p));return x?{id:this.name(p),etag:String(x.rev),text:x.text}:null;}
  write(p,body,ref){const key=this.name(p),v=this.store.get(key);
    if(ref?(!v||String(v.rev)!==ref.etag):!!v)throw new GraphError(412,'etag conflict');
    const rev=(v?.rev??0)+1;this.store.set(key,{text:body,rev});return {id:key,etag:String(rev)};
  }
  async readFinanceIndex(){return new FakeGraph(this.store).read('index');}
  async writeFinanceIndex(text,ref){return new FakeGraph(this.store).write('index',text,ref);}
  async readLiveVault(){return null;}
  async ensurePayrollNamespace(){}
  async listYearFiles(){return [];}
  async readMerchantRules(){return this.read('rules');}
  async writeMerchantRules(body,ref){return this.write('rules',body,ref);}
  async readAssetSettings(){return this.read('assets');}
  async writeAssetSettings(body,ref){return this.write('assets',body,ref);}
}

test('existing assets without Payroll link are still accepted; invalid credentials rejected',()=>{
  const old=emptyAssets();delete old.payrollAutoPassphrase;
  assert.equal(validateAssets(old).payrollAutoPassphrase,null);
  assert.equal(validatePayrollAutoPassphrase(payrollSecret),payrollSecret);
  assert.throws(()=>validatePayrollAutoPassphrase('short'),/不正/);
  assert.throws(()=>validatePayrollAutoPassphrase({password:'x'}),/不正/);
  assert.throws(()=>validatePayrollAutoPassphrase('x'.repeat(1025)),/不正/);
});

test('auto Payroll password is encrypted at rest; Finance key is required to unlock it',async()=>{
  const salt=freshSalt(),key=await deriveCloudKey(financeSecret,salt);
  const source={...emptyAssets(),payrollAutoPassphrase:payrollSecret};
  const encrypted=await encryptAssets(source,key,salt);
  assert.ok(!encrypted.includes(payrollSecret),'plain credential must not be exposed to OneDrive');
  assert.equal((await decryptAssets(encrypted,key,salt)).payrollAutoPassphrase,payrollSecret);
  const wrong=await deriveCloudKey(changedSecret,salt);
  await assert.rejects(decryptAssets(encrypted,wrong,salt),/復号/);
});

test('concurrent asset changes preserve the saved link and never record a competing credential in conflict audit',()=>{
  const base=emptyAssets(),remote=structuredClone(base),local=structuredClone(base);
  local.payrollAutoPassphrase=payrollSecret;
  remote.payrollDepositAccount='rakuten-bank';
  const merged=mergeAssets(base,local,remote);
  assert.equal(merged.payrollAutoPassphrase,payrollSecret);
  assert.equal(merged.payrollDepositAccount,'rakuten-bank');
  const theirs='TEST ONLY another payroll passphrase 2026';
  const conflict=mergeAssets(base,{...base,payrollAutoPassphrase:payrollSecret},{...base,payrollAutoPassphrase:theirs});
  assert.equal(conflict.payrollAutoPassphrase,payrollSecret);
  assert.equal(JSON.stringify(conflict.conflicts).includes(payrollSecret),false);
  assert.equal(JSON.stringify(conflict.conflicts).includes(theirs),false);
});

test('auto Payroll credential survives reopening and Finance key rotation; disconnect clears active encrypted settings',async()=>{
  const store=new Map(),vault=new LiveVault(new FakeGraph(store));
  await vault.create(financeSecret);
  await vault.setPayrollAutoPassphrase(payrollSecret);
  const active=store.get('main:assets').text;
  assert.ok(!active.includes(payrollSecret));
  const reopened=new LiveVault(new FakeGraph(store));await reopened.unlock(financeSecret);
  assert.equal(reopened.assetSettings().payrollAutoPassphrase,payrollSecret);
  await reopened.changePassphrase(financeSecret,changedSecret);
  const newReader=new LiveVault(new FakeGraph(store));await newReader.unlock(changedSecret);
  assert.equal(newReader.assetSettings().payrollAutoPassphrase,payrollSecret);
  await newReader.setPayrollAutoPassphrase(null);
  const deleted=new LiveVault(new FakeGraph(store));await deleted.unlock(changedSecret);
  assert.equal(deleted.assetSettings().payrollAutoPassphrase,null);
  assert.ok(![...store].some(([key,value])=>key.includes('assets')&&value.text.includes(payrollSecret)));
});

test('Payroll controls live in app settings and auto refresh is initiated after Finance unlock',async()=>{
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const main=await readFile(new URL('../src/main.ts',import.meta.url),'utf8');
  const code=await readFile(new URL('../src/ui/assets-settings.ts',import.meta.url),'utf8');
  const accountsAt=html.indexOf('id="assets-page"'),settingsAt=html.indexOf('id="settings-view"'),payrollAt=html.indexOf('id="assets-payroll-connect"');
  assert.ok(accountsAt>=0&&settingsAt>accountsAt&&payrollAt>settingsAt);
  for(const id of ['assets-payroll-forget','assets-payroll-deposit-form']){
    assert.ok(html.slice(settingsAt).includes(`id="${id}"`),id);
  }
  assert.ok(!html.slice(accountsAt,settingsAt).includes('id="assets-payroll-sync"'));
  assert.ok(!html.includes('id="assets-payroll-remember"'));
  assert.ok(!html.includes('id="assets-payroll-auto-status"'));
  assert.ok(!html.includes('id="assets-payroll-months"'));
  assert.match(main,/await liveVault\.openHomeWithPassphrase\(pass,openingDay\(\)\)[\s\S]*?completeVaultOpening\(liveVault\)/);
  assert.match(main,/await completeVaultOpening\(vault,vault\.payrollCredentialHint\(\),payrollIndex,/);
  assert.match(main,/async function completeVaultOpening[\s\S]*?void assetsUi\?\.refreshPayroll\(payrollHint,payrollIndex\)/);
  assert.match(code,/window\.setInterval\(\(\)=>\{if\(!document\.hidden\)void refreshPayroll\(\);\},10\*60\*1000\)/);
  assert.match(code,/if\(action!==undefined\)\{await vault\.setPayrollAutoPassphrase\(action,saved\);guard\(\)/);
});

test('H302: live credential checks see remote revocation and stale writes cannot restore it',async()=>{
  const store=new Map(),a=new LiveVault(new FakeGraph(store)),b=new LiveVault(new FakeGraph(store));
  await a.create(financeSecret);await a.setPayrollAutoPassphrase(payrollSecret);await b.unlock(financeSecret);
  const guard=b.payrollOperationGuard();assert.equal(await b.readPayrollCredential(),payrollSecret);
  await a.setPayrollAutoPassphrase(null);
  assert.equal(await b.readPayrollCredential(),null);
  const before=structuredClone([...store]);
  await assert.rejects(b.setPayrollAutoPassphrase(changedSecret,payrollSecret),/連携設定が変更/);
  assert.deepEqual([...store],before);
  b.lock();await b.unlock(financeSecret);assert.throws(guard,/保管庫が変更/);
  assert.equal(await b.readPayrollCredential(),null);
  await a.setPayrollAutoPassphrase(changedSecret);
  assert.equal(await b.readPayrollCredential(),changedSecret);
});

test('immediate Payroll sync consumes verified settings once; closing check sees remote revocation',async()=>{
  const store=new Map(),a=new LiveVault(new FakeGraph(store)),client=new FakeGraph(store),b=new LiveVault(client);
  await a.create(financeSecret);await a.setPayrollAutoPassphrase(payrollSecret);await b.unlock(financeSecret);
  let indexReads=0,assetReads=0;
  const index=client.readFinanceIndex.bind(client),assets=client.readAssetSettings.bind(client);
  client.readFinanceIndex=async(...args)=>{indexReads++;return index(...args);};
  client.readAssetSettings=async(...args)=>{assetReads++;return assets(...args);};
  const hint=b.payrollCredentialHint();assert.ok(hint);
  assert.equal(await b.readPayrollCredential(hint),payrollSecret);
  assert.deepEqual([indexReads,assetReads],[0,0]);
  await a.setPayrollAutoPassphrase(null);
  assert.equal(await b.readPayrollCredential(),null);
  assert.deepEqual([indexReads,assetReads],[1,1]);
  assert.equal(await b.readPayrollCredential(hint),null,'consumed hint must fall back to current verification');
  assert.deepEqual([indexReads,assetReads],[2,2]);
  await b.refresh();const beforeLock=b.payrollCredentialHint();
  b.lock();await b.unlock(financeSecret);
  await assert.rejects(b.readPayrollCredential(beforeLock),/保管庫が変更/);
  const beforeEdit=b.payrollCredentialHint();await b.setPayrollAutoPassphrase(changedSecret);
  assert.equal(await b.readPayrollCredential(beforeEdit),changedSecret,'local settings change invalidates snapshot');
});

// A remote generation switch during settings retrieval must not release an old credential.
test('Payroll連携設定の読み取り中の世代切替・ロックを検出する',async()=>{
  const store=new Map(),a=new LiveVault(new FakeGraph(store)),client=new FakeGraph(store),b=new LiveVault(client);
  await a.create(financeSecret);await a.setPayrollAutoPassphrase(payrollSecret);await b.unlock(financeSecret);
  const assets=client.readAssetSettings.bind(client),index=client.readFinanceIndex.bind(client),order=[];
  client.readFinanceIndex=async(...args)=>{order.push('index');return index(...args);};
  client.readAssetSettings=async(...args)=>{order.push('assets');const result=await assets(...args);await a.changePassphrase(financeSecret,changedSecret);return result;};
  await assert.rejects(b.readPayrollCredential(),/パスフレーズが変更/);
  assert.deepEqual(order,['assets','index']);
  client.readAssetSettings=assets;
  await assert.rejects(b.readPayrollCredential(),/パスフレーズが変更/);
  b.lock();await b.unlock(changedSecret);order.length=0;
  client.readAssetSettings=async(...args)=>{order.push('assets');const result=await assets(...args);b.lock();return result;};
  await assert.rejects(b.readPayrollCredential(),/保管庫が変更/);
  assert.deepEqual(order,['assets']);
});


test('Payroll credential metadata fast path skips matching bodies and detects remote changes',async()=>{
 const store=new Map(),a=new LiveVault(new FakeGraph(store)),client=new FakeGraph(store),b=new LiveVault(client);
 await a.create(financeSecret);await a.setPayrollAutoPassphrase(payrollSecret);await b.unlock(financeSecret);
 const calls=[],index=client.readFinanceIndex.bind(client),assets=client.readAssetSettings.bind(client);
 client.readFinanceIndex=async()=>{calls.push('body:index');return index();};
 client.readAssetSettings=async()=>{calls.push('body:assets');return assets();};
 client.readFinanceMetadata=async kind=>{calls.push('meta:'+kind);if(kind==='assets'){await Promise.resolve();assert.ok(calls.includes('meta:index'),'index metadata starts before assets returns');}const file=kind==='index'?await index():kind==='assets'?await assets():await client.readMerchantRules();return file&&{id:file.id,etag:file.etag};};
 assert.equal(await b.readPayrollCredential(),payrollSecret);assert.deepEqual(calls,['meta:assets','meta:index']);
 await a.setPayrollAutoPassphrase(null);calls.length=0;assert.equal(await b.readPayrollCredential(),null);assert.ok(calls.includes('body:assets'));
 await b.refresh();calls.length=0;assert.equal(await b.readPayrollCredential(),null);assert.deepEqual(calls,['meta:assets','meta:index']);
 await a.changePassphrase(financeSecret,changedSecret);calls.length=0;await assert.rejects(b.readPayrollCredential(),/パスフレーズが変更/);
 assert.ok(calls.includes('body:index'));
});
