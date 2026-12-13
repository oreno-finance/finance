import {forgetDisplayCache,notifyOtherFinanceTabs,setManualLock} from './remembered-browser.js';
import { traceFinanceOperation, measureFinancePhase } from './performance-diagnostics.js';
import {requestConfirmation,confirmationPending,type ConfirmationOptions} from '../ui/modal.js';
import { OneDriveTestClient, GraphError } from './onedrive-api.js';
import { clearPasswordField } from '../ui/password-fields.js';
import { showActivity, simpleActivity } from '../ui/activity-feedback.js';
import { diagnoseVaultFiles } from './vault-diagnostics.js';
import { classifyMicrosoftAuthError, selectMicrosoftAccount, MicrosoftTokenRequests, MicrosoftAccountMismatchError, withinMicrosoftAuthDeadline, restoreMicrosoftSession, type MicrosoftAuthFailure } from './msal-auth.js';
const CLIENT_KEY='finance-onedrive-public-client-id-v1';
const ACCOUNT_KEY='finance-msal-selected-account-v1:';
const STARTUP_RECONNECT_KEY='finance-msal-startup-reconnect-v1';
const SCOPES=['Files.ReadWrite.AppFolder'];
interface MsalAccount {homeAccountId:string;username?:string}
interface MsalResult {account:MsalAccount|null;accessToken:string;expiresOn?:Date|null;scopes?:string[];state?:string}
interface MsalInstance {
  initialize():Promise<void>;handleRedirectPromise():Promise<MsalResult|null>;
  getAllAccounts():MsalAccount[];getActiveAccount():MsalAccount|null;setActiveAccount(a:MsalAccount|null):void;
  loginRedirect(r:{scopes:string[];prompt?:string;loginHint?:string;state?:string}):Promise<void>;
  acquireTokenSilent(r:{scopes:string[];account:MsalAccount;forceRefresh?:boolean;cacheLookupPolicy?:number}):Promise<MsalResult>;
  ssoSilent(r:{scopes:string[]}):Promise<MsalResult>;
  acquireTokenPopup(r:{scopes:string[];account:MsalAccount}):Promise<MsalResult>;
  logoutRedirect(r:{account:MsalAccount;postLogoutRedirectUri:string}):Promise<void>;
}
interface MsalModule {PublicClientApplication:new(config:object)=>MsalInstance}
const $=<T extends HTMLElement>(id:string):T=>{const node=document.getElementById(id);if(!node)throw new Error(`Missing cloud element #${id}`);return node as T;};
// MSAL v5 needs a dedicated static redirect bridge. The app itself must not
// execute inside a silent-auth iframe or popup.
const appUri=()=>window.location.origin+window.location.pathname;
const redirectUri=()=>new URL('auth-bridge.html',new URL('./',window.location.href)).href;
const validId=(v:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim());
let msal:MsalInstance|null=null;
let selectedAccount:MsalAccount|null=null;
let initializing:Promise<MsalInstance>|null=null;
let activeId='';let busy=false;
let onConnectionStateChange:(()=>void)|undefined;
let retryConnectionAction:(()=>Promise<void>)|undefined;
let reauthenticateAction:(()=>Promise<void>)|undefined;
export function retryMicrosoftConnection():void {void retryConnectionAction?.();}
export function reauthenticateMicrosoft():void {void reauthenticateAction?.();}
let settingsRecoveryAction:(()=>Promise<void>)|undefined;
/** Reconcile the sent operation, independently of the current input. */
export function offerSettingsDraftRecovery(anchor:HTMLElement):()=>void {
  const button=document.createElement('button');button.type='button';button.className='secondary-action';button.dataset.settingsRecovery='';
  button.textContent=reauthenticationRequired?'再認証して保存結果を確認':'保存結果を確認';
  const remove=()=>button.remove();anchor.after(button);
  button.addEventListener('click',()=>{void settingsRecoveryAction?.();});return remove;
}
export function cloudConnectionPending():boolean {return busy||authState==='checking';}
type AuthState='checking'|'connected'|'temporary'|'reauth'|'not-connected'|'restore'|'mismatch';
let authState:AuthState='not-connected';
let reauthenticationRequired=false;
export type CloudIssueKind='checking'|'connected'|'not-connected'|'network'|'reauth'|'restore'|'mismatch'|'unknown';
type FailureStage='initialize'|'silent-sso'|'silent-token'|'graph'|'startup';
let lastAuthIssue:{stage:FailureStage;kind:MicrosoftAuthFailure;code:string;httpStatus:number|null}|null=null;
function safeCode(error:unknown):string {
  if(!error||typeof error!=='object')return 'unavailable';
  const data=error as {errorCode?:unknown;subError?:unknown;name?:unknown};
  const code=typeof data.errorCode==='string'?data.errorCode:typeof data.name==='string'?data.name:'';
  const known=new Set(['interaction_required','login_required','consent_required','no_tokens_found',
    'no_account_error','refresh_token_expired','invalid_grant','user_login_required','network_error','failed_to_fetch',
    'temporarily_unavailable','service_unavailable','monitor_window_timeout','iframe_bridge_timeout','auth_timeout',
    'timed_out','redirect_bridge_timeout','popup_relay_timeout','native_handshake_timeout',
    'AuthError','BrowserAuthError','ServerError','InteractionRequiredAuthError','GraphError']);
  const sub=typeof data.subError==='string'&&known.has(data.subError)?data.subError:'';
  return known.has(code)?(sub&&sub!==code?`${code} / ${sub}`:code):sub||'unavailable';
}
function rememberFailure(error:unknown,stage:FailureStage,kind:MicrosoftAuthFailure=classifyMicrosoftAuthError(error)):void {
  const status=error instanceof GraphError?error.status:null;
  lastAuthIssue={stage,kind,code:safeCode(error),httpStatus:status};
}
/** Redacted diagnostic metadata. No account names, tokens, URLs, request bodies or response text. */
export function cloudAuthDiagnostic():string {
  const v=lastAuthIssue;
  return v?`段階: ${v.stage}\n分類: ${v.kind}\nエラーコード: ${v.code}\nHTTP: ${v.httpStatus??'なし'}`:'診断対象の接続エラーはありません。';
}
export function cloudConnectionNotice():{kind:CloudIssueKind;message:string} {
  if((authState==='temporary'||authState==='reauth')&&typeof navigator!=='undefined'&&navigator.onLine===false)return {kind:'network',message:'ネットワークに接続できません。通信状態を確認してください'};
  if(authState==='restore')return {kind:'restore',message:'保存済みの認証状態を復旧できませんでした'};
  if(authState==='mismatch')return {kind:'mismatch',message:'前回使用したMicrosoftアカウントを確認できません'};
  if(authState==='reauth')return {kind:'reauth',message:'Microsoftの認証が必要です。再接続してください'};
  if(authState==='temporary')return lastAuthIssue?.kind==='network'||lastAuthIssue?.kind==='timeout'||lastAuthIssue?.kind==='server'
    ?{kind:'network',message:'Microsoftに接続できません。通信状態を確認してください'}
    :{kind:'unknown',message:'接続を確認できません。診断情報を表示できます'};
  if(authState==='checking')return {kind:'checking',message:'OneDriveの接続状態を確認しています…'};
  if(authState==='connected')return {kind:'connected',message:'Microsoftアカウントに接続済みです'};
  return {kind:'not-connected',message:'Microsoftアカウントで接続してください'};
}
class NoMicrosoftAccountError extends Error {}
/** Keep Graph/API failures separate from MSAL failures; only startup may recover a rejected token. */
export function recordCloudConnectionFailure(error:unknown):void {
  if(error instanceof NoMicrosoftAccountError||authState==='restore'||authState==='mismatch'||
    ((lastAuthIssue?.stage==='initialize'||lastAuthIssue?.stage==='silent-token'||lastAuthIssue?.stage==='silent-sso')&&(authState==='temporary'||authState==='reauth')))return;
  const httpStatus=error instanceof GraphError?error.status:null;
  const kind:MicrosoftAuthFailure=httpStatus===401?'interaction':httpStatus===408||httpStatus===429||
    (httpStatus!==null&&httpStatus>=500)?'server':classifyMicrosoftAuthError(error);
  rememberFailure(error,'graph',kind);
  reauthenticationRequired=kind==='interaction';authState=reauthenticationRequired?'reauth':'temporary';updateUi();
}

