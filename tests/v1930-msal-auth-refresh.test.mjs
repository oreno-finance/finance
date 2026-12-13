import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { OneDriveTestClient, GraphError } from '../dist/src/cloud/onedrive-api.js';
import { selectMicrosoftAccount, classifyMicrosoftAuthError, MicrosoftTokenRequests, retrySilentTimeout, withinMicrosoftAuthDeadline, restoreMicrosoftSession } from '../dist/src/cloud/msal-auth.js';

const one={homeAccountId:'user-one',username:'first@example.com'};
const two={homeAccountId:'user-two',username:'second@example.com'};
const graph='https://graph.microsoft.com/v1.0';

test('account selection pins explicit previous identity, never picks arbitrary first user',()=>{
  assert.equal(selectMicrosoftAccount([one,two],null,'user-two',one),two);
  assert.equal(selectMicrosoftAccount([one,two],null,'deleted-account',one),null);
  assert.equal(selectMicrosoftAccount([one,two],null,null,null),null);
  assert.equal(selectMicrosoftAccount([one,two],two,'user-one',one),two);
  assert.equal(selectMicrosoftAccount([one],null,null,null),one);
  assert.equal(selectMicrosoftAccount([one,two],null,null,two),two);
});

test('silent errors distinguish user interaction from offline, timeout and service outage',()=>{
  assert.equal(classifyMicrosoftAuthError({name:'InteractionRequiredAuthError',errorCode:'interaction_required'}),'interaction');
  assert.equal(classifyMicrosoftAuthError({errorCode:'no_account_error'}),'interaction');
  assert.equal(classifyMicrosoftAuthError({errorCode:'refresh_token_expired'}),'interaction');
  assert.equal(classifyMicrosoftAuthError({errorCode:'network_error'}),'network');
  assert.equal(classifyMicrosoftAuthError(new Error('Failed to fetch')),'network');
  assert.equal(classifyMicrosoftAuthError({errorCode:'monitor_window_timeout'}),'timeout');
  assert.equal(classifyMicrosoftAuthError({errorCode:'timed_out',subError:'redirect_bridge_timeout'}),'timeout');
  assert.equal(classifyMicrosoftAuthError({errorCode:'temporarily_unavailable'}),'server');
  assert.equal(classifyMicrosoftAuthError({errorCode:'unexpected'}),'unknown');
});

test('concurrent silent renewals share one pending request; expiry governs memory reuse',async()=>{
  let now=100000,count=0,release;
  const jobs=new MicrosoftTokenRequests(()=>now);
  const pending=new Promise(resolve=>{release=resolve;});
  const get=()=>jobs.acquire('client:account',false,async()=>{count++;return count===1?pending:{accessToken:'renewed',expiresOn:new Date(now+65000)};},()=>{});
  const calls=Array.from({length:5},()=>get());
  assert.equal(count,0);
  release({accessToken:'fresh',expiresOn:new Date(now+120000)});
  assert.deepEqual((await Promise.all(calls)).map(r=>r.accessToken),Array(5).fill('fresh'));
  now+=29999;assert.equal((await get()).accessToken,'fresh');assert.equal(count,1);
  now++;assert.equal((await get()).accessToken,'fresh');assert.equal(count,1);
  now+=29999;assert.equal((await get()).accessToken,'fresh');assert.equal(count,1);
  now++;assert.equal((await get()).accessToken,'renewed');assert.equal(count,2);
  now+=4999;await get();assert.equal(count,2);
  now++;await get();assert.equal(count,3);
  let uncached=0;
  const short=()=>jobs.acquire('client:other',false,async()=>({accessToken:String(++uncached),expiresOn:new Date(now+60000)}),()=>{});
  await short();await short();assert.equal(uncached,2);
});

