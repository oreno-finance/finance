import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const html=readFileSync('public/index.html','utf8');
const main=readFileSync('src/main.ts','utf8');
const cloud=readFileSync('src/cloud/cloud-settings.ts','utf8');
const css=readFileSync('public/styles/settings-cleanup.css','utf8');

test('settings shows OneDrive above Payroll without duplicating the sections',()=>{
  const settings=html.slice(html.indexOf('id="settings-view"'),html.indexOf('<footer>'));
  assert.ok(settings.indexOf('id="cloud-view"')<settings.indexOf('id="settings-payroll-disclosure"'));
  assert.equal(settings.match(/id="cloud-view"/g)?.length,1);
  assert.equal(settings.match(/id="settings-payroll-disclosure"/g)?.length,1);
});

test('initial setup uses a native Autofill form; subsequent connection remains dismissible',()=>{
  assert.match(html,/<dialog id="cloud-connect-dialog"[^>]*aria-labelledby="cloud-connect-title"/);
  assert.match(html,/id="cloud-connect-later"[^>]*>あとで<\/button>/);
  assert.match(html,/id="cloud-connect-continue"[^>]*>Microsoftアカウントで接続<\/button>/);
  assert.match(main,/dialog\.showModal\(\)/);
  assert.match(main,/cloudConnectDismissed=true;/);
  assert.match(main,/cloud-connect-later'\)\.addEventListener\('click'/);
  assert.match(main,/bindModalDismiss\(connectionDialog,dismissConnection\)/);
  for(const id of ['cloud-client-id-form','cloud-connect-form'])assert.match(html,new RegExp(`<form id="${id}"[^>]*autocomplete="on"`));
  for(const id of ['cloud-client-id','cloud-connect-client-id']){
    const input=html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0]??'';
    assert.match(input,/name="username"/);assert.match(input,/autocomplete="username"/);assert.doesNotMatch(input,/data-1p-ignore/);
  }
  assert.match(main,/if\(connectionDialog\.dataset\.mode==='setup'\)return/);
  assert.match(cloud,/await saveClientId\(value\);[\s\S]*?dialog\.close\(\);[\s\S]*?await login\(\)/);
});

test('connect invitation follows account status, not a generic network error',()=>{
  assert.match(cloud,/if\(!validId\(id\)\)return 'setup'/);
  assert.match(cloud,/if\(!msal\|\|activeId!==id\)return null/);
  assert.match(cloud,/if\(reauthenticationRequired\|\|authState==='mismatch'\|\|authState==='restore'\)return 'reconnect'/);
  assert.match(cloud,/if\(!account\(\)\)return authState==='temporary'\?null:'connect'/);
  assert.match(main,/showCloudConnectDialog\(cloudConnectPrompt\(\)\)/);
  assert.ok(main.indexOf('showCloudConnectDialog(cloudConnectPrompt())')>main.indexOf('async function startCloud()'));
  assert.ok(main.indexOf('showCloudConnectDialog(cloudConnectPrompt())')<main.indexOf('async function refreshCloud('));
  assert.match(main,/if\(!mode\|\|mode!=='setup'&&cloudConnectDismissed&&!explicit\)return/);
  assert.match(main,/\$<HTMLButtonElement>\('cloud-login'\)\.click\(\)/);
});

test('manual sign-in does not ask a redundant confirmation unless there are unsaved edits',()=>{
  assert.match(cloud,/handlers\.hasUnsavedChanges\(\)\s*&&\s*!await confirmAction/);
  assert.doesNotMatch(cloud,/Microsoftログインへ移動します。未保存の編集がある場合は破棄されます/);
  assert.match(main,/hasUnsavedChanges:\(\)=>\{const state=interruptionState\(\)/);
  assert.match(main,/canNavigate:\(\)=>confirmInterruption/);
});

test('modal has mobile-sized button layout',()=>{
  assert.match(css,/\.cloud-connect-dialog \.vault-form-actions/);
  assert.match(css,/@media\(max-width:480px\)/);
});