// MSAL v5 CacheLookupPolicy: AccessTokenAndRefreshToken=2, RefreshToken=3.
// Do not fall back to a hidden iframe when the refresh token has expired.
// The existing guarded reconnect handles an explicit interaction-required error.
const tokenRequests=new MicrosoftTokenRequests<MsalResult>(()=>Date.now(),8000);
/** Invalidate only Finance memory, not the SDK account or remembered vault key. */
export function invalidateMicrosoftTokens():void {tokenRequests.invalidate();}
// Empty selector is an explicit sign-out; null means no previous connection.
// Do not remove the sign-out marker until a successful explicit sign-in returns.
function priorAccountId(clientId:string):string|null|undefined {
  try{return window.localStorage.getItem(ACCOUNT_KEY+clientId);}catch{return undefined;}
}
const account=():MsalAccount|null=>{
  const pinned=activeId?priorAccountId(activeId):null;
  return pinned===''||pinned&&pinned!==selectedAccount?.homeAccountId?null:selectedAccount;
};
function rememberAccount(clientId:string,selected:MsalAccount):void {
  // homeAccountId is an opaque account selector, never a password or token.
  try{window.localStorage.setItem(ACCOUNT_KEY+clientId,selected.homeAccountId);}catch{/* storage denied */}
}
function authStateText():string {return cloudConnectionNotice().message;}

export const MICROSOFT_AUTH_TIMEOUT_MESSAGE='Microsoft認証が時間内に完了しませんでした。Microsoftで再認証してください。';