test('failed concurrent token refresh clears the pending slot; forced refresh supersedes cached and in-flight tokens',async()=>{
  let count=0,resolveNormal,resolveForce;
  const jobs=new MicrosoftTokenRequests();
  const get=(force,run)=>jobs.acquire('client:account',force,run,()=>{});
  const fail=()=>get(true,async()=>{count++;throw new Error('temporary');});
  await assert.rejects(Promise.all([fail(),fail(),fail()]),/temporary/);assert.equal(count,1);
  await get(false,async force=>{assert.equal(force,true);return {accessToken:'renewed'};});
  const normal=get(false,()=>new Promise(resolve=>{resolveNormal=resolve;}));
  await Promise.resolve();
  const forced=get(true,()=>new Promise(resolve=>{resolveForce=resolve;}));
  const shared=get(false,()=>{throw new Error('must share refresh');});
  const alsoForced=get(true,()=>{throw new Error('must share refresh');});
  await Promise.resolve();
  resolveForce({accessToken:'fresh',expiresOn:new Date(Date.now()+120000)});
  assert.deepEqual((await Promise.all([forced,shared,alsoForced])).map(r=>r.accessToken),['fresh','fresh','fresh']);
  // The original SDK request is deliberately still stalled when the forced
  // refresh succeeds. Every waiting caller must resume with the fresh result.
  assert.equal((await withinMicrosoftAuthDeadline(()=>normal,1000)).accessToken,'fresh');
  resolveNormal({accessToken:'obsolete',expiresOn:new Date(Date.now()+120000)});
  await Promise.resolve();
  assert.equal((await get(false,()=>{throw new Error('fresh cache expected');})).accessToken,'fresh');
  jobs.rejectToken('client:account');
  await assert.rejects(get(false,async force=>{assert.equal(force,true);throw new Error('refresh rejected');}),/refresh rejected/);
  assert.equal((await get(false,async force=>{assert.equal(force,true);return {accessToken:'after-401',expiresOn:new Date(Date.now()+120000)};})).accessToken,'after-401');
});

test('caller timeout keeps an SDK job shared; lock/account invalidation discards late results',async()=>{
  const jobs=new MicrosoftTokenRequests(()=>Date.now(),10);
  let count=0,release;
  const run=()=>{count++;return new Promise(resolve=>{release=resolve;});};
  const get=()=>jobs.acquire('client:account',false,run,()=>{});
  await assert.rejects(get(),e=>e.errorCode==='auth_timeout');
  await assert.rejects(get(),e=>e.errorCode==='auth_timeout');assert.equal(count,1);
  const pending=get();jobs.invalidate();
  release({accessToken:'obsolete',expiresOn:new Date(Date.now()+120000)});
  await assert.rejects(pending,/認証状態が変更/);
  const other=await jobs.acquire('client:other',false,async()=>({accessToken:'new',expiresOn:new Date(Date.now()+120000)}),()=>{});
  assert.equal(other.accessToken,'new');
  const old=await jobs.acquire('client:account',false,async()=>({accessToken:'old account fresh'}),()=>{});
  assert.equal(old.accessToken,'old account fresh');
});

test('a long-lived Graph client asks MSAL for a token for each API request',async()=>{
  const tokens=['first','renewed','latest'];
  const seen=[];let n=0;
  const api=new OneDriveTestClient(async()=>tokens[n++],async(url,init)=>{
    seen.push({url,token:init.headers.Authorization});
    if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'folder1'});
    if(url.includes('/children?'))return Response.json({value:[]});
    throw new Error(`unexpected ${url}`);
  });
  assert.equal(await api.appFolderId(),'folder1');
  assert.deepEqual(await api.listVaultSnapshots(),[]);
  const clone=api.forVaultDataSet('12345678-1234-1234-1234-123456789012');
  assert.equal(await clone.appFolderId(),'folder1');
  assert.deepEqual(seen.map(x=>x.token),['Bearer first','Bearer renewed','Bearer latest']);
});

test('Graph GET 401 renews and retries once, never looping',async()=>{
  const forced=[];const calls=[];
  const api=new OneDriveTestClient(async(refresh=false)=>{forced.push(refresh);return refresh?'renewed':'expired';},async(url,init)=>{
    calls.push(init.headers.Authorization);
    return init.headers.Authorization==='Bearer expired'
      ? Response.json({error:{code:'InvalidAuthenticationToken'}},{status:401})
      : Response.json({id:'safe-folder'});
  });
  assert.equal(await api.appFolderId(),'safe-folder');
  assert.deepEqual(forced,[false,true]);
  assert.deepEqual(calls,['Bearer expired','Bearer renewed']);
});

