import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  FOCUS_REFRESH_INTERVAL_MS,hasInterruptionRisk,shouldRefreshOnFocus,
} from '../dist/src/ui/safety-policy.js';
import {MAX_PDF_BYTES,MAX_PDF_PAGES,assertPdfLimits,parsePdfFile} from '../dist/src/importers/pdf-reader.js';

const main=readFileSync(new URL('../src/main.ts',import.meta.url),'utf8');
const payroll=readFileSync(new URL('../src/ui/assets-settings.ts',import.meta.url),'utf8');
const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');

const safe={busy:[],unsaved:[]};
test('focus auto-refresh only checks once per 3 minutes; manual refresh remains independent',()=>{
  assert.equal(FOCUS_REFRESH_INTERVAL_MS,180000);
  assert.equal(shouldRefreshOnFocus(30_000,0,true,false,safe),false);
  assert.equal(shouldRefreshOnFocus(180_000,0,true,false,safe),true);
  assert.equal(shouldRefreshOnFocus(200_000,0,false,false,safe),false);
  assert.equal(shouldRefreshOnFocus(200_000,0,true,true,safe),false);
  assert.equal(shouldRefreshOnFocus(200_000,0,true,false,{busy:['saving'],unsaved:[]}),false);
  assert.equal(shouldRefreshOnFocus(200_000,0,true,false,{busy:[],unsaved:['draft']}),false);
  assert.equal(shouldRefreshOnFocus(30_000,0,true,false,safe,true),true,'network recovery bypasses focus interval');
  assert.equal(shouldRefreshOnFocus(30_500,30_000,true,false,safe,true),false,'repeated online events coalesce');
  assert.equal(shouldRefreshOnFocus(30_000,0,true,true,safe,true),false);
  assert.equal(shouldRefreshOnFocus(30_000,0,true,false,{busy:['saving'],unsaved:[]},true),false);
  assert.equal(shouldRefreshOnFocus(30_000,0,true,false,{busy:[],unsaved:['draft']},true),false);
  assert.match(main,/renderDuringCloudRefresh=false;cloudRefreshing=true;\s*lastCloudCheckAt=Date\.now\(\);\s*try/);
  assert.match(main,/async function refreshCloud\([^)]*\)[\s\S]*?assertRefreshSafe\(refreshInterruptionState\(interactive\)\)/);
});

test('lock, refresh, sign-in, and beforeunload share the interruption state',()=>{
  assert.equal(hasInterruptionRisk({busy:[],unsaved:[]}),false);
  assert.equal(hasInterruptionRisk({busy:['upload'],unsaved:[]}),true);
  assert.equal(hasInterruptionRisk({busy:[],unsaved:['draft']}),true);
  for(const reason of ['batchBusy','filesBusy','revisionBusy','rulesBusy','categorySaving',
    'assetsUi?.isBusy()','subscriptionsUi?.isBusy()','cardSettingsUi?.isBusy()',
    'reportsUi?.isBusy()','liveVault?.isRotating','liveVault?.hasPendingYearBatch'])
    assert.ok(main.includes(reason),`Missing operation ${reason}`);
  assert.match(main,/onLock:async\(label='ロック',auth=\(\)=>true\)=>\{\s*if\(!await confirmInterruption\(label,label!=='ロック'\)\|\|!auth\(\)\)return false/);
  assert.match(main,/hasUnsavedChanges:\(\)=>\{const state=interruptionState\(\)/);
  assert.match(main,/canNavigate:\(\)=>confirmInterruption\('認証画面へ移動'\)/);
  assert.match(main,/window\.addEventListener\('beforeunload',[\s\S]*?hasInterruptionRisk\(state\)/);
  assert.match(main,/if\(reportsUi\?\.isDirty\(\)\)unsaved\.push/);
});

test('oversized and excessive-page PDFs are rejected before extraction',async()=>{
  assert.equal(MAX_PDF_BYTES,15*1024*1024);
  assert.equal(MAX_PDF_PAGES,80);
  assert.doesNotThrow(()=>assertPdfLimits(MAX_PDF_BYTES,80));
  assert.throws(()=>assertPdfLimits(0),/15MB/);
  assert.throws(()=>assertPdfLimits(MAX_PDF_BYTES+1),/15MB/);
  assert.throws(()=>assertPdfLimits(100,81),/80ページ/);
  await assert.rejects(parsePdfFile({size:MAX_PDF_BYTES+1}),/15MB/);
  const code=readFileSync(new URL('../src/importers/pdf-reader.ts',import.meta.url),'utf8');
  assert.ok(code.indexOf('assertPdfLimits(file.size)')<code.indexOf('file.arrayBuffer()'));
  assert.match(code,/try \{\s*const pdf\s*=\s*await pdfAbortable\(task\.promise,active\);\s*check\(\);assertPdfLimits\(file.size,pdf.numPages\)/);
  assert.match(code,/finally \{\s*active\.removeEventListener\(\x27abort\x27,abort\);\s*const cleanup=destroy\(\);/);
});

test('temporarily stale Payroll data remain available only for the same verified session',()=>{
  assert.match(payroll,/const lastVerified=payrollOwner===vault&&payrollSyncedAt>0/);
  assert.match(payroll,/const retained=lastVerified&&temporary/);
  assert.match(payroll,/if\(retained\)\{payrollSynced=false;payrollStale=true;\}else clearPayroll\(\)/);
  assert.match(payroll,/payrollOwner===vault&&\(payrollSynced\|\|payrollStale\)/);
  assert.doesNotMatch(payroll,/payrollUseStale/);
  assert.doesNotMatch(html,/id="assets-payroll-use-stale"/);
});