function authErrorMessage(kind:MicrosoftAuthFailure):string {
  switch(kind){
    case 'interaction': return 'Microsoftアカウントの再認証が必要です。';
    case 'network': return 'ネットワークに接続できません。接続を確認して再試行してください。';
    case 'timeout': return MICROSOFT_AUTH_TIMEOUT_MESSAGE;
    case 'server': return 'Microsoft認証サービスに一時的な障害があります。再試行してください。';
    default: return 'Microsoft認証を確認できませんでした。接続状態を確認してください。';
  }
}
function status(text:string,kind:'ok'|'error'|'neutral'='neutral') {
  const el=$('cloud-status');
  el.textContent='';
  el.className='cloud-status hidden';
  if(text)simpleActivity(text,kind==='error');
}
function updateUi():void {
  const id=$<HTMLInputElement>('cloud-client-id').value.trim();const connected=!!account()&&activeId===id;
  $('cloud-save-id').toggleAttribute('disabled',busy); // Autofill may set the value without an input event; validate on submit.
  // A cached MSAL account is not proof of a working token or the intended OneDrive account.
  // Keep explicit reconnect available even if the cached account looks connected.
  $('cloud-login').toggleAttribute('disabled',busy);
  $('cloud-reauth').toggleAttribute('disabled',busy||!validId(id));
  const diagnostic=$('cloud-auth-diagnostic');diagnostic.textContent=cloudAuthDiagnostic();diagnostic.hidden=!lastAuthIssue;
  // Recovery remains available in failure states and through account switching,
  // without competing with the normal vault actions on a healthy connection.
  const requiresAuth=['reauth','mismatch','restore'].includes(cloudConnectionNotice().kind);
  $('cloud-login').classList.toggle('hidden',connected&&authState==='connected'||requiresAuth);
  $('cloud-reauth').classList.toggle('hidden',!requiresAuth);
  $('cloud-switch-account').toggleAttribute('disabled',busy);
  $('cloud-login').textContent=authState==='temporary'||connected?'通信再試行':'Microsoft接続';
  const localDisplay=!!localDisplayAccountContext();
  $('cloud-logout').toggleAttribute('disabled',busy||(!connected&&!localDisplay));
  $('cloud-logout').hidden=!connected&&!localDisplay;
  $('cloud-folder-check').toggleAttribute('disabled',busy||!connected);
  $('cloud-lock-check').toggleAttribute('disabled',busy||!connected);
  $('cloud-lock-recover').toggleAttribute('disabled',busy||!connected);
  $('cloud-vault-diagnose').toggleAttribute('disabled',busy||!connected);
  $('cloud-diagnostic-copy').toggleAttribute('disabled',busy||!$('cloud-diagnostic-report').textContent?.trim());
  $('cloud-account').textContent=connected?(account()?.username||''):'';
  $('cloud-account').hidden=!$('cloud-account').textContent;
  const state=$('cloud-auth-state');state.textContent=authState==='connected'?'接続済み':authState==='checking'?'確認中':authState==='not-connected'?'未接続':authStateText();
  state.dataset.state=authState;
  for(const button of document.querySelectorAll<HTMLButtonElement>('[data-settings-recovery]')){button.disabled=busy||!connected;button.textContent=reauthenticationRequired?'再認証して保存結果を確認':'保存結果を確認';}
  onConnectionStateChange?.();
}
async function ensureMsal():Promise<MsalInstance> {
  const id=$<HTMLInputElement>('cloud-client-id').value.trim();
  if(!validId(id))throw new Error('Microsoft Entraで取得したClient IDを設定してください。');
  if(msal&&activeId===id)return msal;
  if(initializing){
    let instance:MsalInstance;try{instance=await initializing;}
    catch(error){throw new Error(authErrorMessage(classifyMicrosoftAuthError(error)),{cause:error});}
    if(activeId!==id)throw new Error('Microsoftの接続設定が変更されました。再接続してください。');return instance;
  }
  const previous=priorAccountId(id);
  const guard=()=>{if($<HTMLInputElement>('cloud-client-id').value.trim()!==id||priorAccountId(id)!==previous)throw new Error('Microsoftの接続設定が変更されました。再接続してください。');};
  authState='checking';updateUi();
  initializing=(async()=>{
    let lib:MsalModule;
    try {const url=new URL('../../vendor/msal/msal-browser.bundle.js',import.meta.url).href;lib=await withinMicrosoftAuthDeadline(()=>import(url),8000) as MsalModule;guard();}
    catch {throw new Error('認証機能を読み込めませんでした。ページを再読み込みしてください。');}
    const instance=new lib.PublicClientApplication({
      auth:{clientId:id,authority:'https://login.microsoftonline.com/consumers',redirectUri:redirectUri(),postLogoutRedirectUri:appUri(),navigateToLoginRequestUrl:false},
      cache:{cacheLocation:'localStorage'},
    });
    let redirect:MsalResult|null;
    try{await measureFinancePhase('auth.initialize',()=>withinMicrosoftAuthDeadline(()=>instance.initialize(),8000));guard();redirect=await measureFinancePhase('auth.redirect',()=>withinMicrosoftAuthDeadline(()=>instance.handleRedirectPromise(),8000));guard();if(redirect){try{sessionStorage.setItem(STARTUP_RECONNECT_KEY,'1');}catch{/* No automatic recovery without storage. */}}}
    catch(error){guard();const kind=classifyMicrosoftAuthError(error);rememberFailure(error,'initialize',kind);authState=kind==='timeout'||kind==='network'||kind==='server'?'temporary':'restore';updateUi();throw error;}
    const all=instance.getAllAccounts();
    // A previous sign-out cannot be undone by a delayed redirect from an older
    // connection. An explicit connection made after sign-out carries this state.
    const redirected=redirect?.account??null;
    const rejectedRedirect=!!redirected&&(
      previous===''&&redirect?.state!=='finance-signed-out-connect'||
      previous!==''&&redirect?.state==='finance-signed-out-connect'||
      !!previous&&redirected.homeAccountId!==previous&&redirect?.state!=='finance-switch');
    let active=!rejectedRedirect&&(redirected||previous!==''&&previous!==undefined)
      ?selectMicrosoftAccount(all,redirect?.account??null,previous||null,instance.getActiveAccount()):null;
    let restored:MsalResult|null=null;
    let failed=false;
    if(!active&&previous&&!rejectedRedirect){
      try{restored=await restoreMicrosoftSession(previous,()=>measureFinancePhase('auth.sso',()=>instance.ssoSilent({scopes:SCOPES})),guard);active=restored?.account??null;}
      catch(error){
        guard();failed=true;
        const kind=classifyMicrosoftAuthError(error);rememberFailure(error,'silent-sso',kind);
        reauthenticationRequired=kind==='interaction'||kind==='timeout';authState=error instanceof MicrosoftAccountMismatchError?'mismatch':reauthenticationRequired?'reauth':'temporary';
      }
    }
    guard();
    const mismatched=!!previous&&!active&&!failed&&!!redirected&&redirected.homeAccountId!==previous;
    if(previous&&!active&&!failed&&!mismatched){failed=true;rememberFailure({errorCode:'no_account_error'},'silent-sso','interaction');reauthenticationRequired=true;authState='reauth';}
    if(mismatched)rememberFailure({name:'AccountMismatch'},'initialize','unknown');
    instance.setActiveAccount(active);
    selectedAccount=active;
    if(active)rememberAccount(id,active);
    invalidateMicrosoftTokens();msal=instance;activeId=id;
    if(active)reuseSessionToken(id,active,restored??(!rejectedRedirect?redirect:null));
    if(!failed){const delayed=lastAuthIssue?.stage==='initialize'&&lastAuthIssue.kind==='timeout';reauthenticationRequired=false;lastAuthIssue=mismatched||delayed?lastAuthIssue:null;authState=active?(delayed?'temporary':'checking'):mismatched?'mismatch':'not-connected';}
    return instance;
  })().finally(()=>{initializing=null;});
  try{return await initializing;}
  catch(error){guard();const kind=classifyMicrosoftAuthError(error);if((authState as AuthState)!=='restore'){rememberFailure(error,'initialize',kind);authState=kind==='timeout'||kind==='network'||kind==='server'?'temporary':'restore';updateUi();}throw new Error(authErrorMessage(kind),{cause:error});}

}
/** Only the same MSAL instance's Graph AppFolder grant can seed the cache. */
function reuseSessionToken(id:string,user:MsalAccount,result:MsalResult|null):void {
  if(result?.account?.homeAccountId!==user.homeAccountId||!result.scopes)return;
  const scopes=result.scopes.map(scope=>scope.toLowerCase());
  if(!SCOPES.every(scope=>scopes.includes(scope.toLowerCase())||scopes.includes(`https://graph.microsoft.com/${scope.toLowerCase()}`)))return;
  tokenRequests.reuse(`${id}:${user.homeAccountId}`,result);
}
/** Validate the returned account before the expiry-bound cache can retain it. */
async function acquireAccountToken(instance:MsalInstance,user:MsalAccount,forceRefresh:boolean,guard:()=>void,rejectedToken?:string):Promise<MsalResult> {
  return tokenRequests.acquire(`${activeId}:${user.homeAccountId}`,forceRefresh,async(refresh)=>{
    const result=await measureFinancePhase(refresh?'auth.force-token':'auth.silent-token',()=>instance.acquireTokenSilent({scopes:SCOPES,account:user,cacheLookupPolicy:refresh?3:2,...(refresh?{forceRefresh:true}:{})}));
    if(result.account?.homeAccountId!==user.homeAccountId||!result.accessToken)
      throw new MicrosoftAccountMismatchError('同じMicrosoftアカウントで再認証してください。編集中の内容は保持しています。');
    return result;
  },guard,rejectedToken);
}

async function silentToken(instance:MsalInstance,user:MsalAccount,forceRefresh=false,rejectedToken?:string):Promise<string> {
  const id=activeId;
  const guard=()=>{if(msal!==instance||activeId!==id||account()?.homeAccountId!==user.homeAccountId||
    priorAccountId(id)===''||$<HTMLInputElement>('cloud-client-id').value.trim()!==id)
    throw new Error('Microsoftアカウントが切り替わりました。再接続してください。');};
  guard();
  // Capture the epoch after acquisition starts (the first context binding can increment it).
  const pending=acquireAccountToken(instance,user,forceRefresh,guard,rejectedToken),epoch=tokenRequests.generation();
  const check=()=>{guard();if(epoch!==tokenRequests.generation())throw new Error('Microsoftの認証状態が変更されました。再試行してください。');};
  let result:MsalResult;
  try{result=await pending;}
  catch(error){
    check();
    const kind=error instanceof MicrosoftAccountMismatchError?'interaction':classifyMicrosoftAuthError(error);
    rememberFailure(error,'silent-token',kind);
    reauthenticationRequired=kind==='interaction'||kind==='timeout';authState=reauthenticationRequired?'reauth':'temporary';updateUi();
    throw new Error(authErrorMessage(kind),{cause:error});
  }
  check();
  if(authState!=='connected'||reauthenticationRequired||lastAuthIssue){reauthenticationRequired=false;lastAuthIssue=null;authState='connected';updateUi();}
  return result.accessToken;
}