test('Graph GET remains bounded to one retry even if refreshed credentials are denied',async()=>{
  const forced=[];let attempts=0,unauthorized=0;
  const api=new OneDriveTestClient(async(forceRefresh=false)=>{
    forced.push(forceRefresh);return forceRefresh?'refreshed':'cached';
  },async()=>{
    attempts++;
    return Response.json({error:{code:'InvalidAuthenticationToken'}},{status:401});
  },()=>unauthorized++);
  await assert.rejects(api.appFolderId(),error=>error instanceof GraphError&&error.status===401);
  assert.deepEqual(forced,[false,true]);
  assert.equal(attempts,2);
  assert.equal(unauthorized,1);
});

test('Graph POST/PUT 401 is not retried even with a renewable token; callback signals reauth',async()=>{
  const forced=[];let writes=0,unauthorized=0;
  const api=new OneDriveTestClient(async(refresh=false)=>{forced.push(refresh);return 'token';},async(url,init)=>{
    if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'folder'});
    if(init.method==='POST'){
      writes++;
      return Response.json({error:{code:'InvalidAuthenticationToken'}},{status:401});
    }
    throw new Error('unanticipated request');
  },()=>unauthorized++);
  await assert.rejects(api.writeLiveVault('test-encrypted-file',null),error=>{
    assert.ok(error instanceof GraphError);
    assert.equal(error.status,401);return true;
  });
  assert.equal(writes,1);
  assert.deepEqual(forced,[false,false]);
  assert.equal(unauthorized,1);
});

test('Graph 403 remains a permission error, not a forced token renewal',async()=>{
  let requested=0,unauthorized=0;
  const api=new OneDriveTestClient(async()=>{requested++;return 'token';},async()=>
    Response.json({error:{code:'accessDenied'}},{status:403}),()=>unauthorized++);
  await assert.rejects(api.appFolderId(),error=>{
    assert.ok(error instanceof GraphError);
    assert.equal(error.status,403);
    assert.equal(error.code,'accessDenied');
    return true;
  });
  assert.equal(requested,1);
  assert.equal(unauthorized,0);
});

test('signed content URL uses neither bearer token nor MSAL token callback',async()=>{
  let requested=0, signed=0;
  const read=new OneDriveTestClient(async()=>{requested++;return 'secret-token';},async(url,init)=>{
    if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'folder'});
    if(url.includes('/finance-v1-vault.enc')||url.endsWith('/items/file'))return Response.json({id:'file',eTag:'e1','@microsoft.graph.downloadUrl':'https://blob.example.test/signed'});
    if(url==='https://blob.example.test/signed'){
      signed++;
      assert.equal(init.credentials,'omit');
      assert.equal(init.headers?.Authorization,undefined);
      return new Response('encrypted',{status:200});
    }
    throw new Error(`unexpected ${url}`);
  });
  assert.equal((await read.readLiveVault()).text,'encrypted');
  assert.equal(signed,1);
  assert.equal(requested,3,'only the three Graph metadata GETs require MSAL');
});