/** Reuse the same pinned-account redirect as manual reconnection. */
async function reconnectPinnedAccount(instance:MsalInstance,current:MsalAccount|null):Promise<void> {
  const pinned=priorAccountId(activeId);
  if(navigator.onLine===false)throw new Error(authErrorMessage('network'));
  if(!pinned||current&&current.homeAccountId!==pinned)throw new Error('前回使用したMicrosoftアカウントを確認できません。');
  // Explicit reconnects also consume the startup budget, including cancelled OAuth returns.
  try{sessionStorage.setItem(STARTUP_RECONNECT_KEY,'1');}catch{/* Explicit user action is still available. */}
  invalidateMicrosoftTokens();
  await instance.loginRedirect({scopes:SCOPES,state:'finance-reconnect',...(current?.username?{loginHint:current.username}:!current?{prompt:'select_account'}:{})});
}
/** One top-level recovery attempt per unsuccessful startup chain, including the
 * OAuth return page. Never redirect from data operations or abandon a draft. */
export async function tryStartupMicrosoftReconnect(canNavigate:()=>boolean):Promise<boolean> {
  const instance=msal,id=activeId,current=account(),pinned=priorAccountId(id),issue=lastAuthIssue;
  if(busy||!instance||!pinned||!issue||navigator.onLine===false||
    (authState!=='temporary'&&authState!=='reauth')||
    (issue.kind!=='interaction'&&issue.kind!=='timeout')||
    (issue.stage!=='silent-token'&&issue.stage!=='silent-sso'&&!(issue.stage==='graph'&&issue.httpStatus===401))||
    (issue.stage==='silent-token'&&current?.homeAccountId!==pinned)||
    (current&&current.homeAccountId!==pinned)||!canNavigate())return false;
  // A tab-local marker contains no identity or token. If storage is unavailable,
  // leave recovery manual rather than risk an unbounded redirect loop.
  try{
    if(localStorage.getItem(CLIENT_KEY)!==id||$<HTMLInputElement>('cloud-client-id').value.trim()!==id||
      sessionStorage.getItem(STARTUP_RECONNECT_KEY)!==null)return false;
    sessionStorage.setItem(STARTUP_RECONNECT_KEY,'1');
  }catch{return false;}
  const previousState=authState;
  busy=true;authState='checking';updateUi();
  try{
    if(!canNavigate()||msal!==instance||activeId!==id||priorAccountId(id)!==pinned||
      account()?.homeAccountId!==current?.homeAccountId||$<HTMLInputElement>('cloud-client-id').value.trim()!==id||
      localStorage.getItem(CLIENT_KEY)!==id)return false;
    await reconnectPinnedAccount(instance,current);
    return true;
  }catch(error){
    // A rejected redirect is not a successful reconnection. Keep the existing
    // manual controls and the one-attempt marker, with a redacted diagnosis.
    if(msal===instance&&activeId===id&&priorAccountId(id)===pinned){
      const kind=classifyMicrosoftAuthError(error);rememberFailure(error,'initialize',kind);
      if(kind==='network'||kind==='server'){reauthenticationRequired=false;authState='temporary';}
    }
    return false;
  }finally{
    busy=false;
    if(authState==='checking'&&msal===instance&&activeId===id&&priorAccountId(id)===pinned)authState=previousState;
    updateUi();
  }
}
/** Reset the redirect budget only after a successful startup connection. */
export function completeStartupMicrosoftReconnect():void {
  try{sessionStorage.removeItem(STARTUP_RECONNECT_KEY);}catch{/* manual recovery remains available */}
}
/** No redirect from data operations, including Graph reads and writes. */
export async function graphClientWithoutRedirect():Promise<OneDriveTestClient> {
  const instance=await ensureMsal();const selected=account();
  if(!selected){
    if(priorAccountId(activeId)===''){authState='not-connected';reauthenticationRequired=false;lastAuthIssue=null;}
    else if(authState==='connected'||authState==='checking'){authState='reauth';reauthenticationRequired=true;rememberFailure({errorCode:'no_account_error'},'silent-sso','interaction');}
    updateUi();throw new NoMicrosoftAccountError(cloudConnectionNotice().message);
  }
  const clientId=activeId;
  const provider=async(forceRefresh=false,rejectedToken?:string):Promise<string>=>{
    if(clientId!==activeId||account()?.homeAccountId!==selected.homeAccountId)
      throw new Error('Microsoftアカウントが切り替わりました。データをロックして再接続してください。');
    const token=await silentToken(instance,selected,forceRefresh,rejectedToken);
    if(clientId!==activeId||account()?.homeAccountId!==selected.homeAccountId)
      throw new Error('Microsoftアカウントが切り替わりました。データをロックして再接続してください。');
    return token;
  };
  await provider();
  return new OneDriveTestClient(provider,undefined,()=>{
    if(msal!==instance||activeId!==clientId||account()?.homeAccountId!==selected.homeAccountId)return;
    tokenRequests.rejectToken(`${clientId}:${selected.homeAccountId}`);reauthenticationRequired=true;authState='reauth';updateUi();
  });
}
/** Kept for existing callers. No unattended redirects from financial operations. */
export async function graphClient():Promise<OneDriveTestClient> {
  return graphClientWithoutRedirect();
}
/** Local display identity only. Never grants Graph or vault write access.
 * Normal navigation parameters do not change this identity. Only an OAuth
 * response must wait for MSAL to resolve the account. */