test('GitHub Pages ships an isolated MSAL v5 bridge and guarded initial reconnection',()=>{
  const cloud=readFileSync('src/cloud/cloud-settings.ts','utf8');
  const html=readFileSync('public/index.html','utf8');
  const bridge=readFileSync('public/auth-bridge.html','utf8');
  const build=readFileSync('scripts/build-msal.mjs','utf8');
  const entry=readFileSync('public/auth-bridge.js','utf8');
  const main=readFileSync('src/main.ts','utf8');
  assert.match(cloud,/cacheLocation:'localStorage'/);
  assert.match(cloud,/cacheLookupPolicy:refresh\?3:2/);
  assert.doesNotMatch(cloud,/iframeBridgeTimeout/);
  assert.match(cloud,/'timed_out','redirect_bridge_timeout'/);
  assert.match(main,/invalidateMicrosoftTokens\(\)/);
  assert.match(cloud,/redirectUri:redirectUri\(\)/);
  assert.match(cloud,/selectMicrosoftAccount\(all,redirect\?\.account/);
  assert.doesNotMatch(cloud,/getAllAccounts\(\)\[0\]/);
  assert.match(cloud,/await graphClientWithoutRedirect\(\)/);
  const switchHandler=cloud.split("$('cloud-switch-account').addEventListener('click'")[1]?.split("$('cloud-logout').addEventListener('click'")[0]??'';
  assert.match(switchHandler,/handlers\.onLock\('Microsoftアカウントを切替',auth\)/);
  assert.match(switchHandler,/prompt:'select_account'/);
  assert.match(html,/id="cloud-auth-state"/);
  assert.match(html,/id="cloud-switch-account"/);
  assert.match(bridge,/auth-bridge\.js/);
  assert.doesNotMatch(bridge,/main\.js|msal-browser\.bundle\.js/);
  assert.match(entry,/msalRedirectBridge\.broadcastResponseToMainFrame/);
  assert.match(build,/msal-redirect-bridge\.min\.js/);
  // Check the passive-startup behavior rather than requiring the original
  // uninstrumented expression: performance diagnostics may time the same call.
  const startup=main.split('async function startCloud():Promise<void> {')[1]?.split('async function refreshCloud():Promise<void> {')[0]??'';
  assert.match(startup,/graphClientWithoutRedirect\(\)/);
  assert.doesNotMatch(startup,/\b(?:loginRedirect|loginPopup|acquireTokenRedirect|acquireTokenPopup)\s*\(/);
  assert.match(startup,/allowStartupReconnect&&await tryStartupMicrosoftReconnect/);
  assert.match(main,/readBrowserKey\(context\)/);
});

test('silent timeout is retried once before any Graph write, shared acquisition still coalesces',async()=>{
  let tokens=0,writes=0;const jobs=new MicrosoftTokenRequests();
  const provider=async()=> (await jobs.acquire('account',false,async()=>{
    if([1,4].includes(++tokens))throw {errorCode:'iframe_bridge_timeout'};return {accessToken:'fixture-token'};
  },()=>{})).accessToken;
  const api=new OneDriveTestClient(provider,async(url,init)=>{
    if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'folder'});
    if(init.method==='PUT'){writes++;return Response.json({id:'file',eTag:'e1'});}
    throw new Error('unexpected request');
  });
  await Promise.all([provider(),provider()]);assert.equal(tokens,2);
  await api.uploadVaultSnapshot(JSON.stringify({format:'finance-encrypted-backup-v1',meta:{},records:[]}));assert.equal(writes,1);assert.equal(tokens,5);
  const blocked=new OneDriveTestClient(()=>retrySilentTimeout(async()=>{throw {errorCode:'iframe_bridge_timeout'};},()=>{}),async()=>{throw new Error('Graph must not be contacted');});
  await assert.rejects(blocked.uploadVaultSnapshot(JSON.stringify({format:'finance-encrypted-backup-v1',meta:{},records:[]})),e=>e.errorCode==='iframe_bridge_timeout');
});
test('persistent timeout is bounded; interaction and account changes never retry',async()=>{
  const timeout={errorCode:'iframe_bridge_timeout'};let attempts=0;
  await assert.rejects(retrySilentTimeout(async()=>{attempts++;throw timeout;},()=>{}),e=>e===timeout);
  assert.equal(attempts,2);attempts=0;
  await assert.rejects(retrySilentTimeout(async()=>{attempts++;throw {errorCode:'interaction_required'};},()=>{}),e=>e.errorCode==='interaction_required');
  assert.equal(attempts,1);attempts=0;let valid=true;
  await assert.rejects(retrySilentTimeout(async()=>{attempts++;valid=false;throw timeout;},()=>{if(!valid)throw new Error('account changed');}),/account changed/);
  assert.equal(attempts,1);
});

// Missing cache must not let Microsoft choose a different account or resurrect a sign-out.
test('silent SSO verifies the pinned account, refuses missing identity and discards stale results',async()=>{
  const success=async()=>({account:one,accessToken:'fixture-token'});let calls=0;
  const run=()=>{calls++;return success();};
  assert.equal(await restoreMicrosoftSession('',run,()=>{}),null);assert.equal(calls,0);
  assert.equal((await restoreMicrosoftSession(one.homeAccountId,run,()=>{})).account,one);
  const now=Date.now(),jobs=new MicrosoftTokenRequests(()=>now);
  const result={account:one,accessToken:'fixture-restored',expiresOn:new Date(now+3600000)};
  jobs.reuse('one',result);
  let acquired=0;const acquire=async()=>{acquired++;return {...result,accessToken:'fixture-new'};};
  assert.equal((await jobs.acquire('one',false,acquire,()=>{})).accessToken,'fixture-restored');
  assert.equal(acquired,0);
  jobs.rejectToken('one');jobs.reuse('one',result);
  assert.equal((await jobs.acquire('one',false,acquire,()=>{})).accessToken,'fixture-new');assert.equal(acquired,1);
  await assert.rejects(restoreMicrosoftSession(two.homeAccountId,run,()=>{}),{name:'Error',message:'前回使用したMicrosoftアカウントと異なります。'});
  assert.equal(await restoreMicrosoftSession(one.homeAccountId,async()=>({account:one,accessToken:''}),()=>{}),null);
  let signedOut=false;
  await assert.rejects(restoreMicrosoftSession(one.homeAccountId,async()=>{signedOut=true;return success();},()=>{if(signedOut)throw new Error('signed out');}),/signed out/);
  await assert.rejects(withinMicrosoftAuthDeadline(()=>new Promise(()=>{}),5),e=>classifyMicrosoftAuthError(e)==='timeout');
});

test('a late GET 401 for an old bearer reuses a newer valid SDK token without a second forced renewal',async()=>{
  let acquisitions=0,forced=0;
  const jobs=new MicrosoftTokenRequests();
  const provider=async(force=false,rejected)=> (await jobs.acquire('synthetic scope',force,async(refresh)=>{
    acquisitions++;if(refresh)forced++;
    return {accessToken:refresh?'new-token':'old-token',expiresOn:new Date(Date.now()+120000)};
  },()=>{},rejected)).accessToken;
  let releaseLate,lateStarted;
  const started=new Promise(resolve=>lateStarted=resolve),late=new Promise(resolve=>releaseLate=resolve);
  const api=new OneDriveTestClient(provider,async(url,init)=>{
    if(init.headers.Authorization==='Bearer old-token'){
      if(url.includes('late')){lateStarted();await late;}
      return Response.json({error:{code:'InvalidAuthenticationToken'}},{status:401});
    }
    assert.equal(init.headers.Authorization,'Bearer new-token');return Response.json({id:'synthetic'});
  });
  const slow=api.graph('/late');await started;
  await api.graph('/first');releaseLate();await slow;
  assert.equal(forced,1);assert.equal(acquisitions,2);
  await provider(true);assert.equal(forced,2,'explicit forced renewal remains forced');
});

// Exercise the actual local identity gate, without starting MSAL or exporting a key.
test('display identity accepts ordinary URL parameters but rejects OAuth responses and mismatched accounts',async()=>{
 const vm=await import('node:vm');
 const code=readFileSync(new URL('../dist/src/cloud/cloud-settings.js',import.meta.url),'utf8');
 const body=code.slice(code.indexOf('export function localDisplayAccountContext()'),code.indexOf('export function activeMicrosoftAccountId()')).replace('export function','function');
 const id='78a9834b-ab02-4123-ad31-37ad28ee2050';
 const ctx={URLSearchParams,location:{search:'',hash:''},localStorage:{getItem:()=>id},CLIENT_KEY:'fixture',validId:v=>v===id,$:()=>({value:id}),priorAccountId:()=> 'pinned',msal:null,activeId:id,authState:'checking',selectedAccount:null};
 vm.createContext(ctx);vm.runInContext(body+'\nthis.read=localDisplayAccountContext;',ctx);
 for(const [search,hash] of [['',''],['?v=2.8.0',''],['?utm_source=fixture','#home'],['?view=home','#summary'],['?error=display&response=compact','#home']]){
  ctx.location={search,hash};assert.equal(ctx.read()?.homeAccountId,'pinned');
 }
 for(const [search,hash] of [['?code=fixture&state=fixture',''],['','#code=fixture&state=fixture'],['?error=access_denied&state=fixture',''],['','#access_token=fixture']]){
  ctx.location={search,hash};assert.equal(ctx.read(),null);
 }
 ctx.location={search:'?v=2.8.0',hash:''};ctx.msal={};ctx.selectedAccount={homeAccountId:'different'};assert.equal(ctx.read(),null);
 ctx.selectedAccount={homeAccountId:'pinned'};assert.equal(ctx.read()?.homeAccountId,'pinned');ctx.authState='mismatch';assert.equal(ctx.read(),null);
 ctx.authState='temporary';ctx.selectedAccount=null;assert.equal(ctx.read()?.homeAccountId,'pinned');ctx.priorAccountId=()=>'';assert.equal(ctx.read(),null);
 ctx.priorAccountId=()=> 'pinned';ctx.localStorage.getItem=()=> 'other';assert.equal(ctx.read(),null);
});