export function localDisplayAccountContext():{clientId:string;homeAccountId:string}|null {
  try{
    const id=$<HTMLInputElement>('cloud-client-id').value.trim();
    if(!validId(id)||localStorage.getItem(CLIENT_KEY)!==id)return null;
    const oauthResponse=(value:string)=>{
      const params=new URLSearchParams(value.replace(/^[?#]+/,''));
      return params.has('code')||params.has('access_token')||params.has('id_token')||params.has('error_description')||
        params.has('state')&&(params.has('error')||params.has('response'));
    };
    if(oauthResponse(location.search)||oauthResponse(location.hash))return null;
    const pinned=priorAccountId(id);
    if(!pinned||pinned.length>512)return null;
    if(msal&&activeId===id&&(authState==='mismatch'||selectedAccount&&selectedAccount.homeAccountId!==pinned))return null;
    return {clientId:id,homeAccountId:pinned};
  }catch{return null;}
}
/** Stable MSAL account identity for local key binding; never persist its raw value. */
export function activeMicrosoftAccountId():string|null {
  const id=$<HTMLInputElement>('cloud-client-id').value.trim();
  return msal&&activeId===id?(account()?.homeAccountId??null):null;
}

export type CloudConnectPrompt = 'setup' | 'connect' | 'reconnect' | null;
/** Only offer login after the account state is known; network failures are not sign-out. */
export function cloudConnectPrompt():CloudConnectPrompt {
  const id=$<HTMLInputElement>('cloud-client-id').value.trim();
  if(!validId(id))return 'setup';
  if(!msal||activeId!==id)return null;
  if(reauthenticationRequired||authState==='mismatch'||authState==='restore')return 'reconnect';
  if(!account())return authState==='temporary'?null:'connect';
  return null;
}
export interface CloudHandlers {onConnectionStateChange?():void;hasUnsavedChanges():boolean;canNavigate?():boolean|Promise<boolean>;recoveryPending?():boolean;runRecoveryAuthentication?(run:()=>Promise<void>):Promise<void>;confirmationContext():()=>boolean;onRecoverSaveLock(approve:(createdAt:string|null)=>Promise<boolean>,purpose?:'settings'):Promise<'absent'|'cancelled'|'released'|'refreshed'|'refresh-failed'>;onRefresh():Promise<boolean|void>;onLock(label?:string,auth?:()=>boolean):boolean|Promise<boolean>;onChangePassphrase(current:string,next:string,onProgress:(message:string)=>void):Promise<void>;onCleanupPreview():Promise<{generationCount:number;legacyFolderCount:number;unreferencedOriginalCount:number;legacyV1Count:number;snapshots:Array<{id:string;name:string;createdDateTime:string}>}>;onCleanupDelete(which:{oldGenerations:boolean;unreferencedOriginals:boolean;unversionedFolders:boolean;legacyV1:boolean;snapshotIds:string[]},onProgress:(message:string)=>void):Promise<number>}
export function initCloudSettings(handlers:CloudHandlers):void {
  onConnectionStateChange=handlers.onConnectionStateChange;
  let id='';try{id=localStorage.getItem(CLIENT_KEY)??'';}catch{ /* private browsing */ }
  $<HTMLInputElement>('cloud-client-id').value=id;
  $<HTMLInputElement>('cloud-redirect-uri').value=redirectUri();
  $<HTMLInputElement>('cloud-client-id').addEventListener('input',()=>{invalidateMicrosoftTokens();updateUi();});
  window.addEventListener('storage',event=>{if(event.key===null||event.key===CLIENT_KEY||event.key?.startsWith(ACCOUNT_KEY)){invalidateMicrosoftTokens();onConnectionStateChange?.();}});
  const confirmationOwner={};
  function authContext():()=>boolean {
    const instance=msal,id=activeId,user=account()?.homeAccountId,pinned=priorAccountId(id),input=$<HTMLInputElement>('cloud-client-id').value.trim(),stored=localStorage.getItem(CLIENT_KEY);
    return ()=>instance===msal&&id===activeId&&user===account()?.homeAccountId&&pinned===priorAccountId(id)&&input===$<HTMLInputElement>('cloud-client-id').value.trim()&&stored===localStorage.getItem(CLIENT_KEY);
  }
  // A redirect reloads the page and destroys in-memory drafts and recovery plans.
  // Reauthenticate only the existing account, in a user-initiated popup.
  async function recoverAuthentication(instance:MsalInstance,current:MsalAccount|null):Promise<boolean> {
    const recovering=!!handlers.recoveryPending?.();
    if(!current){if(recovering)throw new Error('保存結果未確認の保管庫と同じアカウントを確認してください。');return false;}
    // With no draft or uncertain save, an explicit top-level reconnect can
    // recover from a failing iframe/popup bridge just as in Payroll.
    if(!recovering&&!handlers.hasUnsavedChanges()&&reauthenticationRequired)return false;
    if(!handlers.runRecoveryAuthentication)throw new Error('再認証を開始できません。');
    const auth=authContext(),valid=handlers.confirmationContext();
    await handlers.runRecoveryAuthentication(async()=>{
      let result:MsalResult;
      const guard=()=>{if(!auth()||!valid())throw new Error('同じMicrosoftアカウントで再認証してください。編集中の内容は保持しています。');};
      try{
        // A user who explicitly requests reauthentication after a known timeout
        // should not have to wait through the same failed silent flow again.
        if(lastAuthIssue?.stage==='silent-token'&&lastAuthIssue.kind==='timeout')throw {errorCode:'auth_timeout'};
        result=await acquireAccountToken(instance,current,true,guard);
      }catch(error){
        guard();
        if(error instanceof MicrosoftAccountMismatchError)throw error;
        const kind=classifyMicrosoftAuthError(error);
        if(kind!=='interaction'&&kind!=='timeout'){
          rememberFailure(error,'silent-token',kind);reauthenticationRequired=false;authState='temporary';updateUi();
          throw new Error(authErrorMessage(kind),{cause:error});
        }
        invalidateMicrosoftTokens();
        try{result=await instance.acquireTokenPopup({scopes:SCOPES,account:current});}
        catch(error){guard();rememberFailure(error,'silent-token');updateUi();throw new Error('再認証を完了できませんでした。ポップアップを許可して再試行してください。編集中の内容は保持しています。');}
      }
      if(!auth()||!valid()||!result.accessToken||result.account?.homeAccountId!==current.homeAccountId)
        throw new Error('同じMicrosoftアカウントで再認証してください。編集中の内容は保持しています。');
      reuseSessionToken(activeId,current,result);
      reauthenticationRequired=false;lastAuthIssue=null;authState='connected';updateUi();
      status(recovering?'再認証しました。保存結果を確認して再開してください。':'再認証しました。編集内容を保持しています。','ok');
    });
    return true;
  }
  // Explicit retry may restore a missing account without leaving the page.
  // No automatic repetition after a failed startup and no SSO after sign-out.
  async function retryMissingAccount(instance:MsalInstance):Promise<void> {
    const id=activeId,expected=priorAccountId(id),valid=handlers.confirmationContext();
    if(account()||!expected)return;
    const guard=()=>{if(msal!==instance||activeId!==id||$<HTMLInputElement>('cloud-client-id').value.trim()!==id||priorAccountId(id)!==expected||!valid())throw new Error('Microsoftの接続設定が変更されました。再接続してください。');};
    authState='checking';updateUi();
    let restored:MsalResult|null;
    try{restored=await restoreMicrosoftSession(expected,()=>instance.ssoSilent({scopes:SCOPES}),guard);}
    catch(error){
      try{guard();}catch(changed){authState=priorAccountId(id)===''?'not-connected':'restore';reauthenticationRequired=false;updateUi();throw changed;}
      const kind=classifyMicrosoftAuthError(error);rememberFailure(error,'silent-sso',kind);
      reauthenticationRequired=kind==='interaction'||kind==='timeout';authState=error instanceof MicrosoftAccountMismatchError?'mismatch':reauthenticationRequired?'reauth':'temporary';updateUi();
      if(error instanceof MicrosoftAccountMismatchError)return;
      if(kind==='network'||kind==='server'||kind==='unknown')throw new Error(authErrorMessage(kind),{cause:error});
      return;
    }
    if(!restored?.account){authState='reauth';reauthenticationRequired=true;rememberFailure({errorCode:'no_account_error'},'silent-sso','interaction');updateUi();return;}
    guard();invalidateMicrosoftTokens();instance.setActiveAccount(restored.account);selectedAccount=restored.account;reuseSessionToken(id,restored.account,restored);
    authState='checking';reauthenticationRequired=false;lastAuthIssue=null;updateUi();
  }
  function redirectState(switching=false):string {
    const pinned=priorAccountId(activeId);
    return pinned===''?'finance-signed-out-connect':switching?'finance-switch':pinned?'finance-reconnect':'finance-connect';
  }
  async function confirmAction(options:Omit<ConfirmationOptions,'owner'>):Promise<boolean> {
    const auth=authContext(),valid=handlers.confirmationContext();
    return await requestConfirmation({...options,owner:confirmationOwner})&&auth()&&valid();
  }
  async function action(fn:()=>Promise<void>,onError?:(reason:string)=>void):Promise<void> {
    return traceFinanceOperation('connection',async()=>{
    if(busy||confirmationPending())return;busy=true;updateUi();
    try{await fn();}catch(error){const reason=error instanceof Error?error.message:'不明なエラー';if(onError)onError(reason);else status(reason,'error');}
    finally{busy=false;updateUi();}
      });
  }
  async function saveClientId(value:string):Promise<void> {
    if(!validId(value))throw new Error('Client IDの形式が不正です。');
    if(account()&&activeId!==value)throw new Error('先に現在のMicrosoftアカウントからサインアウトしてください。');
    const previousId=localStorage.getItem(CLIENT_KEY);
    if(previousId!==value){
      invalidateMicrosoftTokens();
      if(previousId){
        const previousAccount=priorAccountId(previousId);
        setManualLock(localStorage);notifyOtherFinanceTabs(localStorage);
        if(previousAccount)await forgetDisplayCache({clientId:previousId,homeAccountId:previousAccount}).catch(()=>{});
      }
    }
    localStorage.setItem(CLIENT_KEY,value);
  }
  $('cloud-client-id-form').addEventListener('submit',event=>{event.preventDefault();void action(async()=>{
    await saveClientId($<HTMLInputElement>('cloud-client-id').value.trim());
    status('Client IDを保存しました。パスフレーズは保存していません。','ok');
  });});
  async function login():Promise<void> {
    const value=$<HTMLInputElement>('cloud-client-id').value.trim();
    if(!validId(value)){
      $<HTMLDetailsElement>('cloud-advanced').open=true;
      $<HTMLInputElement>('cloud-client-id').focus();
      throw new Error('先にMicrosoft EntraのClient IDを入力して保存してください。');
    }
    if(localStorage.getItem(CLIENT_KEY)!==value)throw new Error('先にClient IDを保存してください。');
    const alreadyInitialized=!!msal&&activeId===value;
    const instance=await ensureMsal();
    if(alreadyInitialized&&!account())await retryMissingAccount(instance);
    if(!account()&&lastAuthIssue?.stage==='silent-sso'&&['network','server','unknown'].includes(lastAuthIssue.kind)&&authState!=='mismatch')throw new Error(authErrorMessage(lastAuthIssue.kind));
    const current=account();
    // Re-use valid auth without navigating. A network failure never launches login.
    if(current){
      try{
        await graphClientWithoutRedirect();
      }catch(error){recordCloudConnectionFailure(error);if(!reauthenticationRequired)throw error;}
      if(!reauthenticationRequired){
        if(handlers.recoveryPending?.()){status('通信を再確認しました。保存結果を確認して再開してください。','ok');return;}
        try{if(!await handlers.onRefresh())status('OneDriveに接続済みです。','ok');return;}
        catch(error){
          // Local edit/operation restrictions are not authentication failures.
          if(error instanceof GraphError||classifyMicrosoftAuthError(error)!=='unknown')recordCloudConnectionFailure(error);
          if(!reauthenticationRequired)throw error;
        }
      }
    }
    await beginAuthentication(instance,current);
  }
  async function beginAuthentication(instance:MsalInstance,current:MsalAccount|null):Promise<void> {
    if(navigator.onLine===false)throw new Error(authErrorMessage('network'));
    if(await recoverAuthentication(instance,current))return;
    const auth=authContext(),valid=handlers.confirmationContext();
    if(handlers.canNavigate){if(!await handlers.canNavigate())return;}
    else if(handlers.hasUnsavedChanges()&&!await confirmAction({title:'Microsoft認証へ進みますか？',message:'未保存の変更があります。',acceptLabel:'認証へ進む',destructive:true}))return;
    if(!auth()||!valid()||instance!==msal||current?.homeAccountId!==account()?.homeAccountId)return;
    if(priorAccountId(activeId))await reconnectPinnedAccount(instance,current);
    else await instance.loginRedirect({scopes:SCOPES,state:redirectState(),...(current?.username?{loginHint:current.username}:{})});
  }
  retryConnectionAction=()=>action(login);
  $('cloud-login').addEventListener('click',retryMicrosoftConnection);
  // The onboarding form shares the exact settings persistence and sign-in path.
  $('cloud-connect-form').addEventListener('submit',event=>{
    event.preventDefault();
    const dialog=$<HTMLDialogElement>('cloud-connect-dialog');
    if(dialog.dataset.mode!=='setup'||!dialog.open||busy||confirmationPending())return;
    const input=$<HTMLInputElement>('cloud-connect-client-id'),button=$<HTMLButtonElement>('cloud-connect-continue'),error=$('cloud-connect-error');
    const value=input.value.trim();
    error.hidden=true;error.textContent='';
    if(!validId(value)){error.textContent='Client IDの形式が不正です。';error.hidden=false;input.focus();return;}
    input.disabled=true;button.disabled=true;
    void action(async()=>{
      // Reject changing a connected client before mutating the canonical input.
      await saveClientId(value);
      $<HTMLInputElement>('cloud-client-id').value=value;
      dialog.close();
      await login();
    },reason=>{
      error.textContent=reason;error.hidden=false;
      if(!dialog.open&&!document.querySelector('dialog[open]'))dialog.showModal();
      else if(!dialog.open)status(reason,'error');
    }).finally(()=>{input.disabled=dialog.dataset.mode!=='setup';button.disabled=false;if(dialog.open&&!input.disabled)input.focus();});
  });
  reauthenticateAction=()=>action(async()=>{
    const value=$<HTMLInputElement>('cloud-client-id').value.trim();
    if(!validId(value)||localStorage.getItem(CLIENT_KEY)!==value)
      throw new Error('先にMicrosoft EntraのClient IDを設定・保存してください。');
    const alreadyInitialized=!!msal&&activeId===value;
    const instance=await ensureMsal();
    if(alreadyInitialized&&!account()&&!reauthenticationRequired&&authState!=='mismatch')await retryMissingAccount(instance);
    if(!account()&&lastAuthIssue?.stage==='silent-sso'&&['network','server','unknown'].includes(lastAuthIssue.kind)&&authState!=='mismatch')throw new Error(authErrorMessage(lastAuthIssue.kind));
    await beginAuthentication(instance,account());
  });
  $('cloud-reauth').addEventListener('click',reauthenticateMicrosoft);
  $('cloud-switch-account').addEventListener('click',()=>{void action(async()=>{
    const instance=await ensureMsal();
    const auth=authContext();
    if(!await handlers.onLock('Microsoftアカウントを切替',auth)||!auth())return;
    // Only an explicit account switch asks Microsoft to show the selector.
    invalidateMicrosoftTokens();await instance.loginRedirect({scopes:SCOPES,prompt:'select_account',state:redirectState(true)});
  });});
  $('cloud-logout').addEventListener('click',()=>{void action(async()=>{
    const user=account();
    if(!msal||!user){
      const local=localDisplayAccountContext();if(!local)return;
      const auth=()=>localDisplayAccountContext()?.homeAccountId===local.homeAccountId&&localDisplayAccountContext()?.clientId===local.clientId;
      if(!await handlers.onLock('サインアウト',auth)||!auth())return;
      localStorage.setItem(ACCOUNT_KEY+local.clientId,'');invalidateMicrosoftTokens();authState='not-connected';updateUi();return;
    }
    const instance=msal,auth=authContext();
    if(!await handlers.onLock('サインアウト',auth)||!auth())return;
    // Persist only the explicit sign-out choice, not any token or credential.
    // Even a failed/cancelled Microsoft logout must not silently restore this account.
    window.localStorage.setItem(ACCOUNT_KEY+activeId,'');
    selectedAccount=null;instance.setActiveAccount(null);invalidateMicrosoftTokens();
    reauthenticationRequired=false;lastAuthIssue=null;authState='not-connected';updateUi();
    await instance.logoutRedirect({account:user,postLogoutRedirectUri:appUri()});
  });});
  $('cloud-folder-check').addEventListener('click',()=>{void action(async()=>{
    const button=$<HTMLButtonElement>('cloud-folder-check');
    button.textContent='確認中…';
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {
      // A GET to the app folder, not an upload and not a redirect to sign-in.
      const request=(async()=>{await (await graphClientWithoutRedirect()).appFolderId();})();
      await Promise.race([request,new Promise<void>((_resolve,reject)=>{
        timer=setTimeout(()=>reject(new Error('接続確認が時間内に完了しませんでした。ネットワークを確認してください。')),15000);
      })]);
      status('保存先にアクセスできました。','ok');
    }finally {
      if(timer)clearTimeout(timer);
      button.textContent='保存先を確認';
    }
  });});
  $('cloud-lock-check').addEventListener('click',()=>{void action(async()=>{
    const target=$('cloud-lock-check-result');target.textContent='読み取り専用で確認中…';
    const auth=authContext(),valid=handlers.confirmationContext();
    try{
      const result=await (await graphClientWithoutRedirect()).inspectVaultMutationLock();if(!auth()||!valid())return;
      target.textContent=result.state==='absent'?'保存ロックは見つかりませんでした（確認時点）。':`保存ロックが存在します。作成日時：${result.createdAt?new Date(result.createdAt).toLocaleString('ja-JP'):'不明'}。稼働中か残留かは判定できません。全端末の処理を確認してください。`;
    }catch{if(auth()&&valid())target.textContent='保存ロックを確認できませんでした。通信・認証・形式を確認してください。';}
  });});
  const approveRecovery=(createdAt:string|null)=>confirmAction({title:'中断した保存ロックを復旧しますか？',message:`作成日時：${createdAt?new Date(createdAt).toLocaleString('ja-JP'):'不明'}。他のすべてのFinanceタブを閉じ、実行中・未完了のアップロードや再暗号化がないことを確認してください。現在の保管庫を読み取り・復号確認し、同じ空の操作ロックだけを解除します。処理が停止したかを自動判定する機能ではありません。`,acceptLabel:'復旧する',destructive:true});
  settingsRecoveryAction=()=>action(async()=>{
    if(!handlers.recoveryPending?.())return;
    if(reauthenticationRequired){await recoverAuthentication(await ensureMsal(),account());return;}
    try{
      const result=await handlers.onRecoverSaveLock(approveRecovery,'settings');
      if(result==='cancelled')status('保存結果の確認を取り消しました。入力は保持しています。','neutral');
    }catch(error){
      if(error instanceof GraphError||classifyMicrosoftAuthError(error)!=='unknown')recordCloudConnectionFailure(error);
      throw error;
    }
  });
  $('cloud-lock-recover').addEventListener('click',()=>{void action(async()=>{
    const target=$('cloud-lock-check-result');target.textContent='保存ロックの復旧準備中…';
    const auth=authContext(),valid=handlers.confirmationContext();
    try{
      const result=await handlers.onRecoverSaveLock(approveRecovery);
      if(!auth()||!valid())return;
      target.textContent=result==='refreshed'?'保存ロックの復旧と最新データの取得が完了しました。':
        result==='refresh-failed'?'保存ロックはありません。最新データの取得に失敗しました。最新を取得から再試行してください。':
        result==='released'||result==='absent'?`${result==='released'?'保存ロックを解除しました。':'保存ロックは存在しません。'} 未保存の編集や未確認の保存がある場合は解決してから最新を取得してください。`:'復旧を取り消しました。';
      status(target.textContent,result==='refresh-failed'?'error':result==='refreshed'||result==='released'?'ok':'neutral');
    }catch(error){if(auth()&&valid())target.textContent=`復旧できませんでした：${error instanceof Error?error.message:'不明なエラー'}`;throw error;}
  });});
  $('cloud-vault-diagnose').addEventListener('click',()=>{void action(async()=>{
    const target=$('cloud-diagnostic-report');
    const password=$<HTMLInputElement>('cloud-diagnostic-secret').value;
    target.textContent='診断中…';
    try {
      const result=await diagnoseVaultFiles(await graphClient(),password,message=>{target.textContent=message;});
      target.textContent=result.report;
      status(result.ok?'読み取り専用診断が完了しました。':'診断で確認できないファイルが見つかりました。','neutral');
    } catch(error) {
      // A failed network/authorization operation is not a license to expose its raw response.
      target.textContent='読み取り専用診断を完了できませんでした。\n認証・ネットワーク接続をご確認ください。';
      throw error;
    }finally{clearPasswordField('cloud-diagnostic-secret');}
  });});
  $('cloud-diagnostic-copy').addEventListener('click',()=>{void action(async()=>{
    const value=$('cloud-diagnostic-report').textContent??'';
    if(!value.trim())throw new Error('先に診断を実行してください。');
    await navigator.clipboard.writeText(value);
    status('診断結果をコピーしました。内容にパスフレーズ・暗号文・ファイルIDは含めていません。','ok');
  });});
  const cleanupScan=$<HTMLButtonElement>('cloud-cleanup-scan');
  const cleanupDelete=$<HTMLButtonElement>('cloud-cleanup-delete');
  const cleanupOptions=$('cloud-cleanup-options');
  const cleanupResult=$('cloud-cleanup-result');
  const oldGenerations=$<HTMLInputElement>('cloud-cleanup-versions');
  const unreferencedOriginals=$<HTMLInputElement>('cloud-cleanup-originals');
  const unversionedFolders=$<HTMLInputElement>('cloud-cleanup-legacy');
  const legacyV1=$<HTMLInputElement>('cloud-cleanup-v1');
  const snapshotList=$('cloud-cleanup-snapshot-list');
  const backupConfirmed=$<HTMLInputElement>('cloud-cleanup-backup');
  let cleanupCounts:{generationCount:number;legacyFolderCount:number;unreferencedOriginalCount:number;legacyV1Count:number;snapshots:Array<{id:string;name:string;createdDateTime:string}>}|null=null;
  let cleanupContext:(()=>boolean)|null=null;
  const selectedSnapshots=()=>Array.from(snapshotList.querySelectorAll<HTMLInputElement>('input[data-snapshot-id]:checked')).map(input=>input.dataset.snapshotId!);
  function invalidateCleanup():void {
    cleanupCounts=null;cleanupContext=null;cleanupOptions.classList.add('hidden');cleanupDelete.disabled=true;
    oldGenerations.checked=false;unreferencedOriginals.checked=false;unversionedFolders.checked=false;legacyV1.checked=false;backupConfirmed.checked=false;
    snapshotList.replaceChildren();
  }
  function updateCleanupDelete():void {
    cleanupDelete.disabled=!cleanupCounts||!backupConfirmed.checked||
      !(oldGenerations.checked&&cleanupCounts.generationCount||unreferencedOriginals.checked&&cleanupCounts.unreferencedOriginalCount||unversionedFolders.checked&&cleanupCounts.legacyFolderCount||legacyV1.checked&&cleanupCounts.legacyV1Count||selectedSnapshots().length);
  }
  for(const checkbox of [oldGenerations,unreferencedOriginals,unversionedFolders,legacyV1,backupConfirmed])
    checkbox.addEventListener('change',updateCleanupDelete);
  snapshotList.addEventListener('change',updateCleanupDelete);
  cleanupScan.addEventListener('click',()=>{void action(async()=>{
    invalidateCleanup();cleanupResult.textContent='暗号化ファイルを確認中…';cleanupScan.disabled=true;
    try {
      const valid=handlers.confirmationContext(),auth=authContext();
      const counts=await handlers.onCleanupPreview();
      if(!valid()||!auth())throw new Error('確認中に保管庫が変更されました。再調査してください。');
      cleanupCounts=counts;cleanupContext=()=>valid()&&auth();
      $('cloud-cleanup-original-count').textContent=`（${counts.unreferencedOriginalCount}件）`;
      $('cloud-cleanup-version-count').textContent=`（${counts.generationCount}世代）`;
      $('cloud-cleanup-legacy-count').textContent=`（${counts.legacyFolderCount}フォルダ）`;
      $('cloud-cleanup-v1-count').textContent=`（${counts.legacyV1Count}件）`;
      for(const item of counts.snapshots){
        const label=document.createElement('label');label.className='rules-check';
        const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.dataset.snapshotId=item.id;
        label.append(checkbox,document.createTextNode(` ${item.createdDateTime.slice(0,10)} / ${item.name}`));
        snapshotList.append(label);
      }
      if(!counts.snapshots.length)snapshotList.textContent='スナップショットはありません。';
      unreferencedOriginals.disabled=counts.unreferencedOriginalCount===0;
      oldGenerations.disabled=counts.generationCount===0;
      unversionedFolders.disabled=counts.legacyFolderCount===0;
      legacyV1.disabled=counts.legacyV1Count===0;
      cleanupOptions.classList.remove('hidden');
      cleanupResult.textContent='確認が完了しました。必要な種類だけ選択して削除できます。';
      updateCleanupDelete();
    }catch(error){cleanupResult.textContent=error instanceof Error?error.message:'確認に失敗しました。';throw error;}
    finally{cleanupScan.disabled=false;}
  });});
  cleanupDelete.addEventListener('click',()=>{void action(async()=>{
    if(!cleanupCounts||!cleanupContext?.()||!backupConfirmed.checked)throw new Error('対象を調査し、バックアップを確認してください。');
    const which={oldGenerations:oldGenerations.checked,unreferencedOriginals:unreferencedOriginals.checked,unversionedFolders:unversionedFolders.checked,legacyV1:legacyV1.checked,snapshotIds:selectedSnapshots()};
    const count=(which.oldGenerations?cleanupCounts.generationCount:0)+
      (which.unreferencedOriginals?cleanupCounts.unreferencedOriginalCount:0)+(which.unversionedFolders?cleanupCounts.legacyFolderCount:0)+(which.legacyV1?cleanupCounts.legacyV1Count:0)+which.snapshotIds.length;
    if(!count)return;
    const preview=cleanupCounts;
    if(!await confirmAction({title:'OneDriveの不要データを削除しますか？',message:`${count}件（世代フォルダはフォルダ単位）の暗号化データをOneDriveから削除します。復旧ができなくなる場合があります。すべての端末を最新版に更新し、旧版のタブを閉じてから実行してください。新版索引に切り替わると旧版では解除できません。`,acceptLabel:'削除する',destructive:true,requiredText:'削除'}))return;
    if(cleanupCounts!==preview||!cleanupContext?.()||!backupConfirmed.checked||JSON.stringify(which)!==JSON.stringify({oldGenerations:oldGenerations.checked,unreferencedOriginals:unreferencedOriginals.checked,unversionedFolders:unversionedFolders.checked,legacyV1:legacyV1.checked,snapshotIds:selectedSnapshots()}))throw new Error('削除対象が変更されました。再確認してください。');
    invalidateCleanup();cleanupScan.disabled=true;
    try{
      const removed=await handlers.onCleanupDelete(which,message=>{cleanupResult.textContent=message;});
      cleanupResult.textContent=`${removed}件の削除が完了しました。必要なら再確認してください。`;
    }catch(error){cleanupResult.textContent=error instanceof Error?error.message:'削除結果を確認できません。再度調べてください。';throw error;}
    finally{cleanupScan.disabled=false;}
  });});
  $('cloud-rotate-form').addEventListener('submit',event=>{event.preventDefault();void action(async()=>{
    const current=$<HTMLInputElement>('cloud-current-secret').value;
    const next=$<HTMLInputElement>('cloud-next-secret').value;
    const confirm=$<HTMLInputElement>('cloud-next-confirm').value;
    const message=$('cloud-rotate-status');
    if(next.length<12)throw new Error('新しいパスフレーズは12文字以上にしてください。');
    if(next!==confirm)throw new Error('確認用のパスフレーズが一致しません。');
    if(current===next)throw new Error('現在と異なるパスフレーズを指定してください。');
    if(!await confirmAction({title:'暗号化パスフレーズを変更しますか？',message:'OneDrive内の明細・PDF原本・設定を再暗号化します。すべての端末を最新版に更新し、旧版のタブを閉じてください。新版索引に切り替わると旧版では解除できません。',acceptLabel:'再暗号化する',destructive:true}))return;
    if(current!==$<HTMLInputElement>('cloud-current-secret').value||next!==$<HTMLInputElement>('cloud-next-secret').value||confirm!==$<HTMLInputElement>('cloud-next-confirm').value)throw new Error('入力内容が変更されました。再確認してください。');
    const button=$<HTMLButtonElement>('cloud-rotate-submit');
    button.disabled=true;
    message.className='cloud-status';
    try{
      await handlers.onChangePassphrase(current,next,text=>{message.textContent='';showActivity(text,'working');});
      invalidateCleanup();
      for(const id of ['cloud-current-secret','cloud-next-secret','cloud-next-confirm'])clearPasswordField(id);
      message.textContent='';
      message.className='cloud-status ok';
      // The passphrase form stays visible after successful changes. /* finance-v145 */
      status('暗号化パスフレーズを変更しました。','ok');
    }catch(error){
      message.textContent='';
      message.className='cloud-status error';
      throw error;
    }finally{
      for(const id of ['cloud-current-secret','cloud-next-secret','cloud-next-confirm'])clearPasswordField(id);
      button.disabled=false;
    }
  });});
  $('cloud-live-refresh').addEventListener('click',()=>{void action(async()=>{if(!await handlers.onRefresh())status('OneDriveから最新データを読み込みました。','ok');});});
  $('cloud-live-lock').addEventListener('click',()=>{void action(async()=>{await handlers.onLock();});});
  updateUi();
  // Passive startup must not set the global 'busy' flag, otherwise a stalled
  // MSAL initialization disables reconnect/diagnostics in Settings indefinitely.
  if(id&&validId(id))void ensureMsal().then(()=>updateUi()).catch(error=>{
    status(authErrorMessage(classifyMicrosoftAuthError(error)),'error');
    updateUi();
  });
}
