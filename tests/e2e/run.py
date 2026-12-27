"""Actual Chromium/Playwright E2E using only fabricated data and localhost.

Does not launch Finance auth, does not access Microsoft Graph, and never writes a vault.
Uses the actual compiled Finance UI modules and production CSS, not source regexes.
"""
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
import http.server
from html.parser import HTMLParser
from pathlib import Path
import subprocess
import sys
import threading
import unittest
from urllib.parse import urlsplit, unquote

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
# Offline HTML embeds the compiled module graph; allow the standard 30 s load
# budget independently of the 6 s interaction timeout in individual tests.


class OfflineFixtureMarkup(HTMLParser):
    """Remove boot scripts and external assets from trusted build markup only."""

    def __init__(self, source):
        super().__init__(convert_charrefs=False)
        self.source = source
        self.line_offsets = [0] + [i + 1 for i, ch in enumerate(source) if ch == '\n']
        self.ranges = []
        self.script_start = None

    def source_offset(self):
        line, column = self.getpos()
        return self.line_offsets[line - 1] + column

    def handle_starttag(self, tag, attrs):
        if tag == 'script':
            self.script_start = self.source_offset()
        elif tag == 'link' or (tag == 'meta' and any(
            name == 'http-equiv' and (value or '').lower() == 'content-security-policy'
            for name, value in attrs
        )):
            start = self.source_offset()
            self.ranges.append((start, start + len(self.get_starttag_text())))

    def handle_startendtag(self, tag, attrs):
        if tag == 'script':
            # HTML does not support self-closing script elements.
            raise ValueError('Unexpected self-closing script in fixture markup')
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        if tag == 'script' and self.script_start is not None:
            end = self.source.index('>', self.source_offset()) + 1
            self.ranges.append((self.script_start, end))
            self.script_start = None

    def render(self):
        self.feed(self.source)
        self.close()
        if self.script_start is not None:
            raise ValueError('Unclosed script in fixture markup')
        parts, cursor = [], 0
        for start, end in self.ranges:
            parts.append(self.source[cursor:start])
            cursor = end
        parts.append(self.source[cursor:])
        return ''.join(parts)


class FixtureMarkupTests(unittest.TestCase):
    def test_removes_scripts_regardless_of_case_and_preserves_other_markup(self):
        source = ('<!DOCTYPE html><head>\n'
                  '<SCRIPT src="boot.js"></SCRIPT>\n'
                  '<sCrIpT data-label="a>b">if (1 < 2) { boot(); }</ScRiPt >\n'
                  '<META HTTP-EQUIV="Content-Security-Policy" content="default-src self">\n'
                  '<LiNk rel="stylesheet" href="app.css" />\n'
                  '<title>Fixture &amp; test</title></head><body><p>日本語</p></body>')
        expected = ('<!DOCTYPE html><head>\n\n\n\n\n'
                    '<title>Fixture &amp; test</title></head><body><p>日本語</p></body>')
        self.assertEqual(OfflineFixtureMarkup(source).render(), expected)

    def test_rejects_unclosed_or_self_closing_scripts(self):
        for source in ('<SCRIPT>boot()', '<script src="boot.js"/>'):
            with self.subTest(source=source), self.assertRaises(ValueError):
                OfflineFixtureMarkup(source).render()


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        # Serve only the test fixture, production CSS and compiled UI modules.
        # Never expose an app vault, private file or local credential by mistake.
        path = unquote(urlsplit(self.path).path)
        if '..' in path.split('/') or not (
            path == '/tests/e2e/finance-fixture.html' or
            path == '/dist/styles/app.css' or
            path.startswith('/dist/src/') and path.endswith('.js')
        ):
            self.send_error(404)
            return
        super().do_GET()


class FixtureServer(http.server.ThreadingHTTPServer):
    # Python 3.9 defaults to a backlog of five connections. Chromium loads
    # module graphs in parallel; avoid refusing connections during bursts.
    request_queue_size = 128


class FinanceBrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = FixtureServer(('127.0.0.1', 0), QuietHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f'http://127.0.0.1:{cls.server.server_port}'
        cls.pw = sync_playwright().start()
        # Playwright installs its own headless shell in CI. Our sandbox may
        # only ship the full Chromium executable: use that as a local fallback.
        from shutil import which
        bundled = Path(cls.pw.chromium.executable_path)
        local = bundled if bundled.is_file() else Path(which('chromium') or '')
        cls.browser = cls.pw.chromium.launch(headless=True, executable_path=str(local)) if local.is_file() else cls.pw.chromium.launch(headless=True)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()
        cls.server.shutdown()
        cls.server.server_close()

    def create_page(self, mobile=False, width=1100):
        context = self.browser.new_context(viewport={'width': width, 'height': 850},
                                           device_scale_factor=3 if mobile else 1,
                                           is_mobile=mobile, has_touch=mobile)
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda exc: errors.append(str(exc)))
        # Dynamic import errors name only the entry module. Report the actual
        # failed fixture request, including transitive dependencies, without retry.
        def report_failure(request):
            if request.url.startswith(self.base + '/'):
                print(f'[E2E HTTP] {urlsplit(request.url).path}: {request.failure}', flush=True)
        def report_response(response):
            if response.url.startswith(self.base + '/') and response.status >= 400:
                print(f'[E2E HTTP] {urlsplit(response.url).path}: HTTP {response.status}', flush=True)
        page.on('requestfailed', report_failure)
        page.on('response', report_response)
        page.goto(self.base + '/tests/e2e/finance-fixture.html')
        return page, context, errors

    @staticmethod
    def set_section(page, key):
        page.evaluate('''(section)=>{
          document.querySelectorAll('[id^="e2e-"]').forEach(el=>{if(el.tagName==='SECTION')el.hidden=el.id!==section;});
        }''', 'e2e-' + key)

    @staticmethod
    def point(page, internal_x, internal_y=130):
        return page.locator('.future-chart-svg').evaluate('''(svg,xy)=>{
          const ctm=svg.getScreenCTM();if(!ctm)throw new Error('SVG CTM missing');
          const p=new DOMPoint(xy[0],xy[1]).matrixTransform(ctm);return {x:p.x,y:p.y};
        }''', [internal_x, internal_y])

    @staticmethod
    def prepare_graph(page):
        page.evaluate('''async()=>{
          const now=new Date(),day=new Date(now.getFullYear(),now.getMonth(),1).toISOString();
          const assets={birthMonth:'2000-01',nisaCardRule:null,recurring:[],oneTime:[],snapshots:[
            {id:'confirmed-cash',accountId:'cash-savings',balance:100000,observedAt:day},
            {id:'confirmed-nisa',accountId:'nisa',balance:200000,observedAt:day},
          ]};
          const mod=await import('/dist/src/ui/future-projection.js');
          window.financeFutureE2E=mod.initFutureProjection(()=>({assets,records:[]}));
          window.financeFutureE2E.render();
        }''')
        page.locator('.future-chart-svg').wait_for()
        assert page.locator('.future-chart-svg').get_attribute('aria-valuemax') is not None

    @staticmethod
    @lru_cache(maxsize=4)
    def offline_document(import_workspace=False, mock_auth=False):
        import base64, json, re
        # Trusted build fixture only; production CSP is independently audited.
        html=OfflineFixtureMarkup((ROOT/'dist/index.html').read_text(encoding='utf-8')).render()
        brand=base64.b64encode((ROOT/'dist/favicon.svg').read_bytes()).decode('ascii')
        html=html.replace('src="./favicon.svg"',f'src="data:image/svg+xml;base64,{brand}"')
        html=html.replace('</head>','<style>'+(ROOT/'dist/styles/app.css').read_text(encoding='utf-8')+'</style></head>')
        module_root=(ROOT/'dist/src').resolve()
        modules={}
        def module_key(file):return 'finance-fixture/'+file.relative_to(module_root).as_posix()
        for file in module_root.rglob('*.js'):
            def replace_specifier(match):
                target=(file.parent/match.group(2)).resolve()
                if not target.is_relative_to(module_root):raise ValueError('Unexpected fixture module path')
                return match.group(1)+module_key(target)+match.group(3)
            source=re.sub(r"((?:from|import)\s+['\"])(\.{1,2}/[^'\"]+)(['\"])",replace_specifier,file.read_text(encoding='utf-8'))
            if import_workspace and file==module_root/'main.js':
                # Test-only access to real import handlers; do not run auth or startup.
                assert source.rstrip().endswith('init();')
                source=source.rstrip()[:-len('init();')]+"""
window.financeImportTest={
  initReleaseHistory(){initReleaseHistoryNavigation();setMobileMenuOpen(false);},
  initReconnectNotice(){initCloudActionControls();initialCloudStartup=false;showCloudConnectDialog('reconnect');},
  async initFirstConnection(){initCloudActionControls();await startCloud();},
  showConnection(mode){showCloudConnectDialog(mode,true);},
  openVault(mode){void askVault(mode);},
  closeVault(){modalClose(false);},
  retryCloud(){return startCloud();},
  async startupFromCache(mode){
    const {makeDisplayCache}=await import('finance-fixture/cloud/display-cache.js'),{emptyAssets}=await import('finance-fixture/cloud/assets.js'),{emptyRules}=await import('finance-fixture/cloud/merchant-rules.js');
    const snapshot=makeDisplayCache({confirmedAt:Date.now(),index:{format:'finance-cloud-index-v1',years:[]},indexRef:{id:'fixture-index',etag:'fixture-etag'},files:[],years:[],assets:emptyAssets(),assetsRef:null,rules:emptyRules(),rulesRef:null});
    startupDisplay={snapshot,context:localDisplayAccountContext(),guard:()=>{}};
    if(mode==='draft')$('paste-input').value='未保存の明細';
    if(mode==='dialog')$('cloud-connect-dialog').showModal();
    await startCloud();
    return {cached:cacheOnly(),draft:$('paste-input').value,dialog:$('cloud-connect-dialog').open};
  },
  openReleaseMenu(){setMobileMenuOpen(true);},
  initMobileHeader(){initMobileHeaderScroll(window.matchMedia('(max-width: 800px)'));setMobileMenuOpen(false);},
  closeReleaseMenu(){setMobileMenuOpen(false);},
  prepare(records,allowNew=false,registered=[],assets={}){
    liveVault={unlocked:true,hasCompleteRecords:true,records:()=>structuredClone(records),readonlyRecords:()=>structuredClone(records),assetSettings:()=>structuredClone(assets),cardPreferenceName:()=>undefined,merchantRules:()=>structuredClone(registered),fixedCostMigrations:()=>[],merchantCategories:()=>[],takeMutationWarning:()=>null,
      async saveBatch(items){for(const item of items){const old=records.find(r=>r.id===item.id);if(item.source)throw Error('manual confirmation must preserve original');if(!old){if(!allowNew||item.statement.sourceKind!=='manual')throw Error('missing fixture record');records.push({id:item.id,statement:structuredClone(item.statement)});}else old.statement=structuredClone(item.statement);}return items.map(item=>item.id);}};
    for(const record of records){const s=structuredClone(record.statement);statements.push(s);savedIds.set(s,record.id);originalSaved.add(s);savedFingerprints.set(s,statementWorkingFingerprint(s));importedSignatures.set(s,statementSignature(s));}
    for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='import-view');
    bindImportCardChoices();bindStatementPaymentDates();if(allowNew){bindManualZeroDialog();$('batch-import').addEventListener('click',()=>void saveAllPending());if(!crypto.randomUUID)crypto.randomUUID=()=> 'synthetic-'+Math.random().toString(36).slice(2);}
    render();
  },
  selectionRefresh(records){
    this.prepare(records);activeIndex=1;
    const chosen=savedIds.get(active());
    replaceCloudRecords([records[1],records[2],records[0]],false,true);
    const after=savedIds.get(active());
    const draft={...structuredClone(records[0].statement),cardId:'rakuten-etc'};
    statements.push(draft);importStaged.add(draft);importedSignatures.set(draft,statementSignature(draft));
    appendCloudRecordsKeepingDrafts([records[2],records[0],records[1]],false);
    const withImport=savedIds.get(active()),draftRetained=statements.includes(draft);
    statements.splice(statements.indexOf(draft),1);
    replaceCloudRecords(records.filter(r=>r.id!==chosen),false,true);
    const deleted=savedIds.get(active());
    return {chosen,after,withImport,draftRetained,deleted};
  },
  async recoverWithDrafts(mode){
    const original={provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'fixture',billingMonth:'2026-10',paymentDate:'2026-11-27',statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'row',usedOn:'2026-10-05',merchant:'SHOP',amount:100}]};
    this.prepare([{id:'saved',statement:original}]);
    const edited=statements[0];
    if(mode==='edited')edited.rows[0].merchantOverride='LOCAL';
    const added={...structuredClone(original),cardId:'rakuten-etc',sourceKind:'pdf',sourceName:'fixture.pdf'};
    const source={bytes:new Uint8Array([37,80,68,70]),mime:'application/pdf'};
    if(mode==='new'){statements.unshift(added);importStaged.add(added);attachSource(added,source);importedSignatures.set(added,statementSignature(added));activeIndex=0;}
    if(mode==='paste')$('paste-input').value='入力途中の明細';
    const vault=liveVault;
    let reads=0;
    Object.assign(vault,{exists:true,hasSettingsWriteRecovery:true,hasUnconfirmedSettings:true,hasPendingYearBatch:false,payrollCredentialHint:()=>undefined,displayRevision:()=>vault.hasSettingsWriteRecovery?'before':'after',
      refresh:async()=>{throw Error('unexpected ordinary refresh');},
      refreshSettingsDraft:async(safe,decide,outcome,keep)=>{
        if(!safe()||!keep)throw Error('draft protection missing');reads++;
        vault.hasSettingsWriteRecovery=false;vault.hasUnconfirmedSettings=false;outcome('committed');
        return [{id:'saved',statement:{...original,rows:[{...original.rows[0],merchantOverride:'REMOTE'}]}}];
      }});
    vaultDiscoveryCompleted=true;render();
    const before=interruptionDraftFingerprint(),fingerprint=savedFingerprints.get(edited),initialActive=activeIndex;
    let autoBlocked=false,ordinaryBlocked=false,batchBlocked=false;
    try{await refreshCloud(false);}catch{autoBlocked=true;}
    vault.hasSettingsWriteRecovery=false;
    try{await refreshCloud();}catch{ordinaryBlocked=true;}
    vault.hasSettingsWriteRecovery=true;vault.hasPendingYearBatch=true;
    try{await refreshCloud();}catch{batchBlocked=true;}
    vault.hasPendingYearBatch=false;
    await refreshCloud();
    return {autoBlocked,ordinaryBlocked,batchBlocked,reads,sameDraft:before===interruptionDraftFingerprint(),sameBase:fingerprint===savedFingerprints.get(edited),sameId:savedIds.get(edited)==='saved',sameActive:initialActive===activeIndex,sourceKept:mode!=='new'||pendingSources.get(added)===source,objectKept:statements.includes(edited)&&(mode!=='new'||statements.includes(added)),saveEnabled:mode!=='new'||!$('batch-import').disabled,recoveryCleared:!vault.hasSettingsWriteRecovery};
  },
  manage(id,bindFilters=false){
    if(bindFilters)bindManagerControls();
    for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='manage-view');
    manageYear='all';manageMonth='all';activeIndex=statements.findIndex(s=>savedIds.get(s)===id);
    document.getElementById('manage-confirm-statement').onclick=()=>{void confirmManagedStatement();};
    $('manage-clear-changes').onclick=clearManagerChanges;
    $('manage-save').onclick=()=>{const statement=active();if(statement)void saveEditedStatement(statement,true);};render();
  },
  scopedManager(records){
    this.prepare(records);statements.splice(0);activeIndex=-1;
    const vault=liveVault,years=[...new Set(records.map(r=>r.statement.billingMonth.slice(0,4)))],loaded=new Set(['2026']),calls=[];
    let promotions=0,failOnce=true,rejectNext=false;
    const pick=scope=>scope.years??[...new Set(scope.periods.map(p=>p.first.slice(0,4)))];
    const snapshot=scope=>({records:records.filter(r=>pick(scope).includes(r.statement.billingMonth.slice(0,4))),loadedYears:pick(scope)});
    Object.assign(vault,{hasCompleteRecords:false,scopedOpening:snapshot({years:['2026']}),displayAvailableYears:()=>years,
      cachedDisplayYears:scope=>pick(scope).every(y=>loaded.has(y))?snapshot(scope):null,
      async readDisplayYears(scope){calls.push(pick(scope));await new Promise(resolve=>setTimeout(resolve,150));if(failOnce){failOnce=false;throw Error('fixture year unavailable');}for(const y of pick(scope))loaded.add(y);return snapshot(scope);},
      async editDisplayedStatement(id,expected,next){const i=records.findIndex(r=>r.id===id);if(i<0||JSON.stringify(records[i])!==JSON.stringify(expected))throw Error('fixture stale baseline');if(rejectNext){rejectNext=false;throw Error('fixture rejected save');}if(next===null)records.splice(i,1);else records[i].statement=structuredClone(next);vault.scopedOpening=snapshot({years:['2026']});},
      async original(id){if(!records.some(r=>r.id===id&&r.originalId))throw Error('fixture missing PDF');return new Uint8Array([37,80,68,70]);},
      async completeScopedOpening(){promotions++;await new Promise(resolve=>setTimeout(resolve,80));vault.hasCompleteRecords=true;vault.scopedOpening=null;}});
    analysisSourceProvider=()=>({records:vault.scopedOpening?.records??vault.readonlyRecords(),rules:[],categories:[],assets:{},payroll:{ready:false,syncedAt:null,entries:[]}});
    manageYear='2026';manageMonth='11';bindManagerControls();showView('manage');
    window.managerScopes=()=>({calls,promotions,active:active()?.billingMonth??null,complete:vault.hasCompleteRecords});
    window.managerScopeTarget=(id,month)=>{targetManagedRecord(id,month);showView('manage');};
    window.managerRejectNext=()=>{rejectNext=true;};window.managerRepaint=()=>render();window.managerScopeNavigate=showView;
    window.managerBeginCache=async()=>{
      const {makeDisplayCache}=await import('finance-fixture/cloud/display-cache.js'),{emptyAssets}=await import('finance-fixture/cloud/assets.js'),{emptyRules}=await import('finance-fixture/cloud/merchant-rules.js'),{emptyDocument}=await import('finance-fixture/cloud/merge.js');
      const files=years.map(year=>({year,id:'file-'+year,etag:'etag-'+year}));
      const snapshot=makeDisplayCache({confirmedAt:Date.now(),index:{format:'finance-cloud-index-v1',years},indexRef:{id:'index',etag:'index'},files,years:years.map(year=>({year,document:{...emptyDocument(),records:structuredClone(records.filter(r=>r.statement.billingMonth.startsWith(year)))}})),assets:emptyAssets(),assetsRef:null,rules:emptyRules(),rulesRef:null});
      statements.splice(0);activeIndex=-1;liveVault.unlocked=false;cloudStartupRunning=true;
      startupDisplay={snapshot,context:{clientId:'fixture',homeAccountId:'fixture'},guard:()=>{}};
      manageYear='2020';manageMonth='11';cachedManagerSelection=null;renderManager();
    };
    window.managerFinishCache=changed=>{if(changed)records.find(r=>r.id==='2020').statement.rows[0].description='REMOTE EDIT';vault.unlocked=true;cloudStartupRunning=false;discardStartupDisplay(false);renderManager();};
  },
  reportScopeRecovery(records,assets){
    this.prepare(records,false,[],assets);
    const vault=liveVault,opening={records:[],loadedYears:[]},loaded=new Set(),calls=[];
    let failure='fixture unavailable';
    const snapshot=scope=>({records:records.filter(r=>scope.years.includes(r.statement.paymentDate.slice(0,4)))});
    Object.assign(vault,{hasCompleteRecords:false,scopedOpening:opening,displayAvailableYears:()=>['2025','2026'],
      cachedDisplayYears:scope=>scope.years.every(y=>loaded.has(y))?snapshot(scope):null,
      async readDisplayYears(scope){calls.push([...scope.years]);if(failure){const msg=failure;failure=null;throw Error(msg);}for(const y of scope.years)loaded.add(y);return snapshot(scope);}});
    const source=()=>({records:[],rules:[],categories:[],assets,payroll:{ready:false,syncedAt:null,entries:[]}});
    const draw=view=>{const result=scopedReportSource(view,source(),()=>({years:['2025']}));const host=$(view==='analysis'?'analysis-content':'monthly-content');host.textContent=result.status??String(result.source?.records.length);if(result.retry){const button=document.createElement('button');button.textContent='再試行';button.onclick=result.retry;host.append(button);}};
    analysisUi={render:()=>draw('analysis')};summaryUi={render:()=>draw('summary')};
    window.reportScopeRecovery={view:showView,calls,fail(message){loaded.clear();pageReads.clear();failure=message;},read(view,year){return scopedReportSource(view,source(),()=>({years:[year]})).status;},error(view){return pageReads.get(view)?.error??null;}};
    showView('analysis');
  },
  scopedImport(records){
    this.prepare(records,true);statements.splice(0);activeIndex=-1;
    const vault=liveVault,years=[...new Set(records.map(r=>r.statement.billingMonth.slice(0,4)))],loaded=new Set(['2026']),calls=[],writes=[];
    const pick=scope=>[...new Set([...(scope.years??[]),...(scope.periods??[]).map(p=>p.first.slice(0,4))])];
    const snapshot=scope=>({records:structuredClone(records.filter(r=>pick(scope).includes(r.statement.billingMonth.slice(0,4)))),loadedYears:pick(scope)});
    let promotions=0,rejectMonth=null;
    Object.assign(vault,{hasCompleteRecords:false,scopedOpening:snapshot({years:['2026']}),displayAvailableYears:()=>years,
      cachedDisplayYears:scope=>pick(scope).every(y=>loaded.has(y))?snapshot(scope):null,
      async readDisplayYears(scope){calls.push(pick(scope));for(const y of pick(scope))loaded.add(y);return snapshot(scope);},
      async saveDisplayedImport(next,_today,expected,source){
        if(next.billingMonth===rejectMonth){rejectMonth=null;throw Error('fixture write rejected');}
        const current=records.find(r=>r.id===expected?.id);
        if(expected&&(!current||JSON.stringify(current)!==JSON.stringify(expected)))throw Error('fixture stale approval');
        const id=expected?.id??'new-'+next.billingMonth;
        if(current)current.statement=structuredClone(next);else records.push({id,statement:structuredClone(next),...(source?{originalId:"fixture-original"}:{})});
        writes.push({id,original:!!source});return id;
      },
      async saveBatch(items){writes.push({batch:items.length});for(const item of items){const current=records.find(r=>r.id===item.id);if(current)current.statement=structuredClone(item.statement);else records.push({id:item.id,statement:structuredClone(item.statement)});}return items.map(item=>item.id);},
      async completeScopedOpening(){promotions++;vault.hasCompleteRecords=true;vault.scopedOpening=null;}});
    window.importScopes=()=>({calls,writes,promotions,complete:vault.hasCompleteRecords,records:structuredClone(records)});
    analysisSourceProvider=()=>({records:vault.scopedOpening?.records??vault.readonlyRecords(),rules:[],categories:[],assets:{},payroll:{ready:false,syncedAt:null,entries:[]}});
    manageYear='2026';manageMonth='11';bindManagerControls();
    window.importScopeNavigate=showView;
    window.rejectImportMonth=month=>{rejectMonth=month;};
    window.importScopeEditManager=()=>{active().rows[0].merchantOverride="LOCAL EDIT";render();};
    window.changeImportRemote=id=>{records.find(r=>r.id===id).statement.rows[0].merchant='REMOTE';};
    showView('import');
  },
  async editPaymentSettings(assets){
    Object.assign(liveVault,{assetSettings:()=>structuredClone(assets),async setCardConfiguration(prefs,debits){assets.cardPreferences=structuredClone(prefs);assets.cardDebitAccounts=structuredClone(debits);}});
    for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='settings-view');
    $('settings-card-disclosure').open=true;
    cardSettingsUi=initCardSettings(()=>liveVault,()=>{});
  },
  paymentSettings(){return liveVault.assetSettings().cardPreferences;},
  importPaymentDate(card,month){return csvPaymentDate(card,month);},
  openPaymentImport(){for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='import-view');render();},
  all(){return liveVault.readonlyRecords();},
  addStatement(s,source){return acceptStatement(s,source);},
  managePeriod(p){manageYear=p.slice(0,4);manageMonth=p.slice(5);renderManager();},
  drilldown(source,request){
    if(request)bindManagerControls();
    analysisSourceProvider=()=>source;startManagerDrilldown(request);analysisDrilldownSeed=null;
    for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='manage-view');
    renderManager();
  },
  rulesPicker(records,registered,source=null){
    const definitions=listCategories({});let categoryWrites=0,ruleWrites=0,failCategory=false,lastEditBase=null,ruleGate=null,categoryAttempt=null,lastCategoryBase=null;
    const deletedCategories=[];
    const documentSnapshot=()=>({format:'finance-merchant-rules-v1',rules:structuredClone(registered),deleted:[],conflicts:[],categoryDefinitions:structuredClone(definitions),deletedCategories:[...deletedCategories]});
    liveVault={unlocked:true,merchantRules:()=>structuredClone(registered),merchantCategories:()=>structuredClone(definitions),assetSettings:()=>({}),readonlyRecords:()=>structuredClone(records),cardPreferenceName:()=>undefined,takeMutationWarning:()=>null,
      captureRuleEditBase(){return {owner:this,document:documentSnapshot(),ref:null,guard:()=>{}};},
      async upsertMerchantRule(rule,editor){
        if(ruleGate)await new Promise((resolve,reject)=>{ruleGate={resolve,reject};});
        const {validateRule,mergeRules,detectRuleEditCollisions}=await import('finance-fixture/cloud/merchant-rules.js');
        const valid=validateRule(rule),remote=documentSnapshot(),base=editor?.document??remote,local=structuredClone(base);
        if(editor&&editor.owner!==this)throw Error('fixture edit owner changed');
        lastEditBase=editor?structuredClone(editor.document):null;
        const i=local.rules.findIndex(r=>r.id===valid.id);if(i<0)local.rules.push(valid);else local.rules[i]=valid;
        if(detectRuleEditCollisions(base,local,remote).length)throw Error('fixture concurrent edit');
        const merged=mergeRules(base,local,remote);registered.splice(0,registered.length,...JSON.parse(JSON.stringify(merged.rules)));ruleWrites++;
      },
      async applyCategoryBatch(changes,editor){lastCategoryBase=editor?structuredClone(editor.document):null;categoryAttempt=structuredClone(changes);if(failCategory)throw Error('fixture rejected');for(const id of changes.removeIds){const i=definitions.findIndex(c=>c.id===id);if(i>=0)definitions.splice(i,1);}for(const c of changes.upserts){const i=definitions.findIndex(x=>x.id===c.id);if(i<0)definitions.push(c);else definitions[i]=c;}categoryWrites++;}};
    if(source)analysisSourceProvider=()=>source;
    // Test-only scoped provider: all-period read fails once, then period
    // selection can recover independently without promoting the edit state.
    window.enableRuleScopes=()=>{
      const years=[...new Set(records.map(r=>r.statement.billingMonth.slice(0,4)))],loaded=new Set(['2026']),calls=[];
      const pick=scope=>scope.years??[...new Set(scope.periods.map(p=>p.first.slice(0,4)))];
      const snapshot=scope=>({records:records.filter(r=>pick(scope).includes(r.statement.billingMonth.slice(0,4))),loadedYears:pick(scope)});
      Object.assign(liveVault,{hasCompleteRecords:false,scopedOpening:{records:records.filter(r=>r.statement.billingMonth.startsWith('2026'))},displayAvailableYears:()=>years,cachedDisplayYears:scope=>pick(scope).every(y=>loaded.has(y))?snapshot(scope):null,
        async readDisplayYears(scope){calls.push(pick(scope));if(scope.years)throw Error('fixture history unavailable');await new Promise(resolve=>setTimeout(resolve,120));for(const y of pick(scope))loaded.add(y);return snapshot(scope);}});
      analysisSourceProvider=()=>source??{records:liveVault.scopedOpening.records,rules:registered,categories:definitions,assets:{},payroll:{ready:false,syncedAt:null,entries:[]}};
      window.ruleScopeCalls=()=>calls;
    };
    for(const record of records){statements.push(record.statement);savedIds.set(record.statement,record.id);}
    if(!crypto.randomUUID){let n=0;crypto.randomUUID=()=> 'synthetic-rule-'+String(++n).padStart(6,'0');}
    for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='rules-view');
    bindMerchantRuleControls();resetRuleEditor();renderRules();
    window.ruleFixture={beginCache(snapshot){liveVault.unlocked=false;startupDisplay={snapshot:snapshot??{rules:documentSnapshot(),assets:{}},guard:()=>{}};renderRules();},
      async beginHistoryCache(){
        const {emptyAssets}=await import('finance-fixture/cloud/assets.js'),{emptyDocument}=await import('finance-fixture/cloud/merge.js'),{describeYear,statementBucket}=await import('finance-fixture/cloud/layout.js'),{makeDisplayCache}=await import('finance-fixture/cloud/display-cache.js');
        const years=[...new Set(records.map(r=>statementBucket(r.statement.billingMonth)))].map(year=>({year,document:{...emptyDocument(),records:records.filter(r=>statementBucket(r.statement.billingMonth)===year)}}));
        const files=years.map(y=>({year:y.year,id:'fixture-'+y.year,etag:'revision'}));
        this.beginCache(makeDisplayCache({confirmedAt:Date.now(),index:{format:'finance-cloud-index-v1',years:files.map(f=>f.year),coverage:files.map((f,i)=>describeYear(f,years[i].document))},indexRef:{id:'index',etag:'revision'},files,years,assets:source?.assets??emptyAssets(),assetsRef:null,rules:documentSnapshot(),rulesRef:null}));
      },refreshCategory(id,changes){Object.assign(definitions.find(c=>c.id===id),changes);renderRules();},
      openLegacy(){return openCardFixedRule({legacy:ruleSource().assets.fixedCosts[0]});},changeLegacy(){const item=source.assets.fixedCosts[0];item.amount=1900;item.pricing[0].amount=1900;},finishCache(changes){if(changes)Object.assign(registered[0],changes);liveVault.unlocked=true;startupDisplay=null;renderRules();},dirty:()=>ruleFormHasChanges(),view:v=>showView(v),openFixed:id=>openCardFixedRule({rule:registered.find(r=>r.id===id)}),refreshRule(id,changes){Object.assign(registered.find(r=>r.id===id),changes);renderRules();},removeCategory(id){deletedCategories.push(id);const i=definitions.findIndex(c=>c.id===id);if(i>=0)definitions.splice(i,1);for(const r of registered)if(r.categoryId===id)r.categoryId=null;renderRules();},state:()=>({registered:structuredClone(registered),definitions:structuredClone(definitions),ruleWrites,categoryWrites,lastEditBase:structuredClone(lastEditBase),editBase:ruleRecoveryBase?structuredClone(ruleRecoveryBase.document):null}),failCategory(v){failCategory=v;},categoryAttempt:()=>structuredClone(categoryAttempt),categoryBase:()=>structuredClone(lastCategoryBase),pauseRule(){ruleGate={};},finishRule(fail=false){const gate=ruleGate;ruleGate=null;fail?gate.reject(Error('fixture rejected')):gate.resolve();},rulePending:()=>!!ruleGate?.resolve,candidate(rule,fixed){populateRuleEditor(rule,fixed,fixedRuleKey(rule),true);},presentation(row,cardId){return merchantPresentation()(row,{cardId});}};
  },
  beginLocalImport(snapshot){
    cloudStartupRunning=true;liveVault.unlocked=false;
    startupDisplay={snapshot,context:{clientId:'fixture',homeAccountId:'fixture'},guard:()=>{}};
    render();
  },
  finishLocalImport(){
    liveVault.unlocked=true;cloudStartupRunning=false;discardStartupDisplay(false);
    appendCloudRecordsKeepingDrafts(liveVault.records(),false);render();
  },
  stored(id){return liveVault.readonlyRecords().find(r=>r.id===id)},
  openUploader(){openImportAddDialog();},
  bindPaste(){bindPasteImport();},
  pendingYearBatch(value){liveVault.hasPendingYearBatch=value;},
  readFiles(files){return handleFiles(files);},
  add(raw){return acceptStatement(parseStatementText(raw,'pdf','synthetic.pdf'),{bytes:new Uint8Array([1,2,3]),mime:'application/pdf'});},
  state(){return importQueue().map(s=>({card:s.cardId,status:s.confirmation,collision:importCollision(s),source:pendingSources.has(s),id:savedIds.get(s)??null}));}
};
"""
            if mock_auth and file==module_root/'cloud/cloud-settings.js':
                # Substitute only the external MSAL loader; run the real auth state machine.
                loader="const url = new URL('../../vendor/msal/msal-browser.bundle.js', import.meta.url).href;\n            lib = await withinMicrosoftAuthDeadline(() => import(url), 8000);"
                assert source.count(loader)==1
                source=source.replace(loader,"lib = {PublicClientApplication: window.fixtureMsal};")
                # Supply only the MSAL instance and account. Exercise the real click handlers.
                source+="""
export function fixtureMicrosoft(instance, user, id){
  invalidateMicrosoftTokens();msal=instance;selectedAccount=user;activeId=id;reauthenticationRequired=true;authState='reauth';lastAuthIssue=null;updateUi();
}
"""
            modules[module_key(file)]='data:text/javascript;base64,'+base64.b64encode(source.encode()).decode()
        html=html.replace('</head>','<script type="importmap">'+json.dumps({'imports':modules})+'</script></head>')
        return html

    def test_import_duplicate_keeps_preview_card_choice_and_revision(self):
        html=self.offline_document(import_workspace=True)
        raw="\n".join(['ご利用代金請求明細書','楽天カード株式会社','2024年04月ご請求金額 ご利用カード','1,000円 楽天カード(Visa) ****-****-****-0000','お支払日 返済方法 引落口座 請求確定日 利用獲得ポイント 調整額 返金額','2024/04/27 口座振替 架空銀行 2024/04/12 10 0円 0円','利用日 利用店名 利用者 支払方法 利用金額 手数料/利息 支払総額 当月請求額 翌月繰越残高','2024/03/03 架空商店 本人 1回払い 1,000 0 1,000 1,000 0'])
        for width,mobile in ((1250,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate("""async raw=>{
                      await import('finance-fixture/main.js');
                      const {parseStatementText}=await import('finance-fixture/importers/statement-parser.js');
                      const s=parseStatementText(raw,'pdf','synthetic.pdf');
                      financeImportTest.prepare([{id:'stored-first',statement:{...s,cardId:'rakuten-etc'}},{id:'stored-second',statement:{...s,cardId:'rakuten-mizuho',confirmation:'provisional'}}]);
                      await financeImportTest.add(raw);
                    }""",raw)
                    self.assertFalse(page.locator('#toast').evaluate("el=>el.classList.contains('visible')"))
                    state=lambda:page.evaluate('financeImportTest.state()')
                    radios=page.locator('#import-rakuten-choice')
                    radios.locator('input[value="rakuten-etc"]').check(force=True)
                    self.assertEqual(state()[0]['collision'],'duplicate')
                    self.assertTrue(state()[0]['source'])
                    self.assertTrue(page.locator('#preview-content').is_visible())
                    self.assertIn('架空商店',page.locator('#transaction-rows').inner_text())
                    self.assertTrue(page.locator('#batch-import').is_disabled())
                    self.assertEqual(page.locator('#statement-list .statement-card.duplicate').count(),1)
                    self.assertFalse(page.locator('#import-upload-feedback').is_visible())
                    self.assertFalse(page.locator('#import-inline-entry').is_visible())
                    radios.locator('input[value="rakuten-mizuho"]').check(force=True)
                    page.locator('#import-revision-dialog').wait_for()
                    self.assertEqual(page.locator('#import-revision-title').inner_text(),'明細を確定に更新')
                    self.assertEqual(page.locator('#import-revision-accept').inner_text(),'確定に更新')
                    self.assertIn('2024年4月分',page.locator('#import-revision-summary').inner_text())
                    self.assertNotIn('2024-04',page.locator('#import-revision-summary').inner_text())
                    self.assertFalse(page.locator('#import-revision-stats').is_visible())
                    self.assertFalse(page.locator('#import-revision-details').is_visible())
                    page.locator('#import-revision-cancel').click()
                    self.assertEqual(state()[0]['collision'],'revision')
                    self.assertTrue(state()[0]['source'])
                    radios.locator('input[value="rakuten-etc"]').check(force=True)
                    self.assertEqual(state()[0]['collision'],'duplicate')
                    radios.locator('input[value="rakuten-mizuho"]').check(force=True)
                    page.locator('#import-revision-accept').click()
                    self.assertEqual(state(),[{'card':'rakuten-mizuho','status':'confirmed','collision':None,'source':True,'id':'stored-second'}])
                    self.assertFalse(page.locator('#toast').evaluate("el=>el.classList.contains('visible')"))
                    page.locator('#batch-import').click(trial=True)
                    self.assertTrue(page.locator('#batch-import').is_enabled())
                    page.locator('#statement-list .statement-remove').click()
                    self.assertEqual(state(),[])
                    self.assertTrue(page.locator('#import-inline-entry').is_visible())
                    self.assertFalse(page.locator('#import-upload-feedback').is_visible())
                    self.assertFalse(page.locator('#import-view > .results-grid').is_visible())
                    # A same-content provisional PDF cannot regress a stored confirmed bill.
                    provisional_raw=raw+'\n請求金額確定前の明細'
                    page.evaluate('raw=>financeImportTest.add(raw)',provisional_raw)
                    radios.locator('input[value="rakuten-etc"]').check(force=True)
                    self.assertEqual(state()[0]['status'],'provisional')
                    self.assertEqual(state()[0]['collision'],'duplicate')
                    self.assertTrue(state()[0]['source'])
                    self.assertTrue(page.locator('#batch-import').is_disabled())
                    self.assertFalse(page.locator('#import-revision-dialog').is_visible())
                    self.assertEqual(page.get_by_text('原本を確認して確定明細として扱う',exact=True).count(),0)
                    self.assertIn('同一内容の明細があります。保存されません',page.locator('#notice-list').inner_text())
                    self.assertIn('架空商店',page.locator('#transaction-rows').inner_text())
                    page.locator('#statement-list .statement-remove').click()
                    self.assertEqual(state(),[])
                    # Changed PDF requires explicit regression approval.
                    changed=provisional_raw.replace('1,000円','1,200円').replace('1,000 0 1,000 1,000 0','1,200 0 1,200 1,200 0')
                    page.evaluate('raw=>financeImportTest.add(raw)',changed)
                    radios.locator('input[value="rakuten-etc"]').check(force=True)
                    revision=page.locator('#import-revision-dialog');revision.wait_for()
                    self.assertTrue(page.locator('#import-revision-accept').is_disabled())
                    self.assertIn('確定済み明細が暫定',revision.inner_text())
                    self.assertIn('200円',revision.locator('#import-revision-debit').inner_text())
                    page.locator('#import-revision-override-accept').check()
                    self.assertTrue(page.locator('#import-revision-accept').is_enabled())
                    page.locator('#import-revision-cancel').click()
                    page.locator('#statement-list .statement-remove').click()
                    self.assertEqual(state(),[])
                    # Real paste handler: the textarea contains plain TSV. A rich
                    # clipboard representation must not override it or be parsed.
                    page.evaluate("financeImportTest.bindPaste();document.getElementById('paste-pane').open=true")
                    paste=page.locator('#paste-input')
                    tsv='三井住友カード\n2024年05月28日お支払い分\nご利用明細合計 258円\n24/04/10\t架空<b>商店</b>\tご本人\t1回払い\t24/05\t258'
                    paste.evaluate("""(el,text)=>{
                      const data=new DataTransfer();data.setData('text/plain',text);
                      data.setData('text/html','<table><tr><td>24/04/10</td><td>別の利用先</td><td>999</td></tr></table>');
                      el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
                    }""",tsv)
                    # Synthetic paste events do not insert text by default.
                    paste.fill('   ');page.locator('#parse-paste').click()
                    self.assertEqual(paste.input_value(),'   ');self.assertEqual(state(),[])
                    paste.fill(tsv);page.evaluate('financeImportTest.pendingYearBatch(true)');page.locator('#parse-paste').click()
                    self.assertEqual(paste.input_value(),tsv);self.assertEqual(state(),[])
                    page.evaluate('financeImportTest.pendingYearBatch(false)');page.locator('#parse-paste').click()
                    page.wait_for_function('financeImportTest.state().length===1')
                    from playwright.sync_api import expect
                    expect(page.locator('#transaction-rows')).to_contain_text('架空<b>商店</b>')
                    self.assertNotIn('別の利用先',page.locator('#transaction-rows').inner_text())
                    self.assertEqual(page.locator('#transaction-rows .preview-merchant-name b').count(),0)
                    self.assertEqual(state()[0]['source'],False)
                    self.assertEqual(paste.input_value(),'')
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_card_payment_history_and_statement_date_correction(self):
        from datetime import datetime, timezone
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True)
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850})
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.clock.set_fixed_time(datetime(2026,12,1,3,tzinfo=timezone.utc))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const record={id:'history-bill',statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'csv',sourceName:'synthetic.csv',billingMonth:'2026-11',paymentDate:'2026-11-10',confirmation:'confirmed',statedTotal:500,warnings:[],rows:[{id:'history-row',usedOn:'2026-10-01',merchant:'SHOP',amount:500}]}};
                      const assets={cardPreferences:{'smbc-nl':{paymentHistory:[{effectiveMonth:'2026-09',timing:{monthOffset:0,day:10}}],pointRatePercent:1}},cardDebitAccounts:{'smbc-nl':'rakuten-bank'}};
                      financeImportTest.prepare([record],false,[],assets);await financeImportTest.editPaymentSettings(assets);
                    }""")
                    page.locator('input[name="card-setting-selected"][value="smbc-nl"]').check()
                    panel=page.locator('.card-setting-item:not([hidden])')
                    panel.get_by_label('明細公開日以降は確定扱いで登録する').select_option('on')
                    panel.get_by_label('適用開始（請求月）').fill('2027-01')
                    panel.get_by_label('引落月',exact=True).select_option('1')
                    panel.get_by_label('毎月の引落日').fill('27')
                    page.locator('#settings-card-save').click()
                    page.wait_for_function("financeImportTest.paymentSettings()['smbc-nl'].paymentHistory.length===2")
                    self.assertEqual(page.evaluate("financeImportTest.paymentSettings()['smbc-nl'].pointRatePercent"),1)
                    # Preserve the complete history handed to the protected assets writer.
                    saved=page.evaluate("financeImportTest.paymentSettings()['smbc-nl']")
                    self.assertNotIn('payment',saved)
                    self.assertTrue(saved['confirmAfterPublication'])
                    self.assertEqual(saved['paymentHistory'],[
                        {'effectiveMonth':'2026-09','timing':{'monthOffset':0,'day':10}},
                        {'effectiveMonth':'2027-01','timing':{'monthOffset':1,'day':27}}])
                    self.assertEqual(page.evaluate("financeImportTest.importPaymentDate('smbc-nl','2026-10')"),'2026-10-13')
                    self.assertEqual(page.evaluate("financeImportTest.importPaymentDate('smbc-nl','2027-01')"),'2027-03-01')
                    self.assertIsNone(page.evaluate("financeImportTest.importPaymentDate('smbc-nl','2026-08')"))
                    expect(panel.get_by_label('引落日の変更予定の操作')).to_have_value('replace')
                    panel.get_by_label('適用開始（請求月）').fill('2027-02')
                    page.locator('#settings-card-save').click()
                    page.wait_for_function("financeImportTest.paymentSettings()['smbc-nl'].paymentHistory.at(-1).effectiveMonth==='2027-02'")
                    self.assertEqual(page.evaluate("financeImportTest.paymentSettings()['smbc-nl'].paymentHistory.map(x=>x.effectiveMonth)"),['2026-09','2027-02'])
                    self.assertEqual(page.evaluate("financeImportTest.importPaymentDate('smbc-nl','2027-01')"),'2027-01-12')
                    panel.get_by_label('引落日の変更予定の操作').select_option('cancel')
                    expect(panel.get_by_label('毎月の引落日')).to_be_disabled()
                    page.locator('#settings-card-save').click()
                    page.wait_for_function("financeImportTest.paymentSettings()['smbc-nl'].paymentHistory.length===1")
                    expect(panel.get_by_label('引落日の変更予定の操作')).to_have_count(0)
                    self.assertEqual(page.evaluate("financeImportTest.paymentSettings()['smbc-nl'].pointRatePercent"),1)
                    self.assertEqual(page.evaluate("financeImportTest.importPaymentDate('smbc-nl','2027-02')"),'2027-02-10')
                    self.assertEqual(page.evaluate("financeImportTest.stored('history-bill').statement.paymentDate"),'2026-11-10')
                    page.evaluate("financeImportTest.manage('history-bill')")
                    date=page.locator('#manage-payment');expect(date).to_have_value('2026-11-10')
                    date.fill('2026-12-01');expect(page.locator('#manage-clear-changes')).to_be_enabled()
                    page.locator('#manage-clear-changes').click();self.assertEqual(page.locator('.finance-confirm-dialog').count(),0);expect(date).to_have_value('2026-11-10')
                    date.fill('2026-12-01');expect(page.locator('#manage-save')).to_be_enabled()
                    self.assertEqual(page.evaluate("financeImportTest.stored('history-bill').statement.paymentDate"),'2026-11-10')
                    page.locator('#manage-save').click()
                    page.wait_for_function("financeImportTest.stored('history-bill').statement.paymentDate==='2026-12-01'")
                    self.assertEqual(page.evaluate("financeImportTest.importPaymentDate('smbc-nl','2026-11')"),'2026-12-01')
                    page.evaluate("financeImportTest.openPaymentImport()")
                    page.evaluate("""async()=>{const csv='架空名義,****0000,三井住友カードＶＩＳＡ（ＮＬ）,,,\\n2026/7/5,架空店舗,500,1,1,500\\n,,,,,500\\n';await financeImportTest.readFiles([new File([csv],'202608.csv')]);}""")
                    draft=page.locator('#import-payment-date');expect(draft).to_be_visible();expect(draft).to_have_value('')
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        style=draft.evaluate('''e=>{const s=getComputedStyle(e),r=e.getBoundingClientRect(),parent=e.parentElement.getBoundingClientRect(),ref=getComputedStyle(document.getElementById('manage-payment'));return {border:s.borderTopWidth,radius:s.borderRadius,background:s.backgroundColor,color:s.color,scheme:s.colorScheme,height:r.height,inside:r.right<=parent.right+1&&r.left>=parent.left-1,match:['borderTopColor','backgroundColor','color','borderRadius'].every(k=>s[k]===ref[k])}}''')
                        self.assertEqual(style['border'],'1px');self.assertEqual(style['radius'],'8px');self.assertEqual(style['scheme'],theme)
                        self.assertGreaterEqual(style['height'],32);self.assertTrue(style['inside'] and style['match'],style)
                    draft.fill('2026-08-10');expect(page.locator('#batch-import')).to_be_enabled()
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_manual_zero_registration_and_actual_replacement(self):
        html=self.offline_document(import_workspace=True)
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[];page.set_default_timeout(5000)
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate("async()=>{await import('finance-fixture/main.js');financeImportTest.prepare([],true);}")
                    state=lambda:page.evaluate('financeImportTest.state()')
                    records=lambda:page.evaluate('financeImportTest.all()')
                    def open_zero(card,period):
                        page.locator('#import-manual-zero-open').click()
                        page.locator('#manual-zero-card').select_option(card)
                        page.locator('#manual-zero-year').select_option(period[:4])
                        page.locator('#manual-zero-period').select_option(period)
                    def add_zero():
                        page.locator('#manual-zero-form button[type=submit]').click()
                        page.locator('#manual-zero-dialog').wait_for(state='hidden')
                    # Geometry and palette must match the existing form components.
                    def check_zero_layout():
                        self.assertTrue(page.locator('#manual-zero-dialog').is_visible())
                        bounds=page.locator('#manual-zero-dialog').bounding_box()
                        self.assertGreaterEqual(bounds['x'],0)
                        self.assertLessEqual(bounds['x']+bounds['width'],width+1)
                        for selector in ('#manual-zero-card','#manual-zero-year','#manual-zero-period'):
                            geometry=page.locator(selector).evaluate('''e=>{
                              const s=getComputedStyle(e),r=e.getBoundingClientRect();
                              const expected=getComputedStyle(document.querySelector('#manual-zero-dialog'));
                              return {height:r.height,left:r.left,right:r.right,radius:parseFloat(s.borderTopLeftRadius),
                                border:parseFloat(s.borderTopWidth),background:s.backgroundColor,color:s.color,
                                expectedBackground:expected.backgroundColor,expectedColor:expected.color};
                            }''')
                            self.assertGreaterEqual(geometry['height'],44 if mobile else 42)
                            self.assertGreaterEqual(geometry['radius'],8)
                            self.assertGreaterEqual(geometry['border'],1)
                            self.assertGreaterEqual(geometry['left'],bounds['x'])
                            self.assertLessEqual(geometry['right'],bounds['x']+bounds['width']+1)
                            self.assertEqual(geometry['background'],geometry['expectedBackground'])
                            self.assertEqual(geometry['color'],geometry['expectedColor'])
                    open_zero('amazon','2024-04')
                    check_zero_layout()
                    page.evaluate("document.documentElement.dataset.theme='dark'")
                    check_zero_layout()
                    page.evaluate("delete document.documentElement.dataset.theme")
                    page.locator('#manual-zero-cancel').click()
                    self.assertEqual(state(),[])
                    open_zero('amazon','2024-04');add_zero()
                    self.assertEqual(state()[0]['card'],'amazon')
                    self.assertFalse(state()[0]['source'])
                    for selector in ('#import-manual-zero-open','#import-add-open'):
                        bounds=page.locator(selector).bounding_box()
                        self.assertIsNotNone(bounds)
                        self.assertGreaterEqual(bounds['x'],0)
                        self.assertLessEqual(bounds['x']+bounds['width'],width+1)
                    open_zero('bic-suica','2024-04');add_zero()
                    self.assertEqual(len(state()),2)
                    page.locator('#import-manual-zero-open').click()
                    page.locator('#manual-zero-card').select_option('amazon')
                    page.locator('#manual-zero-year').select_option('2024')
                    self.assertEqual(page.locator('#manual-zero-period option[value="2024-04"]').count(),0)
                    self.assertTrue(page.locator('#manual-zero-form button[type=submit]').is_disabled())
                    # Even an option injected after the list was built cannot bypass the guard.
                    page.locator('#manual-zero-period').evaluate("e=>{e.add(new Option('4月','2024-04'));e.value='2024-04';e.dispatchEvent(new Event('change'));}")
                    page.locator('#manual-zero-form button[type=submit]').click()
                    self.assertIn('既にあります',page.locator('#manual-zero-error').inner_text())
                    self.assertEqual(page.locator('#manual-zero-period option[value="2024-04"]').count(),0)
                    page.locator('#manual-zero-cancel').click()
                    self.assertEqual(len(state()),2)
                    page.locator('#batch-import').click()
                    page.wait_for_function('financeImportTest.all().length===2 && financeImportTest.state().length===0',timeout=5000)
                    amazon=next(r for r in records() if r['statement']['cardId']=='amazon')
                    self.assertEqual(amazon['statement']['rows'],[])
                    self.assertEqual(amazon['statement']['statedTotal'],0)
                    self.assertIsNone(amazon['statement']['paymentDate'])
                    self.assertNotIn('originalId',amazon)
                    page.evaluate('id=>financeImportTest.manage(id)',amazon['id'])
                    self.assertTrue(page.locator('#manage-add-row').is_disabled())
                    self.assertFalse(page.locator('#manage-original-download').is_visible())
                    page.evaluate("()=>financeImportTest.managePeriod('2024-04')")
                    page.locator('#manage-manual-zero-open').click()
                    self.assertEqual(page.locator('#manual-zero-year').input_value(),'2024')
                    page.locator('#manual-zero-card').select_option('rakuten-etc')
                    check_zero_layout()
                    self.assertEqual(page.locator('#manual-zero-period').input_value(),'2024-04')
                    add_zero()
                    page.wait_for_function("!document.getElementById('import-view').classList.contains('hidden')",timeout=5000)
                    page.locator('#batch-import').click()
                    page.wait_for_function('financeImportTest.all().length===3 && financeImportTest.state().length===0',timeout=5000)
                    actual={'provider':'smbc','cardId':'amazon','sourceKind':'paste','sourceName':'synthetic','billingMonth':'2024-03','paymentDate':'2024-04-10','statedTotal':980,'confirmation':'confirmed','warnings':[],'rows':[{'id':'actual-row','usedOn':'2024-03-01','merchant':'TEST SHOP','amount':980}]}
                    page.evaluate('s=>{void financeImportTest.addStatement(s)}',actual)
                    page.locator('#import-revision-dialog').wait_for()
                    page.locator('#import-revision-accept').click()
                    page.wait_for_function('financeImportTest.state().length===1',timeout=5000)
                    self.assertEqual(state()[0]['id'],amazon['id'])
                    page.locator('#batch-import').click()
                    page.wait_for_function("id=>financeImportTest.stored(id).statement.statedTotal===980 && financeImportTest.state().length===0",arg=amazon['id'],timeout=5000)
                    self.assertEqual(len(records()),3)
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_manual_zero_only_offers_unregistered_payment_months(self):
        html=self.offline_document(import_workspace=True)
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[];page.set_default_timeout(5000)
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const {createManualZeroStatement}=await import('finance-fixture/models/types.js');
                      const bill=(id,card,billing,payment,confirmation)=>({id,statement:{provider:'smbc',cardId:card,sourceKind:'paste',sourceName:'synthetic',billingMonth:billing,paymentDate:payment+'-10',statedTotal:980,confirmation,warnings:[],rows:[{id:'row-'+id,usedOn:billing+'-01',merchant:'TEST SHOP',amount:980}]}});
                      financeImportTest.prepare([
                        bill('confirmed','amazon','2024-03','2024-04','confirmed'),
                        bill('provisional','amazon','2024-04','2024-05','provisional'),
                        bill('unknown','amazon','2024-05','2024-06','unknown'),
                        {id:'manual',statement:createManualZeroStatement('amazon','2024-07')},
                        {id:'pdf-zero',statement:{...createManualZeroStatement('rakuten-etc','2024-04'),sourceKind:'pdf',sourceName:'synthetic.pdf'}},
                        ...Array.from({length:12},(_,i)=>({id:'full-'+i,statement:createManualZeroStatement('amazon','2023-'+String(i+1).padStart(2,'0'))}))
                      ],true);
                      await financeImportTest.addStatement(bill('queued','amazon','2024-07','2024-08','confirmed').statement);
                    }""")
                    year=page.locator('#manual-zero-year');month=page.locator('#manual-zero-period');card=page.locator('#manual-zero-card');submit=page.locator('#manual-zero-form button[type=submit]')
                    options=lambda:month.locator('option').evaluate_all("os=>os.map(o=>o.value).filter(Boolean)")
                    page.locator('#import-manual-zero-open').click()
                    self.assertTrue(month.is_disabled());self.assertTrue(submit.is_disabled())
                    card.select_option('amazon');year.select_option('2024')
                    self.assertEqual(set(options()),{f'2024-{m:02d}' for m in (1,2,3,9,10,11,12)})
                    month.select_option('2024-03');self.assertFalse(submit.is_disabled())
                    card.select_option('bic-suica')
                    self.assertEqual(len(options()),12);self.assertEqual(month.input_value(),'2024-03')
                    month.select_option('2024-04');card.select_option('rakuten-etc')
                    self.assertNotIn('2024-04',options());self.assertEqual(month.input_value(),'');self.assertTrue(submit.is_disabled())
                    card.select_option('amazon');year.select_option('2023')
                    self.assertEqual(options(),[]);self.assertTrue(month.is_disabled());self.assertTrue(submit.is_disabled())
                    card.select_option('bic-suica');self.assertEqual(len(options()),12);self.assertFalse(month.is_disabled())
                    current=page.evaluate("new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'}).slice(0,7)")
                    year.select_option(current[:4]);self.assertEqual(len(options()),int(current[5:]));self.assertTrue(all(p<=current for p in options()))
                    page.locator('#manual-zero-cancel').click()
                    page.locator('#statement-list .statement-remove').click()
                    page.locator('#import-manual-zero-open').click();card.select_option('amazon');year.select_option('2024')
                    self.assertIn('2024-08',options());page.locator('#manual-zero-cancel').click()
                    page.evaluate("()=>{financeImportTest.manage('confirmed');financeImportTest.managePeriod('2024-04');}")
                    page.locator('#manage-manual-zero-open').click();card.select_option('amazon')
                    self.assertEqual(year.input_value(),'2024');self.assertNotIn('2024-04',options());self.assertEqual(month.input_value(),'');self.assertTrue(submit.is_disabled())
                    card.select_option('bic-suica');self.assertEqual(month.input_value(),'2024-04');self.assertFalse(submit.is_disabled())
                    page.locator('#manual-zero-cancel').click();self.assertEqual(errors,[])
                finally:context.close()

    def test_local_file_progress_in_shared_uploader(self):
        html=self.offline_document(import_workspace=True)
        raw="\n".join(['ご利用代金請求明細書','楽天カード株式会社','2024年04月ご請求金額 ご利用カード','1,000円 楽天カード(Visa) ****-****-****-0000','お支払日 返済方法 引落口座 請求確定日 利用獲得ポイント 調整額 返金額','2024/04/27 口座振替 架空銀行 2024/04/12 10 0円 0円','利用日 利用店名 利用者 支払方法 利用金額 手数料/利息 支払総額 当月請求額 翌月繰越残高','2024/03/03 架空商店 本人 1回払い 1,000 0 1,000 1,000 0'])
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate("""async raw=>{
                      await import('finance-fixture/main.js');financeImportTest.prepare([]);
                      await financeImportTest.readFiles([{name:'bad1.txt',size:1},{name:'bad2.txt',size:1}]);
                      window.inlineFailure={feedback:document.getElementById('import-upload-feedback').textContent,list:document.getElementById('statement-list').textContent,toast:document.querySelector('#toast .activity-message').textContent};
                      (await import('finance-fixture/ui/activity-feedback.js')).clearActivity();
                      await financeImportTest.add(raw);
                      financeImportTest.openUploader();
                      let release;const file={name:'fixture.csv',size:8,arrayBuffer:()=>new Promise(resolve=>{release=()=>resolve(new TextEncoder().encode('invalid!').buffer);})};
                      window.pendingImport=financeImportTest.readFiles([file]);window.releaseImport=()=>release();
                    }""",raw)
                    inline=page.evaluate('inlineFailure')
                    self.assertEqual(inline['feedback'],'');self.assertIn('bad1.txt',inline['list']);self.assertIn('bad2.txt',inline['list'])
                    self.assertEqual(inline['toast'],'2件の明細を解析できませんでした。')
                    self.assertTrue(page.locator('#import-add-dialog').is_visible())
                    self.assertTrue(page.locator('#import-file-progress').is_visible())
                    self.assertTrue(page.locator('#file-input').is_disabled())
                    self.assertTrue(page.locator('#parse-paste').is_disabled())
                    self.assertFalse(page.locator('#toast').evaluate("e=>e.classList.contains('visible')"))
                    page.evaluate('releaseImport()');page.evaluate('pendingImport')
                    self.assertFalse(page.locator('#import-file-progress').is_visible())
                    self.assertTrue(page.locator('#file-input').is_enabled())
                    self.assertTrue(page.locator('#import-upload-feedback').is_visible())
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_saved_unknown_confirmation_and_shared_funding_buttons(self):
        html=self.offline_document(import_workspace=True)
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const statement={provider:'rakuten',cardId:'rakuten-etc',sourceKind:'pdf',sourceName:'synthetic.pdf',billingMonth:'2024-04',paymentDate:'2024-04-27',statedTotal:1000,confirmation:'unknown',warnings:[],rows:[{id:'stable-row',usedOn:'2024-03-01',merchant:'SAMPLE',merchantOverride:'表示名',amount:1000}]};
                      financeImportTest.prepare([{id:'saved-unknown',originalId:'stable-original',statement}]);financeImportTest.manage('saved-unknown');
                    }""")
                    flag=page.locator('#manage-list .statement-flag')
                    self.assertEqual(flag.inner_text(),'確定状態不明')
                    self.assertIn('金額照合OK・確定状態不明',page.locator('#manage-validation').inner_text())
                    before=page.evaluate("financeImportTest.stored('saved-unknown')")
                    action=page.locator('#manage-confirm-statement');action.click()
                    dialog=page.locator('.finance-confirm-dialog')
                    self.assertEqual(dialog.locator('h2').inner_text(),'明細の確定')
                    self.assertEqual(dialog.locator('.finance-confirm-message').inner_text(),'明細を確定します。よろしいですか？')
                    self.assertEqual(dialog.locator('.finance-modal-actions button').all_text_contents(),['キャンセル','はい'])
                    dialog.get_by_role('button',name='キャンセル').click()
                    self.assertEqual(page.evaluate("financeImportTest.stored('saved-unknown')"),before)
                    action.click();dialog.get_by_role('button',name='はい',exact=True).click()
                    page.wait_for_function("financeImportTest.stored('saved-unknown').statement.confirmation==='confirmed'")
                    before['statement']['confirmation']='confirmed'
                    self.assertEqual(page.evaluate("financeImportTest.stored('saved-unknown')"),before)
                    self.assertEqual(flag.inner_text(),'照合OK');self.assertFalse(action.is_visible())
                    page.locator('#manage-debit-adjustment summary').click()
                    page.locator('#manage-debit-amount').fill('0');page.locator('#manage-debit-amount').press('Tab')
                    page.locator('#manage-save').click()
                    page.wait_for_function("financeImportTest.stored('saved-unknown').statement.debitAdjustment?.amount===0")
                    self.assertEqual(page.evaluate("financeImportTest.stored('saved-unknown').statement.statedTotal"),1000)
                    page.locator('#manage-debit-clear').click();page.locator('#manage-save').click()
                    page.wait_for_function("!financeImportTest.stored('saved-unknown').statement.debitAdjustment")
                    page.evaluate("""async()=>{
                      const {initHome}=await import('finance-fixture/ui/home.js');const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const now=new Date(),prev=new Date(now.getFullYear(),now.getMonth()-1,15),month=`${prev.getFullYear()}-${String(prev.getMonth()+1).padStart(2,'0')}`;
                      const assets=emptyAssets();assets.mizuhoTransferPlan={enabled:true,leadDays:3,extraForSmallBills:true};assets.cardDebitAccounts={'rakuten-mizuho':'mizuho-bank'};
                      const statement={provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'synthetic',billingMonth:month,paymentDate:month+'-27',statedTotal:1000,confirmation:'confirmed',warnings:[],rows:[{id:'row',usedOn:month+'-01',merchant:'SAMPLE',amount:1000}]};
                      const source={assets,records:[{id:'bill',statement}],rules:[],categories:[],payroll:{ready:false,entries:[],syncedAt:null}};
                      const freeze=v=>{if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};source.records=freeze(source.records);
                      const writes=[];let online=true;const home=initHome({source:()=>source,navigate(){},canWrite:()=>online,saveMizuhoFunding:async(month,done,snapshot)=>{writes.push({month,done,snapshot});assets.mizuhoFundingChecks={[month]:{done,updatedAt:new Date().toISOString(),...snapshot}};}});for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='home-view');home.render();window.fundingFixture={home,source,statement,writes,freeze,setOnline(value){online=value;home.syncWriteAvailability();}};
                    }""")
                    button=page.locator('.home-funding-prior .home-funding-save');copy=page.locator('.home-funding-prior .home-funding-copy')
                    # The preceding save click can leave a hover state after switching
                    # views. Compare idle styles, not hover against idle.
                    page.mouse.move(0,0)
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        page.wait_for_function("""()=>!document.querySelector('.home-funding-prior .home-funding-save').matches(':hover')&&!document.getElementById('manage-save').matches(':hover')""")
                        colors=button.evaluate("""async b=>{const reference=document.getElementById('manage-save');reference.disabled=false;getComputedStyle(b).backgroundColor;getComputedStyle(reference).backgroundColor;await Promise.all([...b.getAnimations(),...reference.getAnimations()].map(a=>a.finished.catch(()=>{})));const s=getComputedStyle(b),r=getComputedStyle(reference);return [s.backgroundColor,s.color,s.borderColor,r.backgroundColor,r.color,r.borderColor]}""")
                        self.assertEqual(colors[:3],colors[3:])
                        self.assertGreaterEqual(button.bounding_box()['y'],copy.bounding_box()['y']+copy.bounding_box()['height']-1) if mobile else self.assertGreaterEqual(button.bounding_box()['x'],copy.bounding_box()['x']+copy.bounding_box()['width']-1)
                        self.assertLessEqual(button.bounding_box()['x']+button.bounding_box()['width'],width+1)
                        if mobile:
                            # Compute the actual picker fill even while its import page is not selected.
                            self.assertEqual(page.locator('#dropzone').evaluate('e=>getComputedStyle(e).backgroundColor'),colors[0])
                    page.evaluate("()=>{window.fundingNode=document.querySelector('.home-funding-prior .home-funding-save');fundingFixture.setOnline(false);}")
                    self.assertTrue(button.is_disabled())
                    page.evaluate('fundingFixture.setOnline(true)')
                    self.assertTrue(button.is_enabled())
                    self.assertTrue(page.evaluate("window.fundingNode===document.querySelector('.home-funding-prior .home-funding-save')"))
                    button.click();dialog=page.locator('.finance-confirm-dialog');self.assertEqual(dialog.locator('h2').inner_text(),'みずほ送金の確認')
                    amount=dialog.get_by_label('実際の送金累計額（円）')
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        style=amount.evaluate("e=>{const s=getComputedStyle(e),d=getComputedStyle(e.closest('dialog'));return {border:s.borderTopWidth,radius:s.borderRadius,font:s.fontSize,align:s.textAlign,background:s.backgroundColor,panel:d.backgroundColor,inside:e.getBoundingClientRect().right<=e.closest('dialog').getBoundingClientRect().right}}")
                        self.assertEqual(style['border'],'1px',style)
                        self.assertEqual(style['font'],'16px',style)
                        self.assertEqual(style['align'],'right',style)
                        self.assertEqual(style['background'],style['panel'],style)
                        self.assertTrue(style['inside'],style)
                    dialog.get_by_role('button',name='はい',exact=True).click()
                    page.wait_for_function("fundingFixture.writes.length===1 && !document.querySelector('.home-funding-prior')")
                    submitted=page.evaluate('fundingFixture.writes[0]');self.assertTrue(submitted['done']);self.assertEqual(submitted['snapshot']['billId'],'bill');self.assertEqual(submitted['snapshot']['billAmount'],1000);self.assertEqual(submitted['snapshot']['actualAmount'],10000)
                    page.evaluate("()=>{const f=fundingFixture;f.source.records=f.freeze([{id:'bill',statement:{...f.statement,debitAdjustment:{amount:11245}}}]);f.home.render()}")
                    self.assertEqual(button.inner_text(),'追加送金済み')
                    self.assertIn('不足 1,245円',page.locator('.home-funding-prior').inner_text())
                    button.click();dialog=page.locator('.finance-confirm-dialog')
                    self.assertEqual(dialog.get_by_label('実際の送金累計額（円）').input_value(),'15000')
                    dialog.get_by_role('button',name='はい',exact=True).click()
                    page.wait_for_function("fundingFixture.writes.length===2 && !document.querySelector('.home-funding-prior')")
                    self.assertEqual(page.evaluate('fundingFixture.writes[1].snapshot.actualAmount'),15000)
                    page.evaluate("()=>{const f=fundingFixture;f.source.assets.mizuhoFundingChecks={};f.source.records=f.freeze([{id:'bill',statement:{...f.statement,confirmation:'provisional'}}]);f.home.render()}")
                    review=page.locator('.home-funding-prior .home-funding-review');self.assertTrue(review.is_visible())
                    self.assertTrue(review.evaluate("b=>b.classList.contains('secondary-action')"))
                    self.assertGreaterEqual(review.bounding_box()['y'],copy.bounding_box()['y']+copy.bounding_box()['height']-1) if mobile else self.assertGreaterEqual(review.bounding_box()['x'],copy.bounding_box()['x']+copy.bounding_box()['width']-1)
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_bank_warning_limits_save_and_show_uncertain_shortage(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const {localDay}=await import('finance-fixture/cloud/asset-projection.js');
                      const date=new Date(),tomorrow=new Date(date.getFullYear(),date.getMonth(),date.getDate()+1);
                      const data=emptyAssets(),writes=[];
                      data.snapshots=[{id:'balance-r',accountId:'rakuten-bank',balance:190000,observedAt:date.toISOString()}];
                      data.oneTime=[{id:'direct-expense',date:localDay(tomorrow),name:'銀行引落',amount:150000,kind:'expense',status:'planned',fromAccountId:'rakuten-bank',toAccountId:null}];
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>[],async setBalanceWarningLimits(value){writes.push(value);data.balanceWarningLimits=structuredClone(value);}};
                      const source=()=>vault.unlocked?{assets:vault.assetSettings(),records:[],rules:[],categories:[],payroll:{ready:false,entries:[],syncedAt:null}}:null;
                      const assets=initAssetsSettings(()=>vault,()=>[],()=>{});
                      const show=id=>{for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!==id);};
                      const home=initHome({source,navigate(target){if(target==='assets'){show('assets-page');assets.render();}}});
                      window.warningFixture={data,writes,vault,assets,home,show};show('assets-page');assets.render();
                    }''')
                    page.evaluate("for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='settings-view')")
                    panel=page.locator('#balance-warning-panel');panel.locator('summary').click()
                    r=panel.locator('#balance-warning-rakuten-bank');m=panel.locator('#balance-warning-mizuho-bank')
                    self.assertEqual(r.input_value(),'0');self.assertEqual(m.input_value(),'0')
                    r.fill('50000');m.fill('10000')
                    page.evaluate('warningFixture.assets.render()')
                    self.assertEqual(r.input_value(),'50000','rerender must preserve unsaved draft')
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        self.assertLessEqual(r.bounding_box()['x']+r.bounding_box()['width'],width+1)
                        self.assertLessEqual(m.bounding_box()['x']+m.bounding_box()['width'],width+1)
                    panel.get_by_role('button',name='保存').click()
                    page.wait_for_function('warningFixture.writes.length===1')
                    self.assertEqual(page.evaluate('warningFixture.writes[0]'),{'rakuten-bank':50000,'mizuho-bank':10000})
                    page.evaluate("warningFixture.show('home-view');warningFixture.home.render()")
                    warning=page.locator('.home-action').filter(has_text='楽天銀行の残高が設定下限を下回る可能性')
                    self.assertTrue(warning.is_visible());self.assertIn('40,000円 / 下限 50,000円',warning.inner_text())
                    warning.click();self.assertFalse(panel.is_visible());page.evaluate("for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='settings-view')");self.assertEqual(r.input_value(),'50000')
                    r.fill('0');panel.get_by_role('button',name='保存').click()
                    page.wait_for_function('warningFixture.writes.length===2')
                    page.evaluate("warningFixture.show('home-view');warningFixture.home.render()")
                    self.assertFalse(warning.is_visible())
                    page.evaluate("warningFixture.data.oneTime[0].amount=200000;warningFixture.home.render()")
                    shortage=page.locator('.home-action').filter(has_text='楽天銀行の残高が不足する可能性')
                    self.assertTrue(shortage.is_visible());self.assertIn('不足 10,000円',shortage.inner_text())
                    shortage.click();page.evaluate('warningFixture.vault.unlocked=false;warningFixture.assets.reset()')
                    self.assertEqual(r.input_value(),'');self.assertFalse(panel.is_visible())
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_activity_log_settings_disclosure_retains_errors_and_clears_on_lock(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':760},is_mobile=mobile,has_touch=mobile,reduced_motion='reduce')
                try:
                    page=context.new_page();errors=[];page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      document.documentElement.classList.remove('finance-nav-boot-collapsed');
                      const activity=await import('finance-fixture/ui/activity-feedback.js');
                      window.activityFixture=activity;activity.initActivityLog();
                      activity.showActivity('架空の警告','warn');activity.showActivity('架空のエラー','bad');
                      document.getElementById('toast').querySelector('button').click();
                      activity.showActivity('架空の保存完了','good');
                      activity.showActivity('架空の処理中','working');activity.showActivity('架空の一般情報','info');
                    }''')
                    self.assertEqual(page.locator('#activity-history-open,#activity-history-dialog,#activity-history-count,#activity-history-read').count(),0)
                    panel=page.locator('.activity-log-panel');logs=page.locator('#activity-log-list')
                    self.assertFalse(panel.is_visible())
                    page.evaluate('''()=>{for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='settings-view');}''')
                    self.assertTrue(panel.is_visible());self.assertEqual(panel.locator('summary strong').inner_text(),'操作ログ')
                    self.assertEqual(panel.evaluate("e=>e.previousElementSibling.id"),'cloud-advanced')
                    self.assertEqual(page.locator('#activity-log-note').count(),0)
                    self.assertFalse(logs.is_visible());self.assertIsNone(panel.get_attribute('open'))
                    panel.locator('summary').click();self.assertTrue(logs.is_visible())
                    page.evaluate("()=>document.getElementById('settings-view').classList.add('cloud-connection-pending')")
                    self.assertFalse(panel.is_visible());self.assertFalse(logs.is_visible())
                    page.evaluate("()=>document.getElementById('settings-view').classList.remove('cloud-connection-pending')")
                    self.assertTrue(panel.is_visible());self.assertTrue(logs.is_visible())
                    panel.locator('summary').click();self.assertFalse(logs.is_visible())
                    panel.locator('summary').click();self.assertTrue(logs.is_visible())
                    self.assertEqual(panel.locator('#activity-log-count').inner_text(),'3件')
                    self.assertEqual(logs.locator('.activity-log-entry').count(),3)
                    self.assertEqual(logs.locator('.activity-log-kind').all_inner_texts(),['完了','エラー','警告'])
                    self.assertIn('架空のエラー',logs.inner_text())
                    self.assertNotIn('架空の処理中',logs.inner_text())
                    self.assertNotIn('架空の一般情報',logs.inner_text())
                    self.assertEqual(panel.evaluate("e=>e.tagName==='DETAILS'&&e.parentElement.closest('details,dialog')===null"),True)
                    self.assertTrue(page.locator('#toast').evaluate("e=>e.classList.contains('visible')"))
                    page.evaluate("()=>{for(let i=0;i<205;i++)activityFixture.showActivity('架空の保存 '+i+' '+('長いログ'.repeat(35)),'good')}")
                    self.assertEqual(logs.locator('.activity-log-entry').count(),200)
                    self.assertIn('8件',page.locator('#activity-log-omitted').inner_text())
                    self.assertIn('架空の保存 204',logs.locator('.activity-log-entry').first.inner_text())
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        result=panel.evaluate('''p=>{const l=p.querySelector('#activity-log-list'),row=l.querySelector('.activity-log-entry'),ref=document.querySelector('#cloud-advanced'),r=p.getBoundingClientRect(),s=getComputedStyle(p),c=getComputedStyle(ref),a=getComputedStyle(p.querySelector('summary')),b=getComputedStyle(ref.querySelector('summary'));return {width:r.width,right:r.right,viewport:document.documentElement.clientWidth,inside:l.scrollWidth<=l.clientWidth+1,scroll:l.scrollHeight>l.clientHeight,cap:l.clientHeight,match:['backgroundColor','borderRadius','borderColor','marginTop','marginBottom'].every(k=>s[k]===c[k])&&['padding','minHeight','fontSize','fontWeight'].every(k=>a[k]===b[k]),font:getComputedStyle(row.querySelector('p')).fontSize}}''')
                        self.assertGreater(result['width'],0);self.assertLessEqual(result['right'],result['viewport']+1)
                        self.assertTrue(result['inside'] and result['scroll'] and result['match'],result)
                        self.assertLessEqual(result['cap'],320);self.assertEqual(result['font'],'13px')
                        logs.evaluate('e=>e.scrollTop=100');self.assertGreater(logs.evaluate('e=>e.scrollTop'),0)
                    page.evaluate('()=>activityFixture.clearActivity()')
                    self.assertTrue(panel.is_visible());self.assertEqual(logs.locator('.activity-log-entry').count(),0)
                    self.assertEqual(logs.inner_text(),'操作ログはありません。');self.assertEqual(logs.evaluate('e=>e.scrollTop'),0)
                    self.assertFalse(page.locator('#activity-log-omitted').is_visible());self.assertEqual(panel.locator('#activity-log-count').inner_text(),'0件')
                    self.assertFalse(page.locator('#toast').evaluate("e=>e.classList.contains('visible')"));self.assertEqual(errors,[])
                finally:context.close()

    def test_shared_period_navigation_and_action_roles(self):
        html=self.offline_document()
        for width,height,mobile in ((1100,750,False),(390,640,True),(320,480,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':height},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort())
                    page.set_content(html)
                    page.evaluate('''async()=>{
                      const nav=await import('finance-fixture/ui/period-navigator.js');
                      const summary=await import('finance-fixture/ui/monthly-summary.js');
                      const analysis=await import('finance-fixture/ui/analysis.js');
                      const reports=await import('finance-fixture/ui/monthly-reports.js');
                      const $=id=>document.getElementById(id);
                      window.summary=summary.initMonthlySummary({source:()=>null,openRecord:()=>{},openDrilldown:()=>{}});
                      window.summary.setPeriod('2026-12');
                      window.analysis=analysis.initAnalysis({source:()=>null,openMonth:()=>{},openDrilldown:()=>{},openSettings:()=>{}});window.analysis.render();
                      const vault={unlocked:true,loadArchivedReport:async()=>null,loadArchivedReports:async()=>[[],null]};
                      window.reports=reports.initMonthlyReports({source:()=>({source:null}),vault:()=>vault,openMonth:()=>{}});window.reports.openPeriod('2026-12');window.reports.render();
                      window.managerPeriod='2026-12';
                      nav.bindMonthNavigator($('manage-period-controls'),{previous:$('manage-prev-month'),picker:$('manage-period'),next:$('manage-next-month'),current:$('manage-current-month')},()=>window.managerPeriod,next=>window.managerPeriod=next,()=>({label:'請求月',today:'2026-11'}));
                      window.showOnly=(id)=>{for(const view of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"]'))view.classList.toggle('hidden',view.id!==id);};
                      window.showOnly('summary-view');
                    }''')
                    # Exercise all navigation behavior on desktop and standard mobile.
                    # At the narrow width retain the layout and destructive-action checks below.
                    if width != 320:
                        summary=page.locator('#monthly-period-controls')
                        summary.get_by_role('button',name='翌月').click()
                        self.assertEqual(summary.locator('input').input_value(),'2027-01')
                        summary.get_by_role('button',name='前月').click()
                        self.assertEqual(summary.locator('input').input_value(),'2026-12')
                        page.evaluate("window.summary.setPeriod('1900-02')")
                        self.assertTrue(summary.get_by_role('button',name='前月').is_disabled())
                        self.assertFalse(summary.get_by_role('button',name='翌月').is_disabled())
                        page.evaluate("window.summary.setPeriod('2199-12')")
                        self.assertTrue(summary.get_by_role('button',name='翌月').is_disabled())
                        page.evaluate("window.showOnly('manage-view')")
                        manager=page.locator('#manage-period-controls')
                        manager.get_by_role('button',name='翌月').click()
                        self.assertEqual(manager.locator('input').input_value(),'2027-01')
                        self.assertEqual(page.locator('#manage-show-all,#manage-provisional-only').count(),0)
                        self.assertTrue(manager.locator('#manage-unclassified').is_visible())
                        manager.get_by_role('button',name='前月').click()
                        self.assertEqual(manager.locator('input').input_value(),'2026-12')
                        manager.get_by_role('button',name='今月に戻る').click()
                        self.assertEqual(manager.locator('input').input_value(),'2026-11')
                        self.assertTrue(manager.evaluate('(el)=>el.previousElementSibling.tagName==="HEADER"'))
                        page.evaluate("window.showOnly('analysis-view')")
                        analysis=page.locator('#analysis-content .finance-period-nav')
                        self.assertTrue(analysis.get_by_role('button',name='翌月').is_disabled())
                        analysis.get_by_role('button',name='前月').click()
                        self.assertFalse(analysis.get_by_role('button',name='翌月').is_disabled())
                        page.locator('#analysis-content').get_by_role('button',name='年間',exact=True).click()
                        y=int(analysis.locator('select').input_value());self.assertTrue(analysis.get_by_role('button',name='翌年').is_disabled())
                        analysis.get_by_role('button',name='前年').click();self.assertEqual(analysis.locator('select').input_value(),str(y-1))
                        analysis.get_by_role('button',name='今年に戻る').click();self.assertEqual(analysis.locator('select').input_value(),str(y))
                        page.locator('#analysis-content').get_by_role('button',name='月次',exact=True).click()
                        page.evaluate("window.showOnly('reports-view')")
                        reports=page.locator('#reports-content .finance-period-nav')
                        reports.get_by_role('button',name='翌月').click()
                        self.assertEqual(reports.locator('input').input_value(),'2027-01')
                        page.wait_for_function("!document.querySelector('#reports-content .finance-period-nav input').disabled")
                    # Each route uses the same touch dimensions and fits the viewport in both palettes.
                    for view,selector in [('summary-view','#monthly-period-controls'),('manage-view','#manage-period-controls'),('analysis-view','#analysis-content .finance-period-nav'),('reports-view','#reports-content .finance-period-nav')]:
                        page.evaluate('(v)=>window.showOnly(v)',view)
                        result=page.locator(selector).evaluate('''el=>({height:el.querySelector('button').getBoundingClientRect().height, width:el.querySelector('button').getBoundingClientRect().width, fits:[...el.querySelectorAll('button,input')].every(x=>x.getBoundingClientRect().right<=document.documentElement.clientWidth+1)})''')
                        self.assertEqual(result['height'],44 if mobile else 40,result);self.assertEqual(result['width'],44 if mobile else 40,result);self.assertTrue(result['fits'],result)
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        gaps=page.evaluate('''()=>{
                          const rect=el=>el.getBoundingClientRect();
                          const gaps={};
                          for(const [view,target] of Object.entries({
                            'reports-view':'#reports-content','subscriptions-view':'#subscriptions-content',
                            'manage-view':'#manage-period-controls','import-view':'#import-upload-panel',
                            'assets-page':'.assets-account-layout'
                          })){
                            window.showOnly(view);
                            const root=document.getElementById(view);
                            if(view==='assets-page'){
                              root.classList.remove('hidden');
                              root.querySelector('#assets-lock-message').classList.add('hidden');
                              root.querySelector('#assets-workspace').classList.remove('hidden');
                            }
                            gaps[view]=rect(root.querySelector(target)).top-rect(root.querySelector('.finance-page-heading')).bottom;
                            const panel=root.querySelector('#import-upload-panel,.manage-index');
                            if(panel)gaps[view+'-padding']=parseFloat(getComputedStyle(panel).paddingTop);
                            if(view==='assets-page')root.classList.add('hidden');
                          }
                          return gaps;
                        }''')
                        self.assertGreater(gaps['reports-view'],0,gaps)
                        for key,gap in gaps.items():
                            if key.endswith('-padding'):
                                self.assertLess(gap,16,gaps)
                            else:
                                self.assertAlmostEqual(gap,gaps['reports-view'],delta=1,msg=gaps)
                        page.evaluate("window.showOnly('manage-view')")
                        result=page.locator('#manage-delete').evaluate('''el=>{const s=getComputedStyle(el);return {quiet:el.classList.contains('quiet-action'),danger:el.classList.contains('danger-action'),color:s.color,ink:getComputedStyle(document.querySelector('.workspace')).color,background:s.backgroundColor,border:s.borderTopWidth,decoration:s.textDecorationLine,opacity:Number(s.opacity)}}''')
                        self.assertTrue(result['danger'] and not result['quiet'],result)
                        self.assertEqual(result['color'],'rgb(165, 45, 55)' if theme=='light' else 'rgb(255, 183, 189)',result)
                        self.assertEqual(result['border'],'1px',result)
                        self.assertEqual(result['decoration'],'none',result)
                        # The confirmation uses the same destructive action style.
                        page.evaluate("async()=>{const m=await import('finance-fixture/ui/modal.js');void m.requestConfirmation({owner:{},title:'削除確認',message:'テスト明細',acceptLabel:'削除する',destructive:true});}")
                        confirm=page.get_by_role('button',name='削除する',exact=True)
                        self.assertTrue(confirm.evaluate("e=>e.classList.contains('danger-action')"))
                        self.assertEqual(confirm.evaluate('e=>getComputedStyle(e).color'),'rgb(165, 45, 55)' if theme=='light' else 'rgb(255, 183, 189)')
                        page.get_by_role('button',name='キャンセル',exact=True).click()
                    self.assertFalse(errors,errors)
                finally:
                    context.close()

    def test_polish_shared_actions_and_modal_geometry(self):
        html=self.offline_document()
        for width in (1100,390,320):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':750},is_mobile=width<800,has_touch=width<800)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort())
                    page.set_content(html)
                    self.assertTrue(page.locator('#home-view').is_visible())
                    self.assertFalse(page.locator('#import-view').is_visible())
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        result=page.evaluate('''()=>{
                          const $=id=>document.getElementById(id), cs=el=>getComputedStyle(el);
                          const actions=['batch-import','manage-save','cloud-login','assets-recurring-save','categories-dialog-save','import-revision-accept'].map(id=>({id,font:cs($(id)).fontSize,min:cs($(id)).minHeight,weight:cs($(id)).fontWeight,secondary:$(id).matches('.secondary-action,.danger-action'),synthesis:cs($(id)).fontSynthesisWeight,align:cs($(id)).alignItems,display:cs($(id)).display,padTop:cs($(id)).paddingTop,padBottom:cs($(id)).paddingBottom}));
                          $('assets-page').classList.remove('hidden');$('assets-workspace').classList.remove('hidden');
                          const closeIds=['import-add-close','import-revision-close','categories-dialog-close','recent-merchants-close','assets-once-close','cloud-connect-close','vault-close'];
                          const closes=closeIds.map(id=>{const el=$(id),dialog=el.closest('dialog');dialog.showModal();const r=el.getBoundingClientRect(),c=cs(el);const d=cs(dialog),dr=dialog.getBoundingClientRect();const result={id,w:r.width,h:r.height,font:c.fontSize,visible:r.width>0&&r.right<=document.documentElement.clientWidth+1,common:dialog.classList.contains('finance-modal'),radius:d.borderRadius,backdrop:getComputedStyle(dialog,'::backdrop').backgroundColor,inside:dr.left>=0&&dr.right<=innerWidth+1&&dr.top>=0&&dr.bottom<=innerHeight+1};dialog.close();return result;});
                          return {actions,closes,headingWeights:[...document.querySelectorAll('.finance-page-heading h1')].map(e=>({weight:cs(e).fontWeight,spacing:cs(e).letterSpacing})),originalHidden:$('manage-original-download').classList.contains('hidden'),duplicateSuccess:!!$('verification-ok'),amountDiff:!!$('amount-diff'),revisionText:$('import-revision-dialog').textContent};
                        }''')
                        for item in result['actions']:
                            self.assertEqual(item['font'],'13px',item)
                            self.assertEqual(item['weight'],'400' if item['secondary'] else '600',item)
                            expected = 44 if item['id']=='cloud-login' or width<=630 and item['id']=='assets-recurring-save' else 36 if width<=800 else 40
                            self.assertEqual(item['min'],f'{expected}px',item)
                            self.assertEqual(item['synthesis'],'none',item)
                            if width<=800 and expected==36:
                                self.assertEqual(item['align'],'center',item)
                                self.assertEqual(item['padTop'],item['padBottom'],item)
                                self.assertLessEqual(float(item['padTop'].removesuffix('px')),6,item)
                        self.assertTrue(result['headingWeights'])
                        self.assertTrue(all(h['weight']=='600' and h['spacing'] in ('0px','normal') for h in result['headingWeights']),result['headingWeights'])
                        for item in result['closes']:
                            self.assertEqual(item['w'],44 if width<=800 else 40,item)
                            self.assertEqual(item['h'],44 if width<=800 else 40,item)
                            self.assertEqual(item['font'],'25px',item)
                            self.assertTrue(item['visible'],item)
                            self.assertTrue(item['common'] and item['inside'],item)
                            self.assertEqual(item['radius'],'14px',item)
                            self.assertEqual(item['backdrop'],'rgba(12, 24, 42, 0.52)',item)
                        self.assertTrue(result['originalHidden']);self.assertFalse(result['duplicateSuccess']);self.assertTrue(result['amountDiff'])
                        self.assertIn('保存操作でOneDriveへ反映',result['revisionText'])
                    self.assertFalse(errors,errors)
                finally:
                    context.close()

    def test_v222_compact_mobile_controls_and_income_breakdown(self):
        html=self.offline_document(import_workspace=True)
        for width in (320,360,390,412):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=True,has_touch=True)
                try:
                    page=context.new_page();page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate("""async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      await import('finance-fixture/main.js');
                      const assets=emptyAssets(),vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>assets,captureAssetEditBase(){return {owner:this,document:structuredClone(assets),ref:null,guard:()=>{}};},merchantRules:()=>[],readonlyRecords:()=>[],fixedCostMigrations:()=>[]};
                      const ui=initAssetsSettings(()=>vault,()=>[],()=>{});
                      const now=new Date(),period=now.toLocaleDateString('sv-SE').slice(0,7);
                      const records=[{id:'synthetic-card',statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'synthetic',billingMonth:period,paymentDate:period+'-27',statedTotal:12000,confirmation:'confirmed',warnings:[],rows:[{id:'row',usedOn:period+'-01',merchant:'SAMPLE',amount:12000}]}}];
                      const show=id=>{for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!==id);};
                      const source={assets,records,rules:[],categories:[],payroll:{ready:true,syncedAt:1,entries:[{id:'main',employerId:'main',job:'main',kind:'salary',paidOn:period+'-25',netPay:190000},{id:'side',employerId:'side',job:'side',kind:'salary',paidOn:period+'-27',netPay:25000}]}};
                      const home=initHome({source:()=>source,navigate(){}});
                      window.v222={show,ui,home,records,source};show('settings-view');ui.render();document.getElementById('settings-nisa-panel').open=true;document.getElementById('settings-payroll-disclosure').open=true;
                    }""")
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        for field,button in (('#assets-birth-month','#assets-birth-save'),('#assets-payroll-deposit','#assets-payroll-deposit-save')):
                            a=page.locator(field).bounding_box();b=page.locator(button).bounding_box()
                            self.assertIsNotNone(a);self.assertIsNotNone(b);self.assertLessEqual(abs(a['height']-b['height']),1);self.assertLessEqual(abs(a['y']-b['y']),1);self.assertLess(b['width'],95);self.assertGreaterEqual(b['x'],a['x']+a['width']-1);self.assertAlmostEqual(b['height'],36,delta=1)
                    page.evaluate("v222.show('assets-page');v222.ui.render()")
                    self.assertTrue(page.locator('.assets-balance-form').evaluate_all('forms=>forms.every(f=>{const a=f.querySelector("input").getBoundingClientRect(),b=f.querySelector("button").getBoundingClientRect();return Math.abs(a.height-b.height)<=1&&Math.abs(b.height-36)<=1&&Math.abs(a.top-b.top)<=1&&b.width<95})'))
                    page.evaluate("v222.show('import-view');document.getElementById('paste-pane').open=true")
                    picker=page.locator('#dropzone').bounding_box();parse=page.locator('#parse-paste').bounding_box()
                    self.assertLessEqual(picker['height'],45);self.assertLess(picker['width'],width-90);self.assertLess(parse['width'],width-90)
                    page.evaluate("v222.show('home-view');v222.home.render()")
                    income=page.locator('.home-metric').first
                    for value in ('215,000円','本業','190,000円','副業','25,000円'):self.assertIn(value,income.inner_text())
                    home_parts=income.locator('.income-metric-parts').inner_text()
                    page.evaluate("financeImportTest.prepare(v222.records);financeImportTest.manage('synthetic-card')")
                    subtitle=page.locator('#manage-list .statement-main small').first
                    self.assertIn('引落',subtitle.inner_text());self.assertTrue(subtitle.evaluate('e=>e.scrollWidth<=e.clientWidth+1&&getComputedStyle(e).whiteSpace!=="nowrap"'))
                    row=page.locator('#manage-rows tr.manage-transaction-row')
                    self.assertTrue(row.locator('input').evaluate_all('xs=>xs.every(e=>getComputedStyle(e).display==="none")'))
                    self.assertTrue(row.locator('td[data-label="利用日"] .manage-row-read').is_visible())
                    merchant=row.locator('td[data-label="利用先"] .manage-row-read');amount=row.locator('td[data-label="金額"] .manage-row-read')
                    self.assertEqual(merchant.inner_text(),'SAMPLE');self.assertEqual(amount.inner_text(),'12,000円')
                    self.assertLessEqual(merchant.bounding_box()['x']+merchant.bounding_box()['width'],amount.bounding_box()['x'])
                    self.assertTrue(row.locator('.manage-row-delete').is_hidden());self.assertTrue(page.locator('#manage-add-row').is_hidden())
                    button=row.locator('.manage-row-edit');box=button.bounding_box();self.assertIsNotNone(box);self.assertLessEqual(box['height'],32);self.assertLessEqual(box['width'],70)
                    self.assertTrue(page.locator('body').evaluate('e=>e.scrollWidth<=innerWidth+2'))
                    button.click();dialog=page.locator('#manage-row-dialog');self.assertTrue(dialog.is_visible());self.assertEqual(dialog.get_by_role('textbox',name='利用先').input_value(),'SAMPLE')
                    dialog.get_by_role('button',name='キャンセル').click();self.assertEqual(dialog.count(),0)
                    page.set_viewport_size({'width':1100,'height':850});self.assertTrue(row.locator('input[aria-label="利用先"]').is_visible());self.assertTrue(button.is_hidden())
                    page.set_viewport_size({'width':width,'height':850})
                    page.evaluate("v222.show('settings-view');document.getElementById('cloud-advanced').open=true;document.getElementById('cloud-remember-register').classList.remove('hidden')")
                    self.assertFalse(page.locator('#cloud-lock-check-result').is_visible())
                    page.locator('#cloud-lock-check-result').evaluate("e=>e.textContent='テスト結果'")
                    self.assertTrue(page.locator('#cloud-lock-check-result').is_visible())
                    a=page.locator('#cloud-client-id').bounding_box();b=page.locator('#cloud-save-id').bounding_box()
                    self.assertLessEqual(abs(a['y']-b['y']),3);self.assertLess(b['width'],90)
                    self.assertEqual(page.locator('#cloud-save-id').inner_text(),'保存')
                    self.assertEqual(page.locator('.cloud-account-actions').evaluate('e=>getComputedStyle(e).justifyContent'),'flex-end')
                    page.evaluate("document.getElementById('recent-merchants-dialog').showModal()")
                    self.assertTrue(page.locator('.recent-merchants-note').is_visible());self.assertFalse(page.locator('#recent-merchants-count').is_visible())
                    page.evaluate("document.getElementById('recent-merchants-dialog').close();v222.show('assets-page');v222.ui.render()")
                    self.assertLess(page.locator('#assets-once-add').bounding_box()['width'],100)
                    page.evaluate("""async()=>{
                      const {initCardSettings}=await import('finance-fixture/ui/card-settings.js');
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initMonthlySummary}=await import('finance-fixture/ui/monthly-summary.js');
                      const assets=emptyAssets(),period=new Date().toLocaleDateString('sv-SE').slice(0,7);
                      assets.snapshots=[{id:'synthetic-bank',accountId:'rakuten-bank',balance:100000,observedAt:period+'-01T00:00:00Z'}];
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>assets};v222.show('settings-view');document.querySelector('.settings-card-disclosure').open=true;initCardSettings(()=>vault,()=>{});
                      const source={...v222.source,assets,currentPeriod:period};
                      v222.summarySource=source;v222.summary=initMonthlySummary({source:()=>source});v222.period=period;
                    }""")
                    rate=page.locator('.card-setting-item:not([hidden]) .card-setting-rate-edit input[type=number]');day=page.locator('.card-setting-item:not([hidden]) .card-setting-rate-edit input[type=date]')
                    self.assertLess(rate.bounding_box()['width'],day.bounding_box()['width']);self.assertLessEqual(abs(rate.bounding_box()['y']-day.bounding_box()['y']),2)
                    page.evaluate("v222.show('summary-view');v222.summary.setPeriod(v222.period)")
                    income=page.locator('.monthly-metric').first
                    self.assertIn('215,000円',income.inner_text())
                    self.assertEqual(income.locator('.income-metric-parts').inner_text(),home_parts)
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        self.assertTrue(income.locator('.income-metric-part').evaluate_all('rows=>rows.every(r=>r.scrollWidth<=r.clientWidth+1&&getComputedStyle(r.querySelector(".income-metric-amount")).whiteSpace==="nowrap")'))
                    page.evaluate("v222.summarySource.payroll={ready:false,loading:true,entries:[]};v222.summary.render()")
                    self.assertEqual(income.locator('.income-metric-amount').all_text_contents(),['未取得','未取得'])
                    self.assertIn('給与を読み込み中',income.inner_text())
                    page.evaluate("""async()=>{
                      const {changePeriod}=await import('finance-fixture/summary/monthly-summary.js');
                      const prior=changePeriod(v222.period,-1);
                      v222.summarySource.payroll={...v222.source.payroll,entries:[...v222.source.payroll.entries,{id:'prior-main',employerId:'main',job:'main',kind:'salary',paidOn:prior+'-25',netPay:123456}]};
                      v222.summary.setPeriod(prior);
                    }""")
                    self.assertEqual(income.locator('.income-metric-amount').all_text_contents(),['123,456円','0円'])
                    page.evaluate("v222.summarySource.payroll=v222.source.payroll;v222.summary.setPeriod(v222.period)")
                    svg=page.locator('.monthly-chart-plot .monthly-balance-svg')
                    page.wait_for_function("document.querySelector('.monthly-balance-svg')?.classList.contains('is-compact-chart')")
                    self.assertGreaterEqual(svg.bounding_box()['height'],200)
                    self.assertTrue(svg.evaluate("e=>e.clientWidth<=e.parentElement.clientWidth+1&&e.viewBox.baseVal.width===e.clientWidth"))
                    self.assertGreaterEqual(svg.locator('text').first.evaluate("e=>parseFloat(getComputedStyle(e).fontSize)*e.getScreenCTM().a"),11)
                    self.assertIn('1日',svg.locator('text').all_text_contents())
                    self.assertIn(str(__import__('calendar').monthrange(int(page.evaluate('v222.period').split('-')[0]),int(page.evaluate('v222.period').split('-')[1]))[1])+'日',svg.locator('text').all_text_contents())


                finally:context.close()

    def test_responsive_kpi_and_projection_axes(self):
        for width in (320,360,390,412):
            with self.subTest(width=width):
                page,context,errors=self.create_page(mobile=True,width=width)
                try:
                    self.prepare_graph(page)
                    svg=page.locator('.future-chart-svg')
                    page.wait_for_function("document.querySelector('.future-chart-svg')?.classList.contains('is-compact-chart')")
                    self.assertGreaterEqual(svg.bounding_box()['height'],200)
                    self.assertGreaterEqual(svg.locator('text').first.evaluate("e=>parseFloat(getComputedStyle(e).fontSize)*e.getScreenCTM().a"),11)
                    left,right=svg.locator('.future-gridline').first.evaluate("e=>[Number(e.getAttribute('x1')),Number(e.getAttribute('x2'))]")
                    svg.scroll_into_view_if_needed()
                    for x,expected in ((left,0),((left+right)/2,round(int(svg.get_attribute('aria-valuemax'))/2)),(right,int(svg.get_attribute('aria-valuemax')))):
                        pt=self.point(page,x);page.touchscreen.tap(pt['x'],pt['y'])
                        self.assertAlmostEqual(int(svg.get_attribute('aria-valuenow')),expected,delta=1)
                    page.evaluate("""()=>{
                      const host=document.createElement('div');host.className='workspace';document.body.append(host);
                      for(const name of ['home','monthly','reports','analysis']){
                        const grid=document.createElement('div');grid.className=name+'-metrics';host.append(grid);
                        for(const value of ['123,456円','1,234,567円','-1,234,567円','取得不能']){
                          const card=document.createElement(name==='home'?'button':'div');card.className=name+'-metric';grid.append(card);
                          const label=document.createElement('span');label.textContent='収支';const amount=document.createElement('strong');amount.textContent=value;
                          if(value==='取得不能')amount.className='data-status-muted';card.append(label,amount);
                        }
                      }
                    }""")
                    for theme in ('light','dark'):
                        page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                        self.assertTrue(page.locator('.workspace :is(.home-metrics,.monthly-metrics,.reports-metrics,.analysis-metrics)').evaluate_all("grids=>grids.every(g=>getComputedStyle(g).gridTemplateColumns.split(' ').length===1&&[...g.querySelectorAll('strong')].every(e=>e.scrollWidth<=e.clientWidth+1&&getComputedStyle(e).whiteSpace==='nowrap'))"))
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_mobile_header_scroll_direction(self):
        html=self.offline_document(import_workspace=True)
        for width,mobile in ((390,True),(1100,False)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':650},is_mobile=mobile,has_touch=mobile,reduced_motion='reduce')
                try:
                    page=context.new_page();errors=[];page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      financeImportTest.initMobileHeader();
                      document.querySelectorAll('.workspace > .content > :is(section,div)[id]').forEach(e=>e.classList.toggle('hidden',e.id!=='home-view'));
                      document.querySelector('#home-content').style.minHeight='2200px';
                    }""")
                    sidebar=page.locator('#finance-sidebar')
                    def scroll(y):
                        page.evaluate('(y)=>window.scrollTo(0,y)',y)
                        page.evaluate('()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
                    def hidden():return sidebar.evaluate("e=>e.classList.contains('mobile-header-hidden')")
                    self.assertFalse(hidden())
                    if mobile:
                        scroll(250);self.assertTrue(hidden())
                        self.assertLessEqual(sidebar.bounding_box()['y']+sidebar.bounding_box()['height'],1)
                        scroll(247);self.assertTrue(hidden()) # small movement should not flicker
                        scroll(238);self.assertFalse(hidden())
                        self.assertAlmostEqual(sidebar.bounding_box()['y'],0,delta=1)
                        page.evaluate('financeImportTest.openReleaseMenu()');scroll(400);self.assertFalse(hidden())
                        page.evaluate('financeImportTest.closeReleaseMenu()');scroll(500);self.assertTrue(hidden())
                        page.locator('#mobile-nav-toggle').focus();self.assertFalse(hidden())
                        page.evaluate('document.activeElement.blur()');scroll(600);self.assertTrue(hidden())
                        scroll(0);self.assertFalse(hidden())
                        scroll(250);self.assertTrue(hidden())
                        page.set_viewport_size({'width':1100,'height':650})
                        page.wait_for_function("!document.querySelector('#finance-sidebar').classList.contains('mobile-header-hidden')")
                    else:
                        scroll(250);self.assertFalse(hidden())
                        self.assertEqual(sidebar.evaluate('e=>getComputedStyle(e).transform'),'none')
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_mobile_import_preview_uses_document_scroll(self):
        html=self.offline_document(import_workspace=True)
        raw="\n".join(['ご利用代金請求明細書','楽天カード株式会社','2024年04月ご請求金額 ご利用カード','30,000円 楽天カード(Visa) ****-****-****-0000','お支払日 返済方法 引落口座 請求確定日 利用獲得ポイント 調整額 返金額','2024/04/27 口座振替 架空銀行 2024/04/12 10 0円 0円','利用日 利用店名 利用者 支払方法 利用金額 手数料/利息 支払総額 当月請求額 翌月繰越残高']+[f'2024/03/03 架空商店{i:02d} 本人 1回払い 1,000 0 1,000 1,000 0' for i in range(30)])
        context=self.browser.new_context(viewport={'width':360,'height':850},is_mobile=True,has_touch=True)
        try:
            page=context.new_page();page.route('**/*',lambda route:route.abort());page.set_content(html)
            page.evaluate("""async raw=>{await import('finance-fixture/main.js');financeImportTest.prepare([]);await financeImportTest.add(raw);await financeImportTest.add(raw.replace('2024年04月','2024年05月').replace('2024/04/','2024/05/'));}""",raw)
            page.locator('#import-rakuten-choice input[value="rakuten-etc"]').check(force=True)
            self.assertGreaterEqual(page.locator('#statement-list .statement-card').count(),2)
            self.assertEqual(page.locator('#transaction-rows tr').count(),30)
            scroller=page.locator('#import-view .transactions-panel-inner>.table-scroll')
            result=scroller.evaluate("e=>({height:e.clientHeight,scrollHeight:e.scrollHeight,width:e.clientWidth,scrollWidth:e.scrollWidth,viewport:document.documentElement.clientWidth,documentWidth:document.documentElement.scrollWidth})")
            self.assertGreater(result['height'],380,result)
            self.assertLessEqual(result['scrollHeight'],result['height']+1,result)
            self.assertLessEqual(result['documentWidth'],result['viewport']+1,result)
            page.locator('#batch-import').scroll_into_view_if_needed()
            self.assertTrue(page.locator('#batch-import').is_visible())
        finally:context.close()

    def test_balance_reconciliation_exact_breakdown(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[];page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const data=emptyAssets();let unlocked=false,loading=false;
                      data.snapshots=[{id:'old-fixture',accountId:'rakuten-bank',balance:50000,observedAt:'2025-11-01T12:00:00Z'}, {id:'new-fixture',accountId:'rakuten-bank',balance:46500,observedAt:'2025-11-10T12:00:00Z'}, {id:'nisa-old-fixture',accountId:'nisa',balance:100000,observedAt:'2025-11-01T12:00:00Z'}, {id:'nisa-new-fixture',accountId:'nisa',balance:110000,observedAt:'2025-11-10T12:00:00Z'}];
                      data.oneTime=[{id:'done-fixture',name:'確認日の引落',date:'2025-11-10',kind:'expense',status:'done',amount:2500,fromAccountId:'rakuten-bank',toAccountId:null}, {id:'pending-fixture',name:'未確認の入金',date:'2025-11-10',kind:'income',status:'planned',amount:1000,fromAccountId:null,toAccountId:'rakuten-bank'}];
                      const vault={get unlocked(){return unlocked;},hasCompleteRecords:false,assetSettings:()=>structuredClone(data),merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>{throw Error("unexpected full read");},async acceptBalanceReconciliation(latest,previous,predicted){
                        if(window.rejectOnce){
                          window.rejectOnce=false;
                          const {GraphError}=await import('finance-fixture/cloud/onedrive-api.js');
                          throw new GraphError(429,'activityLimitReached');
                        }
                        const item=data.snapshots.find(x=>x.id===latest.id);item.reconciliationAcceptance={previousId:previous.id,predicted,actual:latest.balance};}};
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='assets-page');
                      const cached={assets:structuredClone(data),rules:{rules:[]},payrollConfigured:false};let showCache=true,reconciliationAvailable=true;
                      const ui=initAssetsSettings(()=>vault,()=>[],()=>{},()=>{},()=>{},()=>loading?{source:null,status:'年度明細を取得中…'}:{source:{records:[]},reconciliationAvailable},()=>!unlocked&&showCache?cached:null);ui.render();
                      window.reconTest={partial:()=>{reconciliationAvailable=false;ui.render();},pending:()=>{unlocked=true;loading=true;reconciliationAvailable=true;ui.render();},loaded:()=>{loading=false;ui.render();},render:()=>ui.render(),changeExpense:amount=>{data.oneTime[0].amount=amount;ui.render();},lock:()=>{unlocked=false;showCache=false;ui.reset();}};
                    }''')
                    card=page.locator('section.assets-reconcile-card');self.assertEqual(card.count(),1)
                    self.assertTrue(card.get_by_role('button',name='確認済みとする').is_disabled())
                    self.assertIn('46,500円',page.locator('[data-balance-account=rakuten-bank]').inner_text())
                    before=page.locator('[data-balance-account=rakuten-bank] .assets-balance').inner_text()
                    page.evaluate('reconTest.partial()');self.assertEqual(card.count(),0)
                    self.assertEqual(page.locator('[data-balance-account=rakuten-bank] .assets-balance').inner_text(),before)
                    page.evaluate('reconTest.pending()');self.assertEqual(card.count(),0)
                    self.assertIn('46,500円',page.locator('[data-balance-account=rakuten-bank]').inner_text())
                    self.assertTrue(page.locator('[data-balance-account=rakuten-bank] .assets-history-all').is_visible())
                    self.assertEqual(page.locator('[data-balance-account=rakuten-bank] .assets-balance').inner_text(),'未取得')
                    page.evaluate('reconTest.loaded()');self.assertEqual(card.count(),1)
                    self.assertEqual(card.locator('.assets-reconcile-footnote').count(),0)
                    ledger=card.locator('.assets-reconcile-breakdown');self.assertFalse(ledger.locator('.assets-reconcile-ledger').is_visible())
                    ledger.locator('summary').click()
                    rows=ledger.locator('.assets-reconcile-line');self.assertEqual(rows.count(),3)
                    for name,amount in [('前回の確認残高','50,000'),('確認日の引落','−2,500'),('未確認の入金','+1,000')]:
                        self.assertIn(amount,rows.filter(has_text=name).inner_text())
                    self.assertIn('47,500',card.locator('.assets-reconcile-figures').inner_text());self.assertIn('46,500',card.locator('.assets-reconcile-figures').inner_text());self.assertIn('−1,000',card.locator('.assets-reconcile-summary').inner_text())
                    self.assertIn('含まれていません',ledger.inner_text())
                    self.assertEqual(card.locator('.assets-reconcile-same-day').count(),0)
                    self.assertNotIn('確認時刻より後',card.inner_text())
                    for theme in ('light','dark'):
                        page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                        self.assertTrue(rows.evaluate_all('nodes=>nodes.every(n=>n.scrollWidth<=n.clientWidth+1&&n.firstElementChild.getBoundingClientRect().right<=n.lastElementChild.getBoundingClientRect().left+1)'))
                    page.evaluate('reconTest.render()');self.assertTrue(ledger.locator('.assets-reconcile-ledger').is_visible())
                    from playwright.sync_api import expect
                    page.evaluate('window.rejectOnce=true')
                    accept=card.get_by_role('button',name='確認済みとする')
                    accept.click()
                    status=page.locator('#toast .activity-message')
                    expect(status).to_contain_text('通信を一時的に制限')
                    expect(status).not_to_contain_text('アカウント')
                    expect(accept).to_be_enabled()
                    accept.click()
                    expect(card).to_have_count(0)
                    page.evaluate('reconTest.render()');expect(card).to_have_count(0)
                    page.evaluate('reconTest.changeExpense(3500)');expect(card).to_have_count(0)
                    page.evaluate('reconTest.changeExpense(3000)');expect(card.locator('.assets-reconcile-summary')).to_contain_text('500')
                    expect(card.get_by_role('button',name='確認済みとする')).to_be_visible()
                    expect(card.get_by_role('button',name='確認を取り消す')).to_have_count(0)
                    card.get_by_role('button',name='確認済みとする').click();expect(card).to_have_count(0)
                    page.evaluate('reconTest.lock()');self.assertEqual(card.count(),0);self.assertEqual(errors,[])
                finally:context.close()

    def test_account_individual_balance_save_and_warning_details(self):
        from playwright.sync_api import expect
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':800},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[];page.set_default_timeout(6000)
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets,validateSnapshot}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      let id=0;if(!crypto.randomUUID)Object.defineProperty(crypto,'randomUUID',{value:()=>`synthetic-balance-${++id}`});
                      const data=emptyAssets(),writes=[];let fail=false;
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>[],async addBalanceSnapshots(items){if(fail)throw Error('synthetic write failure');writes.push(structuredClone(items));data.snapshots.push(...items.map(validateSnapshot));}};
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='assets-page');
                      const ui=initAssetsSettings(()=>vault,()=>[],()=>{});ui.render();
                      window.balanceTest={writes,history(n){data.snapshots=data.snapshots.filter(x=>x.accountId!=='rakuten-bank');for(let i=0;i<n;i++)data.snapshots.push({id:'synthetic-history-'+i,accountId:'rakuten-bank',balance:1000+i,observedAt:new Date(2025,0,i+1).toISOString()});ui.render();},fail:()=>{fail=true},recover:()=>{fail=false},dirty:()=>ui.isDirty()};
                    }''')
                    panel=page.locator('#balance-warning-panel');info=page.locator('.assets-account-card .assets-account-calculation')
                    self.assertEqual(info.count(),4);self.assertEqual(panel.locator('.assets-account-calculation').count(),0)
                    self.assertEqual(info.locator('summary').count(),0)
                    self.assertEqual(page.locator('#assets-fixed-cost-list, .assets-reconcile-shared, #assets-balances-save').count(),0)
                    self.assertTrue(page.locator('.assets-reconciliation').evaluate_all('nodes=>nodes.length===4&&nodes.every(n=>getComputedStyle(n).display==="none")'))
                    for theme in ('light','dark'):
                        page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                        self.assertTrue(page.locator('.assets-balance-form').evaluate_all('forms=>forms.length===4&&forms.every(f=>{const a=f.querySelector("input").getBoundingClientRect(),b=f.querySelector("button").getBoundingClientRect();return b.left>=a.right&&Math.abs(b.bottom-a.bottom)<=2&&f.scrollWidth<=f.clientWidth+2})'))
                    page.evaluate("for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='settings-view')")
                    panel.locator('summary').click()
                    threshold=page.locator('#balance-warning-rakuten-bank');before=threshold.input_value()
                    threshold.fill('30000');self.assertTrue(page.evaluate('balanceTest.dirty()'))
                    threshold.fill(before);self.assertFalse(page.evaluate('balanceTest.dirty()'))
                    panel.locator('summary').click();page.evaluate("for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='assets-page')")
                    recur=page.locator('#assets-recurring-name');recur.fill('Temporary');self.assertTrue(page.evaluate('balanceTest.dirty()'))
                    recur.fill('');self.assertFalse(page.evaluate('balanceTest.dirty()'))
                    rak=page.get_by_role('spinbutton',name='楽天銀行の残高',exact=True);miz=page.get_by_role('spinbutton',name='みずほ銀行の残高',exact=True)
                    self.assertTrue(rak.evaluate('e=>e.validity.valueMissing'))
                    rak.fill('12345');miz.fill('-1')
                    page.get_by_role('button',name='楽天銀行の残高を保存').click();page.wait_for_function('balanceTest.writes.length===1')
                    self.assertEqual(page.evaluate('balanceTest.writes[0].map(x=>[x.accountId,x.balance])'),[['rakuten-bank',12345]])
                    self.assertEqual(rak.input_value(),'');self.assertEqual(miz.input_value(),'-1');self.assertTrue(page.evaluate('balanceTest.dirty()'))
                    miz.fill('0');page.evaluate('balanceTest.fail()');miz.press('Enter');page.wait_for_function('!document.querySelector(".assets-balance-form button").disabled')
                    self.assertEqual(miz.input_value(),'0');self.assertEqual(page.evaluate('balanceTest.writes.length'),1)
                    page.evaluate('balanceTest.recover()');miz.press('Enter');page.wait_for_function('balanceTest.writes.length===2')
                    self.assertEqual(page.evaluate('balanceTest.writes[1].map(x=>[x.accountId,x.balance])'),[['mizuho-bank',0]])
                    self.assertEqual(miz.input_value(),'');self.assertFalse(page.evaluate('balanceTest.dirty()'))
                    history=page.locator('[data-balance-account=rakuten-bank] .assets-history')
                    dialog=page.locator('.assets-history-dialog')
                    for count in (1,0,3,15):
                        page.evaluate('(n)=>balanceTest.history(n)',count)
                        self.assertEqual(history.locator('.assets-history-row').count(),0)
                        self.assertEqual(history.is_visible(),count>0)
                        if not count:continue
                        history.get_by_role('button',name='すべて見る').click()
                        self.assertTrue(dialog.is_visible())
                        self.assertEqual(dialog.locator('.assets-history-row').count(),count)
                        self.assertIn('1,000円',dialog.locator('.assets-history-row').last.inner_text())
                        dialog.get_by_role('button',name='閉じる').click()
                        self.assertFalse(dialog.is_visible())
                    page.evaluate('balanceTest.fail()')
                    save=page.get_by_role('button',name='楽天銀行の残高を保存')
                    save.click()
                    expect(save).to_be_enabled()
                    self.assertEqual(page.evaluate('balanceTest.writes.length'),2)
                    page.evaluate('balanceTest.recover()')
                    save.click()
                    page.wait_for_function('balanceTest.writes.length===3')
                    self.assertEqual(page.evaluate('balanceTest.writes[2].map(x=>[x.accountId,x.balance])'),[['rakuten-bank',1014]])
                    self.assertTrue(page.evaluate('Date.now()-Date.parse(balanceTest.writes[2][0].observedAt)<60000'))
                    rak.fill('0')
                    save.click()
                    page.wait_for_function('balanceTest.writes.length===4')
                    self.assertEqual(page.evaluate('balanceTest.writes[3][0].balance'),0)
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_fixed_cost_editor_modes_and_account_separation(self):
        # Actual shipped HTML, CSS and UI modules, with a validating in-memory vault.
        # An offline fixture uses an import map of the real compiled modules.
        # No server, auth module or external requests are required for this test.
        html=self.offline_document()
        for width,height,mobile in ((1100,750,False),(390,640,True),(320,640,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':height},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[];page.set_default_timeout(6000)
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort())
                    page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets,validateRecurring,validateAssets,validateOneTime}=await import('finance-fixture/cloud/assets.js');
                      const {applyContractEdit}=await import('finance-fixture/fixed-costs/contract-edit.js');
                      const {initCardSettings}=await import('finance-fixture/ui/card-settings.js');
                      const {validateFixedCosts}=await import('finance-fixture/fixed-costs/contracts.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const {initSubscriptions}=await import('finance-fixture/ui/subscriptions.js');
                      // The offline fixture has no secure origin. The production app uses WebCrypto.
                      if(!crypto.randomUUID)Object.defineProperty(crypto,'randomUUID',{value:()=> 'synthetic-contract-id'});
                      const data=emptyAssets();const now=new Date();
                      const day=(year,month,d)=>`${year}-${String(month).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
                      const start=day(now.getFullYear()-1,1,1),future=day(now.getFullYear()+1,1,1);
                      data.recurring=[{id:'bank-cost-demo',kind:'expense',name:'銀行固定費テスト',fromAccountId:'rakuten-bank',toAccountId:null,
                        frequency:'monthly',dayOfMonth:31,monthOfYear:null,weekday:null,startOn:start,endOn:null,categoryId:'food',enabled:true,
                        amount:1300,pricing:[{effectiveOn:start,amount:1000},{effectiveOn:future,amount:1300}],pauses:[],priceKind:'fixed',note:'元のメモ'},
                        {id:'income-demo',kind:'income',name:'定期入金テスト',fromAccountId:null,toAccountId:'rakuten-bank',frequency:'monthly',dayOfMonth:20,monthOfYear:null,weekday:null,startOn:start,endOn:null,categoryId:null,enabled:true,amount:4000}];
                      const writes=[];window.financePhase2={data,writes,start,future,today:day(now.getFullYear(),now.getMonth()+1,now.getDate())};
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>[],
                        async deleteRecurring(id){data.recurring=data.recurring.filter(x=>x.id!==id);writes.push({type:'delete-bank',id});},
                        async deleteFixedCost(id){data.fixedCosts=(data.fixedCosts??[]).filter(x=>x.id!==id);writes.push({type:'delete-contract',id});},
                        async upsertOneTime(entry){const valid=validateOneTime(entry);data.oneTime=(data.oneTime??[]).filter(x=>x.id!==entry.id).concat(valid);writes.push({type:'once',entry:structuredClone(valid)});},
                        async deleteOneTime(id){data.oneTime=(data.oneTime??[]).filter(x=>x.id!==id);writes.push({type:'delete-once',id});},
                        async upsertRecurring(entry){const valid=validateRecurring(entry);data.recurring=data.recurring.filter(x=>x.id!==entry.id).concat(valid);writes.push({type:'bank',entry:structuredClone(valid)});},
                        async upsertFixedCost(entry){const valid=validateFixedCosts([entry])[0];data.fixedCosts=(data.fixedCosts??[]).filter(x=>x.id!==entry.id).concat(valid);writes.push({type:'contract',entry:structuredClone(valid)});},
                        async editContract(expected,edit){const entry=applyContractEdit(expected,edit,window.financePhase2.today);const next=structuredClone(data);if(edit.payment)next.format='finance-assets-v2';
                          if('kind' in expected)next.recurring=next.recurring.map(x=>x.id===entry.id?entry:x);else next.fixedCosts=next.fixedCosts.map(x=>x.id===entry.id?entry:x);
                          Object.assign(data,validateAssets(next));writes.push({type:'edit',entry:structuredClone(entry)});}};
                      window.financePhase2.lock=()=>{vault.unlocked=false;assets.reset();subs.reset();};
                      const show=id=>{for(const node of document.querySelectorAll('.workspace .content>section'))node.classList.toggle('hidden',node.id!==id);document.getElementById(id).classList.remove('hidden');};
                      // Keep only the real app sections that are needed for this synthetic exercise.
                      for(const id of ['home-view','import-view','manage-view','rules-view','settings-view','future-view','summary-view','analysis-view','reports-view'])document.getElementById(id).classList.add('hidden');
                      const source=()=>({assets:vault.assetSettings(),records:[],rules:[],categories:[{id:'food',name:'食費',color:null}],payroll:{ready:false,entries:[],syncedAt:null}});
                      const subs=initSubscriptions({source,vault:()=>vault,onSaved:()=>{},openAccountSettings:()=>{}});
                      const assets=initAssetsSettings(()=>vault,()=>[],()=>{},()=>{},id=>{document.getElementById('assets-page').classList.add('hidden');show('subscriptions-view');subs.render();if(id)subs.openFixedCost(id);});
                      show('assets-page');document.getElementById('subscriptions-view').classList.add('hidden');assets.render();
                      window.financePhase2.refreshAssets=()=>assets.render();
                      window.financePhase2.showAssets=()=>{show('assets-page');assets.render();};
                      window.financePhase2.showCosts=()=>{show('subscriptions-view');subs.render();};
                      window.financePhase2.costOnline=online=>{vault.unlocked=online;subs.render();};
                      window.financePhase2.resetCosts=()=>subs.reset();
                      window.financePhase2.resetAssets=()=>assets.reset();
                      window.financePhase2.showRates=()=>{
                        data.cardPreferences={'rakuten-mizuho':{pointRatePercent:1,pointRateHistory:[{effectiveOn:'1900-01-01',ratePercent:2},{effectiveOn:future,ratePercent:1}]}};
                        show('settings-view');document.querySelector('.settings-card-disclosure').open=true;initCardSettings(()=>vault,()=>{});
                      };
                    }''')
                    self.assertEqual(page.locator('#assets-recurring-kind option').evaluate_all('xs=>xs.map(x=>x.value)'),['income','transfer'])
                    self.assertIn('定期入金テスト',page.locator('#assets-recurring-list').inner_text())
                    self.assertNotIn('銀行固定費テスト',page.locator('#assets-recurring-list').inner_text())
                    self.assertEqual(page.locator('#assets-fixed-cost-list, #assets-fixed-cost-open, .assets-reconcile-shared').count(),0)
                    fields=page.locator('.recurring-account-row').evaluate('e=>({tracks:getComputedStyle(e).gridTemplateColumns.split(" ").length,amount:e.querySelector("#assets-recurring-amount").getBoundingClientRect().width,to:e.querySelector("#assets-recurring-to").getBoundingClientRect().width})')
                    self.assertLessEqual(fields['tracks'],2)
                    self.assertGreater(fields['amount'],0);self.assertAlmostEqual(fields['amount'],fields['to'],delta=3)
                    page.evaluate('window.financePhase2.showCosts();window.financePhase2.costOnline(false)')
                    page.locator('.fixed-cost-item').filter(has_text='銀行固定費テスト').get_by_role('button',name='詳細・編集').click()
                    detail=page.locator('.fixed-cost-dialog')
                    self.assertTrue(detail.evaluate("d=>d.classList.contains('finance-modal')&&getComputedStyle(d).borderRadius==='14px'&&d.querySelector('.finance-modal-head .finance-modal-x').textContent==='×'"))
                    self.assertIn('次回支払予定',detail.inner_text())
                    self.assertIn('適用予定',detail.inner_text())
                    form=page.locator('.fixed-cost-form');visible=lambda:form.locator('.fixed-cost-field:visible [name]').evaluate_all('xs=>xs.map(x=>x.name)')
                    self.assertEqual(visible(),['name','amount','method','accountId','category','frequency','startOn','day','priceAction','paymentDate','status','note'])
                    self.assertTrue(form.locator('[name="startOn"]').evaluate('e=>e.readOnly'));self.assertTrue(form.get_by_role('button',name='保存',exact=True).is_disabled())
                    form.locator('[name="note"]').fill('temporary');self.assertTrue(form.get_by_role('button',name='保存',exact=True).is_disabled())
                    page.evaluate('window.financePhase2.costOnline(true)');self.assertEqual(form.locator('[name="note"]').input_value(),'temporary');self.assertFalse(form.get_by_role('button',name='保存',exact=True).is_disabled())
                    page.evaluate("window.financePhase2.data.recurring[0].note='REMOTE NOTE'");form.get_by_role('button',name='保存',exact=True).click()
                    self.assertIn('契約が更新されました',form.locator('.fixed-cost-form-error').inner_text());self.assertEqual(page.evaluate('window.financePhase2.writes.length'),0);self.assertEqual(form.locator('[name="note"]').input_value(),'temporary')
                    page.evaluate("window.financePhase2.data.recurring[0].note='元のメモ'")
                    form.locator('[name="note"]').fill('元のメモ');self.assertTrue(form.get_by_role('button',name='保存',exact=True).is_disabled())
                    form.locator('[name="note"]').fill('更新したメモ')
                    form.get_by_role('button',name='保存',exact=True).click()
                    page.wait_for_function('window.financePhase2.writes.length===1')
                    saved=page.evaluate('window.financePhase2.writes[0].entry')
                    self.assertEqual(saved['note'],'更新したメモ');self.assertEqual(saved['amount'],1300)
                    self.assertEqual([x['amount'] for x in saved['pricing']],[1000,1300]);self.assertEqual(saved['fromAccountId'],'rakuten-bank')
                    page.locator('.fixed-cost-item').filter(has_text='銀行固定費テスト').get_by_role('button',name='詳細・編集').click()
                    self.assertEqual(form.locator('[name="priceAction"]').input_value(),'revise')
                    self.assertEqual(form.locator('[name="paymentDate"]').input_value(),page.evaluate('window.financePhase2.future'))
                    form.locator('[name="amount"]').fill('1500')
                    form.locator('[name="paymentDate"]').fill(page.evaluate('window.financePhase2.future'))
                    form.get_by_role('button',name='保存',exact=True).click()
                    page.wait_for_function('window.financePhase2.writes.length===2')
                    self.assertEqual(page.evaluate('window.financePhase2.writes[1].entry.pricing.map(x=>x.amount)'),[1000,1500])
                    page.locator('.fixed-cost-item').filter(has_text='銀行固定費テスト').get_by_role('button',name='詳細・編集').click()
                    form.locator('[name="status"]').select_option('paused')
                    form.locator('[name="statusDate"]').fill(page.evaluate('window.financePhase2.future'))
                    form.get_by_role('button',name='保存',exact=True).click()
                    page.wait_for_function('window.financePhase2.writes.length===3')
                    self.assertEqual(page.evaluate('window.financePhase2.writes[2].entry.pauses.length'),1)
                    page.locator('.fixed-cost-item').filter(has_text='銀行固定費テスト').get_by_role('button',name='詳細・編集').click()
                    status_history=detail.locator('.fixed-cost-status-history')
                    self.assertEqual(status_history.locator('summary').inner_text(),'契約状態の履歴')
                    self.assertEqual(status_history.evaluate('e=>getComputedStyle(e).borderTopWidth'),'0px')
                    status_history.locator('summary').click()
                    self.assertIn('停止期間',status_history.inner_text())
                    self.assertTrue(status_history.locator('.fixed-cost-detail-line').evaluate_all('xs=>xs.every(e=>getComputedStyle(e).borderBottomWidth==="0px")'))
                    self.assertTrue(detail.get_by_role('button',name='削除',exact=True).is_visible())
                    detail.get_by_role('button',name='閉じる',exact=True).click()
                    page.get_by_role('button',name='＋ 新規登録').click()
                    geometry=form.evaluate("""e=>{const box=n=>e.querySelector(`[name=${n}]`).closest('label').getBoundingClientRect(),r=n=>e.querySelector(`[name=${n}]`).getBoundingClientRect();const names=['amount','method','cardId','merchant','category','frequency','startOn','day'];const a=Object.fromEntries(names.map(n=>[n,{x:box(n).x,y:box(n).y,w:box(n).width}]));const p=e.querySelector('.fixed-cost-price-choices').getBoundingClientRect();return {a,p:{x:p.x,y:p.y,w:p.width},overflow:e.scrollWidth-e.clientWidth,selectArrow:getComputedStyle(e.querySelector('[name=method]')).backgroundImage,selectHeight:r('method').height}}""")
                    self.assertLessEqual(geometry['overflow'],2);self.assertIn('svg',geometry['selectArrow'])
                    self.assertTrue(form.locator('select:visible').evaluate_all("xs=>xs.every(x=>getComputedStyle(x).textAlign==='left'&&getComputedStyle(x).textAlignLast==='left')"))
                    if width==1100:
                        a=geometry['a'];p=geometry['p']
                        for row in [('amount','method','cardId'),('frequency','startOn','day')]:
                            self.assertLessEqual(max(a[n]['y'] for n in row)-min(a[n]['y'] for n in row),2)
                            self.assertEqual(sorted(row,key=lambda n:a[n]['x']),list(row))
                        self.assertAlmostEqual(p['w'],a['cardId']['w'],delta=2)
                        self.assertAlmostEqual(p['y'],a['merchant']['y'],delta=2)
                        self.assertGreater(p['x'],a['merchant']['x'])
                        self.assertGreater(a['merchant']['w'],p['w'])
                    else:
                        self.assertLess(geometry['a']['amount']['y'],geometry['a']['method']['y'])
                    self.assertNotIn('category',visible())
                    self.assertTrue(form.locator('[name=category]').is_disabled())
                    self.assertTrue(form.get_by_role('radio',name='固定額',exact=True).is_checked())
                    self.assertTrue(form.locator('.fixed-cost-price-choice').evaluate_all("xs=>xs.every(x=>getComputedStyle(x).justifyContent==='flex-start')"))
                    form.get_by_role('radio',name='変動額',exact=True).check();self.assertEqual(form.locator('[name="priceKind"]').input_value(),'variable')
                    self.assertNotIn('priceDate',visible());self.assertNotIn('statusDate',visible());self.assertNotIn('status',visible())
                    form.locator('[name="method"]').select_option('cash')
                    self.assertNotIn('cardId',visible());self.assertNotIn('accountId',visible());self.assertIn('category',visible())
                    form.locator('[name=category]').select_option('food')
                    form.locator('[name="method"]').select_option('bank')
                    self.assertIn('accountId',visible());self.assertNotIn('cardId',visible());self.assertIn('category',visible())
                    form.locator('[name="method"]').select_option('card')
                    self.assertIn('cardId',visible());self.assertNotIn('accountId',visible());self.assertNotIn('category',visible())
                    form.locator('[name="name"]').fill('年払いテスト')
                    form.locator('[name="amount"]').fill('21300');form.locator('[name="frequency"]').select_option('yearly')
                    self.assertIn('month',visible());self.assertIn('1,775円',form.inner_text())
                    self.assertTrue(form.evaluate('e=>e.scrollWidth<=e.clientWidth+2'))
                    form.locator('[name="startOn"]').fill(page.evaluate('window.financePhase2.future'))
                    form.get_by_role('button',name='保存',exact=True).click()
                    page.wait_for_function('window.financePhase2.writes.length===4')
                    new=page.evaluate('window.financePhase2.writes[3].entry')
                    self.assertEqual(new['pricing'],[{'effectiveOn':new['startOn'],'amount':21300}])
                    self.assertEqual(new['priceKind'],'variable');self.assertEqual(new['pauses'],[]);self.assertIsNone(new['endOn']);self.assertIsNone(new['categoryId'])
                    # Change a bank contract to a card today, then schedule a later cash change.
                    cost=page.locator('.fixed-cost-item').filter(has_text='銀行固定費テスト')
                    cost.get_by_role('button',name='詳細・編集').click()
                    self.assertIn('amount',visible());self.assertIn('name',visible());self.assertEqual(form.locator('[name="priceAction"]').input_value(),'revise')
                    form.locator('[name="method"]').select_option('card')
                    self.assertIn('cardId',visible());self.assertNotIn('accountId',visible())
                    form.locator('[name="cardId"]').select_option('smbc-nl');form.locator('[name="merchant"]').fill('SYNTHETIC SERVICE');form.locator('[name="note"]').fill('同時変更')
                    form.locator('[name="paymentDate"]').fill(page.evaluate('window.financePhase2.today'))
                    form.get_by_role('button',name='保存',exact=True).click()
                    page.wait_for_function('window.financePhase2.writes.length===5')
                    changed=page.evaluate('window.financePhase2.writes[4].entry')
                    self.assertEqual(changed['id'],'bank-cost-demo');self.assertEqual(changed['fromAccountId'],'rakuten-bank');self.assertEqual(changed['categoryId'],'food')
                    self.assertEqual([x['payment'] for x in changed['paymentHistory']],['bank','card']);self.assertEqual(changed['pricing'][-1]['amount'],1500);self.assertEqual(changed['note'],'同時変更')
                    page.evaluate('window.financePhase2.refreshAssets()')
                    self.assertNotIn('銀行固定費テスト',page.locator('#assets-recurring-list').text_content())
                    cost.get_by_role('button',name='詳細・編集').click()
                    detail.get_by_text('支払条件の変更履歴',exact=True).click()
                    self.assertIn('現在適用中',detail.inner_text());self.assertIn('過去の条件',detail.inner_text())
                    self.assertEqual(form.locator('[name="method"]').input_value(),'card')
                    form.locator('[name="method"]').select_option('cash');form.locator('[name="paymentDate"]').fill(page.evaluate('window.financePhase2.future'))
                    form.get_by_role('button',name='保存',exact=True).click()
                    page.wait_for_function('window.financePhase2.writes.length===6')
                    cost.get_by_role('button',name='詳細・編集').click()
                    self.assertEqual(detail.locator('.fixed-cost-payment-history').count(),3)
                    detail.get_by_text('支払条件の変更履歴',exact=True).click()
                    self.assertIn('適用予定',detail.inner_text());self.assertIn('現金',detail.inner_text())
                    detail.get_by_role('button',name='閉じる',exact=True).click()
                    # Existing card contract with a future bank route stays one contract.
                    annual=page.locator('.fixed-cost-item').filter(has_text='年払いテスト')
                    annual.get_by_role('button',name='詳細・編集').click()
                    form.locator('[name="method"]').select_option('bank');self.assertIn('accountId',visible())
                    form.locator('[name="accountId"]').select_option('mizuho-bank')
                    # Explicitly schedule a change AFTER the contract starts; the default
                    # start date now corrects the initial terms instead of appending history.
                    form.locator('[name="paymentDate"]').fill(page.evaluate("new Date(Date.parse(window.financePhase2.future+'T00:00:00Z')+86400000).toISOString().slice(0,10)"))
                    form.get_by_role('button',name='保存',exact=True).click();page.wait_for_function('window.financePhase2.writes.length===7')
                    self.assertEqual(page.evaluate('window.financePhase2.writes[6].entry.paymentHistory.map(x=>x.payment)'),['card','bank'])
                    self.assertEqual(page.evaluate('window.financePhase2.data.fixedCosts.length'),1)
                    # The settings show current and scheduled rates without saving anything.
                    page.evaluate('window.financePhase2.showRates()')
                    page.locator('input[name="card-setting-selected"][value="rakuten-mizuho"]').check()
                    self.assertEqual(page.locator('.card-setting-rate-history').count(),0)
                    history=page.locator('.card-setting-rate-history-list:visible');history.locator('summary').click()
                    self.assertIn('適用予定',history.inner_text());self.assertIn('1.0%',history.inner_text());self.assertIn('現在適用中',history.inner_text());self.assertIn('2.0%',history.inner_text())
                    rate_edit=page.locator('.card-setting-rate-edit:visible');self.assertTrue(rate_edit.locator('input').first.is_visible());self.assertEqual(rate_edit.locator('summary').count(),0)
                    self.assertEqual(page.evaluate('window.financePhase2.writes.length'),7)
                    # A changed draft must survive Escape/cancel and backdrop dismissal.
                    page.evaluate('window.financePhase2.showCosts()')
                    annual.get_by_role('button',name='詳細・編集').click()
                    form.locator('[name="note"]').fill('未保存の編集')
                    detail.get_by_role('button',name='閉じる',exact=True).click()
                    confirmation=page.locator('.finance-confirm-dialog')
                    self.assertIn('未保存の変更',confirmation.inner_text())
                    confirmation.get_by_role('button',name='編集を続ける').click()
                    self.assertEqual(form.locator('[name="note"]').input_value(),'未保存の編集')
                    self.assertEqual(detail.locator('form').count(),1)
                    self.assertEqual(detail.get_by_role('button',name='閉じる',exact=True).count(),1)
                    page.keyboard.press('Escape');confirmation.wait_for()
                    page.keyboard.press('Escape');confirmation.wait_for(state='detached')
                    self.assertTrue(form.is_visible())
                    form.get_by_role('button',name='変更をクリア',exact=True).click()
                    self.assertEqual(confirmation.count(),0)
                    self.assertTrue(form.is_visible());self.assertEqual(form.locator('[name="note"]').input_value(),'');self.assertTrue(form.get_by_role('button',name='保存',exact=True).is_disabled())
                    detail.get_by_role('button',name='閉じる',exact=True).click()
                    # A record updated during an open confirmation must not be deleted.
                    annual.get_by_role('button',name='詳細・編集').click()
                    detail.get_by_role('button',name='削除',exact=True).click()
                    self.assertIn('カードの請求明細は削除されません',confirmation.inner_text())
                    page.evaluate("window.financePhase2.data.fixedCosts[0].note='別端末の変更'")
                    confirmation.get_by_role('button',name='削除する').click()
                    self.assertIn('契約が更新されました',form.locator('.fixed-cost-form-error').inner_text())
                    detail.get_by_role('button',name='閉じる',exact=True).click()
                    self.assertEqual(page.evaluate('window.financePhase2.writes.length'),7)
                    annual.get_by_role('button',name='詳細・編集').click()
                    detail.get_by_role('button',name='削除',exact=True).click()
                    confirmation.get_by_role('button',name='キャンセル').click()
                    self.assertTrue(detail.is_visible())
                    detail.get_by_role('button',name='削除',exact=True).click()
                    page.evaluate('window.financePhase2.resetCosts()')
                    confirmation.wait_for(state='detached');detail.wait_for(state='hidden')
                    self.assertEqual(page.evaluate('window.financePhase2.writes.length'),7)
                    page.evaluate('window.financePhase2.showCosts()')
                    annual.get_by_role('button',name='詳細・編集').click()
                    detail.get_by_role('button',name='削除',exact=True).click()
                    confirmation.get_by_role('button',name='削除する').click()
                    page.wait_for_function('window.financePhase2.writes.length===8')
                    self.assertEqual(page.evaluate('window.financePhase2.writes[7].type'),'delete-contract')
                    # The once editor uses the same changed-only guard and releases the page lock.
                    page.evaluate('window.financePhase2.showAssets()')
                    page.locator('#assets-once-add').click()
                    once=page.locator('#assets-once-dialog');once.locator('#assets-once-name').fill('単発テスト')
                    once.locator('#assets-once-amount').fill('1000')
                    once.locator('#assets-once-close').click();confirmation.wait_for()
                    confirmation.get_by_role('button',name='編集を続ける').click()
                    self.assertEqual(once.locator('#assets-once-name').input_value(),'単発テスト')
                    self.assertTrue(page.evaluate("document.documentElement.classList.contains('assets-once-page-locked')"))
                    once.locator('#assets-once-save').click();page.wait_for_function('window.financePhase2.writes.length===9')
                    once.wait_for(state='hidden');page.wait_for_function("!document.documentElement.classList.contains('assets-once-page-locked')")
                    item=page.locator('.assets-once-item').filter(has_text='単発テスト')
                    item.get_by_role('button',name='削除').click()
                    page.evaluate('window.financePhase2.data.oneTime[0].amount=2000')
                    confirmation.get_by_role('button',name='削除する').click()
                    self.assertEqual(page.evaluate('window.financePhase2.writes.length'),9)
                    page.evaluate('window.financePhase2.refreshAssets()')
                    item.get_by_role('button',name='削除').click();confirmation.get_by_role('button',name='削除する').click()
                    page.wait_for_function('window.financePhase2.writes.length===10')
                    self.assertEqual(page.evaluate('window.financePhase2.writes[9].type'),'delete-once')
                    page.locator('#assets-once-add').click();once.locator('#assets-once-name').fill('未保存')
                    once.locator('#assets-once-cancel').click();confirmation.wait_for()
                    page.evaluate('window.financePhase2.resetAssets()');confirmation.wait_for(state='detached')
                    once.wait_for(state='hidden');page.wait_for_function("!document.documentElement.classList.contains('assets-once-page-locked')")
                    self.assertEqual(page.evaluate('window.financePhase2.writes.length'),10)
                    # The newest future route can be corrected, then cancelled with approval.
                    page.evaluate('window.financePhase2.showCosts()');cost.get_by_role('button',name='詳細・編集').click()
                    self.assertIn('次回支払予定',detail.inner_text());self.assertIn('1,500円',detail.inner_text())
                    self.assertEqual(form.locator('[name="paymentAction"]').input_value(),'revise')
                    self.assertEqual(form.locator('[name="priceAction"]').input_value(),'revise')
                    self.assertEqual(form.locator('[name="method"]').input_value(),'cash')
                    form.locator('[name="method"]').select_option('bank');form.locator('[name="accountId"]').select_option('mizuho-bank')
                    form.get_by_role('button',name='保存',exact=True).click();page.wait_for_function('window.financePhase2.writes.length===11')
                    cost.get_by_role('button',name='詳細・編集').click();form.locator('[name="paymentAction"]').select_option('cancel')
                    self.assertEqual(page.evaluate('window.financePhase2.writes.length'),11)
                    form.get_by_role('button',name='保存',exact=True).click();confirmation.get_by_role('button',name='キャンセル').click()
                    self.assertEqual(page.evaluate('window.financePhase2.writes.length'),11)
                    form.get_by_role('button',name='保存',exact=True).click();confirmation.get_by_role('button',name='保存する').click()
                    page.wait_for_function('window.financePhase2.writes.length===12');self.assertEqual(page.evaluate('window.financePhase2.writes.at(-1).entry.paymentHistory.map(x=>x.payment)'),['bank','card'])
                    cost.get_by_role('button',name='詳細・編集').click();form.locator('[name="priceAction"]').select_option('cancel')
                    self.assertTrue(form.locator('[name="amount"]').is_disabled());self.assertEqual(page.evaluate('window.financePhase2.writes.length'),12)
                    form.get_by_role('button',name='保存',exact=True).click();confirmation.get_by_role('button',name='保存する').click()
                    page.wait_for_function('window.financePhase2.writes.length===13');self.assertEqual(page.evaluate('window.financePhase2.writes.at(-1).entry.amount'),1000)
                    page.evaluate('window.financePhase2.showAssets()');self.assertIn('定期入金テスト',page.locator('#assets-recurring-list').text_content())
                    page.evaluate('window.financePhase2.lock()');self.assertEqual(page.locator('#assets-recurring-list').text_content(),'')
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_ordinary_confirmations_preserve_drafts_and_targets(self):
        html=self.offline_document()
        for width,height,mobile in ((1100,750,False),(390,640,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':height},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const {initMonthlySummary}=await import('finance-fixture/ui/monthly-summary.js');
                      const date=new Date(),month=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
                      const current=month(date),previous=month(new Date(date.getFullYear(),date.getMonth()-1,1));
                      const before=month(new Date(date.getFullYear(),date.getMonth()-2,1));
                      const data=emptyAssets(),writes=[];
                      data.recurring=['A','B'].map((key,i)=>({id:'income-'+key,kind:'income',name:'定期入金'+key,amount:1000+i,
                        fromAccountId:null,toAccountId:'rakuten-bank',frequency:'monthly',dayOfMonth:20,monthOfYear:null,weekday:null,
                        startOn:before+'-01',endOn:null,categoryId:null,enabled:true}));
                      data.snapshots=[{id:'balance-a',accountId:'rakuten-bank',balance:10000,observedAt:before+'-01T00:00:00Z'}];
                      data.mizuhoTransferPlan={enabled:true,leadDays:3,extraForSmallBills:true};data.cardDebitAccounts={'rakuten-mizuho':'mizuho-bank'};
                      const bill={id:'bill-previous',statement:{provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'synthetic',
                        paymentDate:previous+'-27',billingMonth:before,statedTotal:1000,confirmation:'confirmed',warnings:[],rows:[{id:'row-a',usedOn:before+'-08',merchant:'SAMPLE',amount:1000}]}};
                      const records=[bill];const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>structuredClone(records),
                        async deleteRecurring(id){writes.push(['recurring',id]);data.recurring=data.recurring.filter(x=>x.id!==id);},
                        async deleteBalanceSnapshot(id){writes.push(['balance',id]);data.snapshots=data.snapshots.filter(x=>x.id!==id);}};
                      const source=()=>vault.unlocked?{assets:vault.assetSettings(),records:vault.readonlyRecords(),rules:[],categories:[],payroll:{ready:false,entries:[],syncedAt:null}}:null;
                      const assets=initAssetsSettings(()=>vault,()=>[],()=>{});
                      const home=initHome({source,navigate(){},async saveMizuhoFunding(m,done,snapshot){if(window.ordinary.failFunding)await new Promise((_,reject)=>{window.ordinary.rejectFunding=()=>reject(new Error('Microsoft認証が時間内に完了しませんでした。設定の「再認証」をお試しください。'));});writes.push(['funding',m,done]);data.mizuhoFundingChecks={...data.mizuhoFundingChecks,[m]:{done,updatedAt:new Date().toISOString(),...snapshot}};}});
                      const {CardNoUseRefreshRequired}=await import('finance-fixture/cloud/live-vault.js');
                      const summary=initMonthlySummary({source,openRecord(){},openDrilldown(){},async refreshCardData(){window.ordinary.refreshes=(window.ordinary.refreshes??0)+1;window.ordinary.stale=false;},async saveCardNoUseMonth(m,yes){if(window.ordinary.stale)throw new CardNoUseRefreshRequired('明細が別端末で更新されています。');writes.push(['no-use',m,yes]);const months=new Set(data.cardNoUseMonths??[]);if(yes)months.add(m);else months.delete(m);data.cardNoUseMonths=[...months];}});
                      const show=id=>{for(const node of document.querySelectorAll('.workspace .content>section'))node.classList.toggle('hidden',node.id!==id);document.getElementById(id).classList.remove('hidden');};
                      window.ordinary={data,writes,bill,records,current,previous,assets,home,summary,showAssets(){show('assets-page');assets.render();home.renderFundingHistory();},showHome(){show('home-view');home.render();},showSummary(){show('summary-view');summary.setPeriod(current);}};
                      window.ordinary.showAssets();
                    }''')
                    confirm=page.locator('.finance-confirm-dialog')
                    names=page.locator('#assets-recurring-name');rows=page.locator('#assets-recurring-list .assets-recurring-item')
                    # Switching preserves drafts on cancel; explicit clearing resets immediately.
                    first=rows.filter(has_text='定期入金A');second=rows.filter(has_text='定期入金B')
                    first.get_by_role('button',name='編集').click();names.fill('未保存の入力')
                    second.get_by_role('button',name='編集').click();confirm.get_by_role('button',name='編集を続ける').click()
                    self.assertEqual(names.input_value(),'未保存の入力')
                    second.get_by_role('button',name='編集').click();confirm.get_by_role('button',name='破棄して開く').click()
                    self.assertEqual(names.input_value(),'定期入金B')
                    names.fill('別の未保存');page.locator('#assets-recurring-clear').click()
                    self.assertEqual(confirm.count(),0);self.assertEqual(names.input_value(),'')
                    # Record changed during confirmation: don't delete even with approval.
                    second.get_by_role('button',name='削除').click()
                    page.evaluate('window.ordinary.data.recurring[1].amount=9000')
                    confirm.get_by_role('button',name='削除する').click()
                    self.assertEqual(page.evaluate('window.ordinary.writes.length'),0)
                    page.evaluate('window.ordinary.assets.render()')
                    second.get_by_role('button',name='削除').click();confirm.get_by_role('button',name='削除する').click()
                    page.wait_for_function('window.ordinary.writes.length===1')
                    # Snapshot identity and amount remain bound to the action.
                    history=page.locator('.assets-account-card').filter(has=page.get_by_role('heading',name='楽天銀行',exact=True)).locator('.assets-history')
                    history.get_by_role('button',name='すべて見る').click()
                    history=page.locator('.assets-history-dialog')
                    history.get_by_role('button',name='削除').click()
                    page.evaluate('window.ordinary.data.snapshots[0].balance=20000')
                    confirm.get_by_role('button',name='削除する').click();self.assertEqual(page.evaluate('window.ordinary.writes.length'),1)
                    page.evaluate('window.ordinary.assets.render()')
                    history.get_by_role('button',name='削除').click();confirm.get_by_role('button',name='削除する').click()
                    page.wait_for_function('window.ordinary.writes.length===2')
                    history.get_by_role('button',name='閉じる').click()
                    # Prior-month funding is available regardless of the current day.
                    page.evaluate('window.ordinary.showHome()');funding=page.locator('.home-funding-save:enabled')
                    self.assertIn('期限超過',page.locator('.home-funding-prior').inner_text())
                    self.assertEqual(funding.inner_text(),'送金済み')
                    page.evaluate("window.ordinary.bill.statement.confirmation='provisional';window.ordinary.home.render()")
                    self.assertIn('明細確定待ち',page.locator('.home-funding-prior').inner_text())
                    self.assertTrue(page.locator('.home-funding-prior .home-funding-review').is_visible())
                    self.assertEqual(page.locator('.home-funding-prior .home-funding-save').count(),0)
                    page.evaluate("window.ordinary.bill.statement.confirmation='confirmed';window.ordinary.home.render()")
                    funding.click();page.evaluate('window.ordinary.bill.statement.rows[0].amount=2000;window.ordinary.bill.statement.statedTotal=2000')
                    confirm.get_by_role('button',name='はい',exact=True).click();self.assertEqual(page.evaluate('window.ordinary.writes.length'),2)
                    # A failed authentication leaves the exact same action available and uses the shared activity toast.
                    page.evaluate('window.ordinary.failFunding=true');funding.click()
                    previous=page.evaluate('window.ordinary.previous');year,month=previous.split('-')
                    self.assertIn(f'{year}年{int(month)}月分',confirm.locator('.finance-confirm-message').inner_text())
                    self.assertIn(f'支払日：{year}/{month}/27',confirm.locator('.finance-confirm-message').inner_text())
                    self.assertNotIn(previous,confirm.locator('.finance-confirm-message').inner_text())
                    confirm.get_by_role('button',name='キャンセル').click()
                    self.assertEqual(page.evaluate('window.ordinary.writes.length'),2)
                    funding.click();confirm.get_by_role('button',name='はい',exact=True).click()
                    page.wait_for_function('typeof ordinary.rejectFunding==="function"')
                    toast=page.locator('#toast');self.assertEqual(toast.get_attribute('data-kind'),'working')
                    self.assertTrue(toast.evaluate("e=>e.classList.contains('visible')"))
                    page.evaluate('ordinary.rejectFunding()');page.wait_for_function("document.getElementById('toast').dataset.kind==='bad'")
                    self.assertIn('再認証',toast.inner_text());self.assertTrue(funding.is_enabled())
                    self.assertEqual(page.evaluate('window.ordinary.writes.length'),2)
                    page.evaluate('window.ordinary.failFunding=false')
                    funding.click();confirm.get_by_role('button',name='はい',exact=True).click()
                    page.wait_for_function('window.ordinary.writes.length===3')
                    self.assertEqual(page.evaluate('window.ordinary.writes.at(-1)'),['funding',page.evaluate('window.ordinary.previous'),True])
                    self.assertEqual(toast.get_attribute('data-kind'),'good')
                    self.assertIn('送金済みとして記録しました',toast.inner_text())
                    self.assertEqual(page.locator('#home-content > .home-funding').count(),0)
                    self.assertEqual(page.locator('#home-content .home-funding-revoke').count(),0)
                    page.evaluate('window.ordinary.showAssets()')
                    completed=page.locator('#assets-funding-history-panel')
                    self.assertFalse(completed.locator('.home-funding-revoke').is_visible())
                    completed.locator('summary').click()
                    revoke=completed.get_by_role('button',name='確認を取り消す')
                    self.assertTrue(revoke.is_visible())
                    revoke.click();confirm.get_by_role('button',name='キャンセル').click()
                    self.assertEqual(page.evaluate('window.ordinary.writes.length'),3)
                    # A real cancellation from accounts must restore the home reminder.
                    revoke.click();confirm.get_by_role('button',name='取り消す',exact=True).click()
                    page.wait_for_function('window.ordinary.writes.length===4')
                    self.assertFalse(completed.is_visible())
                    page.evaluate('window.ordinary.showHome()')
                    self.assertTrue(page.locator('#home-content .home-funding-prior .home-funding-save').is_visible())
                    # New global no-use creation is retired; existing acknowledgements can still be cancelled safely.
                    page.evaluate('window.ordinary.showSummary()')
                    self.assertEqual(page.get_by_role('button',name='この月はカード利用なしと確認').count(),0)
                    page.evaluate('ordinary.data.cardNoUseMonths=[ordinary.current];ordinary.showSummary()')
                    noUse=page.get_by_role('button',name='「カード利用なし」を取り消す')
                    noUse.click();page.evaluate('window.ordinary.summary.setPeriod(window.ordinary.previous)')
                    confirm.get_by_role('button',name='取り消す').click();self.assertEqual(page.evaluate('window.ordinary.writes.length'),4)
                    page.evaluate('window.ordinary.showSummary()');noUse.click();page.evaluate('window.ordinary.summary.reset()')
                    confirm.wait_for(state='detached');self.assertEqual(page.evaluate('window.ordinary.writes.length'),4)
                    page.evaluate('window.ordinary.showSummary()');page.evaluate('ordinary.stale=true');noUse.click();confirm.get_by_role('button',name='取り消す').click()
                    latest=page.get_by_role('button',name='最新データを取得',exact=True);latest.wait_for();latest.click();latest.wait_for(state='detached')
                    self.assertEqual(page.evaluate('ordinary.refreshes'),1);self.assertEqual(page.evaluate('ordinary.writes.length'),4)
                    noUse.click();confirm.get_by_role('button',name='取り消す').click();page.wait_for_function('window.ordinary.writes.length===5')
                    self.assertEqual(page.evaluate('window.ordinary.writes.at(-1)'),['no-use',page.evaluate('window.ordinary.current'),False])
                    self.assertEqual(noUse.count(),0)
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_home_funding_start_and_empty_checklist(self):
        from datetime import datetime, timezone
        from playwright.sync_api import expect
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile,timezone_id='Asia/Tokyo')
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.clock.set_fixed_time(datetime(2026,11,11,3,tzinfo=timezone.utc))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const assets=emptyAssets();assets.mizuhoTransferPlan={enabled:true,leadDays:3,extraForSmallBills:true};assets.cardDebitAccounts={'rakuten-mizuho':'mizuho-bank'};assets.cardNoUseMonths=['2026-10'];
                      const source={records:[],rules:[],categories:[],assets,payroll:{ready:true,syncedAt:1000,entries:[]}};
                      for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='home-view');
                      const visits=[];const home=initHome({source:()=>source,navigate(...args){visits.push(args);},openOneTimeMovements(){visits.push(['assets','movements']);}});home.render();
                      window.checklist={home,source,visits};
                    }''')
                    home=page.locator('#home-content')
                    checklist=home.locator('.home-section').filter(has=page.get_by_role('heading',name='確認すること',exact=True))
                    expect(checklist).to_be_visible();expect(checklist).to_contain_text('現在、確認することはありません。')
                    expect(checklist.locator('.home-funding')).to_have_count(0)
                    page.clock.set_fixed_time(datetime(2026,11,12,3,tzinfo=timezone.utc));page.evaluate('checklist.home.render()')
                    expect(checklist.locator('.home-funding')).to_be_visible();expect(checklist).to_contain_text('明細確定待ち')
                    expect(checklist).not_to_contain_text('現在、確認することはありません。')
                    page.evaluate('checklist.source.payroll.ready=false;checklist.home.render()');expect(checklist).to_contain_text('Payrollの同期を確認')
                    page.evaluate("""()=>{
                      const {source,home}=window.checklist;
                      source.payroll={ready:true,stale:false,syncedAt:Date.now(),entries:[]};
                      source.assets.payrollDepositAccount='rakuten-bank';source.assets.mizuhoTransferPlan.enabled=false;
                      source.assets.cardDebitAccounts={'smbc-nl':'rakuten-bank','amazon':'mizuho-bank'};
                      source.assets.snapshots=['rakuten-bank','mizuho-bank','cash-savings'].map((id,i)=>({id:'synthetic-snap-'+i,accountId:id,balance:100,observedAt:'2026-11-11T00:00:00Z'}));
                      source.records=['smbc-nl','amazon'].map(cardId=>({id:'synthetic-'+cardId,statement:{provider:'smbc',cardId,sourceKind:'paste',sourceName:'synthetic',billingMonth:'2026-11',paymentDate:'2026-11-27',statedTotal:1000,confirmation:'confirmed',warnings:[],rows:[{id:'synthetic-row-'+cardId,usedOn:'2026-11-01',merchant:'SAMPLE',amount:1000}]}}));home.render();
                    }""")
                    expect(checklist).to_contain_text('楽天銀行の残高が不足する見込み')
                    expect(checklist).to_contain_text('みずほ銀行の残高が不足する見込み')
                    page.evaluate('checklist.source.payroll.stale=true;checklist.home.render()')
                    expect(checklist).to_contain_text('楽天銀行の残高が不足する可能性')
                    expect(checklist).to_contain_text('みずほ銀行の残高が不足する見込み')
                    page.evaluate('checklist.source.payroll.stale=false;checklist.home.render()')
                    expect(checklist).to_contain_text('楽天銀行の残高が不足する見込み')
                    page.evaluate("""()=>{const {source,home}=checklist;source.rules=[{id:'synthetic-unobserved',pattern:'UNOBSERVED',mode:'exact',displayName:'',cardId:null,enabled:true,priority:100,fixedCost:{state:'active',frequency:'monthly',startOn:'2026-11-01'}}];home.render()}""")
                    expect(checklist).to_contain_text('楽天銀行の残高が不足する可能性')
                    expect(checklist).to_contain_text('みずほ銀行の残高が不足する可能性')
                    reasons=page.evaluate("""async()=>{const {forecastAccounts}=await import('finance-fixture/home/account-events.js');return forecastAccounts(checklist.source,'2026-11-12').accounts.map(a=>a.reason)}""")
                    self.assertEqual(reasons,['unknown-fixed-amount','unknown-fixed-amount',None])
                    # Different billing cycles can debit the same month. A missing
                    # schedule must instead leave only the affected balance uncertain.
                    page.clock.set_fixed_time(datetime(2026,12,1,3,tzinfo=timezone.utc))
                    page.evaluate("""()=>{const {source,home}=checklist;
                      source.payroll.syncedAt=Date.now();source.assets.snapshots.forEach(x=>{x.observedAt='2026-12-01T00:00:00Z';x.balance=10000});
                      source.assets.cardPreferences={'smbc-nl':{paymentHistory:[{effectiveMonth:'2026-08',timing:{monthOffset:1,day:10}},{effectiveMonth:'2026-12',timing:{monthOffset:0,day:27}}]}};
                      source.records=['2026-08','2026-09','2026-10','2026-11'].map((m,i)=>({id:'synthetic-bill-'+m,statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'synthetic',billingMonth:m,paymentDate:'2026-'+String(i+9).padStart(2,'0')+'-10',statedTotal:1500,confirmation:'confirmed',warnings:[],rows:[{id:'synthetic-charge-'+m,usedOn:m+'-01',merchant:'SERVICE',amount:1500}]}}));
                      source.rules=[{id:'synthetic-fixed',pattern:'SERVICE',mode:'exact',displayName:'',cardId:'smbc-nl',enabled:true,priority:100,fixedCost:{state:'active',frequency:'monthly',startOn:'2026-08-01'}}];home.render();
                    }""")
                    for aggregation in ('regular','usage'):
                        page.evaluate("mode=>{const {source,home}=checklist;source.rules[0].fixedCost.aggregation=mode==='usage'?'usage':undefined;source.assets.cardPreferences['smbc-nl'].paymentHistory[1].timing={monthOffset:0,day:27};home.render()}",aggregation)
                        expect(home.locator('.home-debit').filter(has_text='固定費から推定').first).to_contain_text('1,500')
                        expect(home.locator('.home-debit').filter(has_text='固定費から推定').first.locator('.home-debit-info')).to_have_count(0)
                        page.evaluate("()=>{const {source,home}=checklist;source.assets.cardPreferences['smbc-nl'].paymentHistory[1].timing=null;home.render()}")
                        expect(home.locator('.home-debit').filter(has_text='固定費から推定')).to_have_count(0)
                        expect(home.locator('.home-account').filter(has=page.get_by_text('楽天銀行',exact=True))).to_contain_text('引落日が不明')
                        reasons=page.evaluate("""async()=>{const {forecastAccounts}=await import('finance-fixture/home/account-events.js');return forecastAccounts(checklist.source,'2026-12-01',30).accounts.map(a=>a.reason)}""")
                        self.assertEqual(reasons,['unknown-fixed-date',None,None])
                    page.evaluate('''()=>{const {source,home}=checklist;source.rules=[];source.payroll.entries=[];source.payroll.ready=true;source.payroll.syncedAt=Date.now();source.assets.payrollDepositAccount='rakuten-bank';source.assets.cardDebitAccounts={'smbc-nl':'rakuten-bank','amazon':'mizuho-bank'};source.assets.snapshots.forEach(x=>{x.observedAt='2026-11-30T00:00:00Z';x.balance=10000});
                      const bill=(id,cardId,paymentDate,confirmation,billingMonth)=>({id,statement:{provider:'smbc',cardId,sourceKind:'paste',sourceName:'synthetic',billingMonth,paymentDate,statedTotal:500,confirmation,warnings:[],rows:[{id:'charge-'+id,usedOn:billingMonth+'-01',merchant:'SHOP',amount:500}]}});
                      source.records=[bill('earlier','smbc-nl','2026-12-05','confirmed','2026-11'),bill('later','smbc-nl','2027-01-05','provisional','2026-12'),bill('unrelated','amazon','2026-12-03','provisional','2026-11')];home.render();}''')
                    earlier=home.locator('.home-debit').filter(has_text='12/5');expect(earlier).to_contain_text('引落後 9,500円');expect(earlier.locator('.home-debit-info')).to_have_count(0)
                    later=home.locator('.home-debit').filter(has_text='1/5');expect(later).to_contain_text('引落後 9,000円');expect(later.locator('.home-debit-info')).to_have_count(0)
                    expect(home.locator('.home-debit').filter(has_text='12/3').locator('.home-debit-info')).to_have_count(0)
                    # A duplicate-only issue must reach the same movement section as mixed issues.
                    page.evaluate("""()=>{const {source,home}=checklist;source.assets.recurring=[{id:'duplicate-recurring',name:'SAMPLE TRANSFER',kind:'transfer',amount:100,fromAccountId:'rakuten-bank',toAccountId:'cash-savings',frequency:'monthly',dayOfMonth:4,monthOfYear:null,weekday:null,startOn:'2026-12-01',endOn:null,categoryId:null,enabled:true}];source.assets.oneTime=['first','second'].map(id=>({id:'duplicate-'+id,name:'SAMPLE TRANSFER',kind:'transfer',amount:100,date:'2026-12-04',status:'done',fromAccountId:'rakuten-bank',toAccountId:'cash-savings'}));home.render();}""")
                    duplicate=earlier.get_by_role('button',name='引落後残高の理由');duplicate.click()
                    duplicate_dialog=page.locator('.home-debit-info-dialog');expect(duplicate_dialog).to_contain_text('入出金の重複候補');expect(duplicate_dialog.locator('.home-debit-info-action')).to_have_count(1)
                    duplicate_dialog.get_by_role('button',name='入出金を確認').click();expect(duplicate_dialog).to_have_count(0)
                    self.assertEqual(page.evaluate('checklist.visits.at(-1)'),['assets','movements'])
                    page.evaluate('()=>{checklist.source.assets.recurring=[];checklist.source.assets.oneTime=[];checklist.home.render();}')
                    # Introduce real, dated data problems; normal estimates do not open this modal.
                    page.evaluate("""()=>{const {source,home}=checklist;source.assets.cardDebitAccounts['recruit-jcb']='rakuten-bank';source.records.push({id:'invalid-later',statement:{...source.records[1].statement,provider:'jcb',cardId:'recruit-jcb',billingMonth:'2026-11',paymentDate:'2026-12-20',statedTotal:999,rows:[{id:'invalid-row',usedOn:'2026-11-01',merchant:'SAMPLE',amount:500}]}});home.render();}""")
                    expect(later).to_contain_text('引落後 約9,000円')
                    expect(earlier.locator('.home-debit-info')).to_have_count(0)
                    info=later.get_by_role('button',name='引落後残高の理由')
                    if not mobile:
                        page.mouse.move(0,0)
                        # Wait for the actual idle/hover styles, rather than assuming
                        # that a fixed delay completes Chromium's CSS transitions.
                        expect(later).to_have_css('background-color',later.evaluate("n=>{const probe=document.createElement('span');probe.style.color='var(--panel)';n.append(probe);try{return getComputedStyle(probe).color;}finally{probe.remove();}}"))
                        idle=later.evaluate('n=>[getComputedStyle(n).backgroundColor,getComputedStyle(n).borderColor]')
                        normal=info.evaluate('n=>[getComputedStyle(n).color,getComputedStyle(n).backgroundColor]')
                        later.locator('.home-debit-link').hover()
                        expect(later).not_to_have_css('background-color',idle[0])
                        expect(later).not_to_have_css('border-top-color',idle[1])
                        info.hover()
                        expect(later).to_have_css('background-color',idle[0])
                        expect(later).to_have_css('border-top-color',idle[1])
                        expect(info).not_to_have_css('color',normal[0])
                        expect(info).not_to_have_css('background-color',normal[1])
                        expect(info).not_to_have_css('background-color','rgba(0, 0, 0, 0)')
                        # Finish the hover scenario before the independent real click.
                        page.mouse.move(0,0)
                        expect(info).to_have_css('color',normal[0])
                        expect(info).to_have_css('background-color',normal[1])
                    visits=page.evaluate('checklist.visits.length')
                    info.click();dialog=page.get_by_role('dialog',name='引落後残高の確認事項');expect(dialog).to_be_visible()
                    expect(dialog).to_contain_text('明細の不備');expect(dialog.get_by_role('button',name='明細を確認')).to_be_visible()
                    self.assertEqual(page.evaluate('checklist.visits.length'),visits)
                    action=dialog.get_by_role('button',name='明細を確認')
                    self.assertTrue(action.evaluate("n=>n.classList.contains('secondary-action')&&!n.classList.contains('text-button')"))
                    self.assertTrue(dialog.evaluate('n=>n.scrollWidth<=n.clientWidth+1'))
                    self.assertTrue(dialog.locator('.home-debit-info-line').first.evaluate('n=>n.scrollWidth<=n.clientWidth+1'))
                    expect(home.locator('.home-debit-info-panel')).to_have_count(0)
                    self.assertEqual(dialog.locator('.home-debit-info-line').first.evaluate('n=>getComputedStyle(n).borderTopWidth'),'0px')
                    header_style="n=>[...n.querySelectorAll('h2,.finance-modal-x')].map(e=>{const s=getComputedStyle(e);return [s.fontSize,s.fontWeight,s.lineHeight,s.color,s.width===s.height,s.borderRadius,s.borderTopWidth,s.backgroundColor]})"
                    page.mouse.move(0,0)
                    header=dialog.locator('.finance-modal-head').evaluate(header_style)
                    dialog.get_by_role('button',name='閉じる').click();expect(dialog).to_have_count(0)
                    page.evaluate("async()=>{const {requestConfirmation}=await import('finance-fixture/ui/modal.js');void requestConfirmation({owner:{},title:'比較用',message:'確認',acceptLabel:'OK'});}")
                    common=page.locator('.finance-confirm-dialog');expect(common).to_be_visible()
                    page.mouse.move(0,0)
                    self.assertEqual(common.locator('.finance-modal-head').evaluate(header_style),header)
                    common.get_by_role('button',name='閉じる').click();expect(common).to_have_count(0)
                    page.evaluate('''()=>{const {source,home}=checklist;source.payroll.stale=true;source.assets.cardDebitAccounts['goldpoint']='rakuten-bank';source.records.push({id:'invalid-second',statement:{...source.records.at(-1).statement,provider:'goldpoint',cardId:'goldpoint',paymentDate:'2026-12-22'}});home.render();document.documentElement.dataset.theme="dark";}''')
                    info.click();expect(dialog).to_be_visible()
                    buttons=dialog.locator('.home-debit-info-action');expect(buttons).to_have_count(2)
                    expect(dialog.get_by_role('button',name='明細を確認')).to_have_count(1)
                    expect(dialog.locator('.home-debit-info-targets li')).to_have_count(2)
                    rects=buttons.evaluate_all('nodes=>nodes.map(n=>({x:n.getBoundingClientRect().x,width:n.getBoundingClientRect().width}))')
                    self.assertEqual(rects[0],rects[1])
                    self.assertTrue(dialog.locator('.home-debit-info-line').evaluate_all('nodes=>nodes.every(n=>n.querySelector(".home-debit-info-actions").getBoundingClientRect().top>=[...n.querySelectorAll(".home-debit-info-copy")].at(-1).getBoundingClientRect().bottom-1)'))
                    self.assertTrue(dialog.evaluate('n=>n.scrollWidth<=n.clientWidth+1'))
                    page.keyboard.press('Escape');expect(dialog).to_have_count(0)
                    page.evaluate("()=>{checklist.source.payroll.stale=false;checklist.source.records=checklist.source.records.filter(x=>x.id!=='invalid-second');checklist.home.render();delete document.documentElement.dataset.theme;}")
                    info.click();dialog.get_by_role('button',name='明細を確認').click();expect(dialog).to_have_count(0)
                    self.assertEqual(page.evaluate('checklist.visits.at(-1).slice(0,2)'),['manage','invalid-later'])
                    page.evaluate("()=>{const {source,home}=checklist;source.assets.oneTime=[{id:'same-day',date:'2026-11-30',name:'当日の入金予定',amount:1200,kind:'income',status:'planned',fromAccountId:null,toAccountId:'rakuten-bank'}];home.render();}")
                    expect(earlier).to_contain_text('引落後 9,500円');expect(earlier.locator('.home-debit-info')).to_have_count(0)
                    expect(home.locator('.home-month-end').locator('small')).to_have_count(1)
                    expect(home.locator('.home-month-end')).not_to_contain_text('確認日当日')
                    page.clock.set_fixed_time(datetime(2026,12,5,3,tzinfo=timezone.utc))
                    page.evaluate("()=>{const {source,home}=checklist;source.assets.snapshots.find(x=>x.accountId==='rakuten-bank').observedAt='2026-12-05T00:00:00Z';home.render();}")
                    expect(earlier).to_contain_text('引落後 10,000円');expect(earlier.locator('.home-debit-info')).to_have_count(0)
                    page.clock.set_fixed_time(datetime(2026,12,1,3,tzinfo=timezone.utc))
                    page.evaluate("()=>{const {source,home}=checklist;source.assets.snapshots.find(x=>x.accountId==='rakuten-bank').observedAt='2026-11-30T00:00:00Z';home.render();}")
                    page.evaluate('()=>{checklist.source.assets.oneTime=[];checklist.home.render();}')
                    info.click();page.evaluate('checklist.home.reset()');expect(dialog).to_have_count(0)
                    page.evaluate("()=>{checklist.source.assets.snapshots.push({id:'synthetic-nisa',accountId:'nisa',balance:10000,observedAt:'2026-11-30T00:00:00Z'});checklist.home.render()}")
                    nisa=home.locator('.home-account').filter(has=page.get_by_text('NISA口座',exact=True));expect(nisa).to_contain_text('10,000円');expect(nisa).not_to_contain_text('評価額の変動は含まず')
                    later.locator('.home-debit-link').click();self.assertEqual(page.evaluate('checklist.visits.at(-1).slice(0,2)'),['manage','later'])
                    self.assertTrue(later.evaluate('node=>node.scrollWidth<=node.clientWidth+1'))
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_home_per_card_statement_reminders(self):
        from datetime import datetime, timezone
        from playwright.sync_api import expect
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile,timezone_id='Asia/Tokyo')
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.clock.set_fixed_time(datetime(2026,11,4,3,tzinfo=timezone.utc))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const assets=emptyAssets();assets.cardPreferences={'smbc-nl':{name:'カードA',review:{monthOffset:0,day:5}},amazon:{name:'カードB',review:{monthOffset:0,day:5}}};
                      const source={records:[],rules:[],categories:[],assets,payroll:{ready:true,syncedAt:1000,entries:[]}};
                      for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='home-view');
                      const destinations=[];const home=initHome({source:()=>source,navigate:(target)=>destinations.push(target)});home.render();
                      window.reminders={home,source,destinations,confirm(){source.records.push({id:'a',statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'sample',billingMonth:'2026-11',paymentDate:'2026-11-26',statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'row-a',usedOn:'2026-10-01',merchant:'TEST',amount:100}]}});home.render()}};
                    }''')
                    checklist=page.locator('#home-content .home-section').filter(has=page.get_by_role('heading',name='確認すること',exact=True))
                    a=checklist.locator('.home-action').filter(has_text='カードA 11月支払分の確定明細を登録')
                    b=checklist.locator('.home-action').filter(has_text='カードB 11月支払分の確定明細を登録')
                    expect(a).to_have_count(0);expect(b).to_have_count(0)
                    page.clock.set_fixed_time(datetime(2026,11,5,3,tzinfo=timezone.utc));page.evaluate('reminders.home.render()')
                    expect(a).to_be_visible();expect(b).to_be_visible();a.click()
                    self.assertEqual(page.evaluate('reminders.destinations'),['import'])
                    page.evaluate('reminders.confirm()');expect(a).to_have_count(0);expect(b).to_be_visible()
                    page.clock.set_fixed_time(datetime(2026,12,1,3,tzinfo=timezone.utc));page.evaluate('reminders.home.render()')
                    expect(a).to_have_count(0);expect(b).to_be_visible()
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_month_end_and_actual_funding_entry(self):
        from datetime import datetime, timezone
        from playwright.sync_api import expect
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile,timezone_id='Asia/Tokyo')
                try:
                    page=context.new_page();errors=[];page.set_default_timeout(6000)
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.clock.set_fixed_time(datetime(2026,11,26,3,tzinfo=timezone.utc))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets,validateOneTime}=await import('finance-fixture/cloud/assets.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      let id=0;if(!crypto.randomUUID)Object.defineProperty(crypto,'randomUUID',{value:()=>`synthetic-funding-${++id}`});
                      const data=emptyAssets();data.mizuhoTransferPlan={enabled:true,leadDays:3,extraForSmallBills:true};data.cardDebitAccounts={'rakuten-mizuho':'mizuho-bank'};
                      data.snapshots=[{id:'rak-snapshot',accountId:'rakuten-bank',balance:100000,observedAt:'2026-11-25T00:00:00Z'},{id:'miz-snapshot',accountId:'mizuho-bank',balance:0,observedAt:'2026-11-23T00:00:00Z'}];
                      const records=[{id:'sample-invoice',statement:{provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'synthetic',billingMonth:'2026-11',paymentDate:'2026-11-27',statedTotal:24245,confirmation:'confirmed',warnings:[],rows:[{id:'row-sample',usedOn:'2026-10-10',merchant:'SAMPLE',amount:24245}]}}];
                      const writes=[];let fail=false;
                      const source={records,rules:[],categories:[],assets:data,payroll:{ready:false,syncedAt:null,entries:[]}};
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>records,
                        async upsertOneTime(entry,snapshot){if(fail)throw Error('synthetic write failure');const valid=validateOneTime(entry);data.oneTime=(data.oneTime??[]).filter(e=>e.id!==valid.id).concat(valid);writes.push({entry:valid,snapshot});}};
                      const show=id=>{for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!==id);};
                      const ui=initAssetsSettings(()=>vault,()=>[],()=>{});ui.render();
                      const home=initHome({source:()=>source,navigate(){},openFundingMovement(snapshot){show('assets-page');ui.render();ui.openFundingMovement(snapshot);}});
                      const showHome=()=>{show('home-view');home.render();};showHome();
                      window.fundingActual={showHome,showHistory:()=>{show('assets-page');ui.render();home.renderFundingHistory();document.getElementById('assets-funding-history-panel').open=true;},data,writes,fail:()=>{fail=true},recover:()=>{fail=false}};
                    }''')
                    home=page.locator('#home-content');month_end=home.locator('.home-month-end')
                    expect(month_end).to_contain_text('月末の銀行残高見込み')
                    # The title and bank breakdown already convey the scope and estimate.
                    expect(month_end.locator('small')).to_have_count(1)
                    for redundant in ('参考値','貯金・NISAは対象外','登録済み入出金からの見込み','時点'):
                        expect(month_end).not_to_contain_text(redundant)
                    page.evaluate("()=>{const {data,showHome}=fundingActual;window.savedBankSnapshot=data.snapshots.pop();showHome()}")
                    expect(month_end).to_contain_text('みずほ銀行の残高を確認してください。')
                    expect(month_end).not_to_contain_text('両口座')
                    page.evaluate("()=>{const {data,showHome}=fundingActual;data.snapshots.push(window.savedBankSnapshot);delete window.savedBankSnapshot;showHome()}")
                    expect(month_end.locator('small')).to_have_count(1)
                    home.get_by_role('button',name='実際の送金を記録・編集').click()
                    dialog=page.locator('#assets-once-dialog');expect(dialog).to_be_visible()
                    expect(dialog.locator('#assets-once-date')).to_have_value('2026-11-26')
                    expect(dialog.locator('#assets-once-amount')).to_have_value('')
                    expect(dialog.locator('#assets-once-funding')).to_be_checked()
                    expect(dialog.locator('#assets-once-to')).to_have_value('mizuho-bank')
                    dialog.locator('#assets-once-cancel').click();expect(dialog).not_to_be_visible()
                    self.assertEqual(page.evaluate('fundingActual.writes.length'),0)
                    page.evaluate('fundingActual.showHome()');home.get_by_role('button',name='実際の送金を記録・編集').click()
                    dialog.locator('#assets-once-amount').fill('28000')
                    page.evaluate('fundingActual.fail()');dialog.locator('#assets-once-save').click()
                    expect(dialog.locator('#assets-once-error')).to_contain_text('synthetic write failure')
                    expect(dialog.locator('#assets-once-amount')).to_have_value('28000')
                    expect(dialog.locator('#assets-once-save')).to_be_enabled()
                    page.evaluate('fundingActual.recover()');dialog.locator('#assets-once-save').click()
                    expect(dialog).not_to_be_visible();self.assertEqual(page.evaluate('fundingActual.writes.length'),1)
                    self.assertEqual(page.evaluate('fundingActual.writes[0].entry.amount'),28000)
                    self.assertEqual(page.evaluate('fundingActual.writes[0].snapshot.billId'),'sample-invoice')
                    page.evaluate('fundingActual.showHome()');expect(month_end).to_contain_text('75,755円');expect(month_end).to_contain_text('72,000円');expect(month_end).to_contain_text('3,755円')
                    self.assertTrue(month_end.evaluate('el=>el.scrollWidth<=el.clientWidth+1'))
                    expect(home.locator('.home-funding')).to_have_count(0)
                    page.evaluate('fundingActual.showHistory()');page.locator('#assets-funding-history').get_by_role('button',name='実際の送金を記録・編集').click()
                    expect(dialog.locator('#assets-once-amount')).to_have_value('28000')
                    dialog.locator('#assets-once-cancel').click();expect(dialog).not_to_be_visible()
                    self.assertEqual(page.evaluate('fundingActual.writes.length'),1)
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_import_and_category_confirmation_modal_paths(self):
        # Execute the shipped main.js handlers without starting Microsoft authentication.
        js=(ROOT/'dist/src/main.js').read_text(encoding='utf-8')
        def block(start,end):
            first=js.index(start);return js[first:js.index(end,first+len(start))]
        handlers=(block('function updateImportUploadFeedback(', 'function buildStatementList(')+
                  block('async function closeCategoryDialog(', 'async function saveCategoryDialog(')+
                  block('function confirmStatementRevision(', '/** CSV is structurally valid')+
                  block('const dismissImportAdd = async', "$('import-add-close').addEventListener"))
        html=self.offline_document()
        for width,height,mobile in ((1100,750,False),(390,640,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':height},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[];page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {bindModalDismiss,requestConfirmation,confirmationPending}=await import('finance-fixture/ui/modal.js');
                      const {formatYen:yen,formatMonth}=await import('finance-fixture/ui/formatters.js');
                      const $=id=>document.getElementById(id),ordinaryConfirmationOwner={},liveVault={unlocked:true};
                      let filesBusy=false,revisionBusy=false,batchBusy=false,categorySaving=false,lockSequence=0;
                      let importUploadFeedback='',currentUploadFailures=[];
                      const failedImports=['old-error.csv: 解析失敗'];
                      let categoryDraft=[{id:'demo',name:'変更後'}],categoryBaseline=[],categoryRecoveryBase=undefined;
                      const cacheOnly=()=>false,canWriteOnline=()=>liveVault.unlocked;
                      const categoryPlan=()=>({}),categoryBatchChanged=()=>true,cardDisplayName=()=> 'テストカード';
                    '''+handlers+'''
                      $('import-add-close').addEventListener('click',dismissImportAdd);
                      bindModalDismiss($('import-add-dialog'),dismissImportAdd);
                      $('categories-dialog-close').addEventListener('click',closeCategoryDialog);
                      bindModalDismiss($('categories-dialog'),closeCategoryDialog);
                      $('import-view').classList.remove('hidden');$('import-view').classList.add('import-compact');
                      const row={id:'row-test',usedOn:'2026-01-01',merchant:'SAMPLE',amount:1000};
                      const old={sourceKind:'pdf',cardId:'smbc-nl',billingMonth:'2026-01',statedTotal:1000,rows:[row]};
                      const incoming={...old,sourceKind:'csv'};
                      const diff={matched:0,added:[row],removed:[],changed:[],ambiguous:[],transferred:0,notesTransferred:0,overridesLost:[row]};
                      const results=[];
                      window.ordinaryDialogs={results,openImport:openImportAddDialog,
                        openCategory(){categoryDraft=[{id:'demo',name:'変更後'}];$('categories-dialog').showModal();},
                        category:()=>categoryDraft,
                        revision(){void confirmStatementRevision(old,incoming,diff).then(x=>results.push(x));},
                        adjusted(){const fresh={...incoming,statedTotal:1200};void confirmStatementRevision({...old,debitAdjustment:{amount:900}},fresh,{...diff,overridesLost:[]}).then(x=>results.push([x,fresh.debitAdjustment?.amount]));}};
                    }''')
                    confirm=page.locator('.finance-confirm-dialog')
                    page.evaluate('window.ordinaryDialogs.openImport()')
                    add=page.locator('#import-add-dialog');page.locator('#paste-pane').evaluate('x=>x.open=true')
                    # Old queue failures keep the list's clear action available, but do not leak into a new modal.
                    self.assertFalse(page.locator('#import-clear-errors').evaluate("el=>el.classList.contains('hidden')"))
                    self.assertNotIn('old-error.csv',page.locator('#import-upload-feedback').inner_text())
                    pasted=page.locator('#paste-input');pasted.fill('未解析のテスト明細')
                    add.get_by_role('button',name='閉じる').click();confirm.get_by_role('button',name='編集を続ける').click()
                    self.assertEqual(pasted.input_value(),'未解析のテスト明細')
                    page.keyboard.press('Escape');confirm.get_by_role('button',name='破棄する').click()
                    add.wait_for(state='hidden');self.assertEqual(pasted.input_value(),'')
                    self.assertFalse(page.locator('#import-clear-errors').evaluate("el=>el.classList.contains('hidden')"))
                    page.evaluate('window.ordinaryDialogs.openCategory()');category=page.locator('#categories-dialog')
                    category.get_by_role('button',name='閉じる').click();confirm.get_by_role('button',name='編集を続ける').click()
                    self.assertTrue(category.is_visible());self.assertEqual(page.evaluate('window.ordinaryDialogs.category()[0].name'),'変更後')
                    page.keyboard.press('Escape');confirm.get_by_role('button',name='破棄する').click();category.wait_for(state='hidden')
                    self.assertIsNone(page.evaluate('window.ordinaryDialogs.category()'))
                    revision=page.locator('#import-revision-dialog');accept=page.locator('#import-revision-accept')
                    for step,action in enumerate(('escape','close','force','accept'),1):
                        page.evaluate('window.ordinaryDialogs.revision()');revision.wait_for()
                        self.assertTrue(accept.is_disabled());self.assertIn('SAMPLE',revision.inner_text())
                        self.assertIn('2026年1月分',revision.locator('#import-revision-summary').inner_text())
                        self.assertNotIn('2026-01分',revision.locator('#import-revision-summary').inner_text())
                        if action=='escape':page.keyboard.press('Escape')
                        elif action=='close':revision.get_by_role('button',name='閉じる').click()
                        elif action=='force':revision.evaluate('d=>d.close()')
                        else:
                            page.locator('#import-revision-override-accept').check();self.assertTrue(accept.is_enabled());accept.click()
                        revision.wait_for(state='hidden')
                        # Closing a native dialog queues its close event. Wait for this
                        # specific promise, not a result from an earlier iteration,
                        # before reusing the same dialog (as revisionBusy does in main).
                        page.wait_for_function('n=>window.ordinaryDialogs.results.length===n',arg=step)
                        self.assertEqual(page.evaluate('window.ordinaryDialogs.results'),
                                         [False]*min(step,3)+([True] if step==4 else []))
                    page.wait_for_function('window.ordinaryDialogs.results.length===4')
                    self.assertEqual(page.evaluate('window.ordinaryDialogs.results'),[False,False,False,True])
                    page.evaluate('window.ordinaryDialogs.adjusted()');revision.wait_for()
                    self.assertTrue(accept.is_disabled());revision.get_by_label('引落額の調整').select_option('edit')
                    revision.get_by_label('引落予定額',exact=True).fill('0');self.assertTrue(accept.is_enabled());accept.click()
                    page.wait_for_function('window.ordinaryDialogs.results.length===5');self.assertEqual(page.evaluate('window.ordinaryDialogs.results[4]'),[True,0])
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_shared_confirmation_safe_dismissal_and_focus(self):
        html=self.offline_document()
        for width,height,mobile in ((1100,750,False),(320,480,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':height},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const mod=await import('finance-fixture/ui/modal.js');
                      const parent=document.createElement('dialog'),opener=document.createElement('button');
                      opener.textContent='テスト開始';parent.append(opener);document.body.append(parent);parent.showModal();
                      const owner={},results=[];window.confirmTest={owner,results,parent,opener};
                      window.confirmTest.open=()=>{opener.focus();void mod.requestConfirmation({owner,parent,title:'削除しますか？',message:'<img src=x onerror=alert(1)>\\n内容を確認',acceptLabel:'削除する',destructive:true}).then(x=>results.push(x));};
                      window.confirmTest.duplicate=()=>mod.requestConfirmation({owner,title:'別の確認',message:'二重操作',acceptLabel:'実行'});
                      window.confirmTest.cancel=()=>mod.cancelConfirmation(owner);
                    }''')
                    for theme in ('light','dark'):
                        page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                        page.evaluate('window.confirmTest.open()');dialog=page.locator('.finance-confirm-dialog')
                        self.assertTrue(dialog.evaluate("d=>d.classList.contains('finance-modal')&&getComputedStyle(d).borderRadius==='14px'"))
                        self.assertEqual(dialog.locator('img').count(),0)
                        self.assertIn('<img src=x',dialog.inner_text())
                        self.assertTrue(dialog.get_by_role('button',name='キャンセル').evaluate('x=>document.activeElement===x'))
                        self.assertFalse(page.evaluate('window.confirmTest.duplicate()'))
                        self.assertEqual(dialog.count(),1)
                        self.assertTrue(dialog.evaluate('(d)=>{const r=d.getBoundingClientRect();return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}'))
                        page.mouse.click(1,1);dialog.wait_for(state='detached')
                        self.assertFalse(page.evaluate('window.confirmTest.results.at(-1)'))
                        self.assertTrue(page.evaluate('document.activeElement===window.confirmTest.opener'))
                    page.evaluate('window.confirmTest.open()')
                    box=dialog.bounding_box();page.mouse.move(box['x']+20,box['y']+20);page.mouse.down();page.mouse.move(1,1);page.mouse.up()
                    self.assertTrue(dialog.is_visible())
                    dialog.get_by_role('button',name='閉じる').click();dialog.wait_for(state='detached')
                    self.assertFalse(page.evaluate('window.confirmTest.results.at(-1)'))
                    page.evaluate('window.confirmTest.open()');page.keyboard.press('Escape');dialog.wait_for(state='detached')
                    self.assertFalse(page.evaluate('window.confirmTest.results.at(-1)'))
                    page.evaluate('window.confirmTest.open()');page.evaluate('window.confirmTest.cancel()');dialog.wait_for(state='detached')
                    self.assertFalse(page.evaluate('window.confirmTest.results.at(-1)'))
                    page.evaluate('window.confirmTest.open()');dialog.get_by_role('button',name='削除する').click();dialog.wait_for(state='detached')
                    self.assertEqual(page.evaluate('window.confirmTest.results.filter(Boolean).length'),1)
                    page.evaluate('window.confirmTest.open()');page.evaluate('window.confirmTest.parent.close()');dialog.wait_for(state='detached')
                    self.assertFalse(page.evaluate('window.confirmTest.results.at(-1)'))
                    page.evaluate('''async()=>{
                      const mod=await import('finance-fixture/ui/modal.js');
                      const t=window.confirmTest; t.choices=[];
                      t.openRecovery=()=>{let remote=false;void mod.requestConfirmation({owner:t.owner,title:'保存結果の確認',message:'対象の変更を確認してください。',acceptLabel:'入力内容を保存',cancelLabel:'後で確認',alternative:{label:'最新データを採用',select:()=>{remote=true;}}}).then(ok=>t.choices.push(ok?'local':remote?'remote':'cancel'));};
                    }''')
                    for label,expected in (('後で確認','cancel'),('最新データを採用','remote'),('入力内容を保存','local')):
                        page.evaluate('window.confirmTest.openRecovery()');dialog.wait_for()
                        self.assertTrue(dialog.get_by_role('button',name='後で確認').evaluate('x=>document.activeElement===x'))
                        dialog.get_by_role('button',name=label).click();dialog.wait_for(state='detached')
                        self.assertEqual(page.evaluate('window.confirmTest.choices.at(-1)'),expected)
                    page.evaluate('window.confirmTest.openRecovery()');page.keyboard.press('Escape');dialog.wait_for(state='detached')
                    self.assertEqual(page.evaluate('window.confirmTest.choices.at(-1)'),'cancel')
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_first_connection_autofill_form_and_retry_without_settings(self):
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True,mock_auth=True)
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':800},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const stored=new Map(),key='finance-onedrive-public-client-id-v1';
                      Object.defineProperty(window,'localStorage',{value:{getItem:k=>stored.get(k)??null,setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)},configurable:true});
                      const NativeURL=window.URL;window.URL=class extends NativeURL {constructor(input,base){super(input,base==='about:blank'?'https://finance-e2e.invalid/':base);}};
                      const t=window.setupTest={calls:[],fail:true,key};
                      window.fixtureMsal=function(config){t.calls.push(['client',config.auth.clientId]);return {
                        async initialize(){},async handleRedirectPromise(){return null;},getAllAccounts(){return [];},getActiveAccount(){return null;},setActiveAccount(){},
                        async loginRedirect(request){t.calls.push(['redirect',localStorage.getItem(key),request.state]);if(t.fail)throw Error('接続の再試行が必要です');}
                      };};
                      const settings=await import('finance-fixture/cloud/cloud-settings.js');
                      settings.initCloudSettings({hasUnsavedChanges:()=>false,confirmationContext:()=>()=>true,onRefresh:async()=>true,onLock:async()=>true,onRecoverSaveLock:async()=> 'absent',onCleanupPreview:async()=>({generationCount:0,legacyFolderCount:0,unreferencedOriginalCount:0,legacyV1Count:0,snapshots:[]}),onCleanupDelete:async()=>0,onChangePassphrase:async()=>{}});
                      await import('finance-fixture/main.js');await financeImportTest.initFirstConnection();
                    }''')
                    dialog=page.locator('#cloud-connect-dialog');field=page.locator('#cloud-connect-client-id');button=page.locator('#cloud-connect-continue')
                    self.assertTrue(dialog.is_visible());self.assertTrue(field.is_visible());self.assertTrue(page.locator('#settings-view').evaluate('e=>e.classList.contains("hidden")'))
                    self.assertFalse(page.locator('#cloud-advanced').evaluate('e=>e.open'))
                    for selector,form in (('#cloud-client-id','cloud-client-id-form'),('#cloud-connect-client-id','cloud-connect-form')):
                        info=page.locator(selector).evaluate('e=>[e.name,e.autocomplete,e.form.id,e.form.autocomplete]')
                        self.assertEqual(info,['username','username',form,'on'])
                    self.assertFalse(page.locator('#cloud-connect-later').is_visible());self.assertFalse(page.locator('#cloud-connect-close').is_visible())
                    page.keyboard.press('Escape');self.assertTrue(dialog.is_visible())
                    for theme in ('light','dark'):
                        page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                        box=dialog.bounding_box();self.assertLessEqual(box['width'],width);self.assertGreaterEqual(box['x'],0)
                    field.fill('invalid');button.click()
                    expect(page.locator('#cloud-connect-error')).to_contain_text('形式が不正');self.assertEqual(page.evaluate('setupTest.calls'),[])
                    id='78a9834b-ab02-4123-ad31-37ad28ee2050'
                    # Simulate a password manager setting the value without typing events.
                    field.evaluate('(e,v)=>e.value=v',id);field.press('Enter')
                    expect(page.locator('#cloud-connect-error')).to_contain_text('接続の再試行が必要です');expect(button).to_be_enabled()
                    self.assertTrue(dialog.is_visible());self.assertEqual(field.input_value(),id)
                    self.assertEqual(page.evaluate('localStorage.getItem(setupTest.key)'),id)
                    page.evaluate('setupTest.fail=false');button.click();expect(dialog).not_to_be_visible()
                    page.wait_for_function('!document.getElementById("cloud-connect-continue").disabled')
                    self.assertEqual(page.evaluate('setupTest.calls'),[['client',id],['redirect',id,'finance-connect'],['redirect',id,'finance-connect']])
                    self.assertTrue(page.locator('#settings-view').evaluate('e=>e.classList.contains("hidden")'))
                    page.evaluate("financeImportTest.showConnection('connect')")
                    expect(dialog).to_be_visible();expect(field).not_to_be_visible();expect(field).to_be_disabled()
                    page.locator('#cloud-connect-later').click();expect(dialog).not_to_be_visible()
                    # The separate settings form also works for a value filled without input events.
                    page.evaluate("""()=>{localStorage.removeItem(setupTest.key);for(const view of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"]'))view.classList.toggle('hidden',view.id!=='settings-view');document.getElementById('cloud-advanced').open=true;}""")
                    setting=page.locator('#cloud-client-id');setting.evaluate('(e,v)=>e.value=v',id);setting.press('Enter')
                    page.wait_for_function('localStorage.getItem(setupTest.key)!==null')
                    self.assertEqual(page.evaluate('localStorage.getItem(setupTest.key)'),id)
                    self.assertEqual(len(page.evaluate('setupTest.calls')),3)
                    for theme in ('light','dark'):
                        page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                        for mode in ('unlock','create'):
                            page.evaluate('mode=>financeImportTest.openVault(mode)',mode)
                            expect(page.locator('#vault-dialog')).to_be_visible()
                            expect(page.locator('#vault-retention-options')).to_be_visible()
                            expect(page.locator('#vault-retention-every-time')).to_be_checked()
                            expect(page.locator('#vault-browser-option')).to_be_visible()
                            page.locator('#vault-browser-option').click()
                            expect(page.locator('#vault-browser-keep')).to_be_checked()
                            page.evaluate('financeImportTest.closeVault()')
                            expect(page.locator('#vault-dialog')).not_to_be_visible()
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_microsoft_reconnect_silent_first_preserves_draft(self):
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True,mock_auth=True)
        context=self.browser.new_context(viewport={'width':1100,'height':850})
        try:
            page=context.new_page();errors=[]
            page.on('pageerror',lambda exc:errors.append(str(exc)))
            page.route('**/*',lambda route:route.abort());page.set_content(html)
            page.evaluate('''async()=>{
              const stored=new Map();Object.defineProperty(window,'localStorage',{value:{getItem:k=>stored.get(k)??null,setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)},configurable:true});
              const NativeURL=window.URL;window.URL=class extends NativeURL {constructor(input,base){super(input,base==='about:blank'?'https://finance-e2e.invalid/':base);}};
              const settings=await import('finance-fixture/cloud/cloud-settings.js');
              const user={homeAccountId:'synthetic-account'},id='78a9834b-ab02-4123-ad31-37ad28ee2050';
              const t=window.reconnectTest={calls:[],failure:null,popupAccount:user,epoch:0};
              const instance={async acquireTokenSilent(request){t.calls.push(['silent',request.forceRefresh,request.account.homeAccountId]);if(t.failure)throw {errorCode:t.failure};return {account:user,accessToken:'synthetic'};},async acquireTokenPopup(request){t.calls.push(['popup','prompt' in request,request.account.homeAccountId]);return {account:t.popupAccount,accessToken:'synthetic'};},async loginRedirect(){t.calls.push(['redirect']);throw Error('unexpected redirect');}};
              try{settings.initCloudSettings({hasUnsavedChanges:()=>true,confirmationContext:()=>{const epoch=t.epoch;return ()=>epoch===t.epoch;},runRecoveryAuthentication:async fn=>fn(),recoveryPending:()=>true,onRefresh:async()=>{},onLock:async()=>true,onRecoverSaveLock:async()=> 'absent',onCleanupPreview:async()=>({generationCount:0,legacyFolderCount:0,unreferencedOriginalCount:0,legacyV1Count:0,snapshots:[]}),onCleanupDelete:async()=>0,onChangePassphrase:async()=>{}});}finally{window.URL=NativeURL;}
              document.getElementById('cloud-client-id').value=id;stored.set('finance-onedrive-public-client-id-v1',id);
              t.prepare=(failure=null,mismatch=false)=>{t.calls=[];t.failure=failure;t.popupAccount=mismatch?{homeAccountId:'other-account'}:user;settings.fixtureMicrosoft(instance,user,id);};
              t.prepare();document.getElementById('rule-pattern').value='未保存の編集';
              for(const view of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"]'))view.classList.toggle('hidden',view.id!=='settings-view');
              for(const details of document.querySelectorAll('#settings-view details'))details.open=true;
            }''')
            reauth=page.locator('#cloud-reauth')
            for failure,mismatch,expected,state in [(None,False,[['silent',True,'synthetic-account']],'connected'),('interaction_required',False,[['silent',True,'synthetic-account'],['popup',False,'synthetic-account']],'connected'),('network_error',False,[['silent',True,'synthetic-account']],'temporary'),('interaction_required',True,[['silent',True,'synthetic-account'],['popup',False,'synthetic-account']],'reauth')]:
                page.evaluate('([failure,mismatch])=>reconnectTest.prepare(failure,mismatch)',[failure,mismatch])
                reauth.click()
                page.wait_for_function('!document.getElementById("cloud-reauth").disabled')
                self.assertEqual(page.evaluate('reconnectTest.calls'),expected)
                self.assertEqual(page.locator('#cloud-auth-state').get_attribute('data-state'),state)
                self.assertEqual(page.locator('#rule-pattern').input_value(),'未保存の編集')
            # A dismissed onboarding dialog must not prevent explicit recovery from the timeout toast.
            page.evaluate("async()=>{await import('finance-fixture/main.js');financeImportTest.initReconnectNotice();}")
            dialog=page.locator('#cloud-connect-dialog');expect(dialog).to_be_visible()
            page.locator('#cloud-connect-later').click();expect(dialog).not_to_be_visible()
            page.evaluate("async()=>{reconnectTest.prepare('network_error');await financeImportTest.retryCloud();}")
            expect(page.locator('#toast .activity-action')).to_contain_text('ネットワークに接続できません');expect(dialog).not_to_be_visible()
            timeout=lambda:page.evaluate("async()=>{reconnectTest.prepare('auth_timeout');await financeImportTest.retryCloud();}")
            timeout();action=page.locator('#toast .activity-action')
            expect(action).to_contain_text('Microsoft認証が時間内に完了しませんでした')
            expect(dialog).not_to_be_visible()
            page.locator('#toast .activity-dismiss').click();expect(action).to_have_count(0);expect(dialog).not_to_be_visible()
            timeout();action.focus();action.press('Enter');expect(dialog).not_to_be_visible()
            page.wait_for_function('!document.getElementById("cloud-reauth").disabled')
            self.assertEqual(page.evaluate('reconnectTest.calls'),[['silent',None,'synthetic-account'],['popup',False,'synthetic-account']])
            expect(page.locator('#cloud-auth-state')).to_have_attribute('data-state','connected')
            expect(action).to_have_count(0)
            expect(page.locator('#rule-pattern')).to_have_value('未保存の編集')
            self.assertEqual(errors,[])
        finally:context.close()

    def test_microsoft_startup_restores_only_pinned_session_and_respects_signout(self):
        html=self.offline_document(import_workspace=True,mock_auth=True)
        for width,height,mobile in ((1100,850,False),(390,700,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':height},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    def boot(cached,returned,pin='synthetic-account',failure=None,redirect=None,persisted=False,token_failures=0,auto=False,safe=True,redirect_other=False,reject_redirect=False,storage_blocked=False,cache_mode=None,offline=False):
                        nonlocal page
                        attempted=None
                        if persisted:
                            pin=page.evaluate('localStorage.getItem(authStartup.key)')
                            attempted=page.evaluate('sessionStorage.getItem("finance-msal-startup-reconnect-v1")')
                        page.close();page=context.new_page();page.on('pageerror',lambda exc:errors.append(str(exc)))
                        page.route('**/*',lambda route:route.abort());page.set_content(html)
                        return page.evaluate('''async options=>{
                          const id='78a9834b-ab02-4123-ad31-37ad28ee2050',key='finance-msal-selected-account-v1:'+id;
                          const user={homeAccountId:'synthetic-account',username:'fixture-user',loginHint:'synthetic-login-hint'},other={homeAccountId:'other-account'};
                          Object.defineProperty(navigator,'onLine',{value:!options.offline,configurable:true});
                          const t=window.authStartup={calls:[],failure:options.failure,returned:options.returned,lockCount:0,tokenFailures:options.tokenFailures,refreshFlags:[]};
                          const stored=new Map();Object.defineProperty(window,'localStorage',{value:{getItem:k=>stored.get(k)??null,setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)},configurable:true});
                          const session=new Map();Object.defineProperty(window,'sessionStorage',{value:{getItem:k=>session.get(k)??null,setItem:(k,v)=>{if(options.storageBlocked)throw Error('storage unavailable');session.set(k,v);},removeItem:k=>session.delete(k)},configurable:true});
                          if(options.attempted!==null)sessionStorage.setItem('finance-msal-startup-reconnect-v1',options.attempted);
                          const NativeURL=window.URL;window.URL=class extends NativeURL {constructor(input,base){super(input,base==='about:blank'?'https://finance-e2e.invalid/':base);}};
                          localStorage.setItem('finance-onedrive-public-client-id-v1',id);
                          if(options.pin!==null)localStorage.setItem(key,options.pin);
                          let active=null;
                          const instance={async initialize(){t.calls.push('initialize');},async handleRedirectPromise(){return options.redirect?{account:options.redirectOther?other:user,accessToken:'synthetic',state:options.redirect}:null;},getAllAccounts(){return options.cached==='other'?[other]:options.cached?[user]:[];},getActiveAccount(){return active;},setActiveAccount(v){active=v;},async acquireTokenSilent(request){t.calls.push('token');t.refreshFlags.push(!!request.forceRefresh);if('cacheLookupPolicy' in request)throw Error('SDK default silent policy required');if(options.failure)throw {errorCode:options.failure};if(request.account.homeAccountId!==user.homeAccountId)throw Error('wrong account');if(t.tokenFailures>0){t.tokenFailures--;throw {errorCode:'timed_out',subError:'redirect_bridge_timeout',message:'synthetic private diagnostic text'};}return {account:user,accessToken:'synthetic',expiresOn:new Date(Date.now()+120000)};},async loginRedirect(request){t.calls.push('redirect:'+request.state);t.redirect={prompt:request.prompt??null,account:request.account?.homeAccountId??null};if(options.rejectRedirect)throw {errorCode:'network_error'};},async acquireTokenRedirect(request){t.calls.push('token-redirect:'+request.state);t.redirect={prompt:request.prompt??null,account:request.account?.homeAccountId??null,hint:request.loginHint??null};if(options.rejectRedirect)throw {errorCode:'network_error'};},async logoutRedirect(){t.calls.push('logout');throw Error('synthetic interrupted logout');}};
                          window.fixtureMsal=function(config){if(config.cache.cacheLocation!=='localStorage'||!config.auth.redirectUri.endsWith('auth-bridge.html')||config.system?.iframeBridgeTimeout!==undefined)throw Error('auth config');return instance;};
                          const settings=await import('finance-fixture/cloud/cloud-settings.js');
                          t.settings=settings;t.key=key;
                          settings.initCloudSettings({hasUnsavedChanges:()=>false,confirmationContext:()=>()=>true,runRecoveryAuthentication:async fn=>fn(),onRefresh:async()=>{t.calls.push('refresh');return true;},onLock:async()=>{t.lockCount++;return true;},onRecoverSaveLock:async()=> 'absent',onCleanupPreview:async()=>({generationCount:0,legacyFolderCount:0,legacyV1Count:0,snapshots:[]}),onCleanupDelete:async()=>0,onChangePassphrase:async()=>{}});
                          for(const view of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"]'))view.classList.toggle('hidden',view.id!=='settings-view');
                          for(const details of document.querySelectorAll('#settings-view details'))details.open=true;
                          if(options.cacheMode){
                            await import('finance-fixture/main.js');
                            const view=await financeImportTest.startupFromCache(options.cacheMode);
                            window.URL=NativeURL;
                            return {calls:t.calls,view,attempted:sessionStorage.getItem('finance-msal-startup-reconnect-v1'),notice:document.querySelector('#toast .activity-action')?.textContent??null};
                          }
                          const results=await Promise.allSettled([settings.graphClientWithoutRedirect(),settings.graphClientWithoutRedirect()]);
                          if(results.every(r=>r.status==='fulfilled'))await settings.graphClientWithoutRedirect();
                          const ok=results.every(r=>r.status==='fulfilled');
                          if(options.auto){
                            if(ok)settings.completeStartupMicrosoftReconnect();
                            else t.automatic=await settings.tryStartupMicrosoftReconnect(()=>options.safe);
                          }
                          window.URL=NativeURL;return {calls:t.calls,ok,automatic:t.automatic,account:settings.activeMicrosoftAccountId(),state:settings.cloudConnectionNotice().kind,pin:localStorage.getItem(key),diagnostic:settings.cloudAuthDiagnostic(),prompt:settings.cloudConnectPrompt(),request:t.redirect};
                        }''',{'cached':cached,'returned':returned,'pin':pin,'failure':failure,'redirect':redirect,'persisted':persisted,'tokenFailures':token_failures,'attempted':attempted,'auto':auto,'safe':safe,'redirectOther':redirect_other,'rejectRedirect':reject_redirect,'storageBlocked':storage_blocked,'cacheMode':cache_mode,'offline':offline})
                    result=boot(True,'same');self.assertEqual(result['calls'],['initialize','token']);self.assertTrue(result['ok'])
                    # A warm Graph request shares the startup token, 401 forces one fresh token.
                    flags=page.evaluate("""async()=>{
                      const t=authStartup;let requests=0;
                      window.fetch=async()=>++requests===1?Response.json({}, {status:401}):Response.json({id:'fixture-folder'});
                      const client=await t.settings.graphClientWithoutRedirect();await client.appFolderId();
                      return {calls:t.calls,flags:t.refreshFlags,requests};
                    }""")
                    self.assertEqual(flags,{'calls':['initialize','token','token'],'flags':[False,True],'requests':2})
                    result=boot(True,'same',token_failures=1);self.assertTrue(result['ok']);self.assertEqual(result['calls'],['initialize','token','token'])
                    result=boot(True,'same',token_failures=10);self.assertFalse(result['ok']);self.assertEqual(result['calls'],['initialize','token','token']);self.assertEqual(result['state'],'reauth');self.assertEqual(result['prompt'],'reconnect')
                    self.assertIn('timed_out / redirect_bridge_timeout',result['diagnostic']);self.assertNotIn('synthetic private diagnostic text',result['diagnostic'])
                    page.evaluate('authStartup.tokenFailures=0');page.evaluate('authStartup.settings.retryMicrosoftConnection()');page.wait_for_function('!document.getElementById("cloud-login").disabled')
                    self.assertEqual(page.evaluate('authStartup.calls'),['initialize','token','token','token','refresh'])
                    result=boot(True,'same',token_failures=10);self.assertFalse(result['ok'])
                    page.locator('#cloud-reauth').click();page.wait_for_function('!document.getElementById("cloud-reauth").disabled')
                    self.assertEqual(page.evaluate('authStartup.calls'),['initialize','token','token','token-redirect:finance-reconnect'])
                    self.assertEqual(page.evaluate('localStorage.getItem(authStartup.key)'),'synthetic-account')
                    self.assertEqual(page.evaluate('authStartup.redirect'),{'prompt':None,'account':'synthetic-account','hint':'synthetic-login-hint'})
                    result=boot(False,'same',auto=True)
                    self.assertFalse(result['ok']);self.assertTrue(result['automatic']);self.assertEqual(result['calls'],['initialize','redirect:finance-reconnect'])
                    self.assertEqual(result['request'],{'prompt':None,'account':None})
                    result=boot(True,'same',redirect='finance-reconnect',persisted=True,auto=True);self.assertTrue(result['ok']);self.assertEqual(result['account'],'synthetic-account')
                    # Reopening a warm session does not redirect.
                    for _ in range(2):
                        result=boot(True,'same',persisted=True,auto=True);self.assertEqual(result['calls'],['initialize','token']);self.assertTrue(result['ok'])
                    result=boot('other','same',auto=True);self.assertFalse(result['automatic']);self.assertFalse(result['ok']);self.assertEqual(result['calls'],['initialize']);self.assertEqual(result['pin'],'synthetic-account')
                    page.locator('#cloud-reauth').click();page.wait_for_function('!document.getElementById("cloud-reauth").disabled')
                    self.assertEqual(page.evaluate('authStartup.redirect'),{'prompt':'select_account','account':None})
                    result=boot(True,'same',redirect='finance-reconnect',persisted=True,auto=True);self.assertTrue(result['ok'])
                    page.locator('#cloud-logout').click();page.wait_for_function('authStartup.calls.includes("logout") && !document.getElementById("cloud-login").disabled')
                    self.assertEqual(page.evaluate('localStorage.getItem(authStartup.key)'), '');self.assertEqual(page.evaluate('authStartup.lockCount'),1)
                    self.assertIsNone(page.evaluate('authStartup.settings.activeMicrosoftAccountId()'))
                    result=boot(True,'same',persisted=True);self.assertEqual(result['calls'],['initialize']);self.assertEqual(result['state'],'not-connected');self.assertFalse(result['ok'])
                    page.locator('#cloud-login').click();page.wait_for_function('!document.getElementById("cloud-login").disabled');self.assertEqual(page.evaluate('authStartup.calls'),['initialize','redirect:finance-signed-out-connect'])
                    result=boot(True,'same',redirect='finance-signed-out-connect',persisted=True);self.assertTrue(result['ok']);self.assertEqual(result['pin'],'synthetic-account')
                    result=boot(False,'same',pin=None);self.assertEqual(result['calls'],['initialize']);self.assertFalse(result['ok'])
                    result=boot(True,'same');self.assertTrue(result['ok'])
                    page.locator('#cloud-switch-account').click();page.wait_for_function('!document.getElementById("cloud-switch-account").disabled')
                    self.assertEqual(page.evaluate('authStartup.calls'),['initialize','token','redirect:finance-switch'])
                    self.assertEqual(page.evaluate('authStartup.redirect.prompt'),'select_account')
                    # Only the initial startup can initiate one pinned-account redirect.
                    result=boot(True,'same',token_failures=1,auto=True);self.assertTrue(result['ok']);self.assertEqual(result['calls'],['initialize','token','token'])
                    result=boot(True,'same',token_failures=10,auto=True,safe=False);self.assertFalse(result['automatic']);self.assertEqual(result['calls'],['initialize','token','token'])
                    result=boot(True,'same',failure='network_error',auto=True);self.assertFalse(result['automatic']);self.assertEqual(result['calls'],['initialize','token'])
                    result=boot(True,'same',token_failures=10,auto=True,offline=True);self.assertFalse(result['automatic']);self.assertEqual(result['state'],'network')
                    result=boot(False,'same',auto=True,offline=True);self.assertFalse(result['automatic']);self.assertEqual(result['calls'],['initialize'])
                    result=boot(True,'same',pin='',auto=True);self.assertFalse(result['automatic']);self.assertEqual(result['calls'],['initialize'])
                    result=boot(True,'same',token_failures=10,auto=True,storage_blocked=True);self.assertFalse(result['automatic']);self.assertEqual(result['calls'],['initialize','token','token'])
                    result=boot(True,'same',token_failures=10,auto=True)
                    self.assertTrue(result['automatic'])
                    self.assertEqual(result['calls'],['initialize','token','token','token-redirect:finance-reconnect'])
                    self.assertFalse(page.evaluate('authStartup.settings.tryStartupMicrosoftReconnect(()=>true)'))
                    result=boot(False,'same');self.assertFalse(result['ok'])
                    page.locator('#cloud-reauth').click();page.wait_for_function('!document.getElementById("cloud-reauth").disabled')
                    self.assertEqual(page.evaluate('authStartup.redirect'),{'prompt':None,'account':None})
                    result=boot(False,'same',auto=True,storage_blocked=True)
                    self.assertFalse(result['automatic'])
                    self.assertEqual(result['calls'],['initialize'])
                    result=boot(False,'same',auto=True,reject_redirect=True)
                    self.assertFalse(result['automatic'])
                    self.assertEqual(result['calls'],['initialize','redirect:finance-reconnect'])
                    self.assertFalse(page.locator('#cloud-reauth').is_disabled())
                    self.assertFalse(page.evaluate('authStartup.settings.tryStartupMicrosoftReconnect(()=>true)'))
                    result=boot(False,'same',auto=True)
                    self.assertTrue(result['automatic'])
                    self.assertEqual(result['calls'],['initialize','redirect:finance-reconnect'])
                    self.assertFalse(page.evaluate('authStartup.settings.tryStartupMicrosoftReconnect(()=>true)'))
                    result=boot(True,'same',token_failures=10,auto=True,persisted=True,redirect='finance-reconnect')
                    self.assertFalse(result['automatic'])
                    self.assertEqual(result['calls'],['initialize','token','token'])
                    result=boot(True,'same',auto=True,persisted=True,redirect='finance-reconnect',redirect_other=True);self.assertFalse(result['automatic']);self.assertFalse(result['ok']);self.assertEqual(result['pin'],'synthetic-account')
                    result=boot(True,'same',auto=True,persisted=True,redirect='finance-reconnect');self.assertTrue(result['ok']);self.assertIsNone(page.evaluate('sessionStorage.getItem("finance-msal-startup-reconnect-v1")'))
                    result=boot(False,'same',auto=True);self.assertTrue(result['automatic']);self.assertEqual(result['calls'],['initialize','redirect:finance-reconnect'])
                    # Exercise the real main.ts startup path with a cache-backed view.
                    result=boot(True,'same',token_failures=10,cache_mode='clean')
                    self.assertEqual(result['calls'],['initialize','token','token','token-redirect:finance-reconnect'])
                    self.assertTrue(result['view']['cached'])
                    self.assertEqual(result['attempted'],'1')
                    self.assertIsNone(result['notice'])
                    result=boot(True,'same',token_failures=10,cache_mode='clean',persisted=True,redirect='finance-reconnect')
                    self.assertEqual(result['calls'],['initialize','token','token']);self.assertIn('Microsoft認証が時間内に完了しませんでした',result['notice'])
                    for mode in ('draft','dialog'):
                        result=boot(True,'same',token_failures=10,cache_mode=mode)
                        self.assertEqual(result['calls'],['initialize','token','token']);self.assertTrue(result['view']['cached']);self.assertIsNone(result['attempted'])
                        self.assertIn('Microsoft認証が時間内に完了しませんでした',result['notice'])
                        if mode=='draft':self.assertEqual(result['view']['draft'],'未保存の明細')
                        else:self.assertTrue(result['view']['dialog'])
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_security_confirmation_typed_cleanup_and_rotation(self):
        html=self.offline_document()
        for width,height,mobile in ((1100,750,False),(320,480,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':height},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      // Opaque about:blank has no storage or relative URL base. Supply only
                      // a synthetic environment, never an actual Microsoft account or token.
                      const stored=new Map();Object.defineProperty(window,'localStorage',{value:{getItem:k=>stored.get(k)??null,setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)},configurable:true});
                      const NativeURL=window.URL;
                      window.URL=class extends NativeURL {constructor(input,base){super(input,base==='about:blank'?'https://finance-e2e.invalid/':base);}};
                      const settings=await import('finance-fixture/cloud/cloud-settings.js');
                      const modal=await import('finance-fixture/ui/modal.js');
                      const test=window.securityTest={epoch:0,deletes:[],rotations:0,recoveries:0,cancel:()=>modal.cancelAllConfirmations()};
                      try{settings.initCloudSettings({hasUnsavedChanges:()=>false,confirmationContext:()=>{const epoch=test.epoch;return ()=>epoch===test.epoch;},
                        onRefresh:async()=>{},onLock:async()=>true,
                        onRecoverSaveLock:async approve=>{if(!await approve('2026-01-01T00:00:00Z'))return 'cancelled';test.recoveries++;return 'released';},
                        onCleanupPreview:async()=>({generationCount:2,legacyFolderCount:0,unreferencedOriginalCount:1,legacyV1Count:0,snapshots:[]}),
                        onCleanupDelete:async which=>{test.deletes.push(which);return 2;},onChangePassphrase:async()=>{test.rotations++;}});}finally{window.URL=NativeURL;}
                      for(const view of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"]'))view.classList.toggle('hidden',view.id!=='settings-view');
                      for(const el of document.querySelectorAll('#settings-view details'))el.open=true;
                    }''')
                    self.assertEqual(page.locator('#cloud-live-migrate,#cloud-legacy-cleanup,#legacy-cleanup-dialog').count(),0)
                    dialog=page.locator('.finance-confirm-dialog')
                    def open_recovery():
                        # Synthetic disconnected document: allow the test-only
                        # click, without authenticating to a real account.
                        page.evaluate("document.getElementById('cloud-lock-recover').disabled=false")
                        page.locator('#cloud-lock-recover').click();dialog.wait_for()
                        self.assertIn('他のすべてのFinanceタブを閉じ',dialog.inner_text())
                    open_recovery()
                    recover_text=dialog.get_by_role('textbox',name='確認用の文字列')
                    recover_accept=dialog.get_by_role('button',name='復旧する')
                    self.assertEqual(recover_text.count(),0)
                    self.assertTrue(recover_accept.is_enabled())
                    page.keyboard.press('Escape');dialog.wait_for(state='detached')
                    self.assertEqual(page.evaluate('securityTest.recoveries'),0)
                    open_recovery();self.assertEqual(recover_text.count(),0)
                    recover_accept.click();dialog.wait_for(state='detached')
                    self.assertEqual(page.evaluate('securityTest.recoveries'),1)
                    self.assertIn('保存ロックを解除しました',page.locator('#cloud-lock-check-result').inner_text())
                    def scan():
                        page.locator('#cloud-cleanup-scan').click()
                        page.locator('#cloud-cleanup-options').wait_for(state='visible')
                        page.locator('#cloud-cleanup-versions').check();page.locator('#cloud-cleanup-backup').check()
                    def open_delete():
                        page.locator('#cloud-cleanup-delete').click();dialog.wait_for()
                        self.assertIn('旧版のタブを閉じ',dialog.inner_text())
                    scan();open_delete()
                    typed=dialog.get_by_role('textbox',name='確認用の文字列');accept=dialog.get_by_role('button',name='削除する')
                    self.assertTrue(accept.is_disabled());typed.fill('削除 ');self.assertTrue(accept.is_disabled())
                    typed.fill('削除');self.assertTrue(accept.is_enabled())
                    page.keyboard.press('Escape');dialog.wait_for(state='detached');self.assertEqual(page.evaluate('securityTest.deletes.length'),0)
                    open_delete();typed.fill('削除');page.evaluate("document.getElementById('cloud-cleanup-originals').checked=true")
                    accept.click();dialog.wait_for(state='detached');self.assertEqual(page.evaluate('securityTest.deletes.length'),0)
                    page.locator('#cloud-cleanup-originals').uncheck();open_delete();typed.fill('削除')
                    page.evaluate('securityTest.epoch++;securityTest.cancel()');dialog.wait_for(state='detached')
                    self.assertEqual(page.evaluate('securityTest.deletes.length'),0)
                    page.locator('#cloud-cleanup-delete').click();self.assertEqual(dialog.count(),0)
                    scan();open_delete();typed.fill('削除');accept.click();dialog.wait_for(state='detached')
                    self.assertEqual(page.evaluate('securityTest.deletes'),[{'oldGenerations':True,'unreferencedOriginals':False,'unversionedFolders':False,'legacyV1':False,'snapshotIds':[]}])
                    def rotate():
                        page.locator('#cloud-current-secret').fill('synthetic-old-password')
                        page.locator('#cloud-next-secret').fill('synthetic-new-password')
                        page.locator('#cloud-next-confirm').fill('synthetic-new-password')
                        page.locator('#cloud-rotate-submit').click();dialog.wait_for()
                        self.assertNotIn('synthetic-',dialog.inner_text())
                        self.assertIn('旧版のタブを閉じ',dialog.inner_text())
                    rotate();page.evaluate("document.getElementById('cloud-next-secret').value='different-synthetic'")
                    dialog.get_by_role('button',name='再暗号化する').click();dialog.wait_for(state='detached');self.assertEqual(page.evaluate('securityTest.rotations'),0)
                    rotate();page.evaluate('securityTest.epoch++;securityTest.cancel()');dialog.wait_for(state='detached');self.assertEqual(page.evaluate('securityTest.rotations'),0)
                    rotate();dialog.get_by_role('button',name='再暗号化する').click();dialog.wait_for(state='detached')
                    self.assertEqual(page.evaluate('securityTest.rotations'),1)
                    self.assertEqual(page.locator('#cloud-next-secret').input_value(),'');self.assertEqual(errors,[])
                finally:context.close()

    def test_grouped_navigation_reachable_in_short_viewports(self):
        import re
        html=(ROOT/'dist/index.html').read_text(encoding='utf-8')
        css=(ROOT/'dist/styles/app.css').read_text(encoding='utf-8')
        aside=re.search(r'<aside id="finance-sidebar".*?</aside>',html,re.S).group(0)
        for width,height,mobile in ((1280,600,False),(801,640,False),(800,640,True),(390,640,True),(320,480,True)):
            with self.subTest(width=width,height=height):
                context=self.browser.new_context(viewport={'width':width,'height':height},is_mobile=mobile,has_touch=mobile,reduced_motion='reduce')
                try:
                    page=context.new_page()
                    page.set_content('<meta name="viewport" content="width=device-width, initial-scale=1"><style>'+css+'</style><div class="app-shell">'+aside+'<main class="workspace"></main></div>')
                    if mobile: page.locator('#finance-sidebar').evaluate("e=>e.classList.add('mobile-open')")
                    labels=page.locator('.nav-section-label')
                    self.assertEqual(labels.all_text_contents(),['ダッシュボード','データ管理','記録・将来設計','環境設定'])
                    for label in labels.all(): self.assertTrue(label.is_visible())
                    self.assertTrue(page.locator('#nav-home').is_visible())
                    self.assertEqual(page.locator('#nav-payroll').count(),0)
                    for theme in ('light','dark'):
                        page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                        # Style and SVG geometry do not depend on scroll position.
                        # Batch the read; menu reachability is still exercised below.
                        icons=page.locator('#mobile-nav-panel button.nav-entry[id^="nav-"] .nav-symbol svg').evaluate_all("""nodes=>nodes.map(e=>{const r=e.getBoundingClientRect();const s=getComputedStyle(e);const b=e.getBBox();return {id:e.closest('button').id,w:r.width,h:r.height,stroke:s.stroke,color:s.color,fill:s.fill,bounds:[b.x,b.y,b.x+b.width,b.y+b.height]}})""")
                        self.assertEqual(len(icons),11)
                        for result in icons:
                            self.assertAlmostEqual(result['w'],20,delta=1,msg=result['id'])
                            self.assertAlmostEqual(result['h'],20,delta=1,msg=result['id'])
                            self.assertEqual(result['stroke'],result['color'],result['id'])
                            self.assertEqual(result['fill'],'none',result['id'])
                            self.assertTrue(all(0<=v<=24 for v in result['bounds']),result)
                    # The actual visual order must match the DOM, even in the mobile flex layout.
                    rules=page.locator('#nav-rules');settings=page.locator('#nav-settings')
                    self.assertTrue(rules.is_visible());self.assertTrue(settings.is_visible())
                    self.assertLess(rules.bounding_box()['y'],settings.bounding_box()['y'])
                    page.locator('#nav-settings').scroll_into_view_if_needed()
                    self.assertTrue(page.locator('#nav-settings').evaluate('e=>{const r=e.getBoundingClientRect();return r.bottom<=innerHeight+1&&r.top>=0}'))
                    self.assertTrue(page.locator('#nav-settings').is_visible())
                    if not mobile:
                        page.locator('#nav-home').scroll_into_view_if_needed()
                        y=page.locator('#nav-home .nav-symbol').bounding_box()['y']
                        page.locator('.app-shell').evaluate("e=>e.classList.add('nav-collapsed')")
                        page.locator('#nav-home').scroll_into_view_if_needed()
                        self.assertAlmostEqual(page.locator('#nav-home .nav-symbol').bounding_box()['y'],y,delta=1)
                        page.locator('.app-shell').evaluate("e=>e.classList.add('nav-peeking')")
                        self.assertAlmostEqual(page.locator('#nav-home .nav-symbol').bounding_box()['y'],y,delta=1)
                finally:
                    context.close()

    def test_connection_actions_follow_panel_width(self):
        # Actual shipped markup and CSS, without initializing auth or a vault.
        import re
        html = (ROOT / 'dist/index.html').read_text(encoding='utf-8')
        css = (ROOT / 'dist/styles/app.css').read_text(encoding='utf-8')
        actions = re.search(r'<div class="cloud-primary-actions"[^>]*>.*?</div>', html, re.S)
        self.assertIsNotNone(actions)
        for mobile, viewport, width, columns in (
            (False, 1100, 700, 4), (False, 1100, 520, 4),
            (False, 1100, 519, 2), (False, 1100, 468, 2),
            (True, 390, 300, 2), (True, 320, 240, 2),
            (True, 320, 239, 1), (True, 320, 200, 1),
        ):
            with self.subTest(mobile=mobile, width=width):
                context = self.browser.new_context(viewport={'width':viewport,'height':850},
                    is_mobile=mobile, has_touch=mobile)
                try:
                    page = context.new_page()
                    page.set_content('<meta name="viewport" content="width=device-width, initial-scale=1">'
                        + '<style>' + css + '</style><main class="settings-view">'
                        + '<section class="panel cloud-overview" style="box-sizing:content-box;'
                        + f'width:{width}px;max-width:none;padding:0;border:0;margin:0">'
                        + actions.group(0) + '</section></main>')
                    for connected in (False, True):
                        page.locator('#cloud-login').evaluate("(e, text)=>e.textContent=text",
                            '通信再試行' if connected else 'Microsoft接続')
                        for theme in ('light','dark'):
                            page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                            result = page.locator('.cloud-primary-actions').evaluate('''(grid)=>{
                              const children=[...grid.children].filter(e=>getComputedStyle(e).display!=='none');
                              return {columns:getComputedStyle(grid).gridTemplateColumns.split(' ').length,
                                buttons:children.map(e=>{const r=e.getBoundingClientRect();
                                  const range=document.createRange();range.selectNodeContents(e);
                                  return {x:r.x,y:r.y,w:r.width,h:r.height,
                                    lines:range.getClientRects().length,
                                    fits:e.scrollWidth<=e.clientWidth};})};
                            }''')
                            self.assertEqual(result['columns'], columns, result)
                            buttons=result['buttons']
                            self.assertEqual(len(buttons),3,result)
                            for i,button in enumerate(buttons):
                                self.assertAlmostEqual(button['w'],buttons[0]['w'],delta=1)
                                self.assertAlmostEqual(button['h'],buttons[0]['h'],delta=1)
                                self.assertGreaterEqual(button['h'],44)
                                self.assertEqual(button['lines'],1,result)
                                self.assertTrue(button['fits'],result)
                                self.assertAlmostEqual(button['x'],buttons[i%columns]['x'],delta=1)
                                self.assertAlmostEqual(button['y'],buttons[(i//columns)*columns]['y'],delta=1)
                    for selector in ('#cloud-resume-batch','#cloud-new-vault'):
                        optional=page.locator(selector)
                        self.assertFalse(optional.is_visible())
                        optional.evaluate("e=>e.classList.remove('hidden')")
                        self.assertTrue(optional.is_visible())
                        self.assertTrue(optional.evaluate('e=>e.scrollWidth<=e.clientWidth'))
                        optional.evaluate("e=>e.classList.add('hidden')")
                finally:
                    context.close()

    def test_parallel_pdf_save_and_cold_unlock(self):
        for width in (1100,390,320):
            with self.subTest(width=width):
                page,context,errors=self.create_page(mobile=width<800,width=width)
                try:
                    result=page.evaluate("""async()=>{
                      const {LiveVault}=await import('/dist/src/cloud/live-vault.js');
                      const files=new Map(),originals=new Map();let locked=false,active=0,peak=0,started=0,probes=0,assetReads=0,foreignProbe=0;
                      const read=k=>files.get(k)??null;
                      const write=(k,text,ref)=>{const prior=read(k);if(prior?.etag!==ref?.etag)throw Error('ETag mismatch');const next={id:k,etag:String(Number(prior?.etag??0)+1),text};files.set(k,next);return next;};
                      let unblock;const both=new Promise(r=>{unblock=r;});const lists=[];
                      const graph={async acquireVaultMutation(){if(locked)throw Error('busy');locked=true;return async()=>{if(active)throw Error('released with active upload');locked=false;};},
                        async inspectVaultMutationLock(){probes++;return {state:locked||probes===foreignProbe?'present':'absent',createdAt:null};},
                        async readFinanceIndex(){return read('index');},async writeFinanceIndex(t,r){return write('index',t,r);},
                        async readLiveVault(){return null;},async ensurePayrollNamespace(){},setVaultDataSet(){},
                        async listYearFiles(fresh,cold){lists.push(!!cold);return [...files].filter(([k])=>k.startsWith('year:')).map(([k,v])=>({year:k.slice(5),id:v.id,etag:v.etag}));},
                        async readYearVault(y){return read('year:'+y);},async writeYearVault(y,t,r){if(active)throw Error('premature year write');return write('year:'+y,t,r);},
                        async readMerchantRules(){return null;},async readAssetSettings(){assetReads++;return null;},
                        async readFinanceMetadata(k){return k==='index'?read('index'):null;},
                        async uploadDatedOriginal(id,t,m){if(!locked)throw Error('upload without lock');active++;peak=Math.max(peak,active);if(++started===2)unblock();try{await Promise.race([both,new Promise((_,reject)=>setTimeout(()=>reject(Error('parallel upload did not start')),5000))]);originals.set(m+':'+id,t);return {id,etag:'1'};}finally{active--;}},
                        async downloadDatedOriginal(id,m){return originals.get(m+':'+id);}};
                      const vault=new LiveVault(graph);await vault.create('synthetic fixture passphrase');
                      const item=(i)=>{const month='2026-0'+i;return {id:'synthetic-'+i,statement:{provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'pdf',sourceName:'fixture',billingMonth:month,paymentDate:month+'-27',statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'r'+i,usedOn:month+'-01',merchant:'SHOP',amount:100}]},source:{bytes:new Uint8Array([37,80,68,70,i]),mime:'application/pdf'}};};
                      const progress=[];const ids=await vault.saveBatch([item(1),item(2),item(3)],(phase,done,total)=>progress.push([phase,done,total]));
                      const saved=vault.verifiedBrowserKey();vault.lock();const cold=new LiveVault(graph);lists.length=0;probes=0;
                      await cold.unlockBrowserKey(saved);const opened=cold.records();
                      const bytes=await cold.original('synthetic-2');
                      const normalProbes=probes,normalLists=[...lists];cold.lock();probes=0;foreignProbe=1;
                      await cold.unlockBrowserKey(saved);const unlockedAfterConflict=!cold.recoveryOnly&&cold.records().length===3,unlockProbes=probes;
                      probes=0;foreignProbe=2;await cold.refresh();const syncedAfterConflict=!cold.recoveryOnly&&cold.records().length===3;
                      const previous={ids,peak,started,locked,probes:normalProbes,lists:normalLists,unlockedAfterConflict,unlockProbes,syncedAfterConflict,syncProbes:probes,count:opened.length,original:[...bytes],complete:progress.some(p=>p[0]==='原本の暗号化・送信と明細準備'&&p[1]===3&&p[2]===3)};
                      foreignProbe=0;const older={...item(1).statement,sourceKind:'paste',billingMonth:'2017-01',paymentDate:'2017-01-27',rows:[{id:'old',usedOn:'2017-01-01',merchant:'OLD',amount:100}]};
                      await cold.saveBatch([{id:'old-year',statement:older}]);cold.lock();const today='2026-12-01';await cold.openHomeWithBrowserKey(saved,today);
                      const added=item(4),id=await cold.saveDisplayedImport(added.statement,today,undefined,added.source);
                      const baseline=(await cold.readDisplayYears({years:['2026']})).records.find(r=>r.id===id);
                      const next={...added.statement,sourceName:'replacement fixture'},replacement=item(5).source;
                      let duplicate=false;try{await cold.saveDisplayedImport(next,today,undefined,replacement);}catch(e){duplicate=e.name==='CloudEditCancelledError';}
                      await cold.saveDisplayedImport(next,today,baseline,replacement);
                      const replaced=await cold.original(id);
                      return {...previous,scoped:{complete:cold.hasCompleteRecords,duplicate,original:[...replaced],originalCount:originals.size,locked}};
                    }""")
                    self.assertEqual(result['ids'],['synthetic-1','synthetic-2','synthetic-3'])
                    self.assertEqual(result['peak'],2);self.assertEqual(result['started'],3)
                    self.assertFalse(result['locked']);self.assertEqual(result['probes'],2)
                    self.assertEqual(result['lists'],[True,False]);self.assertEqual(result['count'],3)
                    self.assertTrue(result['unlockedAfterConflict']);self.assertEqual(result['unlockProbes'],3)
                    self.assertTrue(result['syncedAfterConflict']);self.assertEqual(result['syncProbes'],4)
                    self.assertEqual(result['original'],[37,80,68,70,2]);self.assertTrue(result['complete'])
                    self.assertEqual(result['scoped'],{'complete':False,'duplicate':True,'original':[37,80,68,70,5],'originalCount':5,'locked':False})
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_relative_onedrive_reads(self):
        # Real compiled Graph client, in-memory HTTP, no Microsoft account.
        html=self.offline_document()
        for width in (1100,390,320):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':750},is_mobile=width<800,has_touch=width<800)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort())
                    page.set_content(html,wait_until='domcontentloaded')
                    result=page.evaluate('''async()=>{
                      const {OneDriveTestClient}=await import('finance-fixture/cloud/onedrive-api.js');
                      const generation='12345678-1234-1234-1234-123456789abc';
                      const prefix='https://graph.microsoft.com/v1.0/me/drive/items/app:/';
                      const base=`finance/versions/${generation}/`,payroll=`payroll/versions/${generation}/statements/2026.enc`;
                      const calls=[];let revision=1,deny=false;
                      const item=(name,id,etag='1')=>({name,id,eTag:etag,'@microsoft.graph.downloadUrl':`https://download.test/${id}/${etag}`});
                      const transport=async(url,init={})=>{
                        if((init.method??'GET')!=='GET')throw Error('unexpected write');
                        calls.push(url);
                        if(url.startsWith('https://download.test/')){
                          if(init.credentials!=='omit'||init.headers?.Authorization)throw Error('credentials on download');
                          return new Response(url.split('/').slice(-2).join(':'));
                        }
                        if(init.headers?.Authorization!=='Bearer fixture-token')throw Error('missing Graph token');
                        if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'app'});
                        if(!url.startsWith(prefix))throw Error('unexpected folder walk');
                        if(init.cache!=='no-store')throw Error('stale metadata');
                        const path=url.slice(prefix.length);
                        if(path===base+'rules/merchants.enc')return Response.json(item('merchants.enc','rules'));
                        if(path===base+'settings/assets.enc'){
                          if(deny)return Response.json({error:{code:'accessDenied'}},{status:403});
                          return Response.json(item('assets.enc','assets',String(revision)));
                        }
                        if(path.startsWith(base+'statements:/children?'))return Response.json({value:[item('2026.enc','year')]});
                        if(path===payroll)return Response.json(item('2026.enc','payroll'));
                        throw Error('unexpected path');
                      };
                      const client=new OneDriveTestClient('fixture-token',transport);
                      await client.appFolderId();client.setVaultDataSet(generation);calls.length=0;
                      const [rules,assets,years,income]=await Promise.all([client.readMerchantRules(true),client.readAssetSettings(true),client.listYearFiles(true,true),client.readPayrollPublishedFile(['versions',generation,'statements'],'2026.enc',1024)]);
                      const year=await client.readListedYearVault(years[0]);
                      const initialGets=calls.filter(x=>x.startsWith(prefix)).length;
                      const initialDownloads=calls.filter(x=>x.startsWith('https://download.test/')).length;
                      revision=2;calls.length=0;
                      const [r,a,y,p]=await Promise.all([client.readFinanceMetadata('rules'),client.readFinanceMetadata('assets'),client.listYearFiles(true),client.readPayrollPublishedMetadata(['versions',generation,'statements'],'2026.enc')]);
                      const closingGets=calls.length,closingOnlyMetadata=calls.every(x=>x.startsWith(prefix));
                      const newAssets=await client.readAssetSettings(true);deny=true;calls.length=0;
                      let denied=false;try{await client.readAssetSettings(true);}catch(e){denied=e.status===403;}
                      return {initialGets,initialDownloads,closingGets,closingOnlyMetadata,denied,deniedCalls:calls.length,
                        values:[rules.text,assets.text,year.text,income.text,newAssets.text],refs:[r.etag,a.etag,y[0].etag,p.etag]};
                    }''')
                    self.assertEqual(result,{'initialGets':4,'initialDownloads':4,'closingGets':4,'closingOnlyMetadata':True,'denied':True,'deniedCalls':1,'values':['rules:1','assets:1','year:1','payroll:1','assets:2'],'refs':['1','2','1','1']})
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_settings_recovery_keeps_card_drafts(self):
        html=self.offline_document(import_workspace=True)
        for width in (1100,390,320):
            for mode in ('new','edited','paste'):
                with self.subTest(width=width,mode=mode):
                    context=self.browser.new_context(viewport={'width':width,'height':750},is_mobile=width<800,has_touch=width<800)
                    try:
                        page=context.new_page();errors=[]
                        page.on('pageerror',lambda exc:errors.append(str(exc)))
                        page.route('**/*',lambda route:route.abort());page.set_content(html,wait_until="domcontentloaded")
                        result=page.evaluate("async mode=>{await import('finance-fixture/main.js');return financeImportTest.recoverWithDrafts(mode);}",mode)
                        self.assertEqual(result.pop('reads'),1,result)
                        self.assertTrue(all(result.values()),result)
                        self.assertFalse(errors,errors)
                    finally:context.close()

    def test_release_history_without_cloud_and_failed_fetch(self):
        import json
        from playwright.sync_api import expect
        entries=json.loads((ROOT/'dist/release-notes.json').read_text(encoding='utf-8'))
        html=self.offline_document(import_workspace=True)
        for width in (1100,390,320):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':750},is_mobile=width<800,has_touch=width<800)
                try:
                    page=context.new_page();page.set_default_timeout(5000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async(entries)=>{
                      window.releaseRequests=0;
                      window.fetch=async(url,options)=>{
                        if(url!=='./release-notes.json'||options.credentials!=='omit')throw new Error('unexpected request');
                        window.releaseRequests++;
                        if(window.releaseRequests===1)throw new Error('offline');
                        return new Response(JSON.stringify(entries),{headers:{'Content-Type':'application/json'}});
                      };
                      await import('finance-fixture/main.js');
                      const {syncFinanceCloudGates}=await import('finance-fixture/ui/cloud-gate.js');
                      const state={blocked:true,locked:false,checking:false,notice:{kind:'not-connected',message:'未接続'},onRetry(){},onReauthenticate(){},onUnlock(){},onSettings(){}};
                      window.setReleaseLocked=()=>syncFinanceCloudGates({...state,locked:true});
                      syncFinanceCloudGates(state);financeImportTest.initReleaseHistory();
                      document.documentElement.classList.remove('finance-nav-boot-collapsed');
                    }''',entries)
                    opener=page.locator('#release-history-open');dialog=page.locator('#release-history-dialog')
                    toggle=page.locator('#mobile-nav-toggle');sidebar=page.locator('#finance-sidebar')
                    def open_history():
                        if width<800:
                            page.evaluate('financeImportTest.openReleaseMenu()')
                            expect(toggle).to_have_attribute('aria-expanded','true')
                        opener.click();expect(dialog).to_be_visible()
                        if width<800:
                            expect(toggle).to_have_attribute('aria-expanded','false')
                            self.assertTrue(sidebar.evaluate("s=>!s.classList.contains('mobile-open')&&s.querySelector('#mobile-nav-panel').inert"))
                    def assert_return_focus():
                        expect(toggle if width<800 else opener).to_be_focused()
                    self.assertEqual(page.evaluate('window.releaseRequests'),0)
                    expect(dialog).not_to_be_visible()
                    open_history();expect(dialog).to_contain_text('アップデート履歴を取得できませんでした')
                    dialog.get_by_role('button',name='閉じる').click();expect(dialog).not_to_be_visible();assert_return_focus()
                    page.evaluate('window.setReleaseLocked()')
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        open_history()
                        expect(dialog.locator('article')).to_have_count(len(entries))
                        self.assertTrue(dialog.evaluate("d=>d.classList.contains('finance-modal')&&getComputedStyle(d).borderRadius==='14px'"))
                        expect(dialog.locator('article').first).to_contain_text('v'+entries[0]['version'])
                        expect(dialog.locator('.release-history-latest')).to_have_count(1)
                        link_rows=dialog.locator('.release-history-links').evaluate_all("""groups=>groups.map(group=>Array.from(group.querySelectorAll('a'),a=>{const r=a.getBoundingClientRect();return {label:a.textContent,y:r.y,height:r.height,lineHeight:getComputedStyle(a).lineHeight};}))""")
                        pairs=[row for row in link_rows if len(row)>1 and any('PR' in a['label'] for a in row) and any('公開結果' in a['label'] for a in row)]
                        self.assertTrue(pairs,link_rows)
                        for row in pairs:
                            self.assertLessEqual(max(a['y'] for a in row)-min(a['y'] for a in row),1,row)
                            self.assertLessEqual(max(a['height'] for a in row)-min(a['height'] for a in row),1,row)
                            self.assertEqual(len(set(a['lineHeight'] for a in row)),1,row)
                        expect(dialog.locator('article').last).to_contain_text('初期開発')
                        self.assertTrue(dialog.evaluate('(d)=>d.scrollHeight>d.clientHeight&&d.scrollWidth<=d.clientWidth+1'))
                        self.assertTrue(dialog.evaluate('(d)=>{const r=d.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight}'))
                        if width<800:
                            dialog.locator('article h3').first.tap()
                            dialog.evaluate('d=>d.scrollTop=100')
                            self.assertGreater(dialog.evaluate('d=>d.scrollTop'),0)
                            expect(toggle).to_have_attribute('aria-expanded','false')
                            self.assertTrue(sidebar.evaluate("s=>!s.classList.contains('mobile-open')&&s.querySelector('#mobile-nav-panel').inert"))
                        page.keyboard.press('Escape');expect(dialog).not_to_be_visible();assert_return_focus()
                    self.assertEqual(page.evaluate('window.releaseRequests'),2)
                    self.assertFalse(errors,errors)
                finally:
                    context.close()

    def test_closed_future_comparison_ignores_invalid_start_month(self):
        from playwright.sync_api import expect
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initFutureProjection}=await import('finance-fixture/ui/future-projection.js');
                      const d=new Date(),today=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-01`;
                      const assets=emptyAssets();assets.birthMonth=`${d.getFullYear()-25}-01`;
                      assets.snapshots=[{id:'cash-test',accountId:'cash-savings',balance:100000,observedAt:`${today}T00:00:00Z`},{id:'nisa-test',accountId:'nisa',balance:200000,observedAt:`${today}T00:00:00Z`}];
                      document.getElementById('future-view').classList.remove('hidden');
                      initFutureProjection(()=>({assets,records:[]})).render();
                    }''')
                    scenario=page.locator('#future-scenario-accordion');summary=scenario.locator('summary')
                    start=page.locator('#future-change-month');hint=page.locator('#future-hint');graph=page.locator('.future-chart-svg')
                    baseline=page.locator('.future-table').text_content()
                    valid=start.input_value()
                    expect(graph).to_be_visible()
                    for invalid in ('','2000-01'):
                        summary.click();expect(page.locator('.future-metric-scenario')).to_be_visible()
                        start.fill(invalid);expect(hint).to_have_text('年月と積立額を確認してください。');expect(graph).to_have_count(0)
                        summary.click();expect(graph).to_be_visible();expect(hint).to_have_text('')
                        expect(page.locator('.future-table')).to_have_text(baseline)
                        expect(start).to_have_value(invalid);expect(page.locator('.future-metric-scenario')).to_have_count(0)
                        summary.click();expect(hint).to_have_text('年月と積立額を確認してください。');expect(start).to_have_value(invalid)
                        start.fill(valid);expect(graph).to_be_visible();expect(page.locator('.future-metric-scenario')).to_be_visible()
                        summary.click();expect(page.locator('.future-metric-scenario')).to_have_count(0)
                    self.assertFalse(errors,errors)
                finally:
                    context.close()

    def test_analysis_partial_totals_match_annual_comparison(self):
        from datetime import datetime, timezone
        from playwright.sync_api import expect
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile,timezone_id='Asia/Tokyo')
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.clock.set_fixed_time(datetime(2026,3,25,3,tzinfo=timezone.utc))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initAnalysis}=await import('finance-fixture/ui/analysis.js');
                      const pay=(p,amount=200000)=>({id:'pay-'+p,employerId:'main',job:'main',paidOn:p+'-10',payPeriod:p,netPay:amount,grossPay:null,taxablePay:null,currency:'JPY',kind:'salary',revision:1});
                      const bill=(p,amount,confirmation='confirmed')=>({id:'bill-'+p,statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'synthetic',billingMonth:p,paymentDate:p+'-20',statedTotal:amount,confirmation,warnings:[],rows:[{id:'row-'+p,usedOn:p+'-01',merchant:'SYNTHETIC SHOP',amount}]}});
                      const periods=['2025-01','2025-02','2025-03','2026-01','2026-02','2026-03'];
                      const source={records:[...periods.slice(0,3).map(p=>bill(p,200000)),bill('2026-01',150000),bill('2026-02',180000)],rules:[],categories:[],assets:emptyAssets(),payroll:{ready:true,syncedAt:1000,entries:periods.map(p=>pay(p))},currentPeriod:'2026-03'};
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='analysis-view');
                      const opened=[],drills=[],contracts=[];let loading=false;const ui=initAnalysis({source:()=>source,scopedSource:()=>loading?{source:null,status:'年度明細を取得中…',years:['2018','2026']}:{source,years:['2018','2026']},openMonth(p){opened.push(p)},openDrilldown(request){drills.push(request)},openSettings(){},openRecurring(id){contracts.push(['bank',id])},openFixedCost(id){contracts.push(['cash',id])}});ui.render();
                      window.coverageAnalysis={opened,drills,contracts,comparison(){
                        source.records=periods.map(p=>bill(p,p.startsWith('2025')?200000:150000));
                        source.payroll={ready:true,syncedAt:1000,entries:periods.map(p=>pay(p))};
                        source.assets.oneTime=[];source.categories=[];
                        const base={frequency:'monthly',dayOfMonth:2,monthOfYear:null,weekday:null,startOn:'2025-01-01',endOn:null,categoryId:null,priceKind:'fixed',pauses:[],note:''};
                        source.assets.recurring=[{...base,id:'bank',name:'BANK CONTRACT',kind:'expense',fromAccountId:'rakuten-bank',toAccountId:null,enabled:true,amount:1000,pricing:[{effectiveOn:'2025-01-01',amount:1000}]}];
                        source.assets.fixedCosts=[{...base,id:'cash',name:'CASH CONTRACT',payment:'cash',cardId:null,merchantKey:null,amount:500,pricing:[{effectiveOn:'2025-01-01',amount:500}],updatedAt:'2025-01-01T00:00:00Z'}];
                        ui.render();
                      },addNonCard(){source.assets.oneTime=[{id:'synthetic-category-spend',name:'BANK DETAIL',date:'2026-02-03',amount:1000,kind:'expense',status:'done',fromAccountId:'rakuten-bank',toAccountId:null,categoryId:null},{id:'synthetic-bank-only',name:'OTHER DETAIL',date:'2026-01-04',amount:2000,kind:'expense',status:'done',fromAccountId:'rakuten-bank',toAccountId:null,categoryId:'bank'}];source.categories=[{id:'bank',name:'銀行支出',color:'orange'}];ui.render();},loading(v){loading=v;ui.render();},complete(){source.records.push(bill('2026-03',70000,'provisional'));ui.render();},missingIncome(){source.payroll.entries=source.payroll.entries.filter(p=>p.payPeriod!=='2026-01');ui.render();},empty(){source.records=[];source.payroll={ready:false,syncedAt:null,entries:[]};ui.render();}};
                    }''')
                    root=page.locator('#analysis-content')
                    page.evaluate('coverageAnalysis.loading(true)')
                    expect(root.get_by_text('年度明細を取得中…',exact=True)).to_be_visible()
                    expect(root.locator('.analysis-metrics')).to_have_count(0)
                    page.evaluate('coverageAnalysis.loading(false)')
                    root.get_by_role('button',name='3か月',exact=True).click()
                    metrics=root.locator('.analysis-metrics .analysis-metric')
                    expect(metrics.nth(0).locator('strong')).to_have_text('600,000円')
                    expect(metrics.nth(0)).to_contain_text('3/3か月')
                    expect(metrics.nth(1).locator('strong')).to_have_text('算出不可')
                    expect(metrics.nth(1)).to_contain_text('判明分 330,000円')
                    expect(metrics.nth(2).locator('strong')).to_have_text('算出不可')
                    expect(metrics.nth(2)).to_contain_text('判明分 +70,000円')
                    expect(root.locator('.analysis-cumulative-total')).to_have_text('算出不可')
                    expect(root.locator('.analysis-cumulative-point')).to_have_count(2)
                    expect(root.locator('.category-chart-ring circle')).to_have_count(1)
                    expect(root.locator('.category-chart-note')).to_contain_text('判明分')
                    expect(metrics.nth(2)).to_contain_text('NISAを除く：算出不可')
                    expect(metrics.nth(2)).to_contain_text('2/3か月')
                    root.get_by_role('button',name='年間',exact=True).click()
                    comparison=root.locator('.analysis-panel').filter(has=page.get_by_role('heading',name='前年との比較',exact=True))
                    current=comparison.locator('tbody tr').nth(0).locator('td')
                    previous=comparison.locator('tbody tr').nth(1).locator('td')
                    for cell,amount,detail in ((current.nth(1),'600,000円','3/3か月'),(current.nth(2),'算出不可','判明分 330,000円'),(current.nth(3),'算出不可','判明分 +70,000円'),(previous.nth(2),'600,000円','3/3か月'),(previous.nth(3),'0円','3/3か月')):
                        expect(cell.locator('div').first).to_have_text(amount)
                        expect(cell).to_contain_text(detail)
                    expect(current.nth(3)).to_contain_text('2/3か月')
                    expect(comparison).to_contain_text('比較できる明細が揃っていません')
                    page.evaluate('coverageAnalysis.complete()')
                    expect(metrics.nth(2).locator('strong')).to_have_text('200,000円')
                    expect(metrics.nth(2)).to_contain_text('3/3か月')
                    expect(metrics.nth(2)).to_contain_text('参考値')
                    expect(root.locator('.analysis-cumulative-total')).to_have_text('200,000円')
                    expect(root.locator('.analysis-cumulative-point')).to_have_count(3)
                    expect(root.locator('.analysis-cumulative-line.reference')).to_have_count(1)
                    review=root.get_by_role('button',name='2026年3月 暫定の詳細を確認')
                    expect(review).to_be_visible();review.click();self.assertEqual(page.evaluate('coverageAnalysis.opened'),['2026-03'])
                    expect(review.locator('..')).to_contain_text('暫定明細 1件')
                    expect(metrics.nth(2)).to_contain_text('NISAを除く：200,000円')
                    expect(current.nth(2).locator('div').first).to_have_text('400,000円')
                    page.evaluate('coverageAnalysis.missingIncome()')
                    expect(metrics.nth(2).locator('strong')).to_have_text('算出不可')
                    expect(metrics.nth(2)).to_contain_text('2/3か月')
                    expect(metrics.nth(1).locator('strong')).to_have_text('400,000円')
                    page.evaluate('coverageAnalysis.empty()')
                    expect(metrics.nth(2).locator('strong')).to_have_text('算出不可')
                    expect(metrics.nth(2)).to_contain_text('0/3か月')
                    expect(metrics.nth(2)).not_to_contain_text('判明分')
                    page.evaluate('coverageAnalysis.addNonCard()')
                    root.locator('.category-chart').get_by_role('button',name='銀行支出の内訳').click()
                    detail=root.locator('.category-details')
                    expect(detail).to_contain_text('OTHER DETAIL')
                    expect(detail).to_contain_text('2,000円')
                    expect(detail.get_by_role('button',name='カード明細を確認')).to_have_count(0)
                    self.assertEqual(page.evaluate('coverageAnalysis.drills.length'),0)
                    page.evaluate('coverageAnalysis.complete()')
                    root.locator('.category-chart').get_by_role('button',name='未分類の内訳').click()
                    expect(detail).to_contain_text('BANK DETAIL')
                    expect(detail).to_contain_text('71,000円')
                    detail.get_by_role('button',name='カード明細を確認').click()
                    self.assertEqual(page.evaluate('coverageAnalysis.drills.at(-1).value'),'__unclassified')
                    page.evaluate('coverageAnalysis.comparison()')
                    category_change=comparison.locator('section').filter(has=page.get_by_role('heading',name='カテゴリーの登録分前年比'))
                    category_change.get_by_role('button',name='未分類',exact=True).click()
                    expect(detail.locator('.monthly-line').filter(has_text='2025年1月〜2025年3月')).to_contain_text('604,500円')
                    expect(detail.locator('.monthly-line').filter(has_text='2026年1月〜2026年3月')).to_contain_text('454,500円')
                    expect(detail.locator('.monthly-line').filter(has_text='合計')).to_have_count(0)
                    expect(detail).not_to_contain_text('2025年12月')
                    detail.get_by_role('button',name='BANK CONTRACT',exact=False).first.click()
                    detail.get_by_role('button',name='CASH CONTRACT',exact=False).first.click()
                    self.assertEqual(page.evaluate('coverageAnalysis.contracts'),[['bank','bank'],['cash','cash']])
                    row=root.locator('.analysis-detail-table tbody tr').filter(has=page.get_by_role('button',name='未分類',exact=True))
                    row.locator('td').nth(1).get_by_role('button').click()
                    expect(detail.locator('.monthly-muted')).to_have_text('2026年1月')
                    expect(detail.locator('.monthly-line').filter(has_text='合計')).to_contain_text('151,500円')
                    root.get_by_role('button',name='月次',exact=True).click()
                    root.get_by_role('button',name='6か月',exact=True).click()
                    root.locator('.category-chart').get_by_role('button',name='未分類の内訳').click()
                    expect(detail.locator('.monthly-muted')).to_have_text('2025年10月〜2026年3月')
                    expect(detail.locator('.monthly-line').filter(has_text='合計')).to_have_count(1)
                    self.assertFalse(errors,errors)
                finally:
                    context.close()

    def test_future_nisa_schedule_and_card_rule_lifecycle(self):
        from datetime import datetime, timezone
        from playwright.sync_api import expect
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile,timezone_id='Asia/Tokyo')
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.clock.set_fixed_time(datetime(2026,11,17,3,tzinfo=timezone.utc))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets,withUpdatedNisaCardRule}=await import('finance-fixture/cloud/assets.js');
                      const {initFutureProjection}=await import('finance-fixture/ui/future-projection.js');
                      let assets=emptyAssets();assets.birthMonth='2001-01';
                      assets.snapshots=[{id:'cash-test',accountId:'cash-savings',balance:100000,observedAt:'2026-11-01T12:00:00+09:00'},{id:'nisa-test',accountId:'nisa',balance:200000,observedAt:'2026-11-01T12:00:00+09:00'}];
                      assets.nisaCardRule={cardId:'rakuten-mizuho',merchantContains:'Synthetic investment',enabled:true};
                      assets.recurring=[{id:'cash-test-rule',name:'Synthetic savings',kind:'transfer',fromAccountId:'rakuten-bank',toAccountId:'cash-savings',amount:24000,frequency:'monthly',dayOfMonth:20,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:null,categoryId:null,enabled:true,pricing:[{effectiveOn:'2026-01-01',amount:12000},{effectiveOn:'2026-12-01',amount:24000}]},
                        {id:'nisa-test-rule',name:'Synthetic NISA',kind:'transfer',fromAccountId:'rakuten-bank',toAccountId:'nisa',amount:15000,frequency:'monthly',dayOfMonth:20,monthOfYear:null,weekday:null,startOn:'2026-01-01',endOn:'2026-10-31',categoryId:null,enabled:true}];
                      assets.recurring.push({...assets.recurring[0],id:'cash-ended',name:'Synthetic ended savings',amount:20000,pricing:undefined,endOn:'2026-10-31'});
                      const records=[{id:'sample-record',statement:{provider:'rakuten',sourceKind:'paste',sourceName:'synthetic',billingMonth:'2026-11',paymentDate:'2026-11-27',statedTotal:20000,confirmation:'confirmed',warnings:[],cardId:'rakuten-mizuho',rows:[{id:'sample-row',usedOn:'2026-11-10',merchant:'Synthetic investment',amount:20000}]}}];
                      document.getElementById('future-view').classList.remove('hidden');
                      let loading=true;const ui=initFutureProjection(()=>{throw Error('unexpected full read');},()=>loading?{source:null,status:'年度明細を取得中…'}:{source:{assets,records}});ui.render();if(!document.getElementById('future-hint').textContent.includes('年度明細を取得中'))throw Error('missing loading status');loading=false;ui.render();
                      window.nisaLifecycle={remove(){assets=withUpdatedNisaCardRule(assets,null,'2026-11-17');ui.render();},
                        schedule(){assets={...assets,recurring:assets.recurring.map(e=>e.toAccountId==='nisa'?{...e,startOn:'2027-01-01',endOn:null}:e)};ui.render();}};
                      const age=document.getElementById('future-age');age.value='26';age.dispatchEvent(new Event('input'));
                      const rate=document.getElementById('future-nisa-rate');rate.value='0';rate.dispatchEvent(new Event('input'));
                    }''')
                    hint=page.locator('#future-scenario-hint')
                    target_nisa=page.locator('.future-table tbody tr').last.locator('td').nth(2)
                    expect(page.locator('.future-chart-svg')).to_be_visible()
                    expect(hint).to_have_text('現在の月額目安：現金 12,000円 · NISA 20,000円')
                    expect(page.locator('#future-saving-amount')).to_have_value('20000')
                    expect(page.locator('#future-scenario-nisa')).to_have_value('25000')
                    expect(target_nisa).to_have_text('260,000円')
                    expect(page.locator('.future-warning')).to_have_count(0)
                    page.evaluate('nisaLifecycle.schedule()')
                    expect(target_nisa).to_have_text('255,000円')
                    expect(hint).to_have_text('現在の月額目安：現金 12,000円 · NISA 20,000円')
                    expect(page.locator('.future-warning')).to_contain_text('重複')
                    page.evaluate('nisaLifecycle.remove()')
                    expect(hint).to_have_text('現在の月額目安：現金 12,000円 · NISA 0円')
                    expect(target_nisa).to_have_text('235,000円')
                    expect(page.locator('.future-table tbody tr').first.locator('td').nth(2)).to_have_text('220,000円')
                    expect(page.locator('.future-warning')).to_have_count(0)
                    self.assertFalse(errors,errors)
                finally:
                    context.close()

    def test_graph_pointer_drag_keyboard_zoom_desktop(self):
        page, context, errors = self.create_page()
        try:
            self.prepare_graph(page)
            svg = page.locator('.future-chart-svg')
            svg.scroll_into_view_if_needed()
            max_index = int(svg.get_attribute('aria-valuemax'))
            self.assertGreater(max_index, 50)
            for x, expected in [(50, 0), (437, round(max_index / 2)), (824, max_index)]:
                pt = self.point(page, x)
                page.mouse.click(pt['x'], pt['y'])
                self.assertAlmostEqual(int(svg.get_attribute('aria-valuenow')), expected, delta=1)
            svg.focus()
            page.keyboard.press('Home')
            self.assertEqual(int(svg.get_attribute('aria-valuenow')), 0)
            page.keyboard.press('ArrowRight')
            self.assertEqual(int(svg.get_attribute('aria-valuenow')), 1)
            page.keyboard.press('End')
            self.assertEqual(int(svg.get_attribute('aria-valuenow')), max_index)
            cash = page.locator('.future-chart-filter[data-series="cash"]')
            cash.focus()
            page.keyboard.press('Enter')
            self.assertEqual(page.evaluate('document.activeElement?.dataset.series'), 'cash')
            self.assertEqual(cash.get_attribute('aria-pressed'), 'true')
            start = self.point(page, 50)
            end = self.point(page, 824)
            page.mouse.move(start['x'],start['y'])
            page.mouse.down()
            page.mouse.move(end['x'],end['y'],steps=12)
            page.mouse.up()
            self.assertEqual(int(svg.get_attribute('aria-valuenow')), max_index)
            page.evaluate("document.body.style.zoom='1.35'")
            svg.scroll_into_view_if_needed()
            left,right=svg.locator('.future-gridline').first.evaluate("e=>[Number(e.getAttribute('x1')),Number(e.getAttribute('x2'))]")
            mid = self.point(page, (left+right)/2)
            page.mouse.click(mid['x'],mid['y'])
            self.assertAlmostEqual(int(svg.get_attribute('aria-valuenow')), round(max_index/2),delta=1)
            self.assertFalse(errors,errors)
        finally:
            context.close()

    def test_graph_mobile_touch_and_vertical_page_scroll(self):
        page,context,errors = self.create_page(mobile=True,width=390)
        try:
            self.prepare_graph(page)
            svg = page.locator('.future-chart-svg')
            svg.scroll_into_view_if_needed()
            max_index=int(svg.get_attribute('aria-valuemax'))
            left,right=svg.locator('.future-gridline').first.evaluate("e=>[Number(e.getAttribute('x1')),Number(e.getAttribute('x2'))]")
            for x,idx in [(left,0),((left+right)/2,round(max_index/2)),(right,max_index)]:
                pt=self.point(page,x)
                page.touchscreen.tap(pt['x'],pt['y'])
                self.assertAlmostEqual(int(svg.get_attribute('aria-valuenow')),idx,delta=1)
            tap_color=svg.evaluate('e=>getComputedStyle(e).webkitTapHighlightColor')
            self.assertIn(tap_color, ['rgba(0, 0, 0, 0)', 'transparent'])
            self.assertEqual(svg.evaluate('e=>getComputedStyle(e).touchAction'), 'pan-y')
            # A real CDP touch gesture must scroll the document, not lock it.
            page.evaluate('window.scrollTo(0,0)')
            svg.scroll_into_view_if_needed()
            before=page.evaluate('window.scrollY')
            box=svg.bounding_box()
            x=box['x']+box['width']*0.5
            y=box['y']+box['height']*0.5
            client=context.new_cdp_session(page)
            client.send('Input.dispatchTouchEvent',{'type':'touchStart','touchPoints':[{'x':x,'y':y}]})
            for n in range(1,8):
                client.send('Input.dispatchTouchEvent',{'type':'touchMove','touchPoints':[{'x':x,'y':y-22*n}]})
                page.wait_for_timeout(32)
            client.send('Input.dispatchTouchEvent',{'type':'touchEnd','touchPoints':[]})
            page.wait_for_timeout(160)
            self.assertGreater(page.evaluate('window.scrollY'),before)
            self.assertFalse(errors,errors)
        finally:
            context.close()

    def test_rakuten_explicit_zero_statement(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':800},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate("""async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initMonthlySummary}=await import('finance-fixture/ui/monthly-summary.js');
                      const period='2024-04';
                      const source={records:[{id:'empty-card',originalId:'synthetic',statement:{provider:'rakuten',cardId:'rakuten-etc',sourceKind:'pdf',sourceName:'synthetic',billingMonth:period,paymentDate:null,statedTotal:0,confirmation:'confirmed',zeroUsage:true,warnings:[],rows:[]}}],rules:[],categories:[],assets:emptyAssets(),payroll:{ready:false,syncedAt:null,entries:[]},currentPeriod:period};
                      window.openedZero=null;
                      const summary=initMonthlySummary({source:()=>source,openRecord(id){window.openedZero=id;},openDrilldown(){},openCardSettings(){}});
                      for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='summary-view');
                      document.getElementById('summary-view').classList.remove('hidden');summary.setPeriod(period);
                    }""")
                    summary=page.locator('#monthly-content')
                    expense=summary.locator('.monthly-metric').filter(has=page.get_by_text('支出',exact=True))
                    self.assertEqual(expense.locator('.monthly-metric-value').inner_text(),'算出不可')
                    self.assertIn('一部カード未取得',expense.inner_text())
                    self.assertIn('支出総額は算出できません',summary.inner_text())
                    cards=summary.locator('.monthly-panel').filter(has=page.get_by_role('heading',name='カード別引落額',exact=True))
                    zero=cards.locator('.monthly-line').filter(has=page.get_by_role('button',name='利用なし確認済み',exact=False))
                    self.assertEqual(zero.count(),1)
                    self.assertEqual(zero.locator('strong').inner_text(),'0円')
                    zero.get_by_role('button').click()
                    self.assertEqual(page.evaluate('window.openedZero'),'empty-card')
                    self.assertEqual(errors,[])
                finally:
                    context.close()

    def test_quiet_metrics_and_review_record_navigation(self):
        from datetime import datetime, timezone
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile,timezone_id='Asia/Tokyo')
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.clock.set_fixed_time(datetime(2026,11,26,3,tzinfo=timezone.utc))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate("""async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initMonthlySummary}=await import('finance-fixture/ui/monthly-summary.js');
                      const {initAnalysis}=await import('finance-fixture/ui/analysis.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const {initMonthlyReports}=await import('finance-fixture/ui/monthly-reports.js');
                      const bill=(id,p,confirmation,date=p+'-27')=>({id,statement:{provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'synthetic',billingMonth:p,paymentDate:date,statedTotal:128170,confirmation,warnings:[],rows:[{id:'row-'+id,usedOn:p+'-02',merchant:'TEST SHOP',amount:128170}]}});
                      const assets=emptyAssets();assets.cardDebitAccounts={'rakuten-mizuho':'mizuho-bank'};assets.mizuhoTransferPlan={enabled:true,leadDays:3,extraForSmallBills:false};
                      assets.oneTime=[{id:'paid-expense',name:'支出テスト',kind:'expense',amount:53605,date:'2026-10-10',fromAccountId:'rakuten-bank',toAccountId:null,status:'done',categoryId:null}];
                      const source={records:[bill('unknown-bill','2026-10','unknown'),bill('current-bill','2026-11','confirmed')],assets,rules:[],categories:[],payroll:{ready:false,entries:[],syncedAt:null},currentPeriod:'2026-11'};
                      const show=id=>{for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!==id);document.getElementById(id).classList.remove('hidden');};
                      const opened=[];
                      const summary=initMonthlySummary({source:()=>source,openRecord:id=>opened.push(id),openDrilldown(){}});
                      const analysis=initAnalysis({source:()=>source,openMonth:p=>{show('summary-view');summary.setPeriod(p)},openDrilldown(){},openSettings(){}});
                      const home=initHome({source:()=>source,navigate(){}});
                      // Match the real app: the unlocked vault identity is stable across reads.
                      const vault={unlocked:true,loadArchivedReport:async()=>null,loadArchivedReports:async()=>[[],null]};
                      const reports=initMonthlyReports({source:()=>({source}),vault:()=>vault});
                      window.reviewFixture={source,summary,analysis,home,reports,show,opened,undated(){source.records.push(bill('undated-bill','2026-09','confirmed',null));analysis.render()}};
                      show('analysis-view');analysis.render();
                    }""")
                    analysis=page.locator('#analysis-content')
                    bar=analysis.locator('.analysis-chart-month').filter(has_text='10月')
                    self.assertIn('確定状態不明 1件',bar.get_attribute('aria-label'))
                    self.assertIn('月を選択すると該当明細',analysis.locator('.analysis-coverage').inner_text())
                    bar.click()
                    summary=page.locator('#monthly-content');quality=summary.locator('.monthly-panel').filter(has=page.get_by_role('heading',name='データの確認',exact=True))
                    self.assertIn('確定状態が不明な明細（集計済み）',quality.inner_text())
                    quality.get_by_role('button',name='確定状態不明',exact=False).click()
                    self.assertEqual(page.evaluate('reviewFixture.opened'),['unknown-bill'])
                    self.assertFalse(summary.get_by_role('heading',name='楽天銀行の残高推移').count())
                    expense=summary.locator('.monthly-metric').nth(1)
                    self.assertIn('181,775円',expense.inner_text());self.assertIn('明細要確認',expense.inner_text())
                    self.assertNotIn('カード引落',expense.inner_text());self.assertNotIn('53,605円',expense.inner_text())
                    self.assertIn('定期・単発支出合計',summary.inner_text());self.assertIn('53,605円',summary.inner_text())
                    self.assertTrue(quality.evaluate("e=>!!(e.compareDocumentPosition(document.querySelector('.monthly-triptych'))&Node.DOCUMENT_POSITION_FOLLOWING)"))
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        self.assertEqual(summary.locator('.monthly-metric strong.data-status-muted').first.evaluate('e=>getComputedStyle(e).fontSize'),'13px')
                        self.assertGreater(float(expense.locator('strong').evaluate('e=>parseFloat(getComputedStyle(e).fontSize)')),13)
                    page.evaluate("reviewFixture.show('analysis-view');reviewFixture.undated()")
                    self.assertIn('全期間共通',analysis.locator('.analysis-coverage').inner_text())
                    analysis.locator('.analysis-chart-month').filter(has_text='11月').click()
                    self.assertIn('全期間共通',quality.inner_text());self.assertIn('支払日不明の明細は対象月を特定できない',quality.inner_text())
                    self.assertTrue(summary.get_by_role('heading',name='楽天銀行の残高推移').is_visible())
                    page.evaluate("reviewFixture.show('home-view');reviewFixture.home.render()")
                    home=page.locator('#home-content')
                    self.assertEqual(home.locator('.home-metric strong.data-status-muted').first.evaluate('e=>getComputedStyle(e).fontSize'),'13px')
                    self.assertEqual(home.locator('.home-funding-state').first.evaluate('e=>getComputedStyle(e).fontSize'),'11px')
                    self.assertEqual(home.locator('.home-account-forecast').count(),0)
                    page.evaluate("reviewFixture.show('reports-view');reviewFixture.reports.openPeriod('2026-11');reviewFixture.reports.render()")
                    missing=page.locator('#reports-content .reports-metric strong.data-status-muted').first;missing.wait_for()
                    self.assertEqual(missing.evaluate('e=>getComputedStyle(e).fontSize'),'13px')
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_polish_dashboard_coverage_and_report_preview(self):
        from playwright.sync_api import expect
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const {initMonthlySummary}=await import('finance-fixture/ui/monthly-summary.js');
                      const {initAnalysis}=await import('finance-fixture/ui/analysis.js');
                      const {initMonthlyReports}=await import('finance-fixture/ui/monthly-reports.js');
                      const {reportSnapshot}=await import('finance-fixture/reports/monthly-report.js');
                      const now=new Date(),pad=n=>String(n).padStart(2,'0'),current=now.getFullYear()+'-'+pad(now.getMonth()+1),day=current+'-'+pad(now.getDate());
                      const previousDate=new Date(now.getFullYear(),now.getMonth()-1,1),previous=previousDate.getFullYear()+'-'+pad(previousDate.getMonth()+1);
                      const assets=emptyAssets();assets.snapshots=[{id:'balance-test',accountId:'rakuten-bank',balance:100000,observedAt:previous+'-01T00:00:00Z'}];
                      const source={records:[],rules:[],categories:[],assets,payroll:{ready:true,syncedAt:1000,entries:[{id:'salary-a',employerId:'main',job:'main',paidOn:day,payPeriod:current,netPay:50000,grossPay:null,taxablePay:null,currency:'JPY',kind:'salary',revision:1}]},currentPeriod:current};
                      let writes=0,archive=null,settings=0,noteWrites=0,readGate=null,noteGate=null;
                      const vault={unlocked:true,loadArchivedReport:async period=>{if(readGate)await new Promise((resolve,reject)=>{readGate.resolve=resolve;readGate.reject=reject;});return period===current?archive:null;},loadArchivedReports:async period=>[archive?[current]:[],await vault.loadArchivedReport(period)],
                        saveArchivedReport:async(snapshot,note)=>{writes++;archive={format:'finance-monthly-report-v1',period:current,current:{id:'saved',savedAt:new Date().toISOString(),note,snapshot,sourceHash:'a'.repeat(64)},history:[]};return archive;},
                        saveArchivedReportNote:async(period,note,revision)=>{if(revision!==archive.current.id)throw new Error('stale revision');noteWrites++;if(noteGate)await new Promise(resolve=>noteGate.resolve=resolve);archive={...archive,current:{...archive.current,note}};return archive;}};
                      const show=id=>{for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!==id);document.getElementById(id).classList.remove('hidden');};
                      const summary=initMonthlySummary({source:()=>source,openRecord(){},openDrilldown(){},openCardSettings(){settings++;}});
                      const home=initHome({source:()=>source,navigate(destination,_id,period){if(destination==='summary'){summary.setPeriod(period);show('summary-view');}},openCardSettings(){settings++;}});
                      const analysis=initAnalysis({source:()=>source,openMonth(){},openDrilldown(){},openSettings(){}});
                      const reports=initMonthlyReports({source:()=>{
                        if(source.fixtureUnavailable)throw new Error("fixture source unavailable");
                        if(source.fixtureYearError)return {source:null,status:'年度明細の取得に失敗しました。',retry:()=>{
                          delete source.fixtureYearError;source.fixtureYearPending=true;reports.refreshSource();
                          window.finishYearRead=()=>{delete source.fixtureYearPending;reports.refreshSource();};
                        }};
                        if(source.fixtureYearPending)return {source:null,status:'年度明細を取得中…'};
                        return {source};
                      },vault:()=>vault,openMonth(){}});
                      const bill={id:'bill-a',statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'synthetic',billingMonth:previous,paymentDate:day,statedTotal:13000,confirmation:'confirmed',warnings:[],rows:Array.from({length:13},(_,i)=>({id:'row-'+i,usedOn:previous+'-02',merchant:'SHOP '+i,amount:1000}))}};
                      window.polish2={source,assets,summary,home,analysis,reports,current,day,show,writes:()=>writes,settings:()=>settings,
                        noteWrites:()=>noteWrites,remoteRevision(id,note){archive={...archive,current:{...archive.current,id,note:note??archive.current.note}};},holdNote(){noteGate={};},finishNote(){const gate=noteGate;noteGate=null;gate.resolve();},holdRead(){readGate={};},failRead(){const gate=readGate;readGate=null;gate.reject(new Error('synthetic read failure'));},finishRead(){const gate=readGate;readGate=null;gate.resolve();},
                        noUse(){assets.cardNoUseMonths=[current];summary.render();},
                        registered(){assets.cardNoUseMonths=[];source.records=[bill];assets.oneTime=[{id:'transfer-a',name:'テスト振替',kind:'transfer',amount:2500,date:day,fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank',status:'done',categoryId:null}];summary.render();},
                        historical(){const snap=reportSnapshot(current,source);archive.history=[{id:'old',savedAt:'2026-01-01T00:00:00Z',note:'旧版のメモ',snapshot:snap,sourceHash:'b'.repeat(64)}];reports.render();}};
                      show('summary-view');summary.setPeriod(current);
                    }''')
                    summary=page.locator('#monthly-content')
                    self.assertEqual(summary.locator('.points-benefits-heading strong').inner_text(),'明細未取得')
                    self.assertEqual(summary.locator('.points-benefits-list').count(),0)
                    self.assertEqual(summary.locator('.points-benefits-compact').count(),1)
                    self.assertIn('明細未取得',summary.locator('.points-benefits').inner_text())
                    page.evaluate('window.polish2.noUse()')
                    self.assertEqual(summary.locator('.points-benefits-heading strong').inner_text(),'0 pt')
                    self.assertEqual(summary.locator('.monthly-alert').count(),0)
                    self.assertEqual(summary.get_by_role('heading',name='データの確認').count(),0)
                    self.assertIn('前月比',summary.locator('.monthly-metric').last.inner_text())
                    page.evaluate('window.polish2.registered()')
                    self.assertEqual(summary.locator('.points-benefits-heading strong').inner_text(),'65 pt')
                    self.assertIn('登録済み明細分',summary.locator('.points-benefits').inner_text())
                    summary.get_by_role('button',name='カード設定を開く').click()
                    self.assertEqual(page.evaluate('window.polish2.settings()'),1)
                    dates=summary.locator('.monthly-chart-date-controls');dates.locator('summary').click()
                    date_buttons=dates.locator('button');self.assertGreaterEqual(date_buttons.count(),2)
                    date_buttons.first.focus();page.keyboard.press('End')
                    self.assertEqual(date_buttons.last.get_attribute('aria-pressed'),'true')
                    page.evaluate("window.polish2.show('home-view');window.polish2.home.render()")
                    home=page.locator('#home-content')
                    self.assertIn('−13,000円',home.inner_text())
                    self.assertIn('実行済み',home.inner_text())
                    self.assertIn('楽天銀行 → みずほ銀行',home.inner_text())
                    self.assertEqual(home.locator('.home-debit').filter(has_text='テスト振替').count(),1)
                    self.assertEqual(home.locator('.home-debit').filter(has_text='テスト振替').locator('b').inner_text(),'2,500円')
                    self.assertEqual(home.locator('.home-metric > span').all_text_contents(),['収入','支出','収支'])
                    for label in ('収入','支出','収支'):
                        page.evaluate("polish2.summary.setPeriod('2025-01');polish2.show('home-view');polish2.home.render()")
                        home.locator('.home-metric').filter(has=page.get_by_text(label,exact=True)).click()
                        self.assertEqual(page.locator('#monthly-period').input_value(),page.evaluate('polish2.current'))
                    page.evaluate("polish2.show('home-view');polish2.home.render()")
                    self.assertIn('前月比：比較不可',home.locator('.home-metric').last.inner_text())
                    page.evaluate('''()=>{const {source,current,home}=window.polish2;const previous=new Date(Number(current.slice(0,4)),Number(current.slice(5))-2,1).toLocaleDateString('sv-SE').slice(0,7);source.assets.cardNoUseMonths=[previous];source.payroll.entries.push({...source.payroll.entries[0],id:'salary-prev',paidOn:previous+'-01',payPeriod:previous,netPay:25000});home.render()}''')
                    self.assertIn('前月比：+12,000円',home.locator('.home-metric').last.inner_text())
                    self.assertEqual(summary.locator('.monthly-metric-label').all_text_contents(),['収入','支出','収支'])
                    page.evaluate('''()=>{const {assets,day,home}=window.polish2;assets.oneTime.push(...Array.from({length:7},(_,i)=>({id:'other-'+i,name:'別振替'+i,kind:'transfer',amount:2500,date:day,fromAccountId:'rakuten-bank',toAccountId:'mizuho-bank',status:'planned',categoryId:null})));home.render()}''')
                    self.assertEqual(home.locator('.home-debit').count(),6)
                    home.get_by_role('button',name='すべて表示',exact=True).click()
                    self.assertEqual(home.locator('.home-debit').filter(has_text='別振替').count(),7)
                    home.get_by_role('button',name='折りたたむ',exact=True).click()
                    self.assertEqual(home.locator('.home-debit').count(),6)
                    page.evaluate("window.polish2.assets.oneTime=window.polish2.assets.oneTime.filter(x=>x.id==='transfer-a');window.polish2.home.render()")
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        self.assertTrue(home.locator('.home-account').first.is_visible())
                        self.assertEqual(home.locator('.home-account-forecast').count(),0)
                        self.assertTrue(home.locator('.home-account').evaluate_all('xs=>xs.every(e=>e.scrollWidth<=e.clientWidth+1)'))
                    page.evaluate("window.polish2.show('analysis-view');window.polish2.analysis.render()")
                    analysis=page.locator('#analysis-content')
                    income_values=lambda: [analysis.locator('.analysis-metric').first.locator('strong').text_content(),summary.locator('.monthly-metric-value').first.text_content()]
                    before_income=income_values()
                    page.evaluate('polish2.source.payroll.loading=true;polish2.analysis.render();polish2.summary.render()')
                    self.assertNotIn('給与を読み込み中…',analysis.inner_text())
                    self.assertNotIn('給与を読み込み中…',summary.text_content())
                    self.assertEqual(income_values(),before_income)
                    page.evaluate('polish2.source.payroll.ready=false;polish2.analysis.render();polish2.summary.render()')
                    self.assertEqual(analysis.inner_text().count('給与を読み込み中…'),1)
                    self.assertEqual(summary.text_content().count('給与を読み込み中…'),1)
                    page.evaluate('polish2.source.payroll.ready=true;delete polish2.source.payroll.loading;polish2.analysis.render();polish2.summary.render()')
                    self.assertEqual(income_values(),before_income)
                    self.assertNotIn('給与を読み込み中…',analysis.inner_text())
                    notice='給与：前回取得分を使用中'
                    page.evaluate('polish2.source.payroll.stale=true;polish2.home.render();polish2.analysis.render();polish2.summary.render()')
                    for content in (home,analysis,summary):
                        self.assertIn(notice,content.text_content())
                    analysis.get_by_role('button',name='カード利用先',exact=True).click()
                    self.assertIn('上位12件 / 全13件',analysis.inner_text())
                    self.assertTrue(analysis.locator('.points-benefits').evaluate('(n)=>n===n.parentElement.lastElementChild'))
                    page.evaluate("window.polish2.show('reports-view');window.polish2.reports.openPeriod(window.polish2.current);window.polish2.reports.render()")
                    reports=page.locator('#reports-content')
                    reports.get_by_text('未保存プレビュー').wait_for()
                    self.assertIn(notice,reports.inner_text())
                    self.assertTrue(reports.get_by_role('button',name='レポートを作成').is_enabled())
                    self.assertEqual(page.evaluate('window.polish2.writes()'),0)
                    self.assertTrue(reports.locator('.reports-metrics').first.evaluate("(n)=>!!(n.compareDocumentPosition(document.querySelector('#reports-memo'))&Node.DOCUMENT_POSITION_FOLLOWING)"))
                    reports.locator('#reports-memo').fill('テストメモ')
                    # A stale enabled button must not write a snapshot after Payroll starts.
                    page.evaluate('polish2.source.payroll.loading=true')
                    reports.get_by_role('button',name='レポートを作成').click()
                    self.assertEqual(page.evaluate('polish2.writes()'),0)
                    self.assertTrue(reports.get_by_role('button',name='レポートを作成').is_disabled())
                    self.assertEqual(reports.locator('#reports-memo').input_value(),'テストメモ')
                    page.evaluate('delete polish2.source.payroll.loading;polish2.reports.render()')
                    reports.get_by_role('button',name='レポートを作成').click()
                    reports.get_by_text('保存済み',exact=False).first.wait_for()
                    page.wait_for_function('window.polish2.writes()===1 && !!document.querySelector("#reports-memo")')
                    self.assertEqual(reports.locator('#reports-memo').input_value(),'テストメモ')
                    self.assertFalse(page.evaluate('window.polish2.reports.isDirty()'))
                    page.evaluate('delete polish2.source.payroll.stale;polish2.home.render();polish2.analysis.render();polish2.summary.render();polish2.reports.refreshSource()')
                    for content in (home,analysis,summary):
                        self.assertNotIn(notice,content.text_content())
                    self.assertIn('保存時：',reports.inner_text());self.assertIn(notice,reports.inner_text())
                    reports.locator('#reports-memo').fill('編集中')
                    self.assertTrue(page.evaluate('window.polish2.reports.isDirty()'))
                    reports.locator('#reports-memo').fill('テストメモ')
                    self.assertFalse(page.evaluate('window.polish2.reports.isDirty()'))
                    page.evaluate("window.polish2.reports.openPeriod('2025-01');window.polish2.reports.render()")
                    reports.locator('#reports-memo').wait_for()
                    self.assertFalse(page.evaluate('window.polish2.reports.isDirty()'))
                    page.evaluate('window.polish2.reports.openPeriod(window.polish2.current);window.polish2.reports.render()')
                    reports.locator('#reports-memo').wait_for()
                    self.assertFalse(page.evaluate('window.polish2.reports.isDirty()'))
                    reports.locator('#reports-memo').fill('保持する下書き')
                    page.evaluate("window.polish2.reports.openPeriod('2025-01');window.polish2.reports.render()")
                    reports.locator('#reports-memo').wait_for()
                    self.assertTrue(page.evaluate('window.polish2.reports.isDirty()'))
                    page.evaluate('window.polish2.reports.openPeriod(window.polish2.current);window.polish2.reports.render()')
                    reports.locator('#reports-memo').wait_for()
                    self.assertEqual(reports.locator('#reports-memo').input_value(),'保持する下書き')
                    reports.locator('#reports-memo').fill('テストメモ')
                    self.assertFalse(page.evaluate('window.polish2.reports.isDirty()'))
                    page.evaluate('window.polish2.historical()')
                    reports.locator('.reports-history summary').click();reports.locator('.reports-history-button').click()
                    self.assertEqual(reports.locator('#reports-memo').count(),0)
                    self.assertIn('旧版のメモ',reports.inner_text())
                    reports.get_by_role('button',name='最新版へ戻る').click()
                    self.assertEqual(reports.locator('#reports-memo').input_value(),'テストメモ')
                    self.assertEqual(page.evaluate('window.polish2.writes()'),1)
                    # Existing archive stays on screen while the note-only write is pending.
                    memo=reports.locator('#reports-memo');note=reports.get_by_role('button',name='メモのみ保存')
                    self.assertTrue(note.is_visible());self.assertTrue(note.is_disabled())
                    memo.fill('追記');self.assertTrue(note.is_enabled())
                    memo.focus();page.evaluate("window.archivedMemo=document.querySelector('#reports-memo');archivedMemo.setSelectionRange(1,2)")
                    # Existing income can still be ready while a new Payroll read is pending.
                    page.evaluate('polish2.source.payroll.loading=true;polish2.reports.refreshSource()')
                    self.assertTrue(page.evaluate("archivedMemo===document.querySelector('#reports-memo') && document.activeElement===archivedMemo && archivedMemo.selectionStart===1 && archivedMemo.selectionEnd===2"))
                    self.assertTrue(reports.get_by_role('button',name='レポートを更新').is_disabled())
                    self.assertTrue(note.is_enabled());self.assertTrue(memo.is_enabled())
                    original=reports.locator('.reports-metrics').inner_text()
                    page.evaluate('polish2.holdNote()');note.click()
                    self.assertTrue(note.is_disabled());self.assertEqual(reports.locator('.reports-metrics').inner_text(),original)
                    self.assertEqual(memo.input_value(),'追記');self.assertTrue(memo.is_disabled())
                    self.assertTrue(reports.get_by_role('button',name='前月').is_disabled())
                    page.evaluate('polish2.finishNote()');expect(memo).to_be_enabled();self.assertEqual(page.evaluate('polish2.noteWrites()'),1)
                    self.assertEqual(page.evaluate('polish2.writes()'),1);self.assertEqual(reports.locator('.reports-metrics').inner_text(),original)
                    self.assertTrue(reports.get_by_role('button',name='レポートを更新').is_disabled())
                    page.evaluate('delete polish2.source.payroll.loading;polish2.reports.render()')
                    self.assertTrue(reports.get_by_role('button',name='レポートを更新').is_enabled())
                    page.evaluate('polish2.source.fixtureUnavailable=true;polish2.reports.refreshSource()')
                    self.assertTrue(reports.get_by_role('button',name='レポートを更新').is_disabled())
                    self.assertIn('集計データを取得できません',reports.inner_text())
                    memo.fill('未保存の追記');self.assertTrue(note.is_enabled())
                    page.evaluate('delete polish2.source.fixtureUnavailable;polish2.source.fixtureYearError=true;polish2.reports.refreshSource()')
                    expect(reports.get_by_text('年度明細の取得に失敗しました。',exact=True)).to_be_visible()
                    self.assertTrue(reports.get_by_role('button',name='レポートを更新').is_disabled())
                    reports.get_by_role('button',name='最新を取得').click()
                    expect(reports.get_by_text('年度明細を取得中…',exact=True)).to_be_visible()
                    self.assertEqual(memo.input_value(),'未保存の追記')
                    self.assertTrue(reports.get_by_role('button',name='レポートを更新').is_disabled())
                    page.evaluate('finishYearRead()')
                    expect(reports.get_by_role('button',name='レポートを更新')).to_be_enabled()
                    self.assertEqual(memo.input_value(),'未保存の追記')
                    page.evaluate('polish2.source.settingsUnconfirmed=true;polish2.reports.refreshSource()')
                    self.assertTrue(reports.get_by_role('button',name='レポートを更新').is_disabled())
                    self.assertIn('設定の保存結果未確認',reports.inner_text())
                    page.evaluate('delete polish2.source.settingsUnconfirmed;polish2.reports.refreshSource()')
                    self.assertTrue(reports.get_by_role('button',name='レポートを更新').is_enabled())
                    # Same-month failure retains the old display and the draft; retry remains available.
                    memo.fill('未保存の追記');page.evaluate('polish2.holdRead()');reports.get_by_role('button',name='最新を取得').click()
                    self.assertEqual(reports.locator('.reports-metrics').inner_text(),original);self.assertEqual(memo.input_value(),'未保存の追記')
                    page.evaluate('polish2.failRead()');expect(reports.locator('.reports-feedback-error')).to_be_visible()
                    self.assertEqual(memo.input_value(),'未保存の追記');self.assertTrue(note.is_disabled())
                    reports.get_by_role('button',name='最新を取得').click();expect(note).to_be_enabled()
                    # A report-only revision does not invalidate a memo draft.
                    page.evaluate("polish2.remoteRevision('report-only',null)")
                    reports.get_by_role('button',name='最新を取得').click();expect(note).to_be_enabled()
                    self.assertEqual(memo.input_value(),'未保存の追記')
                    # A genuine remote note conflict preserves both texts and requires a choice.
                    page.evaluate("polish2.remoteRevision('remote-note','別端末のメモ')")
                    reports.get_by_role('button',name='最新を取得').click()
                    expect(reports.get_by_role('button',name='編集中のメモを採用')).to_be_visible()
                    self.assertIn('別端末のメモ',reports.inner_text());self.assertEqual(memo.input_value(),'未保存の追記')
                    self.assertTrue(note.is_disabled())
                    reports.get_by_role('button',name='編集中のメモを採用').click();expect(note).to_be_enabled()
                    note.click();expect(memo).to_be_enabled();self.assertEqual(page.evaluate('polish2.noteWrites()'),2)
                    self.assertFalse(page.evaluate('polish2.reports.isDirty()'))
                    page.evaluate('polish2.holdRead()');reports.get_by_role('button',name='前月').click()
                    self.assertEqual(reports.locator('.reports-metrics').count(),0);self.assertTrue(reports.get_by_role('button',name='翌月').is_enabled())
                    self.assertNotIn('読み込み中…',reports.inner_text())
                    page.evaluate('polish2.finishRead()');expect(memo).to_be_visible()
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_polish_management_disclosures_and_current_values(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':760},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[];page.set_default_timeout(6000)
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets,cardRecurringKey}=await import('finance-fixture/cloud/assets.js');
                      if(!crypto.randomUUID)Object.defineProperty(crypto,'randomUUID',{value:()=> 'synthetic-candidate-contract-id'});
                      const {initSubscriptions}=await import('finance-fixture/ui/subscriptions.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const {initFutureProjection}=await import('finance-fixture/ui/future-projection.js');
                      const {initCardSettings}=await import('finance-fixture/ui/card-settings.js');
                      const d=new Date(),month=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`,today=`${month}-${String(d.getDate()).padStart(2,'0')}`;
                      const past=`${d.getFullYear()-1}-01-01`,next=`${d.getFullYear()+1}-01-01`;
                      const yesterday=new Date(d.getFullYear(),d.getMonth(),d.getDate()-1),tomorrow=new Date(d.getFullYear(),d.getMonth(),d.getDate()+1).toLocaleDateString('sv-SE');
                      const data=emptyAssets();data.birthMonth=`${d.getFullYear()-25}-01`;
                      data.snapshots=[{id:'cash-test',accountId:'cash-savings',balance:100000,observedAt:`${today}T00:00:00Z`},{id:'nisa-test',accountId:'nisa',balance:200000,observedAt:`${today}T00:00:00Z`}];
                      data.recurring=[{id:'income-test',name:'定期入金テスト',kind:'income',amount:10000,fromAccountId:null,toAccountId:'cash-savings',frequency:'monthly',dayOfMonth:25,monthOfYear:null,weekday:null,startOn:past,endOn:null,enabled:true,categoryId:null}];
                      data.fixedCosts=[{id:'normal-cost',name:'通常契約',payment:'card',cardId:'rakuten-mizuho',merchantKey:null,categoryId:null,frequency:'monthly',dayOfMonth:25,monthOfYear:null,weekday:null,startOn:past,endOn:null,amount:1500,priceKind:'fixed',pricing:[{effectiveOn:past,amount:1500}],pauses:[],note:'',updatedAt:new Date().toISOString()},
                      {id:'future-cost',name:'将来契約',payment:'cash',cardId:null,merchantKey:null,categoryId:null,frequency:'yearly',dayOfMonth:yesterday.getDate(),monthOfYear:yesterday.getMonth()+1,weekday:null,startOn:past,endOn:null,amount:3000,priceKind:'fixed',pricing:[{effectiveOn:past,amount:2000},{effectiveOn:tomorrow,amount:3000}],pauses:[],note:'',updatedAt:new Date().toISOString()}];
                      data.cardPreferences={'rakuten-mizuho':{name:'テストカード',pointRatePercent:1,pointRateHistory:[{effectiveOn:'1900-01-01',ratePercent:2},{effectiveOn:next,ratePercent:1}]}};
                      data.cardRecurringDecisions={'rakuten-mizuho|test-merchant':{cardId:'rakuten-mizuho',merchant:'test-merchant',label:'対象外テスト',amount:1000,frequency:'monthly',state:'ignored',updatedAt:new Date().toISOString()}};
                      const records=[];const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>structuredClone(records),
                        async upsertFixedCost(entry,decision){data.fixedCosts.push(structuredClone(entry));if(decision)data.cardRecurringDecisions[cardRecurringKey(decision.cardId,decision.merchant)]=structuredClone(decision);}};
                      const source=()=>vault.unlocked?{assets:vault.assetSettings(),records:vault.readonlyRecords(),rules:[],categories:[],payroll:{ready:false,entries:[],syncedAt:null}}:null;
                      const show=id=>{for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"],#assets-page'))node.classList.toggle('hidden',node.id!==id);document.getElementById(id).classList.remove('hidden');};
                      const subs=initSubscriptions({source,vault:()=>vault,onSaved:()=>{},openAccountSettings:()=>{}});
                      const accounts=initAssetsSettings(()=>vault,()=>[],()=>{},()=>{});
                      const forecast=initFutureProjection(source);const cards=initCardSettings(()=>vault,()=>{});
                      const home=initHome({source});
                      window.polish3={show,subs,accounts,forecast,cards,
                        candidateNotice(){for(let i=4;i>=1;i--){const p=new Date(d.getFullYear(),d.getMonth()-i,1).toLocaleDateString('sv-SE').slice(0,7);records.push({id:'candidate-'+i,statement:{provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'synthetic',billingMonth:p,paymentDate:p+'-27',statedTotal:1200,confirmation:'confirmed',warnings:[],rows:[{id:'candidate-row-'+i,usedOn:p+'-02',merchant:'CANDIDATE SERVICE',amount:1200}]}});}show('home-view');home.render();},
                        historicalCharge(){const prior=new Date(d.getFullYear(),d.getMonth()-1,1).toLocaleDateString('sv-SE').slice(0,7);
                          data.fixedCosts.push({...data.fixedCosts[0],id:'historical-charge',name:'料金改定テスト',merchantKey:cardRecurringKey('rakuten-mizuho','HISTORIC SERVICE'),amount:2000,pricing:[{effectiveOn:past,amount:1500},{effectiveOn:month+'-01',amount:2000}]});
                          records.push({id:'historical-bill',statement:{provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'synthetic',billingMonth:prior,paymentDate:prior+'-27',statedTotal:1500,confirmation:'confirmed',warnings:[],rows:[{id:'historical-row',usedOn:prior+'-02',merchant:'HISTORIC SERVICE',amount:1500}]}});subs.render();},
                        alterCharge(){records[0].statement.statedTotal=1700;records[0].statement.rows[0].amount=1700;subs.render();},
                        clearCharge(){data.fixedCosts.pop();records.length=0;subs.render();},lock(){vault.unlocked=false;accounts.reset();forecast.reset();cards.reset();subs.reset();}};
                      show('subscriptions-view');subs.render();
                    }''')
                    normal=page.locator('.fixed-cost-item').filter(has_text='通常契約')
                    self.assertNotIn('変更予定：',normal.inner_text())
                    self.assertNotIn('月額換算',normal.inner_text())
                    self.assertNotIn('利用中',normal.inner_text())
                    self.assertIn('毎月25日',normal.inner_text())
                    self.assertEqual(page.locator('.fixed-cost-conversion tbody tr').count(),3)
                    self.assertLessEqual(page.locator('.fixed-cost-total th').evaluate('e=>parseFloat(getComputedStyle(e).fontSize)'),14)
                    self.assertNotIn('換算額と残高予測に含まれません',page.locator('#subscriptions-view').inner_text())
                    geometry=normal.evaluate('e=>{const a=e.querySelector(".fixed-cost-item-actions").getBoundingClientRect(),p=e.querySelector(".fixed-cost-item-price").getBoundingClientRect();return {align:Math.abs(a.right-p.right),above:a.top<p.top}}')
                    self.assertLessEqual(geometry['align'],2);self.assertTrue(geometry['above'])
                    self.assertTrue(page.locator('.fixed-cost-registered-item').evaluate_all("rows=>rows.every(r=>Math.abs(r.querySelector('.fixed-cost-item-info').getBoundingClientRect().top-r.querySelector('.fixed-cost-item-actions').getBoundingClientRect().top)<2)"))
                    normal.get_by_role('button',name='詳細・編集').click()
                    detail=page.locator('.fixed-cost-dialog[open]');self.assertNotIn('支払条件の変更履歴',detail.inner_text());self.assertNotIn('料金変更履歴',detail.inner_text())
                    detail.get_by_role('button',name='閉じる').click()
                    page.evaluate('polish3.historicalCharge()')
                    historic=page.locator('.fixed-cost-item').filter(has_text='料金改定テスト')
                    self.assertIn('2,000円',historic.inner_text())
                    self.assertNotIn('差額',historic.inner_text())
                    self.assertNotIn('最新の請求実績',historic.inner_text())
                    historic.get_by_role('button',name='詳細・編集').click()
                    self.assertIn('最新の請求実績',detail.inner_text());self.assertIn('1,500円',detail.inner_text());self.assertNotIn('確認済み明細の請求履歴',detail.inner_text())
                    detail.get_by_role('button',name='閉じる').click()
                    page.evaluate('polish3.alterCharge()')
                    self.assertIn('差額 +200円',historic.inner_text())
                    page.evaluate('polish3.clearCharge()')
                    future=page.locator('.fixed-cost-item').filter(has_text='将来契約')
                    self.assertIn('変更予定：3,000円',future.inner_text())
                    page.evaluate('window.polish3.candidateNotice()')
                    self.assertEqual(page.locator('#home-content').get_by_text('定期支出の候補が1件あります').count(),0)
                    page.evaluate("polish3.show('subscriptions-view');polish3.subs.selectCandidates();polish3.subs.render()")
                    self.assertEqual(page.get_by_role('button',name='検出候補 1').get_attribute('aria-pressed'),'true')
                    self.assertTrue(page.locator('.fixed-cost-item').filter(has_text='CANDIDATE SERVICE').is_visible())
                    page.get_by_role('button',name='対象外 1').click();ignored=page.locator('.fixed-cost-item').filter(has_text='対象外テスト');self.assertIn('テストカード',ignored.inner_text());self.assertNotIn('rakuten-mizuho',ignored.inner_text())
                    page.get_by_role('button',name='検出候補 1').click()
                    page.locator('.fixed-cost-item').filter(has_text='CANDIDATE SERVICE').get_by_role('button',name='登録',exact=True).click()
                    method=detail.locator('[name=method]');card=detail.locator('[name=cardId]');merchant=detail.locator('[name=merchant]')
                    self.assertTrue(method.is_disabled());self.assertTrue(card.is_enabled());self.assertEqual(card.input_value(),'rakuten-mizuho')
                    self.assertTrue(merchant.evaluate('e=>e.readOnly'));self.assertNotIn('確認済み明細の請求履歴',detail.inner_text())
                    for theme in ('light','dark'):
                        page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                        styles=detail.evaluate("e=>['method','cardId','merchant'].map(n=>{const s=getComputedStyle(e.querySelector('[name='+n+']'));return [s.backgroundColor,s.color,s.backgroundImage,s.opacity]})")
                        self.assertNotEqual(styles[0][0],styles[1][0]);self.assertNotEqual(styles[0][1],styles[1][1]);self.assertEqual(styles[0][2],'none');self.assertNotEqual(styles[1][2],'none');self.assertEqual(styles[0][3],'1');self.assertEqual(styles[0][0],styles[2][0])
                    page.evaluate("document.documentElement.dataset.theme='light'")
                    card.select_option('amazon');self.assertIn('検出元のカードの候補は対象外',detail.inner_text())
                    card.select_option('rakuten-mizuho');self.assertNotIn('検出元のカードの候補は対象外',detail.inner_text())
                    card.select_option('amazon');detail.get_by_role('button',name='保存',exact=True).click();detail.wait_for(state='hidden')
                    self.assertEqual(page.get_by_role('button',name='検出候補 0').get_attribute('aria-pressed'),'true')
                    page.get_by_role('button',name='登録済み 3').click();self.assertTrue(page.locator('.fixed-cost-item').filter(has_text='CANDIDATE SERVICE').is_visible())
                    page.evaluate("polish3.show('assets-page');polish3.accounts.render()")
                    self.assertEqual(page.locator('.assets-balance-future').count(),0)
                    self.assertNotIn('来月末',page.locator('#assets-page').inner_text())
                    self.assertIn('毎月25日',page.locator('#assets-recurring-list').inner_text())
                    self.assertEqual(page.locator('#assets-recurring-list .assets-recurring-dates').count(),0)
                    page.evaluate("polish3.show('future-view');polish3.forecast.render()")
                    self.assertTrue(page.locator('#future-scenario-hint').is_visible());self.assertIn('10,000円',page.locator('#future-scenario-hint').inner_text())
                    scenario=page.locator('#future-scenario-accordion');scenario.locator('summary').click()
                    self.assertTrue(scenario.evaluate('e=>Math.abs(e.getBoundingClientRect().width-e.parentElement.clientWidth)<=3&&e.scrollWidth<=e.clientWidth+2'))
                    if width==1100:
                        self.assertTrue(page.locator('.future-planner').evaluate('e=>Math.abs(e.children[0].getBoundingClientRect().height-e.children[1].getBoundingClientRect().height)<3'))
                        self.assertTrue(page.locator('.future-planner').evaluate('e=>getComputedStyle(e.children[0]).justifyContent==="flex-start"&&Math.abs(e.children[0].firstElementChild.getBoundingClientRect().top-e.children[1].firstElementChild.getBoundingClientRect().top)<2'))
                    scenario.locator('summary').click()
                    annual=page.locator('.future-annual-list');self.assertFalse(annual.locator('table').is_visible());annual.locator('summary').click();self.assertTrue(annual.locator('table').is_visible())
                    page.wait_for_function("document.querySelector('.future-annual-list').open")
                    page.evaluate('polish3.forecast.render()');self.assertTrue(annual.locator('table').is_visible())
                    page.evaluate("polish3.show('settings-view');document.querySelector('.settings-card-disclosure').open=true")
                    page.locator('#settings-nisa-panel summary').click()
                    self.assertTrue(page.locator('#assets-nisa-link-form').evaluate('e=>e.scrollWidth<=e.clientWidth+2'))
                    page.evaluate('polish3.accounts.render()')
                    self.assertEqual(page.locator('#assets-nisa-card option[value="rakuten-mizuho"]').text_content(),'テストカード')
                    nisa=page.locator('.assets-nisa-fields').evaluate("""e=>{const r=id=>{const t=document.getElementById(id).getBoundingClientRect();return {top:t.top,bottom:t.bottom,right:t.right,height:t.height}};return {card:r('assets-nisa-card'),merchant:r('assets-nisa-merchant'),save:r('assets-nisa-save'),funding:r('assets-nisa-funding'),disable:r('assets-nisa-disable'),width:e.clientWidth,scroll:e.scrollWidth}}""")
                    self.assertLessEqual(nisa['scroll'],nisa['width']+2)
                    self.assertGreaterEqual(page.locator('#assets-nisa-link-form').evaluate("e=>e.querySelector('label[for=assets-nisa-funding]').getBoundingClientRect().top-e.querySelector('.assets-nisa-fields').getBoundingClientRect().bottom"),8)
                    self.assertAlmostEqual(nisa['save']['height'],nisa['merchant']['height'],delta=2)
                    self.assertGreaterEqual(nisa['save']['top'],nisa['funding']['bottom'])
                    self.assertGreater(nisa['save']['right'],nisa['disable']['right'])
                    if width==1100:
                        self.assertAlmostEqual(nisa['card']['bottom'],nisa['merchant']['bottom'],delta=2)
                    page.locator('#settings-payroll-disclosure summary').click()
                    for theme in ['light','dark']:
                        page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                        self.assertTrue(page.locator('.settings-payroll-content').evaluate("""e=>[...e.children,...e.querySelectorAll('.settings-payroll-metrics>div')].every(x=>getComputedStyle(x).backgroundColor==='rgba(0, 0, 0, 0)'&&x.scrollWidth<=x.clientWidth+2)"""))
                        self.assertTrue(page.locator('.settings-payroll-content').evaluate("""e=>{const forms=[...e.querySelectorAll('form')];return forms.length===2&&forms.every(f=>{const field=f.querySelector('input,select').getBoundingClientRect(),button=f.querySelector('[type=submit]').getBoundingClientRect();return Math.abs(field.height-button.height)<2&&(button.top>=field.bottom-2||Math.abs(field.bottom-button.bottom)<2)})}"""))
                        self.assertTrue(page.locator('#settings-card-save').evaluate("e=>getComputedStyle(e).backgroundColor===getComputedStyle(document.querySelector('#assets-birth-save')).backgroundColor"))
                        self.assertTrue(page.locator('#assets-birth-save').evaluate("e=>e.classList.contains('save-action')&&document.querySelector('#settings-card-save').classList.contains('save-action')"))
                    page.evaluate("document.documentElement.dataset.theme='light'")

                    self.assertTrue(page.locator('#assets-nisa-save').evaluate('e=>Math.abs(e.getBoundingClientRect().right-e.parentElement.getBoundingClientRect().right)<3'))
                    management=page.locator('#cloud-advanced');self.assertTrue(page.locator('#cloud-rotate-form').is_visible());self.assertFalse(management.locator('#cloud-cleanup-scan').is_visible());management.locator('summary').first.click();self.assertTrue(management.locator('#cloud-cleanup-scan').is_visible())
                    self.assertIn('未使用の暗号化データを確認・整理します。',management.inner_text())
                    self.assertNotIn('旧版のタブを閉じてください',management.inner_text())
                    options=management.locator('#cloud-cleanup-options');self.assertFalse(options.is_visible())
                    self.assertIn('旧版のタブを閉じてください',options.text_content())
                    page.locator('input[name="card-setting-selected"][value="rakuten-mizuho"]').check()
                    self.assertEqual(page.locator('.card-setting-rate-history').count(),0)
                    self.assertEqual(page.locator('.card-setting-rate-edit:visible input[type=number]').input_value(),'1')
                    self.assertIn('変更予定の還元率',page.locator('.card-setting-rate-edit:visible').inner_text())
                    if width==1100:
                        self.assertTrue(page.locator('.card-setting-secondary-fields:visible').evaluate('e=>Math.abs(e.querySelector(".card-setting-rate-edit input").getBoundingClientRect().top-e.querySelector(".card-setting-reminder select").getBoundingClientRect().top)<2'))
                    history=page.locator('.card-setting-rate-history-list:visible');history.locator('summary').click();self.assertIn('2.0%',history.inner_text());self.assertIn('1.0%',history.inner_text());history.locator('summary').click()
                    self.assertFalse(page.locator('.card-setting-rate-history-list:visible .card-setting-rate-history-line').first.is_visible())
                    page.evaluate('polish3.lock()');self.assertEqual(page.locator('#future-scenario-hint').text_content(),'');self.assertEqual(page.locator('#assets-recurring-list').text_content(),'');self.assertEqual(page.locator('.card-setting-rate-history').count(),0)
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_recent_merchant_picker_grouping_and_amount(self):
        html=self.offline_document(import_workspace=True)
        for width,theme in ((1100,'light'),(390,'dark'),(320,'light')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':850},color_scheme=theme)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      await import('finance-fixture/main.js');
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {listCategories}=await import('finance-fixture/cloud/merchant-rules.js');
                      const now=new Date(),period=new Date(now.getFullYear(),now.getMonth()-1,1).toLocaleDateString('sv-SE').slice(0,7);
                      let rowId=0;
                      const record=(id,cardId,rows)=>({id,statement:{cardId,provider:cardId==='recruit-jcb'?'jcb':'smbc',sourceKind:'paste',sourceName:'synthetic',billingMonth:period,paymentDate:period+'-27',confirmation:'confirmed',warnings:[],statedTotal:rows.reduce((sum,r)=>sum+r.amount,0),rows}});
                      const row=(merchant,usedOn,amount)=>({id:'fixture-row-'+(++rowId),merchant,usedOn:period+usedOn.slice(-3),amount});
                      const records=[record('a','smbc-nl',[row('DEMO SHOP','2026-11-20',1200),row('DEMO SHOP','2026-11-10',1100),row('REGISTERED SHOP','2026-11-20',300),row('PARTIAL SHOP','2026-11-20',900)]),record('b','recruit-jcb',[row('ＤＥＭＯ ＳＨＯＰ','2026-11-15',800),row('PARTIAL SHOP','2026-11-18',650)])];
                      const rule=(id,pattern,cardId)=>({id,pattern,cardId,mode:'exact',displayName:pattern,priority:100,enabled:true,categoryId:null});
                      const rules=[rule('registered-rule','REGISTERED SHOP',null),rule('partial-rule','PARTIAL SHOP','smbc-nl')];
                      // Fixed-cost evidence requires valid confirmed records, not just history rows.
                      financeImportTest.rulesPicker(records,rules,{assets:emptyAssets(),rules,records,categories:listCategories({}),payroll:{ready:false,syncedAt:null,entries:[]}});
                      window.ruleEvidencePeriod=period;
                    }''')
                    page.evaluate('ruleFixture.beginHistoryCache()')
                    page.locator('#rules-pick-merchant').click();picker=page.locator('#recent-merchants-dialog')
                    picker.locator('input[type=month]').fill(page.evaluate('ruleEvidencePeriod'))
                    items=picker.locator('.recent-merchant-item');self.assertEqual(items.count(),4)
                    self.assertEqual(items.filter(has_text='DEMO SHOP').inner_text(),'DEMO SHOP\n未登録 · '+picker.locator('#recent-merchants-card option[value="smbc-nl"]').inner_text()+' · '+page.evaluate('ruleEvidencePeriod').replace('-','/')+'/20 · 1,200円 他2件')
                    self.assertIn('登録済み',items.filter(has_text='REGISTERED SHOP').inner_text())
                    items.filter(has_text='DEMO SHOP').click();evidence=page.locator('#rule-history-evidence')
                    self.assertEqual(page.locator('#rule-pattern').input_value(),'DEMO SHOP');self.assertTrue(page.locator('#rule-save').is_disabled())
                    page.evaluate('ruleFixture.finishCache()');self.assertEqual(page.locator('#rule-pattern').input_value(),'DEMO SHOP')
                    self.assertTrue(evidence.is_visible());self.assertIn('1,200円',evidence.inner_text());self.assertFalse(page.locator('#rule-fixed-cost').is_checked())
                    page.locator('#rule-card').select_option('recruit-jcb');self.assertIn('800円',evidence.inner_text())
                    page.locator('#rule-fixed-cost').check();self.assertTrue(evidence.is_visible());self.assertIn('800円',evidence.inner_text())
                    self.assertIn('直近の利用実績',evidence.inner_text());self.assertEqual(page.locator('#rules-form .rule-fixed-evidence').count(),1)
                    # Two charges in one month are not a unique fixed-cost price.
                    page.locator('#rule-card').select_option('smbc-nl');self.assertIn('照合不可',evidence.inner_text());self.assertNotIn('1,200円',evidence.inner_text())
                    page.locator('#rule-fixed-cost').uncheck();self.assertIn('1,200円',evidence.inner_text())
                    page.locator('#rule-card').select_option('recruit-jcb');page.locator('#rule-fixed-cost').check();self.assertIn('800円',evidence.inner_text())
                    page.locator('#rule-reset').click();self.assertEqual(page.locator('.finance-confirm-dialog').count(),0);self.assertFalse(evidence.is_visible())
                    page.locator('#rules-pick-merchant').click();picker.locator('input[type=month]').fill(page.evaluate('ruleEvidencePeriod'));items.filter(has_text='PARTIAL SHOP').filter(has_text='未登録').click();self.assertEqual(page.locator('#rule-card').input_value(),'recruit-jcb');self.assertIn('650円',evidence.inner_text())
                    page.locator('#rule-pattern').fill('OTHER');self.assertFalse(evidence.is_visible())
                    self.assertEqual(page.locator('#rules-reload').count(),0)
                    self.assertTrue(page.locator('#rules-search').evaluate('e=>{const a=e.getBoundingClientRect(),b=e.closest(".panel").getBoundingClientRect();return a.width>0&&a.left>=b.left&&a.right<=b.right+1}'))
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_recent_merchant_picker_registered_scope_filter(self):
        html=self.offline_document(import_workspace=True)
        for width,theme in ((1100,'light'),(390,'dark'),(320,'light')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':850},color_scheme=theme,has_touch=width<600)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const record=(id,cardId,names)=>({id,statement:{cardId,billingMonth:'2026-11',rows:names.map(merchant=>({merchant,usedOn:'2026-11-20',amount:100}))}});
                      const records=[record('a','smbc-nl',['NEW SHOP','NAME ONLY','CLASSIFIED','MIXED SHOP','DISABLED SHOP']),record('b','recruit-jcb',['MIXED SHOP'])];
                      const rule=(id,pattern,categoryId,cardId=null)=>({id,pattern,cardId,mode:'exact',displayName:pattern,priority:100,enabled:true,categoryId});
                      financeImportTest.rulesPicker(records,[rule('name-only','NAME ONLY',null),rule('classified','CLASSIFIED','food'),rule('mixed-rule','MIXED SHOP','food','smbc-nl'),{...rule('disabled','DISABLED SHOP',null),enabled:false}]);
                    }""")
                    page.locator('#rules-pick-merchant').click();picker=page.locator('#recent-merchants-dialog')
                    picker.locator('input[type=month]').fill('2026-11')
                    items=picker.locator('.recent-merchant-item')
                    self.assertEqual(picker.locator('input[type=checkbox]').count(),0)
                    self.assertEqual(items.count(),6)
                    for name in ('CLASSIFIED','NAME ONLY','DISABLED SHOP'):
                        self.assertIn('登録済み',items.filter(has_text=name).inner_text())
                    picker.locator('#recent-merchants-card').select_option('smbc-nl')
                    self.assertEqual(items.count(),5)
                    picker.locator('#recent-merchants-search').fill('NAME')
                    self.assertTrue(items.get_by_text('NAME ONLY',exact=True).is_visible())
                    picker.locator('#recent-merchants-search').fill('NEW');self.assertEqual(items.count(),1)
                    self.assertTrue(picker.evaluate('e=>e.scrollWidth<=e.clientWidth+2'))
                    items.filter(has_text='NEW SHOP').click()
                    self.assertEqual(page.locator('#rules-editor-title').inner_text(),'新しいルール')
                    self.assertEqual(page.locator('#rule-pattern').input_value(),'NEW SHOP')
                    self.assertEqual(page.locator('#rule-card').input_value(),'smbc-nl')
                    self.assertEqual(page.evaluate('ruleFixture.state().ruleWrites'),0)
                    page.locator('#rule-reset').click();self.assertEqual(page.locator('.finance-confirm-dialog').count(),0)
                    # Existing category-less rules are edited from their registered row.
                    page.locator('.rules-item').filter(has_text='NAME ONLY').get_by_role('button',name='編集').click()
                    self.assertEqual(page.locator('#rules-editor-title').inner_text(),'ルールの編集')
                    self.assertEqual(page.locator('#rule-pattern').input_value(),'NAME ONLY')
                    self.assertFalse(page.evaluate('ruleFixture.dirty()'))
                    self.assertEqual(page.evaluate("ruleFixture.state().editBase.rules.find(r=>r.id==='name-only').priority"),100)
                    # Simulate a refresh arriving before the first keystroke.
                    page.evaluate("ruleFixture.refreshRule('name-only',{priority:250})")
                    self.assertEqual(page.locator('#rule-priority').input_value(),'100')
                    page.locator('#rule-category').select_option('food');page.locator('#rule-save').click()
                    page.wait_for_function('ruleFixture.state().ruleWrites===1')
                    state=page.evaluate('ruleFixture.state()');saved=state['registered']
                    self.assertEqual(len(saved),4);edited=next(r for r in saved if r['id']=='name-only')
                    self.assertEqual(edited['categoryId'],'food');self.assertEqual(edited['priority'],250)
                    self.assertEqual(next(r for r in state['lastEditBase']['rules'] if r['id']=='name-only')['priority'],100)
                    self.assertIsNone(state['editBase'])
                    page.locator('#rules-pick-merchant').click();picker.locator('input[type=month]').fill('2026-11');self.assertEqual(items.count(),6)
                    self.assertIn('登録済み',items.filter(has_text='NAME ONLY').inner_text())
                    picker.locator('#recent-merchants-search').fill('does not exist');self.assertEqual(items.count(),0)
                    self.assertIn('該当する利用先がありません',picker.inner_text())
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_recent_merchant_history_periods_and_pagination(self):
        html=self.offline_document(import_workspace=True)
        for width,theme in ((1100,'light'),(320,'dark')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':480 if width==320 else 650},color_scheme=theme)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const row=(merchant,usedOn,amount)=>({merchant,usedOn,amount});
                      const record=(id,cardId,rows)=>({id,statement:{cardId,billingMonth:'2026-12',rows}});
                      const bulk=Array.from({length:121},(_,i)=>row('HISTORY '+String(i).padStart(3,'0'),'2026-11-20',i+1));
                      financeImportTest.rulesPicker([record('a','smbc-nl',[...bulk,row('REPEAT SHOP','2026-11-25',800),row('REPEAT SHOP','2024-10-02',500),row('REGISTERED SHOP','2024-10-05',700)]),record('b','recruit-jcb',[row('OTHER CARD','2024-11-08',900)])],[{id:'registered',pattern:'REGISTERED SHOP',mode:'exact',cardId:null,displayName:'',categoryId:null,enabled:false,priority:100}]);
                    }""")
                    page.locator('#rules-pick-merchant').click();picker=page.locator('#recent-merchants-dialog');items=picker.locator('.recent-merchant-item')
                    period=picker.locator('input[type=month]');all_periods=picker.get_by_role('button',name='全期間を表示')
                    self.assertEqual(picker.locator('h2').inner_text(),'利用履歴から選択')
                    self.assertEqual(period.count(),1);self.assertEqual(period.get_attribute('aria-label'),'利用年月')
                    self.assertEqual(period.input_value(),'')
                    self.assertEqual(all_periods.get_attribute('aria-pressed'),'true')
                    all_periods.click();self.assertEqual(period.input_value(),'');self.assertEqual(all_periods.get_attribute('aria-pressed'),'true')
                    self.assertEqual(items.count(),60);self.assertIn('REPEAT SHOP',items.first.inner_text())
                    self.assertIn('800円',items.first.inner_text());self.assertEqual(picker.get_by_role('button',name='さらに表示').count(),0)
                    listing=picker.locator('#recent-merchants-list')
                    full_rect=picker.bounding_box();self.assertAlmostEqual(full_rect['height'],page.viewport_size['height']-28,delta=2)
                    filters_rect=picker.locator('.recent-merchants-tools').bounding_box()
                    self.assertTrue(listing.evaluate('e=>e.scrollHeight>e.clientHeight&&e.scrollTop===0'))
                    def load_more(expected):
                        old_height=listing.evaluate('e=>e.scrollHeight-e.clientHeight')
                        listing.evaluate('e=>e.scrollTop=e.scrollHeight')
                        from playwright.sync_api import expect
                        expect(items).to_have_count(expected)
                        self.assertAlmostEqual(listing.evaluate('e=>e.scrollTop'),old_height,delta=2)
                    load_more(120)
                    load_more(124)
                    listing.evaluate('e=>e.scrollTop=e.scrollHeight');self.assertEqual(items.count(),124)
                    period.fill('2026-11');self.assertEqual(items.count(),60);self.assertEqual(all_periods.get_attribute('aria-pressed'),'false')
                    load_more(120)
                    period.fill('2024-12');picker.get_by_role('button',name='前月').click();self.assertEqual(period.input_value(),'2024-11');self.assertEqual(items.count(),1);self.assertIn('OTHER CARD',items.first.inner_text())
                    picker.get_by_role('button',name='前月').click();self.assertEqual(period.input_value(),'2024-10');self.assertEqual(items.count(),2)
                    repeat=items.filter(has_text='REPEAT SHOP')
                    self.assertTrue(repeat.is_visible())
                    self.assertIn('登録済み',items.filter(has_text='REGISTERED SHOP').inner_text())
                    self.assertIn('500円',repeat.inner_text());self.assertIn('2024/10/02',repeat.inner_text())
                    period.fill('2025-01');picker.get_by_role('button',name='前月').click();self.assertEqual(period.input_value(),'2024-12');self.assertEqual(items.count(),0)
                    picker.get_by_role('button',name='翌月').click();self.assertEqual(period.input_value(),'2025-01');self.assertEqual(items.count(),0)
                    self.assertAlmostEqual(picker.bounding_box()['height'],full_rect['height'],delta=1)
                    picker.locator('#recent-merchants-search').fill('NO MATCH HERE');self.assertEqual(items.count(),0)
                    self.assertIn('該当する利用先がありません',picker.inner_text())
                    self.assertAlmostEqual(picker.bounding_box()['height'],full_rect['height'],delta=1)
                    self.assertAlmostEqual(picker.bounding_box()['y'],full_rect['y'],delta=1)
                    self.assertAlmostEqual(picker.locator('.recent-merchants-tools').bounding_box()['y'],filters_rect['y'],delta=1)
                    picker.locator('#recent-merchants-search').fill('')
                    picker.get_by_role('button',name='今月に戻る').click();self.assertEqual(period.input_value(),page.evaluate('()=>{const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`}'))
                    all_periods.click();self.assertEqual(period.input_value(),'');self.assertEqual(items.count(),60);load_more(120)
                    picker.locator('#recent-merchants-search').fill('HISTORY');self.assertEqual(items.count(),60);load_more(120)
                    picker.locator('#recent-merchants-card').select_option('smbc-nl');self.assertEqual(items.count(),60)
                    self.assertTrue(picker.evaluate('e=>e.scrollWidth<=e.clientWidth+2'))
                    self.assertTrue(picker.locator('.finance-period-nav').evaluate_all('xs=>xs.every(e=>[...e.children].every(c=>c.getBoundingClientRect().right<=e.closest("dialog").getBoundingClientRect().right))'))
                    picker.locator('#recent-merchants-close').click();page.locator('#rules-pick-merchant').click()
                    self.assertEqual(period.input_value(),'')
                    self.assertEqual(all_periods.get_attribute('aria-pressed'),'true')
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_scoped_single_import_and_reviewed_replacement(self):
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True)
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850})
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{await import('finance-fixture/main.js');
                      const bill=(month,amount,status='confirmed')=>({provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'fixture',billingMonth:month,paymentDate:month+'-27',statedTotal:amount,confirmation:status,warnings:[],rows:[{id:'row-'+month,usedOn:month+'-02',merchant:'SHOP',amount}]});
                      window.fixtureBill=bill;
                      financeImportTest.scopedImport([{id:'old',statement:bill('2020-11',100,'provisional')},{id:'current',statement:bill('2026-11',100)}]);}""")
                    page.evaluate("()=>financeImportTest.addStatement({...fixtureBill('2024-11',200),sourceKind:'pdf',sourceName:'fixture.pdf'},{bytes:new Uint8Array([37,80,68,70]),mime:'application/pdf'})")
                    expect(page.locator('#batch-import')).to_be_enabled()
                    page.evaluate("importScopeNavigate('home')")
                    expect(page.locator('#home-view')).to_be_visible()
                    page.evaluate("importScopeNavigate('assets')")
                    expect(page.locator('#assets-page')).to_be_visible()
                    page.evaluate("importScopeNavigate('manage')")
                    expect(page.locator('#manage-view')).to_be_visible()
                    expect(page.locator('#manage-list-count')).to_have_text('1件')
                    page.evaluate('importScopeEditManager()')
                    expect(page.locator('#manage-save')).to_be_enabled()
                    page.evaluate("importScopeNavigate('import')")
                    expect(page.locator('#statement-list .statement-card')).to_have_count(1)
                    self.assertEqual(page.evaluate('importScopes().promotions'),0)
                    page.locator('#batch-import').click()
                    expect(page.locator('#statement-list .statement-card')).to_have_count(0)
                    self.assertEqual(page.evaluate('importScopes().writes'),[{'id':'new-2024-11','original':True}])
                    page.evaluate("importScopeNavigate('manage')")
                    expect(page.locator('#manage-rows input[aria-label="利用先"]')).to_have_value('LOCAL EDIT')
                    expect(page.locator('#manage-save')).to_be_enabled()
                    page.locator('#manage-clear-changes').click()
                    expect(page.locator('#manage-save')).to_be_disabled()
                    page.evaluate("importScopeNavigate('import')")
                    self.assertEqual(page.evaluate('importScopes().promotions'),0)
                    page.evaluate("()=>{void financeImportTest.addStatement(fixtureBill('2020-11',150));}")
                    expect(page.locator('#import-revision-dialog')).to_be_visible();page.locator('#import-revision-accept').click()
                    expect(page.locator('#batch-import')).to_be_enabled();page.locator('#batch-import').click()
                    expect(page.locator('#statement-list .statement-card')).to_have_count(0)
                    self.assertEqual(page.evaluate('importScopes().writes'),[{'id':'new-2024-11','original':True},{'id':'old','original':False}])
                    self.assertEqual(page.evaluate('importScopes().promotions'),0)
                    self.assertEqual(page.evaluate('importScopes().calls'),[['2024'],['2020']])
                    self.assertEqual(page.evaluate('importScopes().records.find(r=>r.id==="old").statement.statedTotal'),150)
                    # A newer remote record must not be replaced by a previously reviewed draft.
                    page.evaluate("()=>{void financeImportTest.addStatement(fixtureBill('2020-11',175));}")
                    expect(page.locator('#import-revision-dialog')).to_be_visible();page.locator('#import-revision-accept').click()
                    expect(page.locator('#batch-import')).to_be_enabled();page.evaluate("changeImportRemote('old')");page.locator('#batch-import').click()
                    expect(page.locator('#batch-import')).to_be_enabled()
                    self.assertEqual(len(page.evaluate('importScopes().writes')),2)
                    expect(page.locator('#statement-list .statement-card')).to_have_count(1)
                    page.locator('#statement-list .statement-remove').click();expect(page.locator('#statement-list .statement-card')).to_have_count(0)
                    # Multiple drafts stay scoped; a rejected second write must not requeue the first.
                    page.evaluate("importScopeNavigate('manage')")
                    page.evaluate('importScopeEditManager()')
                    page.evaluate("importScopeNavigate('import')")
                    page.evaluate("()=>financeImportTest.addStatement(fixtureBill('2024-12',250))")
                    page.evaluate("()=>financeImportTest.addStatement(fixtureBill('2025-11',300))")
                    expect(page.locator('#batch-import')).to_be_enabled()
                    page.evaluate("rejectImportMonth('2024-12')")
                    page.locator('#batch-import').click()
                    expect(page.locator('#statement-list .statement-card')).to_have_count(1)
                    self.assertEqual(page.evaluate('importScopes().writes')[-1],{'id':'new-2025-11','original':False})
                    expect(page.locator('#batch-import')).to_be_enabled()
                    page.locator('#batch-import').click()
                    expect(page.locator('#statement-list .statement-card')).to_have_count(0)
                    self.assertEqual(page.evaluate('importScopes().writes')[-2:],[{'id':'new-2025-11','original':False},{'id':'new-2024-12','original':False}])
                    self.assertEqual(page.evaluate('importScopes().promotions'),0)
                    page.evaluate("importScopeNavigate('manage')")
                    expect(page.locator('#manage-rows input[aria-label="利用先"]')).to_have_value('LOCAL EDIT')
                    expect(page.locator('#manage-save')).to_be_enabled()
                    page.locator('#manage-clear-changes').click()
                    page.evaluate("importScopeNavigate('import')")
                    page.locator('#import-manual-zero-open').click()
                    page.locator('#manual-zero-card').select_option('smbc-nl')
                    page.locator('#manual-zero-year').select_option('2024')
                    expect(page.locator('#manual-zero-period option[value="2024-11"]')).to_have_count(0)
                    page.locator('#manual-zero-period').select_option('2024-10')
                    page.locator('#manual-zero-form button[type=submit]').click()
                    expect(page.locator('#batch-import')).to_be_enabled()
                    page.locator('#batch-import').click()
                    expect(page.locator('#statement-list .statement-card')).to_have_count(0)
                    self.assertEqual(page.evaluate('importScopes().writes')[-1],{'id':'new-2024-10','original':False})
                    self.assertEqual(page.evaluate('importScopes().promotions'),0)
                    # Simulate an existing remembered display and a stalled startup.
                    # Keep both an actual CSV parse and its selected draft through
                    # promotion to the confirmed data, without authorizing writes.
                    page.evaluate("""async()=>{const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      financeImportTest.beginLocalImport({confirmedAt:Date.now(),assets:emptyAssets()});
                      const csv='架空名義,****0000,三井住友カードＶＩＳＡ（ＮＬ）,,,\\n2026/7/5,架空店舗,1300,1,1,1300\\n,,,,,1300\\n';
                      await financeImportTest.readFiles([new File([csv],'202608.csv')]);}""")
                    expect(page.locator('#amount-stated')).to_contain_text('1,300')
                    expect(page.locator('#import-payment-date')).to_be_enabled()
                    page.locator('#import-payment-date').fill('2026-08-10')
                    expect(page.locator('#batch-import')).to_be_disabled()
                    writes=page.evaluate('importScopes().writes')
                    page.evaluate('financeImportTest.finishLocalImport()')
                    expect(page.locator('#import-payment-date')).to_have_value('2026-08-10')
                    expect(page.locator('#batch-import')).to_be_enabled()
                    self.assertEqual(page.evaluate('importScopes().writes'),writes)
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_manager_scoped_period_and_direct_edit(self):
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True)
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850})
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{await import('finance-fixture/main.js');
                      const record=(year,merchant)=>({id:year,statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'fixture',billingMonth:year+'-11',paymentDate:year+'-11-27',statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'row-'+year,merchant,usedOn:year+'-11-02',amount:100}]}});
                      financeImportTest.scopedManager([{...record('2026','CURRENT SHOP'),originalId:'fixture-pdf'},{...record('2020','OLD SHOP'),statement:{...record('2020','OLD SHOP').statement,confirmation:'provisional'}}]);}""")
                    expect(page.locator('#manage-list-count')).to_have_text('1件');expect(page.locator('#manage-save')).to_have_text('保存');expect(page.locator('#manage-save')).to_be_disabled()
                    expect(page.locator('#manage-payment')).to_be_enabled()
                    expect(page.locator('#manage-content .panel-heading')).to_have_count(0)
                    expect(page.locator('#manage-validation')).to_be_hidden()
                    expect(page.locator('#manage-fields #manage-points, .manage-fields #manage-points')).to_be_visible()
                    self.assertEqual(page.locator('.manage-foot').evaluate('e=>getComputedStyle(e).borderTopWidth'),'0px')
                    self.assertNotEqual(page.locator('#manage-payment').evaluate('e=>getComputedStyle(e).display'),'flex')
                    period=page.locator('#manage-period');period.fill('2020-11')
                    expect(page.locator('#manage-list-count')).to_have_text('—');expect(page.locator('#manage-content')).to_be_hidden()
                    page.get_by_text('fixture year unavailable',exact=False).wait_for();page.locator('#manage-list').get_by_role('button',name='再試行').click()
                    expect(page.locator('#manage-list-count')).to_have_text('1件');expect(page.locator('#manage-rows input[aria-label="利用先"]')).to_have_value('OLD SHOP')
                    period.fill('2026-11');expect(page.locator('#manage-rows input[aria-label="利用先"]')).to_have_value('CURRENT SHOP')
                    period.fill('2020-11');expect(page.locator('#manage-rows input[aria-label="利用先"]')).to_have_value('OLD SHOP')
                    self.assertEqual(page.evaluate('managerScopes()'),{'calls':[['2020'],['2020']],'promotions':0,'active':'2020-11','complete':False})
                    page.evaluate("managerScopeTarget('2026','2026-11')");expect(page.locator('#manage-rows input[aria-label=\"利用先\"]')).to_have_value('CURRENT SHOP')
                    pdf=page.locator('#manage-original-download')
                    expect(pdf).to_have_text('PDFダウンロード')
                    self.assertEqual(pdf.locator('span').count(),0)
                    self.assertTrue(pdf.evaluate("e=>e.classList.contains('secondary-action')"))
                    if width<=630:
                        delete_box=page.locator('#manage-delete').bounding_box();pdf_box=pdf.bounding_box();save_box=page.locator('#manage-save').bounding_box()
                        self.assertAlmostEqual(delete_box['y'],pdf_box['y'],delta=1)
                        self.assertAlmostEqual(delete_box['width'],pdf_box['width'],delta=1)
                        self.assertAlmostEqual(save_box['x'],pdf_box['x'],delta=1)
                    with page.expect_download() as download:
                        pdf.click()
                    self.assertTrue(download.value.suggested_filename.endswith('.pdf'))
                    self.assertEqual(page.evaluate('managerScopes().promotions'),0)
                    page.locator('#manage-delete').click();page.locator('.finance-confirm-dialog').get_by_role('button',name='削除する').click()
                    expect(page.locator('#manage-list-count')).to_have_text('0件');self.assertEqual(page.evaluate('managerScopes().promotions'),0)
                    page.evaluate("managerScopeTarget('2020','2020-11')");expect(page.locator('#manage-rows input[aria-label=\"利用先\"]')).to_have_value('OLD SHOP')
                    field=page.locator('#manage-rows input[aria-label="利用先"]');save=page.locator('#manage-save')
                    def edit_row(value, cached=False):
                        if width>800:
                            field.fill(value);field.press('Tab')
                        else:
                            page.locator('#manage-rows .manage-row-edit').click();dialog=page.locator('#manage-row-dialog')
                            expect(dialog).to_be_visible();dialog.get_by_role('textbox',name='利用先').fill(value)
                            dialog.get_by_role('button',name='変更を反映' if cached else '保存',exact=True).click()
                            expect(dialog).to_have_count(0)
                    if width<=800:page.evaluate('managerRejectNext()')
                    edit_row('DRAFT SHOP');expect(save).to_be_enabled()
                    page.evaluate('managerRepaint()');expect(field).to_have_value('DRAFT SHOP')
                    page.evaluate("managerScopeNavigate('import')")
                    expect(page.locator('#import-view')).to_be_visible()
                    page.evaluate("managerScopeNavigate('manage')")
                    expect(field).to_have_value('DRAFT SHOP')
                    self.assertEqual(page.evaluate('managerScopes().promotions'),0)
                    period.fill('2026-11');expect(period).to_have_value('2026-11');expect(page.locator('#manage-list-count')).to_have_text('0件')
                    period.fill('2020-11');expect(field).to_have_value('DRAFT SHOP')
                    page.locator('#manage-clear-changes').click();expect(field).to_have_value('OLD SHOP');expect(save).to_be_disabled()
                    page.evaluate('managerRejectNext()');edit_row('EDITED SHOP')
                    if width>800:save.click()
                    expect(save).to_be_enabled();expect(field).to_have_value('EDITED SHOP')
                    self.assertEqual(page.evaluate("financeImportTest.stored('2020').statement.rows[0].merchant"),'OLD SHOP')
                    save.click();expect(save).to_be_disabled();expect(field).to_have_value('EDITED SHOP')
                    self.assertEqual(page.evaluate("financeImportTest.stored('2020').statement.rows[0].merchantOverride"),'EDITED SHOP')
                    expect(page.locator('#manage-confirm-statement')).to_have_text('明細を確定')
                    page.locator('#manage-confirm-statement').click();page.locator('.finance-confirm-dialog').get_by_role('button',name='はい').click()
                    expect(page.locator('#manage-confirm-statement')).to_be_hidden()
                    self.assertEqual(page.evaluate("financeImportTest.stored('2020').statement.confirmation"),'confirmed')
                    self.assertEqual(page.evaluate('managerScopes()'),{'calls':[['2020'],['2020']],'promotions':0,'active':'2020-11','complete':False})
                    # A cached working copy is not an authenticated save base. The same editor
                    # is adopted only after the real record is verified, including focused input.
                    page.evaluate('managerBeginCache()')
                    expect(field).to_be_enabled();expect(save).to_be_disabled()
                    if width>800:field.fill('CACHE EDIT')
                    else:edit_row('CACHE EDIT',cached=True)
                    page.evaluate('managerFinishCache(false)')
                    expect(field).to_have_value('CACHE EDIT');expect(save).to_be_enabled()
                    self.assertEqual(page.evaluate("financeImportTest.stored('2020').statement.rows[0].merchantOverride"),'EDITED SHOP')
                    save.click();expect(save).to_be_disabled()
                    self.assertEqual(page.evaluate("financeImportTest.stored('2020').statement.rows[0].merchantOverride"),'CACHE EDIT')
                    page.evaluate('managerBeginCache()');edit_row('STALE EDIT',cached=True)
                    page.evaluate('managerFinishCache(true)');expect(field).to_have_value('STALE EDIT');expect(save).to_be_disabled()
                    expect(page.locator('#manage-validation')).to_contain_text('別端末で更新')
                    self.assertEqual(page.evaluate("financeImportTest.stored('2020').statement.rows[0].description"),'REMOTE EDIT')
                    page.locator('#manage-clear-changes').click();expect(field).to_have_value('CACHE EDIT')
                    expect(page.locator('#manage-rows input[aria-label="補足"]')).to_have_value('REMOTE EDIT')
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_report_scope_error_recovers_from_other_view_cache(self):
        from playwright.sync_api import expect
        context=self.browser.new_context(viewport={'width':1100,'height':850})
        try:
            page=context.new_page();errors=[]
            page.on('pageerror',lambda exc:errors.append(str(exc)))
            page.route('**/*',lambda route:route.abort());page.set_content(self.offline_document(import_workspace=True))
            page.evaluate("""async()=>{await import('finance-fixture/main.js');const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
              financeImportTest.reportScopeRecovery([{id:'fixture-2025',statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'fixture',billingMonth:'2025-01',paymentDate:'2025-01-20',statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'fixture-row',merchant:'SHOP',usedOn:'2025-01-01',amount:100}]}}],emptyAssets());}""")
            analysis=page.locator('#analysis-content');summary=page.locator('#monthly-content')
            expect(analysis).to_contain_text('fixture unavailable');expect(analysis.get_by_role('button',name='再試行')).to_be_visible()
            page.evaluate("reportScopeRecovery.view('summary')");expect(summary).to_have_text('1')
            page.evaluate("reportScopeRecovery.view('analysis')");expect(analysis).to_have_text('1')
            self.assertEqual(page.evaluate('reportScopeRecovery.calls'),[['2025'],['2025']])
            self.assertIsNone(page.evaluate("reportScopeRecovery.error('analysis')"))
            page.evaluate("reportScopeRecovery.fail('設定が変更されました。最新データを取得してください。');reportScopeRecovery.view('analysis')")
            expect(analysis).to_contain_text('最新データを取得')
            page.evaluate("reportScopeRecovery.view('summary')");expect(summary).to_have_text('1')
            page.evaluate("reportScopeRecovery.view('analysis')");expect(analysis).to_contain_text('最新データを取得')
            expect(analysis.get_by_role('button',name='再試行')).to_be_visible()
            self.assertEqual(page.evaluate('reportScopeRecovery.calls'),[['2025'],['2025'],['2025'],['2025']])
            self.assertEqual(errors,[])
        finally:context.close()

    def test_recent_merchant_scoped_period_recovery(self):
        html=self.offline_document(import_workspace=True)
        context=self.browser.new_context(viewport={'width':390,'height':650})
        try:
            page=context.new_page();page.set_default_timeout(6000);errors=[]
            page.on('pageerror',lambda exc:errors.append(str(exc)))
            page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
            page.evaluate("""async()=>{await import('finance-fixture/main.js');
              const record=(year,merchant)=>({id:year,statement:{cardId:'smbc-nl',billingMonth:year+'-11',rows:[{merchant,usedOn:year+'-11-02',amount:100}]}});
              financeImportTest.rulesPicker([record('2026','CURRENT SHOP'),record('2020','OLD SHOP')],[{id:'other-card-rule',pattern:'CURRENT SHOP',mode:'exact',displayName:'Existing',cardId:'amazon',enabled:true,priority:100}]);window.enableRuleScopes();}""")
            page.locator('#rules-pick-merchant').click();picker=page.locator('#recent-merchants-dialog');items=picker.locator('.recent-merchant-item')
            picker.get_by_text('fixture history unavailable').wait_for()
            picker.locator('input[type=month]').fill('2026-11');items.filter(has_text='CURRENT SHOP').wait_for()
            items.filter(has_text='CURRENT SHOP').click();self.assertEqual(page.evaluate('ruleScopeCalls()'),[['2026','2020']])
            self.assertEqual(page.locator('#rule-card').input_value(),'smbc-nl')
            page.locator('#rule-card').select_option('');self.assertEqual(page.locator('#rule-card').input_value(),'')
            page.locator('#rules-pick-merchant').click();picker.get_by_role('button',name='全期間を表示').click()
            picker.get_by_text('fixture history unavailable').wait_for();self.assertEqual(items.count(),0)
            period=picker.locator('input[type=month]');period.fill('2020-11');picker.get_by_text('年度明細を取得中…').wait_for()
            items.filter(has_text='OLD SHOP').wait_for();self.assertEqual(items.count(),1)
            period.fill('2026-11');picker.get_by_text('該当する利用先がありません。').wait_for();self.assertEqual(items.count(),0)
            period.fill('2020-11');items.filter(has_text='OLD SHOP').wait_for()
            self.assertEqual(page.evaluate('ruleScopeCalls()'),[['2026','2020'],['2020']]);self.assertEqual(errors,[])
        finally:context.close()

    def test_recent_merchant_picker_focused_predicate_and_original_title(self):
        html=self.offline_document(import_workspace=True)
        for width,theme in ((1100,'light'),(390,'dark'),(320,'light')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':850},color_scheme=theme,has_touch=width<600)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const rows=['HISTORY A','HISTORY B','HISTORY C','HISTORY D'].map(merchant=>({merchant,usedOn:'2026-11-20',amount:123}));
                      const records=[{id:'history',statement:{cardId:'smbc-nl',billingMonth:'2026-11',rows}}];
                      const rule={id:'original-title',pattern:'PRIMARY SHOP',patterns:['SECOND SHOP','THIRD SHOP'],mode:'exact',displayName:'',cardId:null,enabled:true,priority:100,categoryId:'food'};
                      financeImportTest.rulesPicker(records,[rule,{...rule,id:'custom-title',pattern:'CUSTOM SHOP',patterns:[],displayName:'独自の表示名'}]);
                    }""")
                    original=page.locator('.rules-item').filter(has_text='PRIMARY SHOP')
                    self.assertEqual(original.locator('.rules-item-name').inner_text(),'PRIMARY SHOP / SECOND SHOP / THIRD SHOP')
                    self.assertEqual(original.locator('.rules-item-source').count(),0)
                    self.assertNotIn('完全一致',original.inner_text())
                    self.assertEqual(page.locator('.rules-item').filter(has_text='CUSTOM SHOP').locator('.rules-item-name').inner_text(),'独自の表示名')
                    original.get_by_role('button',name='編集').click()
                    primary=page.locator('#rule-pattern');alternatives=page.locator('input[data-rule-alternative]')
                    button=page.locator('#rules-pick-merchant');picker=page.locator('#recent-merchants-dialog')
                    def pick(name):
                        if width<600:button.tap()
                        else:button.click()
                        picker.get_by_role('button',name='全期間を表示').click()
                        picker.locator('.recent-merchant-item').filter(has_text=name).click()
                    alternatives.nth(1).focus();pick('HISTORY B')
                    self.assertEqual(primary.input_value(),'PRIMARY SHOP');self.assertEqual(alternatives.nth(0).input_value(),'SECOND SHOP');self.assertEqual(alternatives.nth(1).input_value(),'THIRD SHOP');self.assertEqual(alternatives.nth(2).input_value(),'HISTORY B')
                    self.assertTrue(alternatives.nth(2).evaluate('e=>document.activeElement===e'))
                    self.assertEqual(page.locator('#rule-card').input_value(),'');self.assertEqual(page.locator('#rule-category').input_value(),'food')
                    self.assertIn('123円',page.locator('#rule-history-evidence').inner_text())
                    # Reuse an empty alternative and select via keyboard.
                    page.locator('#rule-pattern-add').click();button.click();picker.get_by_role('button',name='全期間を表示').click()
                    search=picker.locator('#recent-merchants-search');search.fill('HISTORY')
                    self.assertEqual(picker.locator('.recent-merchant-item').count(),3)
                    self.assertEqual(picker.locator('.recent-merchant-item').filter(has_text='HISTORY B').count(),0)
                    search.press('ArrowDown');self.assertTrue(picker.locator('.recent-merchant-item').nth(0).evaluate('e=>document.activeElement===e'))
                    page.keyboard.press('ArrowDown');self.assertTrue(picker.locator('.recent-merchant-item').nth(1).evaluate('e=>document.activeElement===e'))
                    page.keyboard.press('ArrowUp');page.keyboard.press('Enter')
                    self.assertEqual(alternatives.nth(3).input_value(),'HISTORY A');self.assertEqual(alternatives.count(),4)
                    primary.focus();pick('HISTORY C')
                    self.assertEqual(primary.input_value(),'PRIMARY SHOP');self.assertEqual(alternatives.nth(4).input_value(),'HISTORY C')
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===1')
                    saved=page.evaluate("ruleFixture.state().registered.find(r=>r.id==='original-title')")
                    self.assertEqual(saved['pattern'],'PRIMARY SHOP');self.assertEqual(saved['patterns'],['SECOND SHOP','THIRD SHOP','HISTORY B','HISTORY A','HISTORY C']);self.assertEqual(saved['categoryId'],'food');self.assertIsNone(saved['cardId'])
                    self.assertEqual(page.evaluate('ruleFixture.state().registered.length'),2)
                    page.locator('#rule-pattern-add').click();alternatives.nth(0).focus()
                    page.locator('.rule-pattern-row').nth(0).get_by_role('button',name='この利用先を削除').click()
                    self.assertEqual(alternatives.count(),0)
                    pick('HISTORY D');self.assertEqual(primary.input_value(),'HISTORY D')
                    self.assertTrue(primary.evaluate('e=>document.activeElement===e'))
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_registered_rule_names_single_line(self):
        html=self.offline_document(import_workspace=True)
        for width,theme in ((1100,'light'),(390,'dark'),(320,'light')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':850},color_scheme=theme)
                try:
                    page=context.new_page();page.set_default_timeout(6000)
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const rule={id:'short',pattern:'SHOP',patterns:[],mode:'exact',displayName:'短い名前',cardId:null,enabled:true,priority:100,categoryId:'food'};
                      const patterns=Array.from({length:15},(_,i)=>'LONG MERCHANT '+i+' '+ '取引先名称'.repeat(4));
                      financeImportTest.rulesPicker([],[rule,{...rule,id:'long-source',pattern:'LONG SHOP',patterns,displayName:'複数の利用先',enabled:false,cardId:'smbc-nl',mode:'contains',priority:200,fixedCost:{frequency:'monthly',state:'active',startOn:'2026-01-01'}},
                        {...rule,id:'long-name',pattern:'ORIGINAL SHOP',patterns,displayName:''}]);
                    }""")
                    rows=page.locator('#rules-list .rules-item')
                    self.assertEqual(rows.count(),3)
                    layouts=rows.evaluate_all("""rows=>rows.map(row=>{
                      const name=row.querySelector('.rules-item-name'),source=row.querySelector('.rules-item-source'),heading=row.querySelector('.rules-item-heading');
                      const n=name.getBoundingClientRect(),s=source?.getBoundingClientRect(),h=heading.getBoundingClientRect();
                      const style=e=>getComputedStyle(e),meta=row.querySelector('.rules-item-meta-line'),actions=row.querySelector('.rules-item-actions');
                      const bounds=e=>e.getBoundingClientRect();const actionRects=Array.from(actions.children,bounds);
                      return {height:row.getBoundingClientRect().height,heading:h.height,oneLine:style(heading).flexWrap==='nowrap'&&(!s||Math.abs(n.bottom-s.bottom)<5),
                        contained:n.width>0&&(!s||s.width>0&&s.right<=h.right+1)&&row.scrollWidth<=row.clientWidth+1,
                        ellipsis:[name,...(source?[source]:[])].every(e=>style(e).whiteSpace==='nowrap'&&style(e).textOverflow==='ellipsis'),
                        nameClipped:name.scrollWidth>name.clientWidth,sourceClipped:!!source&&source.scrollWidth>source.clientWidth,
                        cardFirst:meta.firstElementChild.classList.contains('rules-item-card')&&!row.querySelector('.category-chip'),
                        actionLine:actionRects.every(r=>Math.abs((r.top+r.bottom)/2-(actionRects[0].top+actionRects[0].bottom)/2)<2),
                        actionContained:actions.scrollWidth<=actions.clientWidth+1&&actionRects.every(r=>r.left>=bounds(row).left&&r.right<=bounds(row).right),
                        mobileOrder:h.bottom<=bounds(meta).top+1&&bounds(meta).bottom<=bounds(actions).top+1,
                        stateFirst:actions.firstElementChild.classList.contains('rules-tag'),stateCount:actions.querySelectorAll('.rules-tag').length,stateText:actions.querySelector('.rules-tag')?.textContent,operations:[...actions.querySelectorAll('button')].map(b=>b.getAttribute('aria-label')||b.textContent.trim()),text:row.innerText};
                    })""")
                    self.assertTrue(all(x['oneLine'] and x['contained'] and x['ellipsis'] for x in layouts),layouts)
                    self.assertLessEqual(max(x['heading'] for x in layouts)-min(x['heading'] for x in layouts),1,layouts)
                    self.assertTrue(any(x['nameClipped'] for x in layouts),layouts)
                    self.assertTrue(any(x['sourceClipped'] for x in layouts),layouts)
                    self.assertTrue(all(x['cardFirst'] and x['actionLine'] and x['actionContained'] for x in layouts),layouts)
                    self.assertTrue(all(not any(word in x['text'] for word in ('完全一致','前方一致','部分一致','優先 200')) for x in layouts),layouts)
                    if width<=800:self.assertTrue(all(x['mobileOrder'] for x in layouts),layouts)
                    self.assertEqual([x['stateText'] for x in layouts if x['stateCount']],['無効'])
                    self.assertTrue(all(x['stateCount']==int(x['stateFirst']) and x['operations']==['編集','削除'] for x in layouts),layouts)
                    self.assertEqual(rows.filter(has_text='LONG SHOP').locator('.rules-tag').inner_text(),'無効')
                    self.assertEqual(rows.filter(has_text='ORIGINAL SHOP').locator('.rules-tag').count(),0)
                    self.assertEqual(rows.filter(has_text='短い名前').locator('.rules-tag').count(),0)
                    self.assertIn('固定費',rows.filter(has_text='LONG SHOP').locator('.rules-item-meta-line').inner_text())
                    self.assertEqual(rows.filter(has_text='ORIGINAL SHOP').locator('.rules-item-source').count(),0)
                    page.locator('#rules-form .rules-advanced summary').click()
                    alignment=page.evaluate("""()=>{const a=document.getElementById('rule-priority').getBoundingClientRect(),b=document.getElementById('rule-enabled').getBoundingClientRect();return {offset:Math.abs((a.top+a.bottom-b.top-b.bottom)/2),visible:b.width>0}}""")
                    self.assertTrue(alignment['visible'],alignment)
                    if width>800:self.assertLessEqual(alignment['offset'],2,alignment)
                    page.locator('#rules-form .rules-advanced summary').click()
                    row=rows.filter(has_text='ORIGINAL SHOP');row.get_by_role('button',name='編集').click()
                    self.assertEqual(page.locator('#rule-pattern').input_value(),'ORIGINAL SHOP')
                    self.assertEqual(page.locator('input[data-rule-alternative]').count(),15)
                    search=page.locator('#rules-search');draft=page.locator('#rule-pattern');draft.fill('UNSAVED DRAFT')
                    search.fill('  ｓｈｏｐ  ');self.assertEqual(rows.count(),3)
                    search.fill('LONG SHOP');self.assertEqual(rows.count(),1)
                    self.assertEqual(page.locator('#rules-list-count').inner_text(),'1/3件')
                    search.fill('ＬＯＮＧ ＭＥＲＣＨＡＮＴ １４');self.assertEqual(rows.count(),2)
                    search.fill('短い名前');self.assertEqual(rows.count(),1)
                    search.fill('NOT FOUND');self.assertEqual(rows.count(),0)
                    self.assertIn('該当するルールがありません',page.locator('#rules-list').inner_text())
                    search.fill('');self.assertEqual(rows.count(),3);self.assertEqual(page.locator('#rules-list-count').inner_text(),'3件')
                    self.assertEqual(draft.input_value(),'UNSAVED DRAFT');self.assertTrue(page.evaluate('ruleFixture.dirty()'))
                finally:context.close()

    def test_unsaved_rule_only_confirms_actual_replacement(self):
        html=self.offline_document(import_workspace=True)
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},has_touch=width<600)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const first={id:'rule-a',pattern:'SHOP A',mode:'exact',displayName:'',cardId:'smbc-nl',categoryId:'food',enabled:true,priority:100};
                      const rules=[first,{...first,id:'rule-b',pattern:'SHOP B',categoryId:null}];
                      financeImportTest.rulesPicker([],rules,{assets:emptyAssets(),rules,records:[],categories:[]});
                    }""")
                    confirm=page.locator('.finance-confirm-dialog');pattern=page.locator('#rule-pattern')
                    edit=lambda name:page.locator('.rules-item').filter(has_text=name).get_by_role('button',name='編集').click()
                    edit('SHOP A');self.assertFalse(page.evaluate('ruleFixture.dirty()'))
                    self.assertEqual(page.evaluate("ruleFixture.state().editBase.rules.find(r=>r.id==='rule-a').priority"),100)
                    page.locator('#rule-pattern-add').click();self.assertFalse(page.evaluate('ruleFixture.dirty()'))
                    page.locator('#rule-display-name').fill('Temporary')
                    page.locator('#rule-display-name').fill('')
                    self.assertFalse(page.evaluate('ruleFixture.dirty()'))
                    page.evaluate("ruleFixture.removeCategory('food')");self.assertFalse(page.evaluate('ruleFixture.dirty()'))
                    pattern.fill('CHANGED');self.assertTrue(page.evaluate('ruleFixture.dirty()'))
                    page.evaluate("ruleFixture.view('subscriptions')");self.assertEqual(confirm.count(),0)
                    page.evaluate("ruleFixture.openFixed('rule-a')");self.assertEqual(pattern.input_value(),'CHANGED');self.assertEqual(confirm.count(),0)
                    edit('SHOP A');self.assertEqual(pattern.input_value(),'CHANGED');self.assertEqual(confirm.count(),0)
                    self.assertEqual(page.locator('.rules-item').filter(has_text='SHOP A').get_by_role('button',name='無効にする').count(),0)
                    self.assertEqual(page.evaluate('ruleFixture.state().ruleWrites'),0)
                    edit('SHOP B');confirm.get_by_role('button',name='編集を続ける').click();self.assertEqual(pattern.input_value(),'CHANGED')
                    pattern.fill('SHOP A');self.assertFalse(page.evaluate('ruleFixture.dirty()'))
                    edit('SHOP B');self.assertEqual(pattern.input_value(),'SHOP B');self.assertEqual(confirm.count(),0)
                    pattern.fill('UNSAVED');page.locator('#rule-reset').click();self.assertEqual(confirm.count(),0);self.assertEqual(pattern.input_value(),'')
                    self.assertFalse(page.evaluate('ruleFixture.dirty()'));self.assertIsNone(page.evaluate('ruleFixture.state().editBase'))
                    page.evaluate("ruleFixture.openFixed('rule-a')")
                    self.assertIsNotNone(page.evaluate('ruleFixture.state().editBase'))
                    page.locator('#rule-reset').click();self.assertIsNone(page.evaluate('ruleFixture.state().editBase'))
                    page.evaluate("ruleFixture.view('import');document.getElementById('paste-pane').open=true");page.locator('#paste-input').fill('synthetic unsaved paste')
                    page.evaluate("ruleFixture.view('home');ruleFixture.view('import')")
                    self.assertEqual(page.locator('#paste-input').input_value(),'synthetic unsaved paste');self.assertEqual(confirm.count(),0)
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_fixed_rule_return_and_explicit_contract_state(self):
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True)
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},has_touch=width<600)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const rule={id:'fixed-rule-demo',pattern:'FIXED SHOP',mode:'exact',displayName:'',cardId:'smbc-nl',categoryId:'food',enabled:true,priority:100,fixedCost:{frequency:'monthly',state:'active',startOn:'2025-01-01'}};
                      const rules=[rule],{validateAssets}=await import('finance-fixture/cloud/assets.js');
                      const assets=validateAssets({...emptyAssets(),fixedCosts:[{id:'legacy-fixture-contract',name:'旧契約',payment:'card',cardId:'smbc-nl',merchantKey:'smbc-nl|legacy fixture shop',frequency:'monthly',dayOfMonth:5,monthOfYear:null,weekday:null,startOn:'2020-01-01',endOn:null,categoryId:null,amount:1000,priceKind:'fixed',pricing:[{effectiveOn:'2020-01-01',amount:1000}],pauses:[],note:'',updatedAt:'2020-01-01T00:00:00Z'}]});
                      financeImportTest.rulesPicker([],rules,{assets,rules,records:[],categories:[]});
                    }""")
                    checkbox=page.locator('#rule-fixed-cost');state=page.locator('#rule-fixed-state');back=page.locator('#rule-back-fixed-costs');confirm=page.locator('.finance-confirm-dialog')
                    self.assertTrue(back.is_hidden())
                    self.assertTrue(checkbox.is_visible())
                    self.assertTrue(state.is_hidden())
                    self.assertTrue(page.locator('#rules-form .rules-advanced').evaluate('e=>!e.open'))
                    self.assertTrue(page.locator('#rule-priority').is_hidden())
                    self.assertTrue(page.locator('#rules-form .rules-advanced input[name=rule-mode-choice]').first.is_hidden())
                    self.assertTrue(page.locator('#rules-form .rules-pattern-header').first.evaluate('e=>e.scrollWidth<=e.clientWidth+1'))
                    self.assertTrue(page.locator('#rule-pattern-add').evaluate("e=>e.parentElement===document.getElementById('rules-pick-merchant').parentElement&&e.textContent.trim()==='＋'"))
                    self.assertTrue(state.locator('option[value="ended"]').evaluate('e=>e.disabled'))
                    page.locator('.rules-item').filter(has_text='FIXED SHOP').get_by_role('button',name='編集').click()
                    self.assertTrue(back.is_hidden());self.assertTrue(checkbox.is_visible());self.assertTrue(checkbox.is_checked());self.assertTrue(checkbox.is_enabled());self.assertTrue(state.is_visible());self.assertEqual(state.input_value(),'active')
                    page.evaluate("ruleFixture.view('subscriptions');ruleFixture.openFixed('fixed-rule-demo')");expect(back).to_be_visible()
                    self.assertEqual(state.locator('option').evaluate_all('xs=>xs.filter(x=>!x.disabled).map(x=>x.value)'),['active','paused','ended'])
                    page.locator('#rules-form .rules-advanced').evaluate('e=>e.open=true');state.select_option('ended');back.click();confirm.get_by_role('button',name='編集を続ける').click();self.assertEqual(state.input_value(),'ended')
                    back.click();confirm.get_by_role('button',name='破棄する').click();expect(page.locator('#subscriptions-view')).to_be_visible();self.assertEqual(page.evaluate('ruleFixture.state().ruleWrites'),0)
                    page.evaluate("ruleFixture.openFixed('fixed-rule-demo')");expect(back).to_be_visible();self.assertEqual(state.input_value(),'active')
                    page.locator('#rules-form .rules-advanced').evaluate('e=>e.open=true');state.select_option('ended');page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===1');expect(page.locator('#subscriptions-view')).to_be_visible()
                    saved=page.evaluate('ruleFixture.state().registered[0].fixedCost');self.assertEqual(saved['state'],'ended');self.assertEqual(saved['startOn'],'2025-01-01');self.assertTrue(saved['endOn'])
                    page.evaluate("ruleFixture.openFixed('fixed-rule-demo')");expect(back).to_be_visible();self.assertEqual(state.input_value(),'ended');self.assertTrue(checkbox.is_visible());self.assertTrue(state.is_visible())
                    page.locator('#rule-category').select_option('');page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===2');expect(page.locator('#subscriptions-view')).to_be_visible()
                    self.assertEqual(page.evaluate('ruleFixture.state().registered[0].fixedCost'),saved)
                    page.evaluate("ruleFixture.openFixed('fixed-rule-demo')");expect(back).to_be_visible();page.locator('#rules-form .rules-advanced').evaluate('e=>e.open=true');state.select_option('active');page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===3');expect(page.locator('#subscriptions-view')).to_be_visible()
                    self.assertEqual(page.evaluate('ruleFixture.state().registered[0].fixedCost.state'),'active')
                    # A saved fixed-cost flag is editable, including from Fixed Costs. Unchecking is a draft until Save.
                    page.evaluate("ruleFixture.openFixed('fixed-rule-demo')");expect(back).to_be_visible()
                    original=page.evaluate('ruleFixture.state().registered[0]')
                    checkbox.uncheck();self.assertTrue(state.is_hidden());self.assertTrue(page.locator('#rule-fixed-frequency').is_hidden())
                    self.assertTrue(page.evaluate('ruleFixture.dirty()'));self.assertEqual(page.evaluate('ruleFixture.state().registered[0]'),original)
                    checkbox.check();self.assertEqual(state.input_value(),'active');self.assertFalse(page.evaluate('ruleFixture.dirty()'))
                    checkbox.uncheck();back.click();confirm.get_by_role('button',name='破棄する').click();expect(page.locator('#subscriptions-view')).to_be_visible()
                    self.assertEqual(page.evaluate('ruleFixture.state().registered[0]'),original)
                    page.evaluate("ruleFixture.openFixed('fixed-rule-demo')");expect(back).to_be_visible()
                    checkbox.uncheck();page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===4');expect(page.locator('#subscriptions-view')).to_be_visible()
                    expected={k:v for k,v in original.items() if k!='fixedCost'}
                    self.assertEqual(page.evaluate('ruleFixture.state().registered'),[expected])
                    page.evaluate("ruleFixture.view('rules')");page.locator('.rules-item').filter(has_text='FIXED SHOP').get_by_role('button',name='編集').click()
                    self.assertTrue(checkbox.is_enabled());self.assertFalse(checkbox.is_checked());self.assertTrue(state.is_hidden())
                    checkbox.check();page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===5')
                    page.locator('.rules-item').filter(has_text='FIXED SHOP').get_by_role('button',name='編集').click()
                    self.assertTrue(checkbox.is_checked());checkbox.uncheck();page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===6')
                    self.assertEqual(page.evaluate('ruleFixture.state().registered'),[expected])
                    page.evaluate('ruleFixture.beginHistoryCache()');page.evaluate('ruleFixture.openLegacy()')
                    expect(page.locator('#rule-pattern')).to_have_value('legacy fixture shop');expect(page.locator('#rule-save')).to_be_disabled()
                    page.locator('#rule-pattern').fill('LEGACY DRAFT');page.evaluate('ruleFixture.changeLegacy()');page.evaluate('ruleFixture.finishCache()')
                    expect(page.locator('#rule-pattern')).to_have_value('LEGACY DRAFT');expect(page.locator('#rule-save')).to_be_enabled();page.locator('#rule-save').click()
                    expect(page.locator('#rule-pattern')).to_have_value('LEGACY DRAFT');self.assertEqual(page.evaluate('ruleFixture.state().ruleWrites'),6)
                    page.locator('#rule-reset').click();page.evaluate('ruleFixture.openLegacy()');page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===7')
                    self.assertEqual(page.evaluate('ruleFixture.state().registered.find(r=>r.fixedCost?.legacyId)?.fixedCost.legacyId'),'legacy-fixture-contract');self.assertEqual(errors,[])
                finally:context.close()

    @staticmethod
    def choose_rule_match_mode(page, mode):
        from playwright.sync_api import expect
        form=page.locator('#rules-form')
        expect(form.locator('#rule-save')).to_be_enabled()
        advanced=form.locator('.rules-advanced')
        if not advanced.evaluate('e=>e.open'):
            advanced.locator('summary').click()
        radio=advanced.locator(f'input[name="rule-mode-choice"][value="{mode}"]')
        label=advanced.locator('.rule-mode-options label').filter(has=page.locator(f'input[name="rule-mode-choice"][value="{mode}"]'))
        expect(label).to_be_visible()
        expect(radio).to_be_enabled()
        label.click()
        expect(radio).to_be_checked()
        expect(form.locator('#rule-mode')).to_have_value(mode)

    def test_merchant_rule_save_original_names_and_category_palette(self):
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True)
        for width,theme in ((1100,'light'),(390,'dark'),(320,'light')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':850},color_scheme=theme)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      await import('finance-fixture/main.js');
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const rule={id:'saved-ordinary-rule',pattern:'LEGACY SHOP',mode:'exact',displayName:'旧表示名',cardId:'smbc-nl',enabled:true,priority:100,categoryId:'food'};
                      const fixed={...rule,id:'saved-fixed-rule',pattern:'FIXED SHOP',fixedCost:{frequency:'monthly',state:'active',startOn:'2026-01-01'}};
                      const assets=emptyAssets();assets.fixedCosts=[{id:'legacy-fixed-demo',name:'Legacy',payment:'card',cardId:'smbc-nl',merchantKey:'smbc-nl|legacy shop',startOn:'2026-01-01',endOn:null,frequency:'monthly',pauses:[]}];
                      const records=[{id:'history',statement:{cardId:'smbc-nl',billingMonth:'2026-11',rows:[{merchant:'HISTORY SHOP',usedOn:'2026-11-20',amount:100},{merchant:'MULTI SHOP',usedOn:'2026-11-20',amount:200}]}},{id:'history2',statement:{cardId:'recruit-jcb',billingMonth:'2026-11',rows:[{merchant:'MULTI SHOP',usedOn:'2026-11-19',amount:300}]}}];
                      const rules=[rule,fixed,{...rule,id:'saved-multi-rule',pattern:'MULTI SHOP',patterns:['SECOND SHOP'],cardId:null},{...rule,id:'saved-exact-rule',pattern:'EXACT SHOP'}];financeImportTest.rulesPicker(records,rules,{assets,rules,records:[]});
                      document.documentElement.dataset.theme=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';
                    }''')
                    state=lambda:page.evaluate('ruleFixture.state()')
                    # Legacy recurring metadata must not implicitly turn on the ordinary rule checkbox.
                    page.locator('.rules-item').filter(has_text='LEGACY SHOP').get_by_role('button',name='編集').click()
                    expect(page.locator('#rule-pattern')).to_have_value('LEGACY SHOP')
                    self.assertFalse(page.locator('#rule-fixed-cost').is_checked());self.assertEqual(page.locator('#rule-display-name').input_value(),'旧表示名')
                    page.locator('#rule-display-name').fill('');page.locator('#rule-card').select_option('');self.choose_rule_match_mode(page,'contains')
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===1')
                    self.assertEqual(next(r for r in state()['registered'] if r['id']=='saved-ordinary-rule')['displayName'],'')
                    self.assertNotIn('fixedCost',next(r for r in state()['registered'] if r['id']=='saved-ordinary-rule'))
                    # History selection appends to the current draft; reset explicitly to start a new rule.
                    page.locator('.rules-item').filter(has_text='FIXED SHOP').get_by_role('button',name='編集').click()
                    self.assertTrue(page.locator('#rule-fixed-cost').is_checked())
                    page.locator('#rules-pick-merchant').click();page.locator('#recent-merchants-dialog').get_by_role('button',name='全期間を表示').click();page.locator('.recent-merchant-item').filter(has_text='HISTORY SHOP').click()
                    self.assertTrue(page.locator('#rule-fixed-cost').is_checked());self.assertEqual(page.locator('#rule-pattern').input_value(),'FIXED SHOP');self.assertEqual(page.locator('input[data-rule-alternative]').first.input_value(),'HISTORY SHOP')
                    page.locator('#rule-reset').click();page.locator('#rules-pick-merchant').click();page.locator('#recent-merchants-dialog').get_by_role('button',name='全期間を表示').click();page.locator('.recent-merchant-item').filter(has_text='HISTORY SHOP').click()
                    self.assertFalse(page.locator('#rule-fixed-cost').is_checked());self.assertTrue(page.locator('#rule-display-name').is_visible());self.assertEqual(page.locator('#rule-display-name').input_value(),'')
                    page.locator('#rule-category').select_option('food');page.locator('#rule-card').select_option('')
                    self.assertTrue(page.locator('.rules-category-select').evaluate('e=>{const a=e.querySelector("span").getBoundingClientRect(),b=e.querySelector("select").getBoundingClientRect();return a.right<=b.left&&b.width>0&&e.scrollWidth<=e.clientWidth+2}'))
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===2')
                    self.assertIsNone(state()['lastEditBase']);history=next(r for r in state()['registered'] if r['pattern']=='HISTORY SHOP');self.assertEqual(history['displayName'],'');self.assertNotIn('fixedCost',history)
                    self.assertTrue(next(r for r in state()['registered'] if r['id']=='saved-fixed-rule')['fixedCost'])
                    self.assertEqual(page.evaluate('ruleFixture.presentation({merchant:"ＨＩＳＴＯＲＹ ＳＨＯＰ"},"smbc-nl").name'),'ＨＩＳＴＯＲＹ ＳＨＯＰ')
                    # A new fixed cost can be registered without choosing a card.
                    page.locator('#rule-pattern').fill('NEW SHOP');page.locator('#rule-fixed-cost').check();page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===3')
                    new=next(r for r in state()['registered'] if r['pattern']=='NEW SHOP');self.assertIsNone(new['cardId']);self.assertTrue(new['fixedCost'])
                    # An unsaved fixed-cost candidate can become an ordinary rule without retaining phantom history.
                    page.evaluate("ruleFixture.candidate({id:'preview-rule',pattern:'CANDIDATE SHOP',mode:'exact',displayName:'',cardId:'smbc-nl',enabled:true,priority:100,categoryId:null},{frequency:'monthly',state:'active',startOn:'2026-01-01'})")
                    self.assertTrue(page.locator('#rule-fixed-cost').is_checked());page.locator('#rule-fixed-cost').uncheck()
                    page.locator('#rule-card').select_option('');self.choose_rule_match_mode(page,'prefix')
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===4')
                    self.assertNotIn('fixedCost',next(r for r in state()['registered'] if r['pattern']=='CANDIDATE SHOP'))
                    # Explicitly enabled fixed cost with a valid exact single-card route remains supported.
                    page.locator('#rule-pattern').fill('VALID FIXED');page.locator('#rule-card').select_option('smbc-nl')
                    page.locator('#rule-fixed-cost').check();page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===5')
                    self.assertEqual(next(r for r in state()['registered'] if r['pattern']=='VALID FIXED')['fixedCost']['state'],'active')
                    # Enable fixed cost on an existing all-card rule without creating another rule.
                    page.locator('.rules-item').filter(has_text='HISTORY SHOP').get_by_role('button',name='編集').click()
                    page.locator('#rule-fixed-cost').check()
                    self.assertEqual(page.locator('#rule-card').input_value(),'');self.assertEqual(page.locator('#rule-fixed-card').count(),0)
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===6')
                    matches=[r for r in state()['registered'] if r['pattern']=='HISTORY SHOP'];self.assertEqual(len(matches),1)
                    self.assertEqual({k:v for k,v in matches[0].items() if k!='fixedCost'},history);self.assertTrue(matches[0]['fixedCost'])
                    # No observed charge is not a reason to prevent registering a rule.
                    page.locator('.rules-item').filter(has_text='LEGACY SHOP').get_by_role('button',name='編集').click();page.locator('#rule-fixed-cost').check()
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===7')
                    saved=next(r for r in state()['registered'] if r['id']=='saved-ordinary-rule');self.assertEqual(saved['mode'],'contains');self.assertIsNone(saved['cardId']);self.assertTrue(saved['fixedCost'])
                    # Explicit single-card scope still works.
                    page.locator('.rules-item').filter(has_text='EXACT SHOP').get_by_role('button',name='編集').click();page.locator('#rule-fixed-cost').check()
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===8')
                    self.assertTrue(next(r for r in state()['registered'] if r['id']=='saved-exact-rule')['fixedCost']);self.assertEqual(len([r for r in state()['registered'] if r['pattern']=='EXACT SHOP']),1)
                    # Multiple observed cards do not force an artificial card-specific rule.
                    page.locator('.rules-item').filter(has_text='MULTI SHOP').get_by_role('button',name='編集').click();page.locator('#rule-fixed-cost').check()
                    self.assertEqual(page.locator('#rule-fixed-route').count(),0)
                    self.assertEqual(page.locator('[data-rule-alternative]').input_value(),'SECOND SHOP')
                    page.locator('#rule-fixed-aggregation').select_option('usage')
                    page.locator('#rule-save').click()
                    page.wait_for_function('ruleFixture.state().ruleWrites===9')
                    multi=[r for r in state()['registered'] if r['pattern']=='MULTI SHOP']
                    self.assertEqual(len(multi),1)
                    self.assertIsNone(multi[0]['cardId'])
                    self.assertEqual(multi[0]['id'],'saved-multi-rule')
                    self.assertEqual(multi[0]['patterns'],['SECOND SHOP'])
                    self.assertEqual(multi[0]['fixedCost']['aggregation'],'usage')
                    # One palette for creation; existing rows stay compact with a native select and live swatch.
                    page.locator('#rules-category-jump').click();dialog=page.locator('#categories-dialog');new=dialog.locator('#rules-category-color-picker')
                    self.assertEqual(new.get_by_role('button').count(),12);self.assertEqual(new.locator('details,summary,select').count(),0)
                    self.assertTrue(new.get_by_role('button',name='桃',exact=True).is_visible())
                    self.assertTrue(new.locator('.category-color-options').evaluate('e=>e.scrollWidth<=e.clientWidth+1'))
                    self.assertTrue(new.get_by_role('button',name='桃',exact=True).locator('.rules-category-dot').evaluate('e=>getComputedStyle(e).backgroundColor==="rgb(215, 103, 164)"'))
                    new.get_by_role('button',name='桃',exact=True).click();self.assertEqual(new.get_by_role('button',name='桃',exact=True).get_attribute('aria-pressed'),'true')
                    page.locator('#rules-category-name').fill('テスト分類');page.locator('#rules-category-add').click()
                    row=dialog.locator('.rules-category-row').filter(has=page.get_by_role('textbox',name='テスト分類の名前'))
                    self.assertEqual(dialog.locator('.rules-category-row').first.locator('input').input_value(),'テスト分類');self.assertEqual(dialog.locator('.categories-dialog-list-label').count(),0)
                    self.assertEqual(dialog.locator('.category-color-picker').count(),1)
                    self.assertEqual(row.locator('details,summary').count(),0);self.assertEqual(row.locator('select').count(),1)
                    color=row.get_by_role('combobox',name='テスト分類の色');self.assertEqual(color.input_value(),'pink')
                    self.assertTrue(color.evaluate('e=>getComputedStyle(e).appearance==="auto"&&getComputedStyle(e).backgroundImage==="none"'))
                    color.select_option('green');self.assertEqual(color.input_value(),'green')
                    self.assertTrue(row.locator('.rules-category-dot').evaluate('e=>getComputedStyle(e).backgroundColor==="rgb(67, 167, 120)"'))
                    self.assertTrue(row.evaluate('e=>{const [n,c,d]=e.children;const a=n.getBoundingClientRect(),b=c.getBoundingClientRect(),z=d.getBoundingClientRect();return a.right<=b.left&&b.right<=z.left&&e.scrollWidth<=e.clientWidth+1}'))
                    self.assertEqual(state()['categoryWrites'],0)
                    page.evaluate('ruleFixture.failCategory(true)');page.locator('#categories-dialog-save').click();page.wait_for_function('document.getElementById("rules-category-status").classList.contains("bad")')
                    self.assertTrue(dialog.is_visible());self.assertEqual(row.locator('select').input_value(),'green');self.assertEqual(state()['categoryWrites'],0)
                    page.evaluate('ruleFixture.failCategory(false)');page.locator('#categories-dialog-save').click();dialog.wait_for(state='hidden')
                    self.assertEqual(state()['categoryWrites'],1);self.assertEqual(next(c for c in state()['definitions'] if c['name']=='テスト分類')['color'],'green')
                    page.locator('#rules-category-jump').click();self.assertEqual(dialog.locator('.rules-category-row').filter(has=page.get_by_role('textbox',name='テスト分類の名前')).locator('select').input_value(),'green');self.assertEqual(dialog.locator('.rules-category-row').first.locator('input').input_value(),'テスト分類')
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_fixed_cost_edit_preserves_match_mode_and_dated_merchant_prefix(self):
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True)
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},has_touch=width<600)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const record=(month,amount,cardId='smbc-nl')=>({id:month+cardId,statement:{provider:'smbc',cardId,sourceKind:'paste',sourceName:'synthetic',billingMonth:month,paymentDate:month+'-27',statedTotal:amount,confirmation:'confirmed',warnings:[],rows:[{id:month,usedOn:month+'-11',merchant:'SERVICE '+Number(month.slice(5))+'月11日',amount}]}});
                      const records=[record('2026-10',1200),record('2026-11',1500),record('2026-11',9000,'amazon')];
                      const rule={id:'dated-fixed-demo',pattern:'SERVICE 10月11日',mode:'exact',displayName:'',cardId:'smbc-nl',categoryId:'food',enabled:true,priority:100,fixedCost:{frequency:'monthly',state:'active',startOn:'2026-10-01'}};
                      const rules=[rule];financeImportTest.rulesPicker(records,rules,{assets:emptyAssets(),rules,records,categories:[],payroll:{ready:false,syncedAt:null,entries:[]}});
                      window.regressionSource={assets:emptyAssets(),rules,records,categories:[],payroll:{ready:false,syncedAt:null,entries:[]}};
                    }""")
                    page.evaluate("ruleFixture.openFixed('dated-fixed-demo')");expect(page.locator('#rule-back-fixed-costs')).to_be_visible()
                    page.locator('#rule-pattern').fill('SERVICE');self.choose_rule_match_mode(page,'prefix')
                    page.locator('#rule-display-name').fill('サービス')
                    self.assertTrue(page.locator('#rule-fixed-cost').is_checked())
                    self.assertIn('1,500',page.locator('#rule-history-evidence').inner_text())
                    self.assertNotIn('v2.6.0以降',page.locator('#rule-history-evidence').inner_text())
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===1');expect(page.locator('#subscriptions-view')).to_be_visible()
                    saved=page.evaluate('ruleFixture.state().registered[0]');self.assertEqual(saved['pattern'],'SERVICE');self.assertEqual(saved['mode'],'prefix');self.assertEqual(saved['displayName'],'サービス');self.assertEqual(saved['fixedCost']['startOn'],'2026-10-01');self.assertNotIn('previous',saved['fixedCost'])
                    self.assertEqual(page.evaluate('ruleFixture.presentation({merchant:"SERVICE 11月11日"},"smbc-nl").name'),'サービス')
                    self.assertEqual(page.evaluate('ruleFixture.presentation({merchant:"SERVICE 11月11日"},"amazon").name'),'SERVICE 11月11日')
                    self.assertEqual(page.evaluate("async()=>{const {fixedCostRuleViews}=await import('finance-fixture/fixed-costs/rule-fixed-costs.js');return fixedCostRuleViews(regressionSource,'2026-12-01')[0].charge.amount}"),1500)
                    page.evaluate("ruleFixture.openFixed('dated-fixed-demo')");expect(page.locator('#rule-back-fixed-costs')).to_be_visible();self.assertEqual(page.locator('#rule-pattern').input_value(),'SERVICE');self.assertEqual(page.locator('#rule-display-name').input_value(),'サービス');self.assertTrue(page.locator('input[name="rule-mode-choice"][value="prefix"]').is_checked())
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===2');self.assertEqual(page.evaluate('ruleFixture.state().registered[0]'),saved)
                    page.evaluate("ruleFixture.openFixed('dated-fixed-demo')");expect(page.locator('#rule-back-fixed-costs')).to_be_visible();page.locator('#rule-fixed-cost').uncheck();page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===3')
                    after=page.evaluate('ruleFixture.state().registered[0]');self.assertEqual(after,{k:v for k,v in saved.items() if k!='fixedCost'})
                    page.evaluate("ruleFixture.view('rules')");page.locator('.rules-item').filter(has_text='サービス').get_by_role('button',name='編集').click();expect(page.locator('#rule-pattern')).to_have_value('SERVICE');page.locator('#rule-fixed-cost').check()
                    self.choose_rule_match_mode(page,'contains')
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===4')
                    partial=page.evaluate('ruleFixture.state().registered');self.assertEqual(len(partial),1);self.assertEqual(partial[0]['mode'],'contains');self.assertEqual(partial[0]['pattern'],'SERVICE');self.assertEqual(partial[0]['id'],saved['id']);self.assertTrue(partial[0].get('fixedCost'))
                    page.evaluate("ruleFixture.openFixed('dated-fixed-demo')");page.locator('#rule-card').select_option('');page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===5')
                    allcard=page.evaluate('ruleFixture.state().registered');self.assertEqual(len(allcard),1);self.assertIsNone(allcard[0]['cardId']);self.assertEqual(allcard[0]['id'],saved['id']);self.assertEqual(allcard[0]['mode'],'contains')
                    self.assertEqual(page.evaluate('ruleFixture.presentation({merchant:"SERVICE 11月11日"},"amazon").name'),'サービス')
                    page.evaluate("ruleFixture.openFixed('dated-fixed-demo')")
                    aggregation=page.locator('#rule-fixed-aggregation');self.assertEqual(aggregation.input_value(),'regular')
                    aggregation.select_option('usage');self.assertTrue(page.locator('#rule-fixed-frequency').is_hidden())
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===6')
                    stored=page.evaluate('ruleFixture.state().registered[0]');self.assertEqual(stored['fixedCost']['aggregation'],'usage');self.assertEqual(stored['fixedCost']['frequency'],'monthly')
                    self.assertEqual(stored['mode'],'contains');self.assertIsNone(stored['cardId'])
                    page.evaluate("ruleFixture.openFixed('dated-fixed-demo')");self.assertEqual(aggregation.input_value(),'usage');self.assertTrue(page.locator('#rule-fixed-frequency').is_hidden())
                    aggregation.select_option('regular');self.assertTrue(page.locator('#rule-fixed-frequency').is_visible())
                    page.locator('#rule-save').click();page.wait_for_function('ruleFixture.state().ruleWrites===7')
                    self.assertNotIn('aggregation',page.evaluate('ruleFixture.state().registered[0].fixedCost'))
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_explicit_original_merchant_override_roundtrip(self):
        html=self.offline_document(import_workspace=True)
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850})
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const statement={provider:'rakuten',cardId:'rakuten-etc',sourceKind:'pdf',sourceName:'synthetic.pdf',billingMonth:'2026-10',paymentDate:'2026-10-27',statedTotal:2000,confirmation:'confirmed',warnings:[],rows:[{id:'row-1',usedOn:'2026-09-01',merchant:'ORIGINAL SHOP',amount:1000},{id:'row-2',usedOn:'2026-09-02',merchant:'ORIGINAL SHOP',amount:1000}]};
                      const rule={id:'demo-rule',pattern:'ORIGINAL SHOP',mode:'exact',displayName:'Display shop',cardId:null,enabled:true,priority:100,categoryId:'food'};
                      financeImportTest.prepare([{id:'saved-original',originalId:'synthetic-original',statement}],false,[rule]);financeImportTest.manage('saved-original');
                    }""")
                    fields=page.locator('#manage-rows input[aria-label="利用先"]');first=fields.first
                    self.assertEqual(fields.evaluate_all('xs=>xs.map(x=>x.value)'),['Display shop','Display shop'])
                    def edit_and_save(value):
                        if width>800:
                            first.fill(value);first.press('Tab');page.locator('#manage-save').click()
                        else:
                            page.locator('#manage-rows .manage-row-edit').first.click();dialog=page.locator('#manage-row-dialog')
                            dialog.get_by_role('textbox',name='利用先').fill(value);dialog.get_by_role('button',name='保存',exact=True).click()
                    if width<=800:
                        self.assertTrue(first.is_hidden())
                        page.locator('#manage-rows .manage-row-edit').first.click();dialog=page.locator('#manage-row-dialog')
                        dialog.get_by_role('textbox',name='利用先').fill('CANCELLED')
                        dialog.get_by_role('textbox',name='金額').fill('invalid');dialog.get_by_role('button',name='保存',exact=True).click()
                        self.assertTrue(dialog.get_by_role('alert').is_visible());self.assertTrue(dialog.is_visible());self.assertEqual(first.input_value(),'Display shop')
                        dialog.get_by_role('button',name='キャンセル').click();self.assertEqual(dialog.count(),0)
                        self.assertNotIn('merchantOverride',page.evaluate("financeImportTest.stored('saved-original').statement.rows[0]"))
                    edit_and_save('ORIGINAL SHOP')
                    page.wait_for_function("financeImportTest.stored('saved-original').statement.rows[0].merchantOverride==='ORIGINAL SHOP'")
                    page.evaluate("financeImportTest.manage('saved-original')")
                    self.assertEqual(fields.evaluate_all('xs=>xs.map(x=>x.value)'),['ORIGINAL SHOP','Display shop'])
                    saved=page.evaluate("financeImportTest.stored('saved-original').statement.rows")
                    self.assertEqual(saved[0]['merchant'],'ORIGINAL SHOP');self.assertNotIn('merchantOverride',saved[1]);self.assertEqual(saved[0]['amount'],1000)
                    # Explicitly selecting the rule name or clearing the field removes the override.
                    edit_and_save('Display shop')
                    page.wait_for_function("!('merchantOverride' in financeImportTest.stored('saved-original').statement.rows[0])")
                    edit_and_save('Personal label')
                    page.wait_for_function("financeImportTest.stored('saved-original').statement.rows[0].merchantOverride==='Personal label'")
                    edit_and_save('');self.assertEqual(first.input_value(),'Display shop')
                    page.wait_for_function("!('merchantOverride' in financeImportTest.stored('saved-original').statement.rows[0])")
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_manager_category_chip_opens_and_saves_rules(self):
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True)
        for width,theme in ((1100,'light'),(390,'dark'),(320,'light')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':850},has_touch=width<600,color_scheme=theme)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      await import('finance-fixture/main.js');
                      const statement={provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'pdf',sourceName:'synthetic.pdf',billingMonth:'2026-10',paymentDate:'2026-10-27',statedTotal:3000,confirmation:'confirmed',warnings:[],rows:[{id:'row-1',usedOn:'2026-09-01',merchant:'NEW SHOP',merchantOverride:'Personal label',amount:1000},{id:'row-2',usedOn:'2026-09-02',merchant:'NAME ONLY',amount:1000},{id:'row-3',usedOn:'2026-09-03',merchant:'CLASSIFIED SHOP',amount:1000}]};
                      const rule=(id,pattern,categoryId)=>({id,pattern,mode:'exact',displayName:'',cardId:null,enabled:true,priority:100,categoryId});
                      financeImportTest.rulesPicker([{id:'manager-demo',statement}],[rule('name-only','NAME ONLY',null),rule('classified-rule','CLASSIFIED SHOP','food')]);financeImportTest.manage('manager-demo',true);
                      document.documentElement.dataset.theme='THEME';
                    }""".replace('THEME',theme))
                    rows=page.locator('#manage-rows tr');chips=rows.locator('button.manage-rule-link');expect(chips).to_have_count(3)
                    self.assertTrue(chips.evaluate_all("xs=>xs.every(x=>{const r=x.getBoundingClientRect(),c=x.closest('.manage-merchant-control').getBoundingClientRect();return r.left>=c.left-2&&r.right<=c.right+2&&r.height>=20})"))
                    self.assertTrue(page.locator('body').evaluate('e=>e.scrollWidth<=window.innerWidth+2'))
                    only=page.locator('#manage-unclassified')
                    expect(only).to_have_attribute('aria-pressed','false')
                    only.click()
                    expect(chips).to_have_count(2)
                    page.get_by_role('button',name='利用先ルールを設定：NEW SHOP').click()
                    expect(page.locator('#rules-view')).to_be_visible();expect(page.locator('#rule-pattern')).to_have_value('NEW SHOP');expect(page.locator('#rule-card')).to_have_value('rakuten-mizuho');expect(page.locator('#rule-mode')).to_have_value('exact')
                    expect(page.locator('#rule-display-name')).to_have_value('');back=page.locator('#rule-back-fixed-costs')
                    expect(back).to_have_text('← 明細管理へ戻る')
                    self.assertGreaterEqual(back.bounding_box()['y'],page.locator('#rules-view .finance-page-heading').evaluate('h=>h.getBoundingClientRect().bottom'))
                    expect(page.locator('#rules-order,#rule-pattern-help')).to_have_count(0)
                    expect(page.locator('.rules-category-heading')).to_have_count(2)
                    expect(page.locator('.rules-category-heading').last).to_have_text('未分類')
                    expect(page.locator('#rules-list .rules-item .category-chip')).to_have_count(0)
                    def edit(name):
                        page.locator('.rules-item').filter(has_text=name).get_by_role('button',name='編集').click()
                        expect(back).to_be_visible()
                    edit('NAME ONLY')
                    edit('CLASSIFIED SHOP')
                    page.locator('#rule-add-source').click()
                    expect(page.locator('input[data-rule-alternative]')).to_have_value('NEW SHOP')
                    expect(page.locator('#rule-pattern')).to_have_value('CLASSIFIED SHOP')
                    page.locator('#rule-reset').click()
                    expect(back).to_be_visible()
                    back.click()
                    page.get_by_role('button',name='利用先ルールを設定：NEW SHOP').click()
                    page.evaluate('ruleFixture.pauseRule()')
                    page.locator('#rule-category').select_option('food')
                    page.locator('#rule-save').click()
                    page.wait_for_function('ruleFixture.rulePending()')
                    page.evaluate('ruleFixture.finishRule(true)')
                    expect(page.locator('#rule-save')).to_be_enabled()
                    expect(page.locator('#rule-pattern')).to_have_value('NEW SHOP')
                    expect(back).to_be_visible()
                    page.locator('#rule-category').select_option('food');page.locator('#rule-save').click()
                    page.wait_for_function('ruleFixture.state().ruleWrites===1')
                    expect(back).to_be_visible()
                    back.click()
                    expect(only).to_have_attribute('aria-pressed','true')
                    expect(chips).to_have_count(1)
                    only.click()
                    expect(page.locator('#manage-view')).to_be_visible();expect(page.get_by_role('button',name='利用先ルールを編集：NEW SHOP')).to_contain_text('食費')
                    self.assertEqual(rows.first.locator('input[aria-label="利用先"]').input_value(),'Personal label')
                    self.assertEqual(page.evaluate('ruleFixture.state().ruleWrites'),1)
                    page.get_by_role('button',name='利用先ルールを設定：NAME ONLY').click();expect(page.locator('#rules-editor-title')).to_have_text('ルールの編集');expect(page.locator('#rule-card')).to_have_value('')
                    self.assertIsNotNone(page.evaluate('ruleFixture.state().editBase'))
                    page.locator('#rule-category').select_option('food');page.locator('#rule-save').click()
                    page.wait_for_function('ruleFixture.state().ruleWrites===2')
                    back.click()
                    expect(page.locator('#manage-view')).to_be_visible()
                    state=page.evaluate('ruleFixture.state()');self.assertEqual(len(state['registered']),3);self.assertEqual(next(r for r in state['registered'] if r['id']=='name-only')['categoryId'],'food')
                    page.get_by_role('button',name='利用先ルールを編集：CLASSIFIED SHOP').click();expect(page.locator('#rule-category')).to_have_value('food')
                    page.locator('#rule-back-fixed-costs').click();expect(page.locator('#manage-view')).to_be_visible();self.assertEqual(page.evaluate('ruleFixture.state().ruleWrites'),2)
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_category_pending_input_saved_atomically_and_retried(self):
        from playwright.sync_api import expect
        html=self.offline_document(import_workspace=True)
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850})
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("async()=>{await import('finance-fixture/main.js');financeImportTest.rulesPicker([],[]);}")
                    page.evaluate('ruleFixture.beginCache()')
                    page.locator('#rules-category-jump').click();dialog=page.locator('#categories-dialog');name=dialog.locator('#rules-category-name');save=dialog.locator('#categories-dialog-save')
                    expect(save).to_be_disabled();name.fill('新規分類テスト');expect(save).to_be_disabled()
                    self.assertEqual(page.evaluate('ruleFixture.state().categoryWrites'),0)
                    page.evaluate('ruleFixture.finishCache()');expect(name).to_have_value('新規分類テスト');expect(save).to_be_enabled()
                    dialog.locator('#rules-category-color-picker').get_by_role('button',name='桃',exact=True).click()
                    save.click();expect(dialog).not_to_be_visible()
                    state=lambda:page.evaluate('ruleFixture.state()')
                    self.assertEqual(state()['categoryWrites'],1);self.assertEqual(next(c for c in state()['definitions'] if c['name']=='新規分類テスト')['color'],'pink')
                    self.assertFalse(any(c['name']=='新規分類テスト' for c in page.evaluate('ruleFixture.categoryBase().categoryDefinitions')))
                    page.locator('#rules-category-jump').click()
                    existing=dialog.get_by_role('combobox',name='新規分類テストの色');existing.select_option('green')
                    name.fill('新規分類テスト');expect(save).to_be_disabled();self.assertEqual(state()['categoryWrites'],1)
                    name.fill('一括分類テスト');expect(save).to_be_enabled();page.evaluate('ruleFixture.failCategory(true)');save.click()
                    expect(dialog.locator('#rules-category-status')).to_contain_text('fixture rejected');expect(dialog).to_be_visible()
                    attempt=page.evaluate('ruleFixture.categoryAttempt()');self.assertEqual(len(attempt['upserts']),2)
                    self.assertEqual(dialog.get_by_role('textbox',name='一括分類テストの名前').input_value(),'一括分類テスト')
                    expect(save).to_be_enabled();page.evaluate('ruleFixture.failCategory(false)');save.click();expect(dialog).not_to_be_visible()
                    self.assertEqual(page.evaluate('ruleFixture.categoryAttempt()'),attempt)
                    self.assertEqual(state()['categoryWrites'],2);self.assertEqual(next(c for c in state()['definitions'] if c['name']=='新規分類テスト')['color'],'green')
                    self.assertEqual(len([c for c in state()['definitions'] if c['name']=='一括分類テスト']),1)
                    page.evaluate('ruleFixture.beginCache()');page.locator('#rules-category-jump').click()
                    field=dialog.get_by_role('textbox',name='新規分類テストの名前');field.fill('保持する分類名');expect(save).to_be_disabled()
                    page.evaluate("()=>{const id=ruleFixture.state().definitions.find(c=>c.name==='新規分類テスト').id;ruleFixture.refreshCategory(id,{name:'REMOTE CATEGORY'});ruleFixture.finishCache();}")
                    expect(field).to_have_value('保持する分類名');expect(save).to_be_enabled();save.click()
                    expect(dialog.locator('#rules-category-status')).to_contain_text('カテゴリーが更新されました');expect(field).to_have_value('保持する分類名');self.assertEqual(state()['categoryWrites'],2)
                    dialog.locator('#categories-dialog-cancel').click();page.get_by_role('button',name='破棄する',exact=True).click();expect(dialog).not_to_be_visible();self.assertEqual(errors,[])
                finally:context.close()

    def test_merchant_rule_inflight_form_protection(self):
        html=self.offline_document(import_workspace=True)
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850})
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{await import('finance-fixture/main.js');financeImportTest.rulesPicker([],[{id:'rule-demo',pattern:'SHOP',mode:'exact',displayName:'',cardId:null,enabled:true,priority:100,categoryId:null}]);}""")
                    page.evaluate('ruleFixture.beginCache()')
                    page.locator('.rules-item').get_by_role('button',name='編集').click();field=page.locator('#rule-pattern');field.fill('UPDATED SHOP')
                    self.assertTrue(page.locator('#rule-save').is_disabled());self.assertTrue(page.evaluate('ruleFixture.dirty()'))
                    page.evaluate("ruleFixture.finishCache({pattern:'REMOTE SHOP'})")
                    self.assertEqual(field.input_value(),'UPDATED SHOP');self.assertFalse(page.locator('#rule-save').is_disabled())
                    page.locator('#rule-save').click()
                    self.assertEqual(page.evaluate('ruleFixture.state().ruleWrites'),0);self.assertEqual(field.input_value(),'UPDATED SHOP')
                    page.evaluate("ruleFixture.refreshRule('rule-demo',{pattern:'SHOP'})")
                    page.evaluate('''()=>{window.ruleListRenders=0;const list=document.getElementById('rules-list'),replace=list.replaceChildren.bind(list);list.replaceChildren=(...nodes)=>{window.ruleListRenders++;return replace(...nodes);};}''')
                    for fail in (True,False):
                        page.evaluate('ruleFixture.pauseRule()');page.locator('#rule-save').click();page.wait_for_function('ruleFixture.rulePending()')
                        self.assertTrue(page.locator('#rules-form').evaluate('e=>e.inert'))
                        self.assertTrue(field.evaluate('e=>{e.focus();return document.activeElement!==e}'));page.keyboard.type('LATE')
                        self.assertEqual(field.input_value(),'UPDATED SHOP')
                        renders_before=page.evaluate('window.ruleListRenders')
                        page.evaluate('fail=>ruleFixture.finishRule(fail)',fail)
                        page.wait_for_function('!document.getElementById("rules-form").inert')
                        self.assertEqual(page.evaluate('window.ruleListRenders')-renders_before,1)
                        self.assertFalse(page.locator('.rules-item').get_by_role('button',name='編集').is_disabled())
                        if fail:self.assertEqual(field.input_value(),'UPDATED SHOP');self.assertEqual(page.evaluate('ruleFixture.state().ruleWrites'),0)
                    self.assertEqual(page.evaluate('ruleFixture.state().registered[0].pattern'),'UPDATED SHOP');self.assertEqual(field.input_value(),'');self.assertEqual(errors,[])
                finally:context.close()

    def test_card_and_asset_inflight_form_protection(self):
        from playwright.sync_api import expect
        html=self.offline_document()
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850})
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      const {emptyAssets,validateRecurring,validateOneTime,validateCardPreferences}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');const {initCardSettings}=await import('finance-fixture/ui/card-settings.js');
                      let n=0;if(!crypto.randomUUID)Object.defineProperty(crypto,'randomUUID',{value:()=>`synthetic-save-${++n}`});
                      const data=emptyAssets(),writes=[];let pending=null;
                      const wait=()=>new Promise((resolve,reject)=>{pending={resolve,reject};});
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>[],
                        async setCardConfiguration(prefs,debits){await wait();data.cardPreferences=validateCardPreferences(prefs);data.cardDebitAccounts=debits;writes.push('card');},
                        async upsertRecurring(entry){await wait();data.recurring.push(validateRecurring(entry));writes.push('recurring');},
                        async upsertOneTime(entry){await wait();(data.oneTime??=[]).push(validateOneTime(entry));writes.push('once');}};
                      const show=id=>{for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!==id);};
                      show('settings-view');document.getElementById('settings-card-disclosure').open=true;
                      const cached=structuredClone(data);vault.unlocked=false;const cards=initCardSettings(()=>vault,()=>{},()=>vault.unlocked?null:cached),assets=initAssetsSettings(()=>vault,()=>[],()=>{});assets.render();
                      window.saveFixture={data,writes,show,refresh:()=>assets.render(),offline(){vault.unlocked=false;cards.render();},online(changed){vault.unlocked=true;if(changed)data.cardPreferences={'rakuten-mizuho':{name:'REMOTE CARD'}};cards.render();assets.render();},restore(){delete data.cardPreferences;cards.render();},pending:()=>!!pending,finish(fail){const gate=pending;pending=null;fail?gate.reject(Error('synthetic write failure')):gate.resolve();}};
                    }""")
                    def check_busy(form,field,save,after_fail=None):
                        original=field.input_value()
                        for fail in (True,False):
                            save.click();page.wait_for_function('saveFixture.pending()');self.assertTrue(form.evaluate('e=>e.inert'))
                            self.assertTrue(field.evaluate('e=>{e.focus();return document.activeElement!==e}'));page.keyboard.type('999')
                            self.assertEqual(field.input_value(),original)
                            if after_fail:after_fail()
                            page.evaluate('fail=>saveFixture.finish(fail)',fail);page.wait_for_function('(id)=>!document.getElementById(id).inert',arg=form.get_attribute('id'))
                            if fail:self.assertEqual(field.input_value(),original)
                    card=page.locator('#settings-card-form');panel=card.locator('.card-setting-item:visible');field=panel.get_by_label('表示名')
                    card_save=page.locator('#settings-card-save')
                    expect(field).to_be_enabled();expect(card_save).to_be_disabled();field.fill('CACHE CARD DRAFT')
                    page.evaluate('saveFixture.online(true)');expect(field).to_have_value('CACHE CARD DRAFT');expect(card_save).to_be_enabled()
                    card_save.click();expect(page.locator('#toast')).to_contain_text('カード設定が更新されました')
                    self.assertEqual(page.evaluate('saveFixture.writes'),[]);expect(field).to_have_value('CACHE CARD DRAFT')
                    page.get_by_role('button',name='編集内容を破棄').click();page.get_by_role('button',name='破棄する',exact=True).click()
                    page.evaluate('saveFixture.restore()');expect(field).to_have_value('')
                    card_save.click()
                    expect(page.locator('#toast')).to_contain_text('変更はありません。')
                    self.assertFalse(page.evaluate('saveFixture.pending()'));self.assertEqual(page.evaluate('saveFixture.writes'),[])
                    field.fill('TEMPORARY');field.fill('');card_save.click()
                    expect(page.locator('#toast')).to_contain_text('変更はありません。')
                    self.assertFalse(page.evaluate('saveFixture.pending()'));self.assertEqual(page.evaluate('saveFixture.writes'),[])
                    page.evaluate('saveFixture.offline()');field.fill('編集カード');expect(card_save).to_be_disabled()
                    page.evaluate('saveFixture.online(false)');expect(field).to_have_value('編集カード')
                    def card_switch_blocked():
                        radios=card.locator('input[name="card-setting-selected"]');self.assertTrue(radios.evaluate_all('xs=>xs.filter(x=>!x.checked).every(x=>{x.focus();return document.activeElement!==x})'))
                    check_busy(card,field,page.locator('#settings-card-save'),card_switch_blocked)
                    self.assertEqual(page.evaluate('Object.values(saveFixture.data.cardPreferences).find(x=>x.name).name'),'編集カード')
                    page.evaluate("saveFixture.show('assets-page');saveFixture.refresh()")
                    recurring=page.locator('#assets-recurring-form');name=page.locator('#assets-recurring-name');name.fill('定期入金テスト');page.locator('#assets-recurring-amount').fill('1234')
                    bank=page.get_by_role('spinbutton',name='楽天銀行の残高',exact=True)
                    def unrelated_edit():
                        self.assertFalse(bank.evaluate('e=>!!e.closest("[inert]")'));bank.fill('4567')
                        self.assertFalse(page.locator('#assets-once-toggle').evaluate('e=>e.disabled'))
                        self.assertTrue(page.locator('#assets-once-add').is_disabled())
                        self.assertTrue(page.get_by_role('button',name='楽天銀行の残高を保存').is_disabled())
                        page.evaluate('saveFixture.refresh()')
                        self.assertTrue(page.locator('#assets-once-add').is_disabled())
                    check_busy(recurring,name,page.locator('#assets-recurring-save'),unrelated_edit)
                    self.assertEqual(bank.input_value(),'4567');self.assertEqual(page.evaluate('saveFixture.data.recurring[0].amount'),1234);self.assertEqual(name.input_value(),'')
                    page.locator('#assets-once-add').click();dialog=page.locator('#assets-once-dialog');once=page.locator('#assets-once-form');amount=page.locator('#assets-once-amount')
                    page.locator('#assets-once-name').fill('単発振替テスト');amount.fill('2345')
                    check_busy(once,amount,page.locator('#assets-once-save'));expect(dialog).not_to_be_visible()
                    self.assertEqual(page.evaluate('saveFixture.data.oneTime[0].amount'),2345);self.assertEqual(page.evaluate('saveFixture.writes'),['card','recurring','once']);self.assertEqual(errors,[])
                finally:context.close()

    def test_once_quick_completion_preserves_record_and_draft(self):
        from playwright.sync_api import expect
        html=self.offline_document()
        for width in (1100,390,320):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},color_scheme='dark' if width==390 else 'light')
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets,validateOneTime}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const data=emptyAssets(),messages=[],writes=[];
                      const plan={id:'synthetic-plan',name:'貯金口座への振替',date:'2026-11-27',amount:10000,kind:'transfer',status:'planned',fromAccountId:'rakuten-bank',toAccountId:'cash-savings',categoryId:null};
                      data.oneTime=[structuredClone(plan),{...plan,id:'synthetic-done',name:'登録済み',status:'done'}];
                      let pending=null;
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>[],
                        async completeOneTime(entry){writes.push(structuredClone(entry));await new Promise((resolve,reject)=>{pending={resolve,reject};});data.oneTime=data.oneTime.map(x=>x.id===entry.id?validateOneTime({...entry,status:'done'}):x);}};
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='assets-page');
                      const ui=initAssetsSettings(()=>vault,()=>[],message=>messages.push(message));ui.render();
                      window.quickOnce={data,plan,messages,writes,pending:()=>!!pending,finish(fail){const gate=pending;pending=null;fail?gate.reject(Error('synthetic write failure')):gate.resolve();}};
                    }''')
                    row=page.locator('.assets-once-item').filter(has_text='貯金口座への振替');done=page.locator('.assets-once-item').filter(has_text='登録済み')
                    complete=row.get_by_role('button',name='実行済みにする',exact=True)
                    expect(complete).to_be_visible();expect(done.get_by_role('button',name='実行済みにする')).to_have_count(0)
                    self.assertTrue(row.evaluate('e=>e.scrollWidth<=e.clientWidth+1'))
                    self.assertTrue(row.locator('.assets-once-item-action').evaluate('e=>e.scrollWidth<=e.clientWidth+1'))
                    for button in row.get_by_role('button').all():
                        self.assertTrue(button.evaluate('e=>{const r=e.getBoundingClientRect(),p=e.closest(".assets-once-item").getBoundingClientRect();return r.left>=p.left-1&&r.right<=p.right+1;}'))
                    draft=page.locator('#assets-recurring-name');draft.fill('未保存の定期入金')
                    complete.click();page.wait_for_function('quickOnce.pending()');expect(complete).to_be_disabled()
                    expect(row.get_by_role('button',name='編集',exact=True)).to_be_disabled()
                    expect(done.get_by_role('button',name='削除',exact=True)).to_be_disabled()
                    complete.evaluate('e=>e.click()');self.assertEqual(page.evaluate('quickOnce.writes.length'),1)
                    expect(page.locator('#assets-once-dialog')).not_to_be_visible();expect(draft).to_have_value('未保存の定期入金')
                    page.evaluate('quickOnce.finish(true)');expect(complete).to_be_enabled();self.assertEqual(page.evaluate('quickOnce.data.oneTime[0].status'),'planned')
                    complete.click();page.wait_for_function('quickOnce.pending()');page.evaluate('quickOnce.finish(false)')
                    expect(complete).to_have_count(0);expect(row.locator('small')).to_contain_text('実行済み');expect(draft).to_have_value('未保存の定期入金')
                    self.assertTrue(page.evaluate("JSON.stringify(quickOnce.data.oneTime[0])===JSON.stringify({...quickOnce.plan,status:'done'})"))
                    self.assertEqual(page.evaluate('quickOnce.data.oneTime.length'),2);self.assertEqual(page.evaluate('quickOnce.messages'),['入出金を実行済みにしました。'])
                    expect(row.get_by_role('button',name='編集',exact=True)).to_be_visible();expect(row.get_by_role('button',name='削除',exact=True)).to_be_visible();self.assertEqual(errors,[])
                finally:context.close()

    def test_asset_new_account_defaults_and_mobile_recurring_scroll(self):
        from playwright.sync_api import expect
        html=self.offline_document()
        for width in (1100,390):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':760})
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate("""async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const data=emptyAssets();
                      data.recurring=[{id:'synthetic-recurring',name:'既存の定期入金',amount:1000,kind:'income',fromAccountId:null,toAccountId:'mizuho-bank',frequency:'monthly',dayOfMonth:20,monthOfYear:null,weekday:null,startOn:'2025-01-01',endOn:null,categoryId:null,enabled:true}];
                      data.oneTime=[{id:'synthetic-once',name:'既存の入金',amount:1000,kind:'income',fromAccountId:null,toAccountId:'cash-savings',date:new Date().toLocaleDateString('sv-SE'),status:'done',categoryId:null}];
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>[],async setBalanceWarningLimits(limits,base){window.warningSubmitted={limits,base:base?.document};},async upsertRecurring(entry,base){window.recurringSubmitted={entry,base:base?.document};},async upsertOneTime(entry,_funding,base){window.onceSubmitted={entry,base:base?.document};}};
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='assets-page');
                      const cached={assets:structuredClone(data),rules:{format:'finance-merchant-rules-v1',rules:[],categories:[],deleted:[],conflicts:[]},payrollConfigured:false};vault.unlocked=false;
                      const assets=initAssetsSettings(()=>vault,()=>[],()=>{},()=>{},()=>{},undefined,()=>vault.unlocked?null:cached);assets.render();window.assetEditFixture={data,render:()=>assets.render(),preserve:()=>assets.preserveRecoveryDrafts(),online(){vault.unlocked=true;assets.render();}};
                      window.recurringScrollCalls=[];const original=Element.prototype.scrollIntoView;
                      Element.prototype.scrollIntoView=function(options){if(this.id==='assets-recurring-form')recurringScrollCalls.push(options);return original.call(this,options);};
                    }""")
                    bank=page.get_by_role('spinbutton',name='楽天銀行の残高',exact=True)
                    expect(bank).to_be_enabled();bank.fill('4567')
                    page.evaluate("for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='settings-view')")
                    page.locator('#balance-warning-panel > summary').click()
                    threshold=page.locator('#balance-warning-rakuten-bank');threshold.fill('30000')
                    expect(page.locator('#balance-warning-form button[type=submit]')).to_be_disabled()
                    page.evaluate("for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='assets-page')")
                    expect(page.get_by_role('button',name='楽天銀行の残高を保存')).to_be_disabled()
                    expect(page.locator('#assets-recurring-list').get_by_role('button',name='削除')).to_be_disabled()
                    page.locator('#assets-recurring-list').get_by_role('button',name='編集').click()
                    page.locator('#assets-recurring-name').fill('CACHE RECURRING DRAFT')
                    expect(page.locator('#assets-recurring-save')).to_be_disabled()
                    page.locator('#assets-once-list').get_by_role('button',name='編集').click()
                    page.locator('#assets-once-name').fill('CACHE ONCE DRAFT')
                    expect(page.locator('#assets-once-save')).to_be_disabled()
                    page.evaluate("assetEditFixture.data.recurring[0].amount=2000;assetEditFixture.data.balanceWarningLimits={'rakuten-bank':10000};assetEditFixture.online();assetEditFixture.preserve()")
                    expect(page.locator('#assets-once-name')).to_have_value('CACHE ONCE DRAFT')
                    expect(page.locator('#assets-once-save')).to_be_enabled()
                    page.locator('#assets-once-save').click();page.wait_for_function('window.onceSubmitted')
                    self.assertEqual(page.evaluate('onceSubmitted.base.oneTime[0].amount'),1000)
                    self.assertEqual(page.evaluate('onceSubmitted.entry.name'),'CACHE ONCE DRAFT')
                    page.evaluate('delete window.onceSubmitted')
                    expect(bank).to_have_value('4567');expect(page.locator('#assets-recurring-name')).to_have_value('CACHE RECURRING DRAFT')
                    page.evaluate("for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='settings-view')")
                    expect(threshold).to_have_value('30000');page.locator('#balance-warning-form button[type=submit]').click()
                    expect(page.locator('#toast')).to_contain_text('編集対象が更新されました');self.assertFalse(page.evaluate('!!window.warningSubmitted'))
                    expect(threshold).to_have_value('30000');threshold.fill('0');page.evaluate('assetEditFixture.render()');expect(threshold).to_have_value('10000')
                    page.locator('#balance-warning-panel > summary').click();page.evaluate("for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='assets-page')")
                    page.locator('#assets-recurring-save').click()
                    expect(page.locator('#toast')).to_contain_text('編集対象が更新されました')
                    self.assertFalse(page.evaluate('!!window.recurringSubmitted'))
                    expect(page.locator('#assets-recurring-name')).to_have_value('CACHE RECURRING DRAFT')
                    page.locator('#assets-recurring-clear').click();bank.fill('')
                    page.evaluate('assetEditFixture.data.recurring[0].amount=1000;assetEditFixture.render();recurringScrollCalls.length=0')
                    kind=page.locator('#assets-recurring-kind');source=page.locator('#assets-recurring-from');destination=page.locator('#assets-recurring-to')
                    self.assertEqual(kind.input_value(),'income');self.assertEqual(destination.input_value(),'rakuten-bank')
                    kind.select_option('transfer');self.assertEqual(source.input_value(),'rakuten-bank');self.assertEqual(destination.input_value(),'cash-savings')
                    self.assertTrue(destination.locator('option[value="rakuten-bank"]').evaluate('e=>e.disabled'))
                    source.select_option('cash-savings');self.assertEqual(destination.input_value(),'')
                    self.assertTrue(destination.locator('option[value="cash-savings"]').evaluate('e=>e.disabled'));self.assertFalse(destination.locator('option[value="rakuten-bank"]').evaluate('e=>e.disabled'))
                    self.assertFalse(destination.evaluate('e=>e.checkValidity()'));destination.select_option('mizuho-bank');self.assertTrue(destination.evaluate('e=>e.checkValidity()'))
                    source.select_option('rakuten-bank');self.assertEqual(destination.input_value(),'mizuho-bank')
                    kind.select_option('income');self.assertEqual(destination.input_value(),'rakuten-bank');self.assertFalse(destination.locator('option[value="rakuten-bank"]').evaluate('e=>e.disabled'))
                    destination.select_option('cash-savings');page.locator('#assets-recurring-frequency').select_option('yearly');self.assertEqual(destination.input_value(),'cash-savings')
                    page.locator('#assets-recurring-clear').click();self.assertEqual(page.locator('.finance-confirm-dialog').count(),0);self.assertEqual(destination.input_value(),'rakuten-bank')
                    page.locator('#assets-recurring-list').get_by_role('button',name='編集').click();expect(destination).to_have_value('mizuho-bank')
                    self.assertEqual(page.evaluate('recurringScrollCalls.length'),int(width<=800))
                    if width<=800:self.assertEqual(page.evaluate('recurringScrollCalls[0].behavior'),'smooth')
                    page.evaluate("assetEditFixture.data.recurring[0].amount=2000;assetEditFixture.render();assetEditFixture.preserve()")
                    page.locator('#assets-recurring-frequency').select_option('weekly');self.assertEqual(destination.input_value(),'mizuho-bank')
                    page.locator('#assets-recurring-save').click();page.wait_for_function('window.recurringSubmitted')
                    self.assertEqual(page.evaluate('recurringSubmitted.base.recurring[0].amount'),1000)
                    self.assertEqual(page.evaluate('recurringSubmitted.entry.amount'),1000)
                    page.locator('#assets-once-add').click();once=page.locator('#assets-once-dialog');dest=once.locator('#assets-once-to');frm=once.locator('#assets-once-from')
                    self.assertEqual(dest.input_value(),'cash-savings');self.assertEqual(frm.input_value(),'rakuten-bank')
                    self.assertTrue(dest.locator('option[value="rakuten-bank"]').evaluate('e=>e.disabled'))
                    frm.select_option('cash-savings');self.assertEqual(dest.input_value(),'');self.assertFalse(dest.evaluate('e=>e.checkValidity()'))
                    self.assertTrue(dest.locator('option[value="cash-savings"]').evaluate('e=>e.disabled'));self.assertFalse(dest.locator('option[value="rakuten-bank"]').evaluate('e=>e.disabled'))
                    dest.select_option('mizuho-bank');frm.select_option('rakuten-bank');self.assertEqual(dest.input_value(),'mizuho-bank')
                    once.locator('input[name="assets-once-kind"][value="income"]').check();self.assertEqual(dest.input_value(),'rakuten-bank');self.assertFalse(dest.locator('option[value="rakuten-bank"]').evaluate('e=>e.disabled'))
                    dest.select_option('mizuho-bank');once.locator('#assets-once-name').fill('一時入力');self.assertEqual(dest.input_value(),'mizuho-bank')
                    once.locator('input[name="assets-once-kind"][value="expense"]').check();self.assertEqual(frm.input_value(),'rakuten-bank')
                    once.locator('input[name="assets-once-kind"][value="transfer"]').check();self.assertEqual(dest.input_value(),'cash-savings')
                    once.locator('#assets-once-cancel').click();page.locator('.finance-confirm-dialog').get_by_role('button',name='破棄する').click();expect(once).not_to_be_visible()
                    page.locator('#assets-once-list').get_by_role('button',name='編集').click();expect(dest).to_have_value('cash-savings')
                    page.evaluate("assetEditFixture.data.oneTime[0].amount=2000;assetEditFixture.render();assetEditFixture.preserve()")
                    once.locator('#assets-once-name').fill('編集後の入金');once.locator('#assets-once-save').click();page.wait_for_function('window.onceSubmitted')
                    self.assertEqual(page.evaluate('onceSubmitted.base.oneTime[0].amount'),1000)
                    self.assertEqual(page.evaluate('onceSubmitted.entry.amount'),1000)
                    self.assertEqual(errors,[])
                finally:context.close()

    def test_fixed_cost_payment_groups(self):
        html=self.offline_document()
        for width,theme in ((1100,'light'),(390,'dark'),(320,'light')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':850},color_scheme=theme,is_mobile=width<500,has_touch=width<500)
                try:
                    page=context.new_page();errors=[];page.set_default_timeout(6000)
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('(theme)=>{document.documentElement.dataset.theme=theme;}',theme)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initSubscriptions}=await import('finance-fixture/ui/subscriptions.js');
                      const {originalPaymentTerms}=await import('finance-fixture/fixed-costs/payment-history.js');
                      const now=new Date(),past=`${now.getFullYear()-1}-01-01`,future=`${now.getFullYear()+1}-01-01`,today=now.toLocaleDateString('sv-SE');
                      const assets=emptyAssets(),base={frequency:'monthly',dayOfMonth:1,monthOfYear:null,weekday:null,startOn:past,endOn:null,categoryId:null,priceKind:'fixed',pauses:[],note:''};
                      const card={...base,id:'card-cost',name:'カード月額',categoryId:'subscription',payment:'card',cardId:'smbc-nl',merchantKey:null,amount:1200,pricing:[{effectiveOn:past,amount:1200}],updatedAt:new Date().toISOString()};
                      const bank={...base,id:'bank-cost',name:'銀行年額',categoryId:'housing',kind:'expense',fromAccountId:'rakuten-bank',toAccountId:null,enabled:true,frequency:'yearly',monthOfYear:1,amount:24000,pricing:[{effectiveOn:past,amount:24000}]};
                      const moved={...bank,...base,id:'moved-cost',name:'支払方法変更',amount:300,pricing:[{effectiveOn:past,amount:300}]};
                      moved.paymentHistory=[{effectiveOn:past,...originalPaymentTerms(moved)},{effectiveOn:today,...originalPaymentTerms(card)}];
                      assets.recurring=[bank,moved,{...bank,id:'income',name:'定期入金',kind:'income',fromAccountId:null,toAccountId:'rakuten-bank'}];
                      assets.fixedCosts=[card,{...card,id:'cash-cost',name:'現金週額',categoryId:null,payment:'cash',cardId:null,frequency:'weekly',dayOfMonth:null,weekday:1,amount:120,pricing:[{effectiveOn:past,amount:120}]},
                        {...card,id:'scheduled',name:'開始予定',startOn:future,pricing:[{effectiveOn:future,amount:1200}]},
                        {...card,id:'paused',name:'一時停止',pauses:[{startOn:past,endOn:null}]},
                        {...card,id:'ended',name:'終了契約',endOn:past}];
                      const rules=[{id:'unknown',pattern:'UNKNOWN MERCHANT',mode:'exact',displayName:'未取得カード',cardId:'smbc-nl',enabled:true,priority:100,categoryId:'subscription',fixedCost:{frequency:'monthly',state:'active',startOn:past}}];
                      const categories=[{id:'subscription',name:'定期サービス',color:'pink'},{id:'housing',name:'光熱費',color:'teal'}];
                      const vault={unlocked:true};const source=()=>({assets,records:[],rules,categories,payroll:{ready:false,entries:[],syncedAt:null}});
                      let loading=true;const subs=initSubscriptions({source:()=>{throw Error('unexpected full read');},scopedSource:()=>loading?{source:null,status:'年度明細を取得中…'}:{source:source()},vault:()=>vault,onSaved:()=>{},openAccountSettings:()=>{},openCardRule:target=>{window.groupEdit=target;}});
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"],#assets-page'))node.classList.toggle('hidden',node.id!=='subscriptions-view');
                      subs.render();if(!document.getElementById('subscriptions-content').textContent.includes('年度明細を取得中'))throw Error('missing loading status');loading=false;subs.render();window.groupFixture={recolor(){categories[0].name='変更後カテゴリー';categories[0].color='green';subs.render();},removeBank(){assets.recurring=[];assets.fixedCosts=assets.fixedCosts.filter(x=>x.payment!=='cash');subs.render();},clear(){assets.recurring=[];assets.fixedCosts=[];rules.length=0;subs.render();}};
                    }''')
                    metrics=page.get_by_role('table',name='固定費の月額・年額換算')
                    self.assertEqual(page.locator('.fixed-cost-metrics').count(),1)
                    self.assertEqual(metrics.locator('thead th').all_inner_texts(),['支払方法','利用中の月額換算','利用中の年額換算'])
                    self.assertEqual(metrics.locator('tbody th').all_inner_texts(),['カード払い\n判明分','銀行・現金払い','全体\n判明分'])
                    self.assertEqual(metrics.locator('tbody td').all_inner_texts(),['1,500円','18,000円','2,520円','30,240円','4,020円','48,240円'])
                    total=metrics.locator('tbody tr.fixed-cost-total')
                    self.assertEqual(total.locator('th').inner_text(),'全体\n判明分')
                    self.assertTrue(metrics.evaluate('''t=>{
                      const [card,bank,total]=t.tBodies[0].rows;
                      const size=getComputedStyle(card.cells[1]).fontSize;
                      return [card,bank].every(row=>[...row.cells].every((cell,i)=>{
                        const style=getComputedStyle(total.cells[i]);
                        return style.fontSize===size && Number(style.fontWeight)>Number(getComputedStyle(cell).fontWeight);
                      }));
                    }'''))
                    self.assertTrue(metrics.evaluate("t=>t.scrollWidth<=t.clientWidth+1 && [...t.querySelectorAll('th,td')].every(c=>c.scrollWidth<=c.clientWidth+1)"))
                    self.assertTrue(metrics.evaluate("t=>[...t.tBodies[0].rows].every(r=>[...r.cells].every((c,i)=>Math.abs(c.getBoundingClientRect().left-t.tHead.rows[0].cells[i].getBoundingClientRect().left)<1))"))
                    groups=page.locator('.fixed-cost-group');self.assertEqual(groups.count(),2)
                    self.assertEqual(groups.locator('h2').all_inner_texts(),['カード払い（5件）','銀行・現金払い（2件）'])
                    self.assertEqual(set(groups.nth(0).locator('.fixed-cost-item-info > strong').all_inner_texts()),{'カード月額','支払方法変更','開始予定','一時停止','未取得カード'})
                    self.assertEqual(set(groups.nth(1).locator('.fixed-cost-item-info > strong').all_inner_texts()),{'銀行年額','現金週額'})
                    self.assertIn('未取得',groups.nth(0).locator('.fixed-cost-item').filter(has_text='未取得カード').inner_text())
                    for name,label,color in [('カード月額','定期サービス','#D767A4'),('未取得カード','定期サービス','#D767A4'),('銀行年額','光熱費','#2B9A9C')]:
                        item=groups.locator('.fixed-cost-item').filter(has=page.get_by_text(name,exact=True))
                        badge=item.locator('.category-chip');self.assertEqual(badge.inner_text(),label)
                        self.assertEqual(badge.evaluate("n=>n.style.getPropertyValue('--category-color')"),color)
                        self.assertTrue(badge.locator('.category-dot').is_visible())
                        self.assertTrue(badge.evaluate('n=>n.scrollWidth<=n.clientWidth+1 && n.getBoundingClientRect().width<n.parentElement.clientWidth'))
                    self.assertEqual(groups.locator('.fixed-cost-item').filter(has=page.get_by_text('現金週額',exact=True)).locator('.category-chip').count(),0)
                    page.evaluate('groupFixture.recolor()')
                    badge=groups.locator('.fixed-cost-item').filter(has=page.get_by_text('未取得カード',exact=True)).locator('.category-chip')
                    self.assertEqual(badge.inner_text(),'変更後カテゴリー');self.assertEqual(badge.evaluate("n=>n.style.getPropertyValue('--category-color')"),'#43A778')
                    self.assertEqual(page.locator('#subscriptions-content > .subscriptions-muted').count(),0)
                    self.assertTrue(groups.evaluate_all('xs=>xs.every(x=>x.scrollWidth<=x.clientWidth+1)'))
                    groups.nth(0).locator('.fixed-cost-item').filter(has_text='未取得カード').get_by_role('button',name='ルールを編集').click()
                    self.assertEqual(page.evaluate('groupEdit.rule.id'),'unknown')
                    page.get_by_role('button',name='終了済み 1').click();self.assertEqual(groups.count(),0)
                    self.assertEqual(page.locator('.fixed-cost-item-info > strong').all_inner_texts(),['終了契約'])
                    page.get_by_role('button',name='検出候補 0').click();self.assertEqual(groups.count(),0)
                    page.get_by_role('button',name='対象外 0').click();self.assertEqual(groups.count(),0)
                    page.get_by_role('button',name='登録済み 7').click();page.evaluate('groupFixture.removeBank()')
                    self.assertEqual(metrics.locator('tbody td').nth(2).inner_text(),'0円')
                    self.assertIn('登録済みの固定費はありません',groups.nth(1).inner_text())
                    page.evaluate('groupFixture.clear()');self.assertEqual(metrics.locator('tbody td').all_inner_texts(),['0円']*6)
                    self.assertEqual(groups.locator('.subscriptions-empty').count(),2);self.assertEqual(errors,[])
                finally:context.close()

    def test_fixed_cost_candidate_decision_feedback(self):
        html=self.offline_document()
        for width,theme in ((1100,'light'),(390,'dark'),(320,'light')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':760},color_scheme=theme)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initSubscriptions}=await import('finance-fixture/ui/subscriptions.js');
                      const d=new Date(),records=[];for(let i=4;i>=1;i--){const p=new Date(d.getFullYear(),d.getMonth()-i,1).toLocaleDateString('sv-SE').slice(0,7);records.push({id:'feedback-'+i,statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'synthetic',billingMonth:p,paymentDate:p+'-27',statedTotal:1200,confirmation:'confirmed',warnings:[],rows:[{id:'feedback-row-'+i,usedOn:p+'-02',merchant:'SYNTHETIC SERVICE',amount:1200}]}});}
                      const assets=emptyAssets(),writes=[];let release;
                      const vault={unlocked:true,async setCardRecurringDecision(key,decision){writes.push(decision);await new Promise((resolve,reject)=>release={resolve,reject});if(decision)(assets.cardRecurringDecisions??={})[key]=decision;else delete assets.cardRecurringDecisions[key];}};
                      const source=()=>({assets,records,rules:[],categories:[],payroll:{ready:false,entries:[],syncedAt:null}});
                      const subs=initSubscriptions({source,vault:()=>vault,onSaved:()=>{},openAccountSettings:()=>{},openCardRule:()=>{}});
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"],#assets-page'))node.classList.toggle('hidden',node.id!=='subscriptions-view');
                      document.getElementById('subscriptions-view').classList.remove('hidden');subs.selectCandidates();subs.render();
                      window.candidateFeedback={writes,ok:()=>release.resolve(),fail:()=>release.reject(Error('synthetic failure'))};
                    }''')
                    toast=page.locator('#toast');exclude=page.get_by_role('button',name='除外',exact=True)
                    exclude.click();self.assertTrue(exclude.is_disabled());self.assertEqual(toast.get_attribute('data-kind'),'working')
                    exclude.evaluate('b=>b.click()');self.assertEqual(page.evaluate('candidateFeedback.writes.length'),1)
                    page.evaluate('candidateFeedback.fail()');page.wait_for_function('document.querySelector("#toast").dataset.kind==="bad"');self.assertTrue(exclude.is_enabled())
                    exclude.click();page.evaluate('candidateFeedback.ok()');page.wait_for_function('document.querySelector("#toast").dataset.kind==="good"')
                    self.assertEqual(exclude.count(),0);page.get_by_role('button',name='対象外',exact=False).click()
                    restore=page.get_by_role('button',name='候補に戻す',exact=True);restore.click();self.assertTrue(restore.is_disabled());self.assertEqual(toast.get_attribute('data-kind'),'working')
                    restore.evaluate('b=>b.click()');self.assertEqual(page.evaluate('candidateFeedback.writes.length'),3)
                    page.evaluate('candidateFeedback.fail()');page.wait_for_function('document.querySelector("#toast").dataset.kind==="bad"');self.assertTrue(restore.is_enabled())
                    restore.click();page.evaluate('candidateFeedback.ok()');page.wait_for_function('document.querySelector("#toast").dataset.kind==="good"');self.assertEqual(restore.count(),0)
                    self.assertEqual(errors,[])
                    self.assertEqual(page.locator('.fixed-cost-registration-actions button').count(),2)
                    self.assertEqual(page.locator('.fixed-cost-registration-actions button').all_inner_texts(),['＋ カード払いを登録','＋ 銀行・現金を登録'])
                finally:context.close()

    def test_rule_fixed_cost_actual_price_and_candidate_navigation(self):
        html=self.offline_document()
        for width,theme in ((1100,'light'),(390,'dark'),(320,'light')):
            with self.subTest(width=width,theme=theme):
                context=self.browser.new_context(viewport={'width':width,'height':760},color_scheme=theme)
                try:
                    page=context.new_page();page.set_default_timeout(6000);errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initSubscriptions}=await import('finance-fixture/ui/subscriptions.js');
                      const {prepareCardFixedRule}=await import('finance-fixture/fixed-costs/rule-fixed-costs.js');
                      const d=new Date(),today=d.toLocaleDateString('sv-SE');
                      const records=[];for(let i=4;i>=1;i--){const p=new Date(d.getFullYear(),d.getMonth()-i,1).toLocaleDateString('sv-SE').slice(0,7);records.push({id:'candidate-'+i,statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'synthetic',billingMonth:p,paymentDate:p+'-27',statedTotal:1200,confirmation:'confirmed',warnings:[],rows:[{id:'candidate-row-'+i,usedOn:p+'-02',merchant:'SYNTHETIC SERVICE',amount:1200}]}});}
                      const rules=[{id:'synthetic-rule',pattern:'SYNTHETIC SERVICE',mode:'exact',displayName:'合成サービス',cardId:null,enabled:true,priority:100,categoryId:'food'}];
                      const assets=emptyAssets(),source=()=>({assets,records,rules,categories:[{id:'food',name:'食費'},{id:'transport',name:'交通費'}],payroll:{ready:false,entries:[],syncedAt:null}});
                      let online=false;const subs=initSubscriptions({source,vault:()=>online?{unlocked:true}:null,onSaved:()=>{},openAccountSettings:()=>{},openCardRule:target=>{window.ruleTarget=target??{};if(target?.candidate&&online){const draft=prepareCardFixedRule(source(),today,target);rules[0]={...draft.rule,fixedCost:draft.fixed};subs.render();}}});
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"],#assets-page'))node.classList.toggle('hidden',node.id!=='subscriptions-view');
                      document.getElementById('subscriptions-view').classList.remove('hidden');subs.selectCandidates();subs.render();
                      window.fixedRuleTest={connect:()=>{online=true;subs.render();},show:()=>{subs.render();},change:()=>{const last=records.at(-1);last.statement.statedTotal=2500;last.statement.rows[0].amount=2500;subs.render();},switchCard:()=>{const p=today.slice(0,7);rules[0].mode='prefix';rules.push({id:'specific-amazon-rule',pattern:'SYNTHETIC SERVICE NEW',mode:'exact',displayName:'新カード',cardId:'amazon',enabled:true,priority:100,categoryId:'transport'});records.push({id:'card-change',statement:{provider:'smbc',cardId:'amazon',sourceKind:'paste',sourceName:'synthetic',billingMonth:p,paymentDate:p+'-27',statedTotal:3200,confirmation:'confirmed',warnings:[],rows:[{id:'card-change-row',usedOn:today,merchant:'SYNTHETIC SERVICE NEW',amount:3200}]}});subs.render();},usage(){
                        rules.splice(1);rules[0].fixedCost={...rules[0].fixedCost,aggregation:'usage'};
                        records.splice(0);for(let i=3;i>=1;i--){const p=new Date(d.getFullYear(),d.getMonth()-i,1).toLocaleDateString('sv-SE').slice(0,7);const count=i===3?4:i===2?0:3;const rows=Array.from({length:count},(_,j)=>({id:'usage-'+i+'-'+j,usedOn:p+'-0'+(j+1),merchant:'SYNTHETIC SERVICE '+j,amount:500}));if(!count)rows.push({id:'other-'+i,usedOn:p+'-02',merchant:'OTHER',amount:100});records.push({id:'usage-record-'+i,statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'synthetic',billingMonth:p,paymentDate:p+'-27',statedTotal:rows.reduce((n,r)=>n+r.amount,0),confirmation:'confirmed',warnings:[],rows}});}subs.render();
                      }};
                    }''')
                    self.assertTrue(page.get_by_role('button',name='除外',exact=True).is_disabled())
                    page.get_by_role('button',name='登録',exact=True).click()
                    self.assertEqual(page.evaluate('window.ruleTarget.candidate.cardId'),'smbc-nl')
                    page.evaluate('fixedRuleTest.connect()');page.get_by_role('button',name='登録',exact=True).click()
                    page.get_by_role('button',name='登録済み',exact=False).click()
                    item=page.locator('.fixed-cost-item').filter(has_text='合成サービス')
                    self.assertIn('1,200',item.inner_text());self.assertIn('食費',item.inner_text())
                    item.get_by_role('button',name='ルールを編集').click()
                    self.assertEqual(page.evaluate('window.ruleTarget.rule.id'),'synthetic-rule');self.assertIsNone(page.evaluate('window.ruleTarget.rule.cardId'))
                    self.assertEqual(page.locator('.fixed-cost-dialog[open]').count(),0)
                    page.evaluate('window.fixedRuleTest.change()');self.assertIn('2,500',item.inner_text())
                    page.evaluate('window.fixedRuleTest.switchCard()');self.assertIn('3,200',item.inner_text());self.assertIn('Amazonカード',item.inner_text());self.assertIn('交通費',item.inner_text());self.assertEqual(item.count(),1)
                    self.assertIn('3,200',page.locator('.fixed-cost-conversion tbody tr:last-child').inner_text())
                    page.evaluate("""()=>{
                      // Keep the same management UI and switch this rule to usage aggregation.
                      fixedRuleTest.usage();
                    }""")
                    self.assertIn('利用実績',item.inner_text());self.assertIn('1,500',item.inner_text());self.assertIn('3件',item.inner_text());self.assertIn('0円（0件）',item.inner_text());self.assertIn('月額見込み',item.inner_text());self.assertIn('1,167',page.locator('.fixed-cost-conversion tbody tr:last-child').inner_text())
                    self.assertTrue(item.evaluate('e=>e.scrollWidth<=e.clientWidth+1'))
                    self.assertEqual(errors,[])
                finally:
                    context.close()

    def test_future_fixed_cost_initial_terms_correction(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[];page.set_default_timeout(6000)
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets,validateAssets}=await import('finance-fixture/cloud/assets.js');
                      const {applyContractEdit}=await import('finance-fixture/fixed-costs/contract-edit.js');
                      const {initSubscriptions}=await import('finance-fixture/ui/subscriptions.js');
                      const {CloudWriteUncertainError}=await import('finance-fixture/cloud/live-vault.js');
                      const now=new Date(),today=now.toLocaleDateString('sv-SE'),start=`${now.getFullYear()+1}-01-01`;
                      let data=emptyAssets();data.recurring=[{id:'future-contract-demo',kind:'expense',name:'開始前テスト',amount:1000,fromAccountId:'rakuten-bank',toAccountId:null,frequency:'monthly',dayOfMonth:5,monthOfYear:null,weekday:null,startOn:start,endOn:null,categoryId:null,enabled:true}];
                      const writes=[];let lost=false,recovery;
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],registerSettingsDraftRecovery(e,d,l,valid,committed,settled){recovery={valid,committed,settled};return true;},async editContract(expected,edit){
                        if(JSON.stringify(expected)!==JSON.stringify([...data.recurring,...(data.fixedCosts??[])].find(x=>x.id===expected.id)))throw Error('stale contract');
                        const entry=applyContractEdit(expected,edit,today);const next=structuredClone(data);
                        next.recurring=next.recurring.filter(x=>x.id!==entry.id);next.fixedCosts=(next.fixedCosts??[]).filter(x=>x.id!==entry.id);
                        if('kind' in entry)next.recurring.push(entry);else next.fixedCosts.push(entry);
                        if(edit.payment)next.format='finance-assets-v2';data=validateAssets(next);writes.push({edit:structuredClone(edit),entry:structuredClone(entry)});if(lost){lost=false;throw new CloudWriteUncertainError('synthetic lost response',null);}
                      }};
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"],#assets-page'))node.classList.toggle('hidden',node.id!=='subscriptions-view');
                      const source=()=>({assets:vault.assetSettings(),records:[],rules:[],categories:[],payroll:{ready:false,entries:[],syncedAt:null}});
                      const ui=initSubscriptions({source,vault:()=>vault,onSaved:()=>{},openAccountSettings:()=>{}});ui.render();window.initialCost={ui,writes,start,lose:()=>{lost=true;},recover:()=>{if(recovery.valid())recovery.committed();else recovery.settled('committed',{document:structuredClone(data),owner:vault,ref:null,guard:()=>{}});}};
                    }''')
                    cost=page.locator('.fixed-cost-item').filter(has_text='開始前テスト');cost.get_by_role('button',name='詳細・編集').click()
                    form=page.locator('.fixed-cost-form');date=form.locator('[name="paymentDate"]');start=page.evaluate('initialCost.start')
                    self.assertTrue(form.locator('[name="startOn"]').evaluate('e=>e.readOnly'))
                    form.locator('[name="method"]').select_option('card');form.locator('[name="cardId"]').select_option('smbc-nl');form.locator('[name="merchant"]').fill('SYNTHETIC SERVICE')
                    self.assertEqual(date.input_value(),start);self.assertEqual(date.get_attribute('min'),start)
                    form.locator('[name="amount"]').fill('2300');form.get_by_role('button',name='保存',exact=True).click();page.wait_for_function('initialCost.writes.length===1')
                    saved=page.evaluate('initialCost.writes[0].entry');self.assertEqual(saved['id'],'future-contract-demo');self.assertEqual(saved['payment'],'card');self.assertEqual(saved['amount'],2300);self.assertNotIn('paymentHistory',saved)
                    cost.get_by_role('button',name='詳細・編集').click();form.locator('[name="method"]').select_option('bank');form.locator('[name="accountId"]').select_option('mizuho-bank')
                    self.assertEqual(date.input_value(),start);form.get_by_role('button',name='保存',exact=True).click();page.wait_for_function('initialCost.writes.length===2')
                    saved=page.evaluate('initialCost.writes[1].entry');self.assertEqual(saved['kind'],'expense');self.assertEqual(saved['fromAccountId'],'mizuho-bank');self.assertEqual(saved['id'],'future-contract-demo');self.assertNotIn('paymentHistory',saved)
                    # A committed-but-unacknowledged price edit must not keep the old contract baseline.
                    cost.get_by_role('button',name='詳細・編集').click();form.locator('[name="amount"]').fill('2500')
                    page.evaluate('initialCost.lose()');form.get_by_role('button',name='保存',exact=True).click()
                    page.get_by_role('button',name='保存結果を確認',exact=True).wait_for()
                    form.locator('[name="amount"]').fill('2600');page.evaluate('initialCost.recover()')
                    self.assertEqual(form.locator('[name="amount"]').input_value(),'2600')
                    form.get_by_role('button',name='保存',exact=True).click();page.wait_for_function('initialCost.writes.length===4')
                    saved=page.evaluate('initialCost.writes[3].entry');self.assertEqual(saved['id'],'future-contract-demo');self.assertEqual(saved['amount'],2600);self.assertEqual(errors,[])
                finally:context.close()

    def test_future_point_rate_revision_and_cancellation(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[];page.set_default_timeout(6000)
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html,timeout=30000)
                    page.evaluate('''async()=>{
                      const {emptyAssets,validateCardPreferences}=await import('finance-fixture/cloud/assets.js');
                      const {initCardSettings}=await import('finance-fixture/ui/card-settings.js');
                      const {CloudWriteUncertainError}=await import('finance-fixture/cloud/live-vault.js');
                      const now=new Date(),future=`${now.getFullYear()+2}-01-01`,earlier=`${now.getFullYear()+1}-01-01`;
                      const data=emptyAssets();data.cardPreferences={'rakuten-mizuho':{pointRatePercent:1,pointRateHistory:[{effectiveOn:'1900-01-01',ratePercent:2},{effectiveOn:future,ratePercent:1}]}};
                      const writes=[];let lost=false,recovery;const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],registerSettingsDraftRecovery(e,d,l,valid,committed,settled){recovery={valid,committed,settled};return true;},async setCardConfiguration(prefs,debits,base){if(base&&JSON.stringify(base.document.cardPreferences)!==JSON.stringify(data.cardPreferences))throw Error('stale rate base');data.cardPreferences=validateCardPreferences(prefs);data.cardDebitAccounts=debits;writes.push(structuredClone(data.cardPreferences));if(lost){lost=false;throw new CloudWriteUncertainError('synthetic lost response',null);}}};
                      for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"],#assets-page'))node.classList.toggle('hidden',node.id!=='settings-view');
                      document.getElementById('settings-card-disclosure').open=true;
                      const ui=initCardSettings(()=>vault,()=>{});window.pointSchedule={writes,future,earlier,ui,lose:()=>{lost=true;},recover:()=>{if(recovery.valid())recovery.committed();else recovery.settled('committed',{document:structuredClone(data),owner:vault,ref:null,guard:()=>{}});}};
                    }''')
                    page.locator('input[name="card-setting-selected"][value="rakuten-mizuho"]').check()
                    panel=page.locator('.card-setting-item:visible');date=panel.locator('.card-setting-rate-edit input[type=date]');operation=panel.get_by_label('変更予定の操作')
                    original_date=date.input_value();date.fill(page.evaluate('pointSchedule.earlier'));self.assertTrue(page.evaluate('pointSchedule.ui.isDirty()'))
                    date.fill(original_date);self.assertFalse(page.evaluate('pointSchedule.ui.isDirty()'))
                    earlier=page.evaluate('pointSchedule.earlier');date.fill(earlier)
                    self.assertTrue(page.evaluate('pointSchedule.ui.isDirty()'))
                    page.locator('#settings-card-save').click()
                    page.wait_for_function('pointSchedule.writes.length===1')
                    saved=page.evaluate("pointSchedule.writes[0]['rakuten-mizuho']")
                    self.assertEqual(saved['pointRateHistory'][-1],{'effectiveOn':earlier,'ratePercent':1})
                    operation.select_option('cancel');self.assertTrue(date.is_disabled())
                    page.locator('#settings-card-save').click();page.wait_for_function('pointSchedule.writes.length===2')
                    saved=page.evaluate("pointSchedule.writes[1]['rakuten-mizuho']")
                    self.assertEqual(saved['pointRatePercent'],2);self.assertEqual(len(saved['pointRateHistory']),1)
                    self.assertEqual(panel.get_by_label('変更予定の操作').count(),0)
                    rate=panel.locator('.card-setting-rate-edit input[type=number]')
                    date.fill(page.evaluate('pointSchedule.future'));rate.fill('1.5');page.evaluate('pointSchedule.lose()')
                    page.locator('#settings-card-save').click();page.get_by_role('button',name='保存結果を確認',exact=True).wait_for()
                    rate.fill('1.7');page.evaluate('pointSchedule.recover()')
                    self.assertEqual(rate.input_value(),'1.7');self.assertEqual(operation.input_value(),'replace')
                    page.locator('#settings-card-save').click();page.wait_for_function('pointSchedule.writes.length===4')
                    saved=page.evaluate("pointSchedule.writes[3]['rakuten-mizuho']");self.assertEqual(saved['pointRatePercent'],1.7);self.assertEqual(len(saved['pointRateHistory']),2);self.assertEqual(errors,[])
                finally:context.close()

    def test_manual_salary_summary_and_actual_replacement(self):
        from datetime import datetime, timezone
        from playwright.sync_api import expect
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort())
                    page.set_content(html)
                    page.evaluate('''async()=>{
                      for(const view of document.querySelectorAll('.workspace .content > :is(section,div)[id$="-view"]'))view.classList.toggle('hidden',view.id!=='summary-view');
                      const pay=(id,job,amount)=>({id,employerId:job,job,paidOn:'2026-11-27',payPeriod:'2026-11',netPay:amount,grossPay:null,taxablePay:null,currency:'JPY',kind:'salary',revision:1});
                      const rec=(id,name,amount)=>({id,name,amount,kind:'income',fromAccountId:null,toAccountId:'rakuten-bank',frequency:'monthly',dayOfMonth:27,monthOfYear:null,weekday:null,startOn:'2026-11-01',endOn:null,categoryId:null,enabled:true});
                      window.salarySource={records:[],rules:[],categories:[],assets:{nisaCardRule:null,recurring:[rec('main-plan','本業給与',190000),rec('side-plan','副業給与',20000)],oneTime:[],snapshots:[],payrollDepositAccount:'rakuten-bank',cardNoUseMonths:['2026-11']},payroll:{ready:true,syncedAt:1000,entries:[pay('actual-main','main',190000)]},currentPeriod:'2026-11'};
                      const ui=await import('finance-fixture/ui/monthly-summary.js');
                      window.salarySummary=ui.initMonthlySummary({source:()=>window.salarySource,openRecord:()=>{},openDrilldown:()=>{}});
                      window.salarySummary.setPeriod('2026-11');
                      window.addActualSide=()=>{window.salarySource.payroll.entries.push(pay('actual-side','side',23000));window.salarySummary.render();};
                    }''')
                    metric=page.locator('#monthly-content .monthly-metric').first
                    self.assertEqual(metric.locator('.monthly-metric-label').inner_text(),'収入')
                    self.assertIn('210,000円',metric.inner_text())
                    self.assertIn('入金予定含む',metric.inner_text())
                    self.assertNotIn('給与見込みを含む',metric.inner_text())
                    # The KPI shares the home role totals; individual planned entries remain in the detailed breakdown.
                    incomes=page.locator('#monthly-content .monthly-panel').filter(has=page.get_by_role('heading',name='収入内訳',exact=True))
                    planned=incomes.locator('.monthly-line').filter(has_text='副業給与')
                    self.assertEqual(planned.count(),1)
                    self.assertIn('入金予定',planned.inner_text())
                    self.assertEqual(planned.locator('strong').inner_text(),'20,000円')
                    self.assertEqual(metric.locator('.income-metric-amount').all_text_contents(),['190,000円','20,000円'])
                    page.evaluate('window.addActualSide()')
                    self.assertIn('213,000円',metric.inner_text())
                    self.assertEqual(metric.locator('.income-metric-amount').all_text_contents(),['190,000円','23,000円'])
                    self.assertNotIn('入金予定含む',metric.inner_text())
                    self.assertEqual(planned.count(),0)
                    actual=incomes.locator('.monthly-line').filter(has_text='副業 · 給与')
                    self.assertEqual(actual.count(),1)
                    self.assertEqual(actual.locator('strong').inner_text(),'23,000円')
                    self.assertNotIn('定期入金',metric.inner_text())
                    self.assertNotIn('給与実績と重なる定期収入',page.locator('#monthly-content').inner_text())
                    page.clock.set_fixed_time(datetime(2026,11,20,3,tzinfo=timezone.utc))
                    page.evaluate("""()=>{const s=salarySource;s.assets.snapshots=[{id:'synthetic-bank',accountId:'rakuten-bank',balance:100000,observedAt:'2026-11-16T00:00:00Z'}];s.assets.payrollDepositAccount='mizuho-bank';s.payroll={ready:false,syncedAt:null,entries:[]};salarySummary.render();}""")
                    expect(page.locator('.monthly-bank-notice')).to_have_count(0)
                    page.evaluate("salarySource.assets.payrollDepositAccount='rakuten-bank';salarySummary.render()")
                    expect(page.locator('.monthly-bank-notice')).to_contain_text('給与データが未取得')
                    page.evaluate("salarySource.assets.snapshots[0].observedAt='2026-11-30T00:00:00Z';salarySummary.render()")
                    expect(page.locator('.monthly-bank-notice')).to_have_count(0)
                    self.assertFalse(errors,errors)
                finally:
                    context.close()

    def test_month_summary_ranking_uses_real_drilldown_filter(self):
        context=self.browser.new_context(viewport={'width':1100,'height':850})
        page=context.new_page();errors=[];page.set_default_timeout(6000)
        page.on('pageerror',lambda exc:errors.append(str(exc)))
        try:
            page.route('**/*',lambda route:route.abort());page.set_content(self.offline_document(),timeout=30000)
            page.evaluate("()=>{for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='summary-view');}")
            page.evaluate('''async()=>{
              const row=(id,merchant,amount)=>({id,usedOn:'2026-10-09',merchant,amount});
              const rows=[row('food-1','MARKET',2500),row('software-1','CLOUD',900),row('unknown','OTHER',100)];
              const rec={id:'statement-1',statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'synthetic',paymentDate:'2026-11-27',billingMonth:'2026-10',statedTotal:3500,confirmation:'confirmed',warnings:[],rows}};
              window.fixtures={records:[rec],rules:[
                {id:'r-food',pattern:'MARKET',mode:'contains',displayName:'スーパー',cardId:null,enabled:true,priority:100,categoryId:'food'},
                {id:'r-app',pattern:'CLOUD',mode:'contains',displayName:'クラウド',cardId:null,enabled:true,priority:100,categoryId:'digital'},
              ],categories:[{id:'food',name:'食費',color:'orange'},{id:'digital',name:'サブスク',color:'violet'}],
              assets:{nisaCardRule:null,recurring:[],oneTime:[],snapshots:[]},payroll:{ready:false,syncedAt:null,entries:[]},currentPeriod:'2026-11'};
              window.navigationCalls=[];
              const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
              const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
              fixtures.assets={...emptyAssets(),...fixtures.assets};
              const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(fixtures.assets),captureAssetEditBase:()=>({document:structuredClone(fixtures.assets),ref:null,guard:()=>{}}),merchantRules:()=>fixtures.rules,fixedCostMigrations:()=>[],readonlyRecords:()=>fixtures.records};
              const assetsUi=initAssetsSettings(()=>vault,()=>fixtures.categories,()=>{});
              window.showSummary=()=>{for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='summary-view');};
              const ui=await import('finance-fixture/ui/monthly-summary.js');
              window.monthlyE2E=ui.initMonthlySummary({source:()=>window.fixtures,openRecord:(id,billingMonth)=>window.recordTarget={id,billingMonth},openDrilldown:request=>window.navigationCalls.push(request),openOneTime:id=>{
                for(const node of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))node.classList.toggle('hidden',node.id!=='assets-page');
                assetsUi.render();
                if(!assetsUi.openOneTime(id))throw Error('could not open one-time expense');window.oneTimeTarget=id;
              },openRecurring:id=>window.recurringTarget=id,openFixedCost:id=>window.fixedCostTarget=id});
              window.monthlyE2E.setPeriod('2026-11');
            }''')
            page.locator('#monthly-content button.monthly-link').filter(has_text='請求月').first.click()
            self.assertEqual(page.evaluate('window.recordTarget'),{'id':'statement-1','billingMonth':'2026-10'})
            from playwright.sync_api import expect
            chart=page.locator('#monthly-content .category-chart')
            expect(chart.locator('circle')).to_have_count(3)
            expect(chart.locator('.category-chart-total')).to_have_text('3,500円')
            expect(chart.locator('.category-chart-row').filter(has_text='食費')).to_contain_text('71.4%')
            # The insights grid owns the spacing; a stacked card must not add its margin again.
            for width in (390, 850, 900, 901, 1100):
                with self.subTest(insights_width=width):
                    page.set_viewport_size({'width':width,'height':850})
                    geometry=page.locator('.monthly-insights').evaluate("""grid=>{
                      const [first,second]=Array.from(grid.children,e=>e.getBoundingClientRect());
                      const style=getComputedStyle(grid);
                      return {x:second.left-first.right,y:second.top-first.bottom,
                        top:second.top-first.top,gap:parseFloat(style.rowGap),
                        outer:parseFloat(style.marginBottom)};
                    }""")
                    if width<=900:
                        self.assertAlmostEqual(geometry['y'],14,delta=1)
                    else:
                        self.assertAlmostEqual(geometry['x'],14,delta=1)
                        self.assertAlmostEqual(geometry['top'],0,delta=1)
                    self.assertEqual(geometry['gap'],14)
                    self.assertEqual(geometry['outer'],17)
            page.set_viewport_size({'width':1100,'height':850})
            page.get_by_role('button',name='食費（1件）').click()
            call=page.evaluate('window.navigationCalls.at(-1)')
            self.assertEqual(call,{'dimension':'category','value':'food','label':'食費','periods':['2026-11']})
            page.evaluate('''async()=>{
              const {analysisDrilldownBreakdown}=await import('finance-fixture/ui/analysis-drilldown.js');
              window.lastBreakdown=analysisDrilldownBreakdown(window.fixtures,window.navigationCalls.at(-1));
            }''')
            self.assertEqual(page.evaluate('window.lastBreakdown.total'),2500)
            page.get_by_role('button',name='1. スーパー（1件）').click()
            call=page.evaluate('window.navigationCalls.at(-1)')
            self.assertEqual(call,{'dimension':'merchant','value':'スーパー','label':'スーパー','periods':['2026-11']})
            page.evaluate('''async()=>{
              const {categoryChart}=await import('finance-fixture/ui/category-chart.js');
              const chart=categoryChart([{id:'food',name:'食費',color:'orange',amount:2000},{id:'refund',name:'返金',color:'violet',amount:-500},{id:'zero',name:'ゼロ',color:null,amount:0}],()=>{},false);
              chart.id='category-refund-fixture';document.querySelector('#monthly-content').append(chart);
            }''')
            refund=page.locator('#category-refund-fixture')
            expect(refund.locator('circle')).to_have_count(1)
            expect(refund.locator('.category-chart-total')).to_have_text('2,000円')
            expect(refund.locator('.category-chart-row').filter(has_text='返金')).to_contain_text('−500円')
            expect(refund.locator('.category-chart-note')).to_contain_text('割合から除外')
            page.evaluate("""()=>{
              fixtures.assets.oneTime=[{id:'synthetic-expense',name:'BANK ONLY',date:'2026-11-03',amount:400,kind:'expense',status:'done',fromAccountId:'rakuten-bank',toAccountId:null,categoryId:null}];
              fixtures.records[0].statement.rows=fixtures.records[0].statement.rows.filter(row=>row.id!=='unknown');
              fixtures.records[0].statement.statedTotal=3400;monthlyE2E.render();
            }""")
            expect(page.locator('#monthly-content').get_by_text('未分類の内訳：カード 0件・カード以外 1件',exact=True)).to_be_visible()
            expect(page.locator('#monthly-content .category-chart').get_by_text('未分類（1件）',exact=True)).to_be_visible()
            expect(page.locator('#monthly-content .category-details').get_by_role('button',name='カード明細を確認')).to_have_count(0)
            expect(page.locator('#monthly-content').get_by_role('button',name='11/3 BANK ONLY（単発支出）',exact=True)).to_be_visible()
            page.get_by_role('button',name='未分類（1件）').click()
            self.assertEqual(page.evaluate('window.oneTimeTarget'),'synthetic-expense')
            dialog=page.locator('#assets-once-dialog')
            expect(dialog).to_be_visible()
            expect(dialog.locator('#assets-once-name')).to_have_value('BANK ONLY')
            expect(dialog.locator('#assets-once-category')).to_have_value('')
            dialog.locator('#assets-once-cancel').click();page.evaluate('showSummary()')
            page.locator('#monthly-content .category-details').get_by_role('button',name='11/3 BANK ONLY（単発支出）').click()
            expect(dialog).to_be_visible()
            dialog.locator('#assets-once-cancel').click();page.evaluate('showSummary()')
            page.evaluate("""()=>{fixtures.records[0].statement.rows.push({id:'unknown',usedOn:'2026-10-09',merchant:'OTHER',amount:100});fixtures.records[0].statement.statedTotal=3500;monthlyE2E.render();}""")
            expect(page.locator('#monthly-content').get_by_text('未分類の内訳：カード 1件・カード以外 1件',exact=True)).to_be_visible()
            page.locator('#monthly-content .category-chart').get_by_role('button',name='未分類（2件）').click()
            page.locator('#monthly-content .category-details').get_by_role('button',name='カード明細を確認').click()
            self.assertEqual(page.evaluate('window.navigationCalls.at(-1).value'),'__unclassified')
            page.evaluate("""()=>{fixtures.assets.oneTime[0].categoryId='food';monthlyE2E.render();}""")
            page.get_by_role('button',name='食費（2件）').click()
            detail=page.locator('#monthly-content .category-details')
            expect(detail).to_contain_text('BANK ONLY')
            expect(detail).to_contain_text('2,900円')
            expect(detail.locator('.monthly-muted')).to_have_count(0)
            detail.get_by_role('button',name='カード明細を確認').click()
            self.assertEqual(page.evaluate('window.navigationCalls.at(-1).value'),'food')
            self.assertFalse(errors,errors)
        finally:
            context.close()

    def test_month_reports_year_selector_limits_months(self):
        page,context,errors=self.create_page()
        try:
            self.set_section(page,'reports')
            page.evaluate('''async()=>{
              const months=[];
              for(const y of [2024,2025,2026])for(let m=1;m<=12;m++)months.push(`${y}-${String(m).padStart(2,'0')}`);
              const {reportSnapshot}=await import('/dist/src/reports/monthly-report.js');
              const {emptyAssets}=await import('/dist/src/cloud/assets.js');
              const doc=period=>({current:{id:period,savedAt:'2026-11-01T00:00:00Z',note:'',sourceHash:'a'.repeat(64),snapshot:reportSnapshot(period,{records:[],rules:[],categories:[],assets:emptyAssets(),payroll:{ready:false,syncedAt:null,entries:[]},currentPeriod:'2026-12'})},history:[]});
              const vault={unlocked:true,loadArchivedReport:async period=>months.includes(period)?doc(period):null,loadArchivedReports:async period=>[months,months.includes(period)?doc(period):null]};
              const mod=await import('/dist/src/ui/monthly-reports.js');
              window.reportE2E=mod.initMonthlyReports({source:()=>({source:null}),vault:()=>vault,openMonth:()=>{}});
              window.reportE2E.openPeriod('2026-11');window.reportE2E.render();
            }''')
            year=page.get_by_role('combobox',name='保存済みレポートの年')
            year.wait_for()
            self.assertEqual(year.input_value(),'2026')
            self.assertEqual(page.locator('.reports-year-months button').count(),12)
            year.select_option('2024')
            self.assertEqual(page.get_by_role('combobox',name='保存済みレポートの年').input_value(),'2024')
            self.assertEqual(page.locator('.reports-year-months button').count(),12)
            self.assertEqual(page.locator('button.reports-period-button.selected').count(),0)
            self.assertTrue(page.evaluate('document.activeElement?.classList.contains("reports-year-select")'))
            page.locator('.reports-year-months').get_by_role('button',name='3月').click()
            page.wait_for_function("document.querySelector('#reports-content .reports-year-select')?.value === '2024'")
            self.assertEqual(page.locator('.reports-year-months .selected').inner_text(),'3月')
            self.assertFalse(errors,errors)
        finally:
            context.close()


    def test_card_only_manager_and_no_home_unclassified_notice(self):
        html=self.offline_document(import_workspace=True)
        for width,mobile in ((1100,False),(390,True),(320,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    report=page.evaluate('''async()=>{
                      await import('finance-fixture/main.js');
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {monthlyReport}=await import('finance-fixture/summary/monthly-summary.js');
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const now=new Date(),period=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
                      const records=[{id:'fixture-card',statement:{provider:'smbc',cardId:'smbc-nl',sourceKind:'paste',sourceName:'synthetic',paymentDate:period+'-27',billingMonth:period,statedTotal:1500,confirmation:'confirmed',warnings:[],rows:[{id:'unknown',usedOn:period+'-01',merchant:'CARD ONLY',amount:1000},{id:'known',usedOn:period+'-01',merchant:'CLASSIFIED',amount:500}]}}];
                      const assets=emptyAssets();assets.recurring=[{id:'bank-expense',name:'BANK ONLY',amount:2000,kind:'expense',fromAccountId:'rakuten-bank',toAccountId:null,frequency:'monthly',dayOfMonth:1,monthOfYear:null,weekday:null,startOn:period+'-01',endOn:null,categoryId:null,enabled:true}];
                      assets.oneTime=[{id:'once-expense',date:period+'-02',name:'ONCE ONLY',amount:3000,kind:'expense',status:'done',fromAccountId:'rakuten-bank',toAccountId:null,categoryId:null}];
                      const source={records,assets,rules:[{id:'known-rule',pattern:'CLASSIFIED',mode:'exact',displayName:'CLASSIFIED',cardId:null,enabled:true,priority:100,categoryId:'food'}],categories:[{id:'food',name:'食費',color:'orange'}],payroll:{ready:false,entries:[],syncedAt:null},currentPeriod:period};
                      financeImportTest.prepare(records);
                      for(const n of document.querySelectorAll('.workspace .content > :is(section,div)[id]'))n.classList.toggle('hidden',n.id!=='home-view');
                      const home=initHome({source:()=>source,navigate:()=>{}});home.render();
                      const homeActions=[...document.querySelectorAll('#home-content .home-action')].map(n=>n.textContent);
                      const data=monthlyReport(period,source);
                      financeImportTest.drilldown(source,{periods:[period],dimension:'category',value:'__unclassified',label:'未分類'});
                      window.cardOnlySource=source;
                      return {homeActions,unclassified:data.categories.find(c=>c.id==='__unclassified')?.amount,period};
                    }''')
                    self.assertEqual(report['unclassified'],6000,report)
                    self.assertFalse(any('未分類' in item for item in report['homeActions']),report)
                    self.assertTrue(any('Payroll' in item for item in report['homeActions']),report)
                    manager=page.locator('#manage-view');self.assertTrue(manager.is_visible())
                    self.assertEqual(manager.locator('#manage-unclassified').get_attribute('aria-pressed'),'true')
                    self.assertIn('カード取引のみ表示 · 合計 1,000円',manager.locator('#manage-drilldown-description').inner_text())
                    self.assertNotIn(report['period'],manager.locator('#manage-drilldown-title').inner_text())
                    self.assertEqual(manager.locator('#manage-rows input[aria-label="利用先"]').evaluate_all('els=>els.map(e=>e.value)'),['CARD ONLY'])
                    for unwanted in ('BANK ONLY','ONCE ONLY','CLASSIFIED','分析の合計','対象金額の内訳'):
                        self.assertNotIn(unwanted,manager.inner_text())
                    for theme in ('light','dark'):
                        page.evaluate('(t)=>document.documentElement.dataset.theme=t',theme)
                        self.assertLessEqual(manager.locator('#manage-drilldown').bounding_box()['x']+manager.locator('#manage-drilldown').bounding_box()['width'],width+1)
                    manager.locator('#manage-unclassified').click()
                    self.assertEqual(manager.locator('#manage-rows tr').count(),2)
                    self.assertTrue(manager.locator('#manage-drilldown').is_visible())
                    page.evaluate('financeImportTest.drilldown(cardOnlySource,null)')
                    self.assertFalse(manager.locator('#manage-drilldown').is_visible())
                    self.assertEqual(manager.locator('#manage-drilldown-description').text_content(),'')
                    self.assertCountEqual(manager.locator('#manage-rows input[aria-label="利用先"]').evaluate_all('els=>els.map(e=>e.value)'),['CARD ONLY','CLASSIFIED']);self.assertEqual(errors,[])
                finally:context.close()

    def test_cloud_gate_pending_and_recovery_action_styles(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':800},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();page.set_content(html)
                    result=page.evaluate("""async()=>{
                      const {FINANCE_CLOUD_GATE_PAGES:pages,syncFinanceCloudGates:sync}=await import('finance-fixture/ui/cloud-gate.js');
                      const calls=[];const base={blocked:true,locked:true,checking:true,notice:{kind:'connected',message:''},onRetry:()=>calls.push('retry'),onReauthenticate:()=>calls.push('reauth'),onUnlock:()=>calls.push('unlock'),onSettings:()=>calls.push('settings')};
                      // Exercise all routes in the synthetic layout fixture; production renders only the visible route.
                      for(const x of pages)document.getElementById(x.id).classList.remove('hidden');
                      const panels=()=>pages.map(x=>document.getElementById(x.id).querySelector('.finance-cloud-gate-panel'));
                      sync(base);const connecting=panels().every(p=>p.children.length===1&&p.textContent==='OneDriveに接続中…');
                      const pendingStyles=[];for(const theme of ['light','dark']){document.documentElement.dataset.theme=theme;const style=getComputedStyle(panels()[0].querySelector('h2'));pendingStyles.push(style.fontSize==='14px'&&style.fontWeight==='600'&&style.color===getComputedStyle(document.getElementById('cloud-pending-status')).color);}
                      sync({...base,progress:'保管庫を復号中…'});const decrypting=panels().every(p=>p.children.length===1&&p.textContent==='保管庫を復号中…');
                      sync({...base,checking:false});const locked=panels().every(p=>p.querySelectorAll('button').length===1);panels()[0].querySelector('button').click();
                      sync({...base,checking:false,locked:false,notice:{kind:'network',message:'通信失敗'}});
                      const settings=document.getElementById('settings-view');settings.classList.remove('hidden');
                      const pendingStatus=document.getElementById('cloud-pending-status');pendingStatus.textContent='OneDriveに接続中…';
                      settings.classList.add('cloud-connection-pending');
                      const waiting=getComputedStyle(pendingStatus).display!=='none'&&['.cloud-primary-actions','.cloud-account-actions','.cloud-remember-controls','.cloud-rotate-panel','#settings-card-disclosure','#settings-payroll-disclosure','#settings-nisa-panel','#cloud-advanced','#activity-log-panel'].every(q=>getComputedStyle(settings.querySelector(q)).display==='none');
                      settings.classList.remove('cloud-connection-pending');
                      const restored=getComputedStyle(pendingStatus).display==='none'&&getComputedStyle(settings.querySelector('.cloud-primary-actions')).display!=='none'&&getComputedStyle(settings.querySelector('#settings-payroll-disclosure')).display!=='none'&&getComputedStyle(settings.querySelector('#activity-log-panel')).display!=='none';
                      const plain=document.createElement('button');plain.className='save-action';document.body.append(plain);
                      const styles=[];for(const theme of ['light','dark']){document.documentElement.dataset.theme=theme;const a=getComputedStyle(panels()[0].querySelector('button:last-child')),b=getComputedStyle(plain);styles.push(['color','backgroundColor','borderColor','borderRadius','fontSize'].every(k=>a[k]===b[k]));}
                      const buttons=[...panels()[0].querySelectorAll('button')];buttons.forEach(b=>b.click());
                      sync({...base,checking:false,locked:false,notice:{kind:'reauth',message:'認証失敗'}});
                      const auth=panels().every(p=>p.querySelectorAll('button').length===1&&p.querySelector('button').textContent==='Microsoftで再認証');panels()[0].querySelector('button').click();
                      sync({...base,checking:false,locked:false});const missing=panels().every(p=>p.querySelectorAll('button').length===1);
                      for(const x of pages)document.getElementById(x.id).classList.toggle('hidden',x.id!=='home-view');
                      sync({...base,checking:false,locked:true});
                      const singleGate=panels().filter(Boolean).length===1&&!!panels()[0];
                      sync({...base,blocked:false});const unlocked=pages.every(x=>!document.getElementById(x.id).querySelector('.finance-cloud-gate'));
                      return {connecting,decrypting,locked,waiting,restored,styles,pendingStyles,calls,auth,missing,unlocked,singleGate,payroll:!!document.getElementById('assets-payroll-connect'),menu:!!document.getElementById('nav-payroll')};
                    }""")
                    for key in ('connecting','decrypting','locked','waiting','restored','auth','missing','unlocked','singleGate','payroll'):self.assertTrue(result[key],result)
                    self.assertEqual(result['styles'],[True,True]);self.assertEqual(result['pendingStyles'],[True,True]);self.assertEqual(result['calls'],['unlock','retry','reauth']);self.assertFalse(result['menu'])
                finally:context.close()

    def test_cloud_gate_all_ten_views_full_width_with_consistent_headings(self):
        # Real production CSS + compiled gate component in headless Chromium.
        # No account, token, Microsoft network or app startup is involved.
        html=self.offline_document()
        for mobile, width in ((False, 1100), (True, 390)):
            with self.subTest(mobile=mobile):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort())
                    page.set_content(html)
                    result = page.evaluate('''async()=>{
                      const {FINANCE_CLOUD_GATE_PAGES,syncFinanceCloudGates}=await import('finance-fixture/ui/cloud-gate.js');
                      const host=document.createElement('div');host.style.cssText='width:100%;max-width:100%;min-width:0';
                      host.id='cloud-e2e-canvas';document.body.replaceChildren(host);
                      for(const meta of FINANCE_CLOUD_GATE_PAGES){
                        const view=document.createElement('section');view.id=meta.id;
                        // The assets heading is nested in production. Others differ in lead structure.
                        const legacy=document.createElement('div');legacy.className='legacy-heading';
                        legacy.innerHTML=meta.id==='assets-page'?'<section><header><h1>Old assets heading</h1></header></section>':'<h1>Old page heading</h1>';
                        view.append(legacy);host.append(view);
                      }
                      const calls=[];
                      const gated={blocked:true,locked:false,checking:false,
                        notice:{kind:'network',message:'Microsoftに接続できません。通信状態を確認してください'},
                        onRetry:()=>calls.push('retry'),onReauthenticate:()=>calls.push('reauth'),
                        onUnlock:()=>calls.push('unlock'),onSettings:()=>calls.push('settings')};
                      const metrics=FINANCE_CLOUD_GATE_PAGES.map(meta=>{
                        for(const other of FINANCE_CLOUD_GATE_PAGES)document.getElementById(other.id).classList.toggle('hidden',other.id!==meta.id);
                        syncFinanceCloudGates(gated);
                        if(host.querySelectorAll('.finance-cloud-gate').length!==1)throw new Error('Only the active page may have a gate');
                        const view=document.getElementById(meta.id);
                        const gate=view.querySelector(':scope > .finance-cloud-gate');
                        const panel=gate?.querySelector('.finance-cloud-gate-panel');
                        const heading=gate?.querySelector('.finance-cloud-gate-heading');
                        return {id:meta.id,title:heading?.querySelector('h1')?.textContent,
                          subtitle:heading?.querySelector('p.lead')?.textContent,
                          eyebrow:heading?.querySelector('.eyebrow')?.textContent,
                          originalHidden:getComputedStyle(view.querySelector('.legacy-heading')).display==='none',
                          viewWidth:view.getBoundingClientRect().width,
                          panelWidth:panel?.getBoundingClientRect().width,
                          actionCount:panel?.querySelectorAll('button').length,
                          visible:getComputedStyle(gate).display!=='none'};
                      });
                      const first=document.getElementById(FINANCE_CLOUD_GATE_PAGES[0].id);
                      for(const meta of FINANCE_CLOUD_GATE_PAGES)document.getElementById(meta.id).classList.toggle('hidden',meta.id!==first.id);
                      syncFinanceCloudGates(gated);
                      for(const button of first.querySelectorAll('.finance-cloud-gate-panel button'))button.click();
                      syncFinanceCloudGates({...gated,blocked:false});
                      for(const meta of FINANCE_CLOUD_GATE_PAGES)document.getElementById(meta.id).classList.remove('hidden');
                      return {metrics,calls,restored:FINANCE_CLOUD_GATE_PAGES.every(meta=>{
                        const view=document.getElementById(meta.id);
                        return !view.classList.contains('finance-cloud-gated')&&
                          !view.querySelector('.finance-cloud-gate')&&
                          getComputedStyle(view.querySelector('.legacy-heading')).display!=='none';
                      })};
                    }''')
                    self.assertEqual(len(result['metrics']), 10)
                    for row in result['metrics']:
                        self.assertTrue(row['title'], row)
                        self.assertTrue(row['subtitle'], row)
                        self.assertIsNone(row.get('eyebrow'), row)
                        self.assertTrue(row['originalHidden'], row)
                        self.assertTrue(row['visible'], row)
                        self.assertEqual(row['actionCount'], 1, row)
                        self.assertGreater(row['panelWidth'], 260, row)
                        self.assertLess(abs(row['panelWidth'] - row['viewWidth']), 2, row)
                    self.assertEqual(result['calls'], ['retry'])
                    self.assertTrue(result['restored'])
                    self.assertFalse(errors, errors)
                finally:
                    context.close()


    def test_disconnected_manager_footer_is_not_pinned_and_unlocked_scroll_unchanged(self):
        # Use the actual bundled production CSS in Chromium. No Microsoft login.
        page, context, errors = self.create_page(width=1100)
        try:
            result = page.evaluate('''()=>{
              const shell=document.createElement('div');shell.className='app-shell';
              const workspace=document.createElement('main');workspace.className='workspace';
              const topbar=document.createElement('div');topbar.className='topbar';topbar.textContent='Finance';
              const content=document.createElement('div');content.className='content';
              const manager=document.createElement('section');manager.id='manage-view';
              manager.className='manage-view finance-cloud-gated';
              manager.innerHTML=`
                <div class="finance-cloud-gate">
                  <header class="finance-cloud-gate-heading"><div class="eyebrow">MANAGE</div><h1>明細管理</h1><p class="lead">明細の確認</p></header>
                  <section class="finance-cloud-gate-panel"><h2>OneDriveに接続できません</h2>
                    <p>通信状態を確認してください</p>
                    <div class="finance-cloud-gate-actions"><button>再試行</button><button>設定</button></div>
                  </section>
                </div>
                <div class="manage-grid">
                  <section class="manage-index panel"><div class="statement-list">明細一覧</div></section>
                  <section class="manage-editor panel"><div id="manage-content"><div class="table-scroll">取引一覧</div></div></section>
                </div>`;
              const footer=document.createElement('footer');footer.textContent='FINANCE IMPORTER';
              content.append(manager,footer);workspace.append(topbar,content);shell.append(workspace);
              // Replace the E2E fixture, including its 1200px scroll spacer.
              // Otherwise absolute viewport coordinates measure the spacer too.
              document.body.replaceChildren(shell);
              const gate=manager.querySelector('.finance-cloud-gate');
              const locked={
                footerGap:footer.getBoundingClientRect().top-gate.getBoundingClientRect().bottom,
                flexGrow:getComputedStyle(manager).flexGrow,
                contentOverflowY:getComputedStyle(content).overflowY,
                footerBottom:footer.getBoundingClientRect().bottom
              };
              manager.classList.remove('finance-cloud-gated');gate.remove();
              const unlocked={
                flexGrow:getComputedStyle(manager).flexGrow,
                contentOverflowY:getComputedStyle(content).overflowY,
                listOverflowY:getComputedStyle(manager.querySelector('.statement-list')).overflowY,
                rowsOverflowY:getComputedStyle(manager.querySelector('.table-scroll')).overflowY
              };
              return {locked,unlocked};
            }''')
            self.assertGreaterEqual(result['locked']['footerGap'], 15, result)
            self.assertLess(result['locked']['footerGap'], 100, result)
            self.assertLessEqual(result['locked']['footerBottom'], 850, result)
            self.assertEqual(result['locked']['flexGrow'], '0', result)
            self.assertEqual(result['locked']['contentOverflowY'], 'hidden', result)
            self.assertEqual(result['unlocked']['flexGrow'], '1', result)
            self.assertEqual(result['unlocked']['contentOverflowY'], 'hidden', result)
            self.assertEqual(result['unlocked']['listOverflowY'], 'auto', result)
            self.assertEqual(result['unlocked']['rowsOverflowY'], 'auto', result)
            self.assertFalse(errors, errors)
        finally:
            context.close()


    def test_payroll_direct_projection_and_read_boundary(self):
        html=self.offline_document()
        context=self.browser.new_context(viewport={'width':390,'height':850},is_mobile=True,has_touch=True)
        try:
            page=context.new_page();errors=[]
            page.on('pageerror',lambda exc:errors.append(str(exc)))
            page.route('**/*',lambda route:route.abort());page.set_content(html)
            result=page.evaluate('''async()=>{
              const {projectPayrollAnnual,combineAnnualProjections,adaptPayrollSource}=await import('finance-fixture/cloud/payroll-bridge.js');
              const {OneDriveTestClient}=await import('finance-fixture/cloud/onedrive-api.js');
              const row={id:101,revision:2,form:{targetMonth:'2026-12',paymentDate:'2027-01-25',job:'main',kind:'salary',net:'200000',gross:'250000',taxable:'230000',incomeTax:'9999'},fileName:'synthetic-private.pdf',originalId:'11111111-2222-4333-8444-555555555555',originalMonth:'2026-12',pdfSize:100};
              const current=combineAnnualProjections([projectPayrollAnnual({format:'payroll-annual-v1',records:[],deleted:[101]},'2025'),projectPayrollAnnual({format:'payroll-annual-v1',records:[row],deleted:[]},'2026')]);
              const old=adaptPayrollSource({format:'payroll-income-v1',year:'2027',records:[{id:101,revision:2,paymentDate:row.form.paymentDate,targetMonth:row.form.targetMonth,job:'main',kind:'salary',netPaymentYen:200000,grossPaymentYen:250000,taxablePaymentYen:230000}]}).entries;
              const legacy={...row,revision:undefined,form:{...row.form,targetMonth:'2026-03',net:'',gross:'',taxable:''}};
              const latest=combineAnnualProjections([projectPayrollAnnual({format:'payroll-annual-v1',records:[legacy],deleted:[]},'2025'),projectPayrollAnnual({format:'payroll-annual-v1',records:[{...row,revision:1}],deleted:[]},'2026')]);
              const legacyOnly=combineAnnualProjections([projectPayrollAnnual({format:'payroll-annual-v1',records:[legacy],deleted:[]},'2025')]);
              const calls=[];let busy=true;const api=new OneDriveTestClient('fixture-token',async(url,init={})=>{
                if((init.method??'GET')!=='GET')throw Error('unexpected write');calls.push(url);
                if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'app'});
                if(url.endsWith('/app:/payroll-write-lock-v1.bin'))return busy?Response.json({name:'payroll-write-lock-v1.bin',id:'lock',eTag:'active'}):Response.json({error:{code:'itemNotFound'}},{status:404});
                if(url.endsWith('/app:/payroll/statements/2026.enc'))return Response.json({name:'2026.enc',id:'annual',eTag:'same','@microsoft.graph.downloadUrl':'https://download.test/annual'});
                if(url==='https://download.test/annual')return new Response('synthetic-ciphertext');
                throw Error('Unexpected read');
              });
              await api.appFolderId();const locked=!!await api.readPayrollWriteLockMetadata();busy=false;const released=await api.readPayrollWriteLockMetadata()===null;
              await api.readPayrollPublishedFile(['statements'],'2026.enc',30_000_000);await api.readPayrollPublishedFile(['statements'],'2026.enc',30_000_000);
              let denied=0;for(const parts of [['originals'],['year-end-assist'],['income']]){try{await api.readPayrollPublishedMetadata(parts,'2026.enc');}catch{denied++;}}
              return {legacyRank:latest[0].netPay===200000&&latest[0].revision===1,legacyBlank:legacyOnly[0].netPay===0&&legacyOnly[0].taxablePay===null&&legacyOnly[0].revision===1,same:JSON.stringify(current)===JSON.stringify(old),noDetail:!JSON.stringify(current).includes('synthetic-private')&&!JSON.stringify(current).includes('incomeTax'),locked,released,denied,downloads:calls.filter(url=>url==='https://download.test/annual').length};
            }''')
            self.assertEqual(result,{'legacyRank':True,'legacyBlank':True,'same':True,'noDetail':True,'locked':True,'released':True,'denied':3,'downloads':1})
            self.assertFalse(errors,errors)
        finally:context.close()

    def test_scoped_year_index_publication(self):
        # Secure browser context and real WebCrypto, synthetic storage only.
        html=self.offline_document()
        context=self.browser.new_context(viewport={'width':390,'height':850},is_mobile=True,has_touch=True)
        try:
            page=context.new_page();errors=[]
            page.on('pageerror',lambda exc:errors.append(str(exc)))
            url=self.base+'/tests/e2e/finance-fixture.html'
            page.route('**/*',lambda route:route.fulfill(status=200,content_type='text/html',body=html) if route.request.url==url else route.abort())
            page.goto(url)
            result=page.evaluate("""async()=>{
              const {LiveVault}=await import('finance-fixture/cloud/live-vault.js');
              const {deriveCloudKey,freshSalt,encryptIndex,encryptDocument,decryptIndex,parseIndexEnvelope}=await import('finance-fixture/cloud/cloud-crypto.js');
              const salt=freshSalt(),key=await deriveCloudKey('synthetic fixture passphrase',salt);
              const years=['2018','2025','2026'],files=new Map(),reads=[],writes=[];let locked=false;
              const read=k=>files.get(k)??null;
              const write=(k,text,ref)=>{if(!locked||read(k)?.etag!==ref?.etag)throw Error('invalid write');const next={id:k,etag:String(Number(ref.etag)+1),text};files.set(k,next);writes.push(k);return next;};
              files.set('index',{id:'index',etag:'1',text:await encryptIndex({format:'finance-cloud-index-v1',years},key,salt,null,true)});
              for(const y of years){const month=y+'-01';const statement={provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'fixture',billingMonth:month,paymentDate:month+'-27',statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'row',usedOn:month+'-01',merchant:'SHOP',amount:100}]};
                files.set('year:'+y,{id:'year:'+y,etag:'1',text:await encryptDocument({format:'finance-cloud-document-v1',records:[{id:'fixture-'+y,statement}],deleted:[],conflicts:[]},key,salt)});}
              const graph={async acquireVaultMutation(){if(locked)throw Error('busy');locked=true;return async()=>{locked=false;};},async inspectVaultMutationLock(){return {state:locked?'present':'absent',createdAt:null};},
                async readFinanceIndex(){return read('index');},async writeFinanceIndex(t,r){return write('index',t,r);},setVaultDataSet(){},async readMerchantRules(){return null;},async readAssetSettings(){return null;},async readFinanceMetadata(k){return k==='index'?read('index'):null;},
                async listYearFiles(){return years.map(y=>({year:y,id:read('year:'+y).id,etag:read('year:'+y).etag}));},async readYearVault(y){reads.push(y);return read('year:'+y);},async writeYearVault(y,text,ref){return write('year:'+y,text,ref);}};
              const vault=new LiveVault(graph);await vault.unlockBrowserKey({key,salt,dataSetId:null});reads.length=0;
              const selection={years:['2025','2026']};const first=vault.readDisplayYears(selection),same=vault.readDisplayYears(selection);await first;
              const scoped=await vault.readDisplayYears(selection),persisted=await decryptIndex(parseIndexEnvelope(read('index').text),key);
              const cold=new LiveVault(graph);const selected=await cold.readYearSnapshot(key,salt,undefined,()=>{},selection);
              const selectedReads=[...reads];reads.length=0;
              files.set('index',{id:'index',etag:'2',text:await encryptIndex(selected.index,key,salt,null,true)});
              const home=new LiveVault(graph);await home.openHomeWithBrowserKey({key,salt,dataSetId:null},'2026-12-01');
              const homeYears=home.scopedOpening.loadedYears,homeReads=[...reads];let blocked=false;try{home.records();}catch(e){blocked=true;}
              reads.length=0;await home.readDisplayYears({years:['2018']});
              const cachedYears=home.displayCacheCandidate().snapshot().years.map(y=>y.year).sort(),historyReads=[...reads],stillScoped=!home.hasCompleteRecords;
              reads.length=0;await home.completeScopedOpening();const promotionReads=[...reads],priorWrites=[...writes],promoted=home.records().length;
              const storage=await import('finance-fixture/cloud/remembered-browser.js');
              const account={clientId:'78a9834b-ab02-4123-ad31-37ad28ee2050',homeAccountId:'synthetic-verified-save'};
              const remembered={key,salt,dataSetId:null},guard=storage.browserLockEpoch(localStorage);
              await storage.rememberBrowserKey(account,remembered,guard);
              let candidate=home.displayCacheCandidate();await storage.writeRememberedDisplayCache(account,remembered,candidate.snapshot,candidate.guard);
              home.setDisplayMutationListener(async()=>{candidate=home.displayCacheCandidate();if(candidate)await storage.writeRememberedDisplayCache(account,remembered,candidate.snapshot,candidate.guard);});
              const edit=home.records().find(r=>r.id==='fixture-2026');edit.statement.rows[0].merchant='UPDATED';
              await home.saveBatch([{id:edit.id,statement:edit.statement}]);
              home.lock();const saved=await storage.readRememberedDisplayCache(account,guard);
              const immediatelyRestorable=saved?.years.find(y=>y.year==='2026')?.document.records[0].statement.rows[0].merchant==='UPDATED'&&saved?.years.some(y=>y.year==='2018');
              await storage.forgetBrowserKey(account,guard);
              // A full editor must retain its approved baseline even after a
              // display-only read of a newer revision from another client.
              const newest=await vault.readDisplayYears(selection);
              reads.length=0;await vault.readDisplayYears(selection);
              const displayOnlyBaseline=newest.records.find(r=>r.id==='fixture-2026').statement.rows[0].merchant==='UPDATED'&&vault.records().find(r=>r.id==='fixture-2026').statement.rows[0].merchant==='SHOP'&&reads.length===0;
              return {displayOnlyBaseline,immediatelyRestorable,shared:first===same,available:scoped.availableYears,loaded:scoped.loadedYears,baseline:vault.records().length,coverage:(persisted.coverage??[]).length,writes:priorWrites,reads:selectedReads,cold:[...selected.documents.keys()],locked,homeYears,homeReads,blocked,cachedYears,historyReads,stillScoped,promoted,promotionReads};
            }""")
            self.assertEqual(result,{'displayOnlyBaseline':True,'immediatelyRestorable':True,'shared':True,'available':['2018','2025','2026'],'loaded':['2025','2026'],'baseline':3,'coverage':0,'writes':[],'reads':['2018','2025','2026'],'cold':['2018','2025','2026'],'locked':False,'homeYears':['2025','2026'],'homeReads':['2025','2026'],'blocked':True,'cachedYears':['2018','2025','2026'],'historyReads':['2018'],'stillScoped':True,'promoted':3,'promotionReads':[]})
            self.assertFalse(errors,errors)
        finally:context.close()

    def test_payroll_direct_annual_read_and_cutover(self):
        # Real WebCrypto and compiled bridge over a mocked read-only transport.
        # Fulfilled loopback fixture grants a secure context without external network.
        html=self.offline_document()
        context=self.browser.new_context(viewport={'width':390,'height':850},is_mobile=True,has_touch=True)
        try:
            page=context.new_page();errors=[]
            page.on('pageerror',lambda exc:errors.append(str(exc)))
            url=self.base+'/tests/e2e/finance-fixture.html'
            page.route('**/*',lambda route:route.fulfill(status=200,content_type='text/html',body=html) if route.request.url==url else route.abort())
            page.goto(url)
            result=page.evaluate('''async()=>{
              const {PayrollReadSession,adaptPayrollSource}=await import('finance-fixture/cloud/payroll-bridge.js');
              const {OneDriveTestClient}=await import('finance-fixture/cloud/onedrive-api.js');
              const pass='synthetic-annual-passphrase',enc=new TextEncoder(),salt=crypto.getRandomValues(new Uint8Array(16));
              const b64=bytes=>{const a=new Uint8Array(bytes);let text='';for(let i=0;i<a.length;i+=16384)text+=String.fromCharCode(...a.subarray(i,i+16384));return btoa(text);};
              const base=await crypto.subtle.importKey('raw',enc.encode(pass),'PBKDF2',false,['deriveKey']);
              const key=await crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:310000,hash:'SHA-256'},base,{name:'AES-GCM',length:256},false,['encrypt']);
              const encrypted=async(kind,data)=>{const iv=crypto.getRandomValues(new Uint8Array(12));const body=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(kind==='index'?'Payroll OneDrive index v1':'Payroll OneDrive annual records v1')},key,enc.encode(JSON.stringify(data)));return JSON.stringify({format:'payroll-cloud-envelope-v1',kind,salt:b64(salt),iterations:310000,iv:b64(iv),data:b64(body)});};
              const form={targetMonth:'2026-12',paymentDate:'2027-01-25',job:'main',kind:'salary',net:'200000',gross:'250000',taxable:'230000',incomeTax:'9999'};
              const row={id:101,revision:2,form,employerId:'emp_'+'a'.repeat(32),originalId:'11111111-2222-4333-8444-555555555555',originalMonth:'2026-12',pdfSize:123,fileName:'synthetic-private.pdf'};
              let version=1,lock=false,missing=false,index=await encrypted('index',{format:'payroll-index-v1',years:['2026'],incomeYears:['2027']});
              let annual=await encrypted('year',{format:'payroll-annual-v1',records:[row],deleted:[]}),annualETag='small';
              const cacheLimit=8*1024*1024;
              if(annual.length*2>=cacheLimit)throw Error('small fixture exceeds cache budget');
              const calls=[],notFound=()=>Response.json({error:{code:'itemNotFound'}},{status:404});
              const item=(name,id,etag)=>({name,id,eTag:etag,'@microsoft.graph.downloadUrl':`https://download.test/${id}/${etag}`});
              const api=new OneDriveTestClient('fixture-token',async(url,init={})=>{
                if((init.method??'GET')!=='GET')throw Error('unexpected write');calls.push(url);
                if(url.endsWith('/me/drive/special/approot'))return Response.json({id:'app'});
                if(url.endsWith('/app:/payroll'))return Response.json({id:'payroll',folder:{}});
                if(url.endsWith('/app:/payroll-write-lock-v1.bin'))return lock?Response.json({name:'payroll-write-lock-v1.bin',id:'lock',eTag:'active'}):notFound();
                if(url.endsWith('/payroll:/index.enc')||url.endsWith('/app:/payroll/index.enc'))return Response.json(item('index.enc','index',String(version)));
                if(url.endsWith('/app:/payroll/statements/2026.enc')||url.endsWith('/annual-folder:/2026.enc'))return missing?notFound():Response.json(item('2026.enc','annual',annualETag));
                if(url.endsWith('/payroll:/statements'))return missing?notFound():Response.json({id:'annual-folder',folder:{}});
                if(url.startsWith('https://download.test/index/'))return new Response(index);
                if(url.startsWith('https://download.test/annual/'))return new Response(annual);
                throw Error('Unexpected read');
              });
              const {session,items}=await PayrollReadSession.connectAndRefresh(api,pass,()=>{});
              const old=adaptPayrollSource({format:'payroll-income-v1',year:'2027',records:[{id:101,revision:2,employerId:row.employerId,paymentDate:form.paymentDate,targetMonth:form.targetMonth,job:form.job,kind:form.kind,netPaymentYen:200000,grossPaymentYen:250000,taxablePaymentYen:230000}]}).entries;
              version=2;index=await encrypted('index',{format:'payroll-index-v2',years:['2026']});const next=await session.refresh();
              const downloads=()=>calls.filter(url=>url.startsWith('https://download.test/annual/')).length;
              const downloadCount=downloads();
              // The large authenticated payload must decode, but exceeds the existing
              // 8 MiB UTF-16 encrypted cache budget. Keep the production limit intact.
              annual=await encrypted('year',{format:'payroll-annual-v1',records:[{...row,form:{...form,syntheticDetail:'x'.repeat(4_000_000)}}],deleted:[]});annualETag='large';
              if(annual.length*2<=cacheLimit||annual.length>30_000_000)throw Error('large fixture outside intended bounds');
              const largeFirst=await session.refresh(),largeAgain=await session.refresh();
              const largeSame=JSON.stringify(largeFirst)===JSON.stringify(old)&&JSON.stringify(largeAgain)===JSON.stringify(old);
              const largeDownloads=downloads()-downloadCount;
              // Exercise the production Finance credential reader on both sides of
              // a warm Payroll refresh, not just the mocked settings UI.
              const {LiveVault}=await import('finance-fixture/cloud/live-vault.js');
              const {deriveCloudKey,freshSalt,encryptIndex,encryptAssets}=await import('finance-fixture/cloud/cloud-crypto.js');
              const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
              const financeSalt=freshSalt(),financeKey=await deriveCloudKey('synthetic finance passphrase',financeSalt);
              const financeIndex={id:'finance-index',etag:'1',text:await encryptIndex({format:'finance-cloud-index-v1',years:[]},financeKey,financeSalt,null,true)};
              const financeAssets={id:'assets',etag:'1',text:await encryptAssets({...emptyAssets(),payrollAutoPassphrase:pass},financeKey,financeSalt)};
              const financeReads=[];
              const graph={setVaultDataSet(){},async inspectVaultMutationLock(){return {state:'absent',createdAt:null};},async readFinanceIndex(){financeReads.push('index');return financeIndex;},async listYearFiles(){return [];},async readMerchantRules(){return null;},async readAssetSettings(){financeReads.push('assets');return financeAssets;},async readFinanceMetadata(k){financeReads.push('meta:'+k);return k==='index'?financeIndex:k==='assets'?financeAssets:null;}};
              const vault=new LiveVault(graph);await vault.unlockBrowserKey({key:financeKey,salt:financeSalt,dataSetId:null});financeReads.length=0;
              const startCalls=calls.length,firstCredential=await vault.readPayrollCredential(),warm=await session.refresh(),lastCredential=await vault.readPayrollCredential();
              const warmVerified=firstCredential===pass&&lastCredential===pass&&JSON.stringify(warm)===JSON.stringify(old);
              const warmPayrollCalls=calls.length-startCalls;
              lock=true;let blocked=false;try{await session.refresh();}catch(e){blocked=e.message.includes('保存処理中');}
              lock=false;missing=true;let rejected=false;try{await session.refresh();}catch(e){rejected=e.message.includes('見つかりません');}
              return {same:JSON.stringify(items)===JSON.stringify(old)&&JSON.stringify(next)===JSON.stringify(old),noDetail:!JSON.stringify(items).includes('synthetic-private')&&!JSON.stringify(items).includes('incomeTax'),downloadCount,largeSame,largeDownloads,financeReads,warmVerified,warmPayrollCalls,blocked,rejected,noLegacy:!calls.some(url=>url.includes('/income/'))};
            }''')
            self.assertEqual(result,{'same':True,'noDetail':True,'downloadCount':1,'largeSame':True,'largeDownloads':1,'financeReads':['meta:assets','meta:index','meta:assets','meta:index'],'warmVerified':True,'warmPayrollCalls':6,'blocked':True,'rejected':True,'noLegacy':True})
            self.assertFalse(errors,errors)
        finally:context.close()

    def test_payroll_revocation_and_late_results(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const {PayrollReadSession}=await import('finance-fixture/cloud/payroll-bridge.js');
                      const data=emptyAssets();data.payrollAutoPassphrase='synthetic-credential-a';
                      let remote=data.payrollAutoPassphrase,revision=0,pending=null,changes=0,credentialFailure=null,financeFailures=0;
                      const connects=[];
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>[],
                        payrollOperationGuard(){const at=revision;return ()=>{if(revision!==at||!vault.unlocked)throw Error('changed vault');};},
                        async readPayrollCredential(){if(credentialFailure)throw credentialFailure;return remote;},payrollReadClient(){return {};},loadArchivedReport:async()=>null,loadArchivedReports:async()=>[[],null]};
                      const result={id:'fixture-income',employerId:'fixture',job:'main',paidOn:'2026-11-27',payPeriod:'2026-11',netPay:200000,grossPay:null,taxablePay:null,currency:'JPY',kind:'salary',revision:1};
                      PayrollReadSession.connectAndRefresh=async(_,credential,guard)=>{connects.push(credential);const session={refresh:()=>new Promise((resolve,reject)=>pending=(fail=false)=>{pending=null;if(fail)reject(new Error('synthetic sync failure'));else resolve([result]);})};const items=await session.refresh();guard();return {session,items};};
                      const {initHome}=await import('finance-fixture/ui/home.js');
                      const {initMonthlyReports}=await import('finance-fixture/ui/monthly-reports.js');
                      let home,reports;const ui=initAssetsSettings(()=>vault,()=>[],()=>{},()=>{changes++;home?.render();reports?.refreshSource();},undefined,undefined,undefined,undefined,undefined,()=>()=>{financeFailures++;});ui.render();
                      const source=()=>({records:[],rules:[],categories:[],assets:data,payroll:ui.payrollSnapshot()});
                      home=initHome({source,navigate(){}});home.render();
                      reports=initMonthlyReports({source:()=>({source:source()}),vault:()=>vault});reports.render();
                      document.getElementById('reports-view').classList.remove('hidden');
                      let task;
                      window.payrollRace={start(){task=ui.refreshPayroll();},finish(){pending();},fail(){pending(true);},manual(){document.getElementById('assets-payroll-connect').dispatchEvent(new Event('submit',{cancelable:true}));},waiting:()=>!!pending,settled:()=>task,
                        remote(value){remote=value;},local(value){data.payrollAutoPassphrase=value;ui.render();},
                        lock(){revision++;vault.unlocked=false;ui.reset();vault.unlocked=true;ui.render();},
                        snapshot:()=>ui.payrollSnapshot(),busy:()=>ui.isBusy(),render:()=>home.render(),connects,changes:()=>changes,financeFailures:()=>financeFailures,failCredential(){credentialFailure=new Error('synthetic finance scope loss');}};
                    }''')
                    from playwright.sync_api import expect
                    submit=page.locator('#reports-content button.save-action')
                    expect(submit).to_be_enabled()
                    page.evaluate('payrollRace.start()');page.wait_for_function('payrollRace.waiting()')
                    expect(submit).to_be_disabled()
                    self.assertFalse(page.evaluate('payrollRace.busy()'))
                    self.assertTrue(page.evaluate('payrollRace.snapshot().loading'))
                    page.evaluate('payrollRace.render()')
                    self.assertIn('給与を読み込み中',page.locator('#home-content').inner_text())
                    self.assertFalse(page.locator('#assets-payroll-connect input').is_enabled())
                    memo=page.locator('#reports-memo')
                    memo.fill('編集中のメモ');memo.focus()
                    page.evaluate("window.originalMemo=document.querySelector('#reports-memo');originalMemo.setSelectionRange(2,4)")
                    page.evaluate('payrollRace.finish()');page.evaluate('payrollRace.settled()')
                    self.assertTrue(page.evaluate("originalMemo===document.querySelector('#reports-memo') && document.activeElement===originalMemo && originalMemo.selectionStart===2 && originalMemo.selectionEnd===4"))
                    self.assertEqual(memo.input_value(),'編集中のメモ')
                    self.assertTrue(page.evaluate('payrollRace.snapshot().ready'))
                    self.assertEqual(page.locator('#assets-payroll-count').text_content(),'1件')
                    self.assertTrue(page.locator('#assets-payroll-connect input').is_enabled())
                    self.assertNotIn('給与を読み込み中',page.locator('#home-content').inner_text())
                    expect(submit).to_be_enabled()
                    # A re-sync with previous income must gate snapshot writes until it settles.
                    page.evaluate('payrollRace.manual()');page.wait_for_function('payrollRace.waiting()')
                    self.assertTrue(page.evaluate('payrollRace.snapshot().ready && payrollRace.snapshot().loading'))
                    expect(submit).to_be_disabled()
                    page.evaluate('payrollRace.fail()');page.wait_for_function('!payrollRace.snapshot().loading')
                    self.assertFalse(page.evaluate('payrollRace.snapshot().ready'))
                    expect(submit).to_be_enabled()
                    # A latest local settings refresh must clear old income and its success message.
                    page.evaluate('payrollRace.local(null);payrollRace.remote(null)')
                    self.assertFalse(page.evaluate('payrollRace.snapshot().ready'))
                    self.assertEqual(page.locator('#assets-payroll-count').text_content(),'0件')
                    self.assertNotIn('取得しました',page.locator('#assets-payroll-status').text_content())
                    # New credentials, then revoke remotely during a delayed Payroll read.
                    page.evaluate("payrollRace.local('synthetic-credential-b');payrollRace.remote('synthetic-credential-b');payrollRace.start()")
                    page.wait_for_function('payrollRace.waiting()')
                    page.evaluate('payrollRace.remote(null);payrollRace.finish()');page.evaluate('payrollRace.settled()')
                    self.assertFalse(page.evaluate('payrollRace.snapshot().ready'))
                    self.assertEqual(page.locator('#assets-payroll-count').text_content(),'0件')
                    # Lock and re-unlock the same instance before the old response arrives.
                    page.evaluate("payrollRace.local('synthetic-credential-c');payrollRace.remote('synthetic-credential-c');payrollRace.start()")
                    page.wait_for_function('payrollRace.waiting()')
                    page.evaluate('payrollRace.lock();payrollRace.finish()');page.evaluate('payrollRace.settled()')
                    self.assertFalse(page.evaluate('payrollRace.snapshot().ready'))
                    self.assertEqual(page.locator('#assets-payroll-count').text_content(),'0件')
                    page.evaluate('payrollRace.start()');page.wait_for_function('payrollRace.waiting()')
                    page.evaluate('payrollRace.finish()');page.evaluate('payrollRace.settled()')
                    self.assertTrue(page.evaluate('payrollRace.snapshot().ready'))
                    self.assertEqual(page.evaluate('payrollRace.connects'),['synthetic-credential-a','synthetic-credential-b','synthetic-credential-c','synthetic-credential-c'])
                    self.assertEqual(page.evaluate('payrollRace.financeFailures()'),0)
                    page.evaluate('payrollRace.failCredential();payrollRace.manual()');page.wait_for_function('!payrollRace.snapshot().loading')
                    self.assertEqual(page.evaluate('payrollRace.financeFailures()'),1)
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_refresh_selection_uses_saved_id(self):
        context=self.browser.new_context()
        try:
            page=context.new_page();page.route('**/*',lambda route:route.abort())
            page.set_content(self.offline_document(import_workspace=True))
            result=page.evaluate("""async()=>{
              await import('finance-fixture/main.js');
              const records=[1,2,3].map(i=>({id:'synthetic-'+i,statement:{provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'fixture',billingMonth:'2026-0'+i,paymentDate:'2026-0'+i+'-27',statedTotal:100,confirmation:'confirmed',warnings:[],rows:[{id:'row-'+i,usedOn:'2026-0'+i+'-01',merchant:'SHOP',amount:100}]}}));
              return financeImportTest.selectionRefresh(records);
            }""")
            self.assertEqual(result,{'chosen':'synthetic-2','after':'synthetic-2','withImport':'synthetic-2','draftRetained':True,'deleted':'synthetic-1'})
        finally:context.close()

    def test_payroll_writer_busy_retries_without_discarding_income(self):
        html=self.offline_document()
        for width,mobile in ((1100,False),(390,True)):
            with self.subTest(width=width):
                context=self.browser.new_context(viewport={'width':width,'height':850},is_mobile=mobile,has_touch=mobile)
                try:
                    page=context.new_page();errors=[]
                    page.on('pageerror',lambda exc:errors.append(str(exc)))
                    page.route('**/*',lambda route:route.abort());page.set_content(html)
                    page.evaluate('''async()=>{
                      const {emptyAssets}=await import('finance-fixture/cloud/assets.js');
                      const {initAssetsSettings}=await import('finance-fixture/ui/assets-settings.js');
                      const {PayrollReadSession,PayrollWriteBusyError}=await import('finance-fixture/cloud/payroll-bridge.js');
                      const data=emptyAssets();data.payrollAutoPassphrase='synthetic-credential';
                      let remote=data.payrollAutoPassphrase,revision=0,task,reads=0,plan=[],waiting=null;
                      const delays=[];
                      // Only virtualize the two retry delays; other UI timers are real.
                      const timeout=window.setTimeout.bind(window),now=Date.now.bind(Date);let offset=0;
                      Date.now=()=>now()+offset;
                      window.setTimeout=(callback,delay,...args)=>{
                        if(delay===5000||delay===10000){delays.push(delay);waiting=()=>{waiting=null;callback(...args);};return 0;}
                        return timeout(callback,delay,...args);
                      };
                      const vault={unlocked:true,hasCompleteRecords:true,assetSettings:()=>structuredClone(data),captureAssetEditBase(){return {owner:this,document:structuredClone(data),ref:null,guard:()=>{}};},merchantRules:()=>[],fixedCostMigrations:()=>[],readonlyRecords:()=>[],
                        payrollOperationGuard(){const at=revision;return ()=>{if(revision!==at||!vault.unlocked)throw Error('changed vault');};},
                        async readPayrollCredential(){return remote;},payrollReadClient(){return {};}};
                      const result={id:'fixture-income',employerId:'fixture',job:'main',paidOn:'2026-11-27',payPeriod:'2026-11',netPay:200000,grossPay:null,taxablePay:null,currency:'JPY',kind:'salary',revision:1};
                      const session={async refresh(){reads++;const next=plan.shift();if(next==='busy')throw new PayrollWriteBusyError();if(next==='network')throw new TypeError('Failed to fetch');if(next==='error')throw Error('synthetic failure');return [{...result,netPay:next??200000}];}};
                      PayrollReadSession.connectAndRefresh=async(_,credential,guard)=>{const items=await session.refresh();guard();return {session,items};};
                      const ui=initAssetsSettings(()=>vault,()=>[],()=>{},()=>{});ui.render();
                      window.writerRetry={start(next){offset+=11*60*1000;plan=[...next];task=ui.refreshPayroll();},settled:()=>task,
                        waiting:()=>!!waiting,fire:()=>waiting(),reads:()=>reads,delays,snapshot:()=>ui.payrollSnapshot(),
                        remote(value){remote=value;},lock(){revision++;vault.unlocked=false;ui.reset();vault.unlocked=true;ui.render();}};
                    }''')
                    page.evaluate('writerRetry.start([200000]);writerRetry.settled()')
                    self.assertEqual(page.evaluate('writerRetry.snapshot().entries[0].netPay'),200000)
                    page.evaluate("writerRetry.start(['busy','busy',210000])")
                    page.wait_for_function('writerRetry.waiting()')
                    self.assertTrue(page.evaluate('writerRetry.snapshot().ready && writerRetry.snapshot().loading'))
                    self.assertEqual(page.evaluate('writerRetry.snapshot().entries[0].netPay'),200000)
                    self.assertIn('更新中',page.locator('#assets-payroll-last').text_content())
                    page.evaluate('writerRetry.fire()');page.wait_for_function('writerRetry.waiting()')
                    self.assertEqual(page.evaluate('writerRetry.delays'),[5000,10000])
                    self.assertEqual(page.evaluate('writerRetry.snapshot().entries[0].netPay'),200000)
                    page.evaluate('writerRetry.fire();writerRetry.settled()')
                    self.assertEqual(page.evaluate('writerRetry.snapshot().entries[0].netPay'),210000)
                    self.assertFalse(page.evaluate('!!writerRetry.snapshot().loading'))
                    # Exhaustion falls back to the existing stale-data policy, not another retry.
                    page.evaluate("writerRetry.start(['busy','busy','busy',999999])")
                    page.wait_for_function('writerRetry.waiting()');page.evaluate('writerRetry.fire()')
                    page.wait_for_function('writerRetry.waiting()');page.evaluate('writerRetry.fire();writerRetry.settled()')
                    self.assertTrue(page.evaluate('writerRetry.snapshot().ready && !writerRetry.waiting()'))
                    self.assertEqual(page.evaluate('writerRetry.snapshot().entries[0].netPay'),210000)
                    self.assertEqual(page.locator('#assets-payroll-use-stale').count(),0)
                    self.assertEqual(page.evaluate('writerRetry.reads()'),7)
                    self.assertIn('更新失敗',page.locator('#assets-payroll-last').text_content())
                    # Repeated transient network failures retain the same verified data and timestamp.
                    stamp=page.evaluate('writerRetry.snapshot().syncedAt')
                    for _ in range(2):
                        page.evaluate("writerRetry.start(['network']);writerRetry.settled()")
                        self.assertTrue(page.evaluate('writerRetry.snapshot().ready'))
                        self.assertEqual(page.evaluate('writerRetry.snapshot().entries[0].netPay'),210000)
                        self.assertEqual(page.evaluate('writerRetry.snapshot().syncedAt'),stamp)
                        self.assertTrue(page.evaluate('writerRetry.snapshot().stale'))
                    # Unknown failures fail closed and do not use the busy retry path.
                    page.evaluate("writerRetry.start(['error']);writerRetry.settled()")
                    self.assertEqual(page.evaluate('writerRetry.reads()'),10)
                    self.assertFalse(page.evaluate('writerRetry.snapshot().ready'))
                    self.assertFalse(page.evaluate('!!writerRetry.snapshot().stale'))
                    self.assertEqual(page.evaluate('writerRetry.delays'),[5000,10000,5000,10000])
                    # Revocation while waiting prevents any subsequent Payroll read.
                    page.evaluate('writerRetry.start([220000]);writerRetry.settled()')
                    page.evaluate("writerRetry.start(['busy',999999])");page.wait_for_function('writerRetry.waiting()')
                    page.evaluate('writerRetry.remote(null);writerRetry.fire();writerRetry.settled()')
                    self.assertFalse(page.evaluate('writerRetry.snapshot().ready'))
                    self.assertEqual(page.evaluate('writerRetry.reads()'),12)
                    # A lock/reopen during the delay invalidates the old operation.
                    page.evaluate("writerRetry.remote('synthetic-credential');writerRetry.start(['busy',999999])")
                    page.wait_for_function('writerRetry.waiting()')
                    page.evaluate('writerRetry.lock();writerRetry.fire();writerRetry.settled()')
                    self.assertFalse(page.evaluate('writerRetry.snapshot().ready || writerRetry.snapshot().loading'))
                    self.assertEqual(page.evaluate('writerRetry.reads()'),13)
                    self.assertTrue(page.locator('#assets-payroll-connect input').is_enabled())
                    self.assertFalse(errors,errors)
                finally:context.close()

    def test_performance_auto_console_switch(self):
        # Load the compiled diagnostic module in an isolated blank page. No
        # Graph calls, authentication, or actual vault are involved.
        import base64
        module = (ROOT / 'dist/src/cloud/performance-diagnostics.js').read_bytes()
        url = 'data:text/javascript;base64,' + base64.b64encode(module).decode('ascii')
        context = self.browser.new_context()
        try:
            page = context.new_page()
            logs = []
            page.on('console', lambda message: logs.append(message.text))
            result = page.evaluate('''async url=>{
                const mod=await import(url);
                const start=window.financePerformanceAuto(true);
                await mod.traceFinanceOperation('statement-delete',async()=>{
                    mod.countFinanceRequest('graph.get');
                    mod.countFinanceStatus(404);
                    await mod.measureFinancePhase('graph.request',async()=>{});
                });
                await mod.traceFinanceOperation('refresh',async()=>{});
                const stop=window.financePerformanceAuto(false);
                await mod.traceFinanceOperation('refresh',async()=>mod.countFinanceRequest('graph.get'));
                return {start,stop,total:window.financePerformanceReport().requests['graph.get']};
            }''',url)
            self.assertEqual(result, {'start':True,'stop':False,'total':2})
            lines = [line for line in logs if line.startswith('[Finance性能]')]
            self.assertEqual(len(lines),1)
            self.assertIn('明細削除',lines[0])
            import json
            report = json.loads(lines[0].split('\n',1)[1])
            self.assertEqual(report['httpStatuses'], {'404':1})
            self.assertEqual(report['retries'], 0)
            self.assertEqual(report['totalRequests'], 1)
        finally:
            context.close()

    def test_pwa_install_metadata_under_project_path(self):
        import json
        context=self.browser.new_context(viewport={'width':390,'height':844},is_mobile=True,has_touch=True)
        try:
            page=context.new_page()
            origin=self.base
            base=origin+'/finance/'
            dist=ROOT/'dist'
            assets={'':('index.html','text/html'), 'manifest.webmanifest':('manifest.webmanifest','application/manifest+json'),
                    'icon-192-v2.png':('icon-192-v2.png','image/png'),'icon-512-v2.png':('icon-512-v2.png','image/png'),
                    'apple-touch-icon-v2.png':('apple-touch-icon-v2.png','image/png'),
                    'favicon.svg':('favicon.svg','image/svg+xml'), 'favicon.ico':('favicon.ico','image/x-icon'),
                    'styles/app.css':('styles/app.css','text/css')}
            def serve(route):
                url=route.request.url
                item=assets.get(url[len(base):]) if url.startswith(base) else None
                if item:
                    route.fulfill(status=200,content_type=item[1],body=(dist/item[0]).read_bytes())
                else:
                    route.abort()
            page.route('**/*',serve)
            page.goto(base,wait_until='domcontentloaded')
            self.assertEqual(page.locator('link[rel="manifest"]').get_attribute('href'),'./manifest.webmanifest')
            brand=page.locator('#brand-home .brand-mark')
            self.assertEqual(brand.evaluate('e=>e.src'),page.locator('link[rel="icon"]').evaluate('e=>e.href'))
            self.assertEqual(brand.evaluate('async e=>{await e.decode();return [e.naturalWidth,e.naturalHeight];}'),[128,128])
            for width in (390,1280):
                page.set_viewport_size({'width':width,'height':844})
                for theme in ('light','dark'):
                    page.evaluate('(theme)=>document.documentElement.dataset.theme=theme',theme)
                    bounds=brand.bounding_box()
                    self.assertIsNotNone(bounds)
                    self.assertAlmostEqual(bounds['width'],bounds['height'],delta=1)
                    self.assertGreaterEqual(bounds['width'],35)
                    self.assertEqual(brand.evaluate('e=>getComputedStyle(e).backgroundColor'),'rgba(0, 0, 0, 0)')
            cdp=context.new_cdp_session(page)
            info=cdp.send('Page.getAppManifest')
            self.assertEqual(info['url'],base+'manifest.webmanifest')
            self.assertFalse(info.get('errors'),info.get('errors'))
            m=json.loads(info['data'])
            self.assertEqual(m['display'],'standalone')
            self.assertEqual(page.evaluate("u=>new URL(u,document.querySelector('link[rel=manifest]').href).href",m['start_url']),base)
            self.assertEqual(page.evaluate("u=>new URL(u,document.querySelector('link[rel=manifest]').href).href",m['scope']),base)
            self.assertEqual([(i['src'], i['purpose']) for i in m['icons']], [('./icon-192-v2.png','any'),('./icon-512-v2.png','any')])
            self.assertEqual(page.locator('link[rel=apple-touch-icon]').get_attribute('href'),'./apple-touch-icon-v2.png')
            for path, sizes in [(i['src'],i['sizes']) for i in m['icons']]+[('./apple-touch-icon-v2.png','180x180')]:
                image=page.evaluate("""async path=>{
                    const i=new Image();i.src=new URL(path,document.querySelector('link[rel=manifest]').href);await i.decode();
                    const c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;
                    const ctx=c.getContext('2d');ctx.drawImage(i,0,0);
                    return {size:[c.width,c.height],corners:[[0,0],[c.width-1,0],[0,c.height-1],[c.width-1,c.height-1]].map(([x,y])=>ctx.getImageData(x,y,1,1).data[3]),center:ctx.getImageData(c.width>>1,c.height>>1,1,1).data[3]};
                }""",path)
                self.assertEqual(image['size'],[int(x) for x in sizes.split('x')],path)
                self.assertEqual(image['corners'],[0,0,0,0],path)
                self.assertEqual(image['center'],255,path)
        finally:
            context.close()

    def test_display_cache_real_indexeddb_reopen_and_revocation(self):
        page,context,errors=self.create_page()
        try:
            page.evaluate("""async()=>{
              const m=await import('/dist/src/cloud/remembered-browser.js');
              const a=await import('/dist/src/cloud/assets.js');
              const cache=await import('/dist/src/cloud/display-cache.js');
              const r=await import('/dist/src/cloud/merchant-rules.js');
              const c={clientId:'78a9834b-ab02-4123-ad31-37ad28ee2050',homeAccountId:'synthetic-display-cache-e2e'};
              const k={key:await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']),salt:btoa(String.fromCharCode(...new Uint8Array(16).fill(6))),dataSetId:null};
              const bytes=new TextEncoder().encode(`Finance remembered browser v1\\0${c.clientId}\\0${c.homeAccountId}`);
              const id=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
              // Exercise an actual pre-existing v1 remembered key, not only a new database.
              await new Promise((resolve,reject)=>{const q=indexedDB.open('finance-remembered-browser-key-v1',1);q.onupgradeneeded=()=>q.result.createObjectStore('keys',{keyPath:'id'});q.onerror=()=>reject(q.error);q.onsuccess=()=>{const db=q.result,tx=db.transaction('keys','readwrite');tx.objectStore('keys').put({id,version:1,...k});tx.oncomplete=()=>{db.close();resolve();};tx.onerror=()=>reject(tx.error);};});
              const assets=a.emptyAssets();assets.payrollAutoPassphrase='synthetic cache credential';
              const input={confirmedAt:Date.now(),index:{format:'finance-cloud-index-v1',years:['2026']},indexRef:{id:'index',etag:'revision'},files:[{year:'2026',id:'year',etag:'revision'}],years:[{year:'2026',document:{format:'finance-cloud-document-v1',records:[],deleted:[],conflicts:[]}}],assets,assetsRef:{id:'assets',etag:'revision'},rules:r.emptyRules(),rulesRef:null};
              const guard=m.browserLockEpoch(localStorage);
              if(!await m.writeRememberedDisplayCache(c,k,()=>cache.makeDisplayCache(input),guard))throw Error('cache write failed');
              const cryptoModule=await import('/dist/src/cloud/cloud-crypto.js');
              const rawYear={slot:'2026',id:'year',etag:'revision',text:await cryptoModule.encryptDocument(input.years[0].document,k.key,k.salt)};
              if(!await m.writeRememberedEncryptedFiles(c,k,[rawYear],guard))throw Error('encrypted file cache write failed');
              const income={confirmedAt:Date.now(),assetsRef:{id:'assets',etag:'revision'},identity:{indexId:'payroll-index',salt:k.salt,generation:null},years:['2026'],entries:[{id:'salary-one',employerId:'main',job:'main',paidOn:'2026-12-01',payPeriod:'2026-11',grossPay:230000,netPay:180000,taxablePay:220000,currency:'JPY',kind:'salary',revision:1}]};
              if(!await m.writeRememberedPayrollCache(c,k,income,guard))throw Error('payroll cache write failed');
              const raw=await new Promise((resolve,reject)=>{const q=indexedDB.open('finance-remembered-browser-key-v1',2);q.onsuccess=()=>{const db=q.result,tx=db.transaction('display');const get=tx.objectStore('display').get(id);get.onsuccess=()=>resolve(get.result);get.onerror=()=>reject(get.error);tx.oncomplete=()=>db.close();};q.onerror=()=>reject(q.error);});
              if(Object.keys(raw).sort().join(',')!=='data,id,iv,keyOperationId,revision'||!(raw.data instanceof ArrayBuffer))throw Error('unexpected plaintext metadata');
            }""")
            page.reload()
            self.assertTrue(page.evaluate("""async()=>{
              const m=await import('/dist/src/cloud/remembered-browser.js');
              const c={clientId:'78a9834b-ab02-4123-ad31-37ad28ee2050',homeAccountId:'synthetic-display-cache-e2e'};
              const guard=m.browserLockEpoch(localStorage),snapshot=await m.readRememberedDisplayCache(c,guard);
              if(!snapshot||snapshot.years[0].year!=='2026'||snapshot.years[0].document.records.length||!snapshot.payrollConfigured||'payrollAutoPassphrase' in snapshot.assets)return false;
              if(await m.readRememberedDisplayCache({...c,homeAccountId:'synthetic-other-account'},guard))return false;
              const key=await m.readBrowserKey(c),files=await m.readRememberedEncryptedFiles(c,key,guard);
              const {displayRevision}=await import('/dist/src/cloud/display-cache.js');
              if(!await m.writeRememberedDisplayCache(c,key,()=>{throw Error('unchanged cache regenerated');},guard,undefined,displayRevision(snapshot)))return false;
              if((await m.readRememberedDisplayCache(c,guard))?.confirmedAt!==snapshot.confirmedAt)return false;
              if(files.length!==1||files[0].id!=='year'||files[0].etag!=='revision')return false;
              const {OneDriveTestClient}=await import('/dist/src/cloud/onedrive-api.js');
              const client=new OneDriveTestClient('synthetic token',async()=>{throw Error('unexpected remote body download');});
              client.restoreVerifiedEncryptedReads(key.dataSetId,files);
              if((await client.readListedYearVault({year:'2026',id:'year',etag:'revision'})).text!==files[0].text)return false;
              const income=await m.readRememberedPayrollCache(c,guard);
              if(income?.entries[0]?.netPay!==180000||await m.readRememberedPayrollCache({...c,homeAccountId:'synthetic-other-account'},guard))return false;
              // A confirmed mutation hides the persisted old view, not its key.
              if(!await m.invalidateRememberedDisplayCache(c,key,guard)||await m.readRememberedDisplayCache(c,guard))return false;
              if(await m.writeRememberedDisplayCache(c,key,()=>snapshot,guard))return false;
              const fresh={...snapshot,confirmedAt:Date.now()+1000,assetsRef:{id:'assets',etag:'revision-two'}};
              if(!await m.writeRememberedDisplayCache(c,key,()=>fresh,guard,{from:income.assetsRef,to:fresh.assetsRef})||(await m.readRememberedDisplayCache(c,guard))?.confirmedAt!==fresh.confirmedAt)return false;
              const rebound=await m.readRememberedPayrollCache(c,guard);
              if(rebound?.assetsRef.etag!=='revision-two'||rebound.confirmedAt!==income.confirmedAt||rebound.entries[0].netPay!==180000)return false;
              await m.invalidateRememberedPayrollCache(c,key,guard);
              if(await m.readRememberedPayrollCache(c,guard)||!await m.readRememberedDisplayCache(c,guard)||await m.writeRememberedPayrollCache(c,key,income,guard))return false;
              if(!await m.writeRememberedPayrollCache(c,key,{...income,confirmedAt:Date.now()+1000},guard))return false;
              m.setManualLock(localStorage);
              if(await m.readRememberedDisplayCache(c,guard)||(await m.readRememberedEncryptedFiles(c,key,guard)).length||await m.readRememberedPayrollCache(c,guard))return false;
              await m.forgetBrowserKey(c);
              const count=await new Promise((resolve,reject)=>{const q=indexedDB.open('finance-remembered-browser-key-v1',2);q.onsuccess=()=>{const db=q.result,tx=db.transaction('display'),get=tx.objectStore('display').count();get.onsuccess=()=>resolve(get.result);get.onerror=()=>reject(get.error);tx.oncomplete=()=>db.close();};q.onerror=()=>reject(q.error);});
              return count===0&&await m.readBrowserKey(c)===null;
            }"""))
            self.assertFalse(errors,errors)
        finally:context.close()

    def test_startup_display_precedes_auth_and_lock_revokes_it(self):
        # Normal Graph-backed startup generates the real IndexedDB caches; a
        # later cold page deliberately stalls Microsoft authentication.
        import mimetypes, re, json
        from urllib.parse import unquote
        from playwright.sync_api import expect
        context=self.browser.new_context(viewport={'width':1100,'height':850},service_workers='block')
        # This scenario simulates a reachable network with stalled/rejected auth;
        # its routed Graph responses must not depend on the host's online state.
        context.add_init_script("Object.defineProperty(Navigator.prototype,'onLine',{configurable:true,get:()=>true});")
        base=self.base+'/'
        stalled=False
        errors=[]
        remote={}
        payroll_body_reads=[]
        payroll_year_lists=[]
        payroll_index_paths=[]
        folders=['','finance','finance/statements','finance/settings','finance/rules','payroll','payroll/statements']
        for number,path in enumerate(folders):
            remote[path]={'id':f'fixture-folder-{number}','name':path.rsplit('/',1)[-1],'folder':{'childCount':0}}
        def item(path):
            value=remote[path]
            result={k:v for k,v in value.items() if k!='text'}
            if 'text' in value:
                result.update(size=len(value['text'].encode('utf-8')),parentReference={'id':remote[path.rpartition('/')[0]]['id']},**{'@microsoft.graph.downloadUrl':'https://fixture.1drv.com/'+value['id']})
            return result
        cors={'access-control-allow-origin':'*','access-control-allow-methods':'GET, OPTIONS','access-control-allow-headers':'authorization,content-type,if-none-match,cache-control,pragma,accept'}
        def serve(route):
            url=route.request.url;parsed=urlsplit(url)
            if parsed.hostname=='graph.microsoft.com':
                def reply(value,status=200):
                    route.fulfill(status=status,headers=cors,content_type='application/json',body=json.dumps(value))
                if route.request.method=='OPTIONS':return route.fulfill(status=204,headers=cors)
                if route.request.method!='GET':
                    errors.append('Unexpected fixture Graph write');return reply({},405)
                if parsed.path=='/v1.0/me/drive/special/approot':return reply(item(''))
                prefix='/v1.0/me/drive/items/'
                if not parsed.path.startswith(prefix):
                    errors.append('Unexpected fixture Graph path');return reply({},404)
                tail=unquote(parsed.path[len(prefix):]);listing=tail.endswith('/children')
                if listing:tail=tail[:-len('/children')].removesuffix(':')
                parent,_,child=tail.partition(':/')
                paths={v['id']:k for k,v in remote.items()}
                path='/'.join(filter(None,[paths[parent],child])) if parent in paths else None
                if path=='payroll/index.enc':payroll_index_paths.append(tail)
                if path not in remote:return reply({'error':{'code':'itemNotFound'}},404)
                if listing:
                    if path=='payroll/statements':payroll_year_lists.append(path)
                    return reply({'value':[item(p) for p in remote if p!=path and p.rpartition('/')[0]==path]})
                return reply(item(path))
            if parsed.hostname=='fixture.1drv.com':
                value=next((v for v in remote.values() if v['id']==parsed.path.lstrip('/') and 'text' in v),None)
                if value is None:return route.fulfill(status=404,headers=cors,body='')
                if value['id'].startswith('payroll-year'):payroll_body_reads.append(value['id'])
                return route.fulfill(status=200,headers=cors,content_type='application/octet-stream',body=value['text'])
            if not url.startswith(base):return route.abort()
            name=parsed.path.lstrip('/')
            if name=='seed.html':return route.fulfill(status=200,content_type='text/html',body='<!doctype html><title>Fixture</title>')
            if name=='vendor/msal/msal-browser.bundle.js':
                init=("return new Promise((resolve,reject)=>{window.resolveFinanceAuth=resolve;window.rejectFinanceAuth=()=>reject(Object.assign(new Error('synthetic offline'),{errorCode:'network_error'}));const root=document.documentElement;root.dataset.fixtureAuthCount=String(Number(root.dataset.fixtureAuthCount||0)+1);root.dataset.fixtureAuthStalled='true';});" if stalled else 'return Promise.resolve();')
                sdk="export class PublicClientApplication {initialize(){"+init+"} async handleRedirectPromise(){return null;} getAllAccounts(){return [{homeAccountId:'synthetic-startup-e2e'}];} getActiveAccount(){return this.active??null;} setActiveAccount(account){this.active=account;} async acquireTokenSilent(){return {account:this.active,accessToken:'synthetic',expiresOn:new Date(Date.now()+120000)};}}"
                return route.fulfill(status=200,content_type='text/javascript',body=sdk)
            path=(ROOT/'dist'/(name or 'index.html')).resolve()
            if not path.is_relative_to((ROOT/'dist').resolve()) or not path.is_file():return route.abort()
            route.fulfill(status=200,content_type=mimetypes.guess_type(str(path))[0] or 'application/octet-stream',body=path.read_bytes())
        context.route('**/*',serve)
        try:
            seed=context.new_page();seed.goto(base+'seed.html')
            fixture=seed.evaluate('''async()=>{
              const m=await import('/src/cloud/remembered-browser.js'),c=await import('/src/cloud/cloud-crypto.js'),a=await import('/src/cloud/assets.js'),r=await import('/src/cloud/merchant-rules.js'),mrg=await import('/src/cloud/merge.js'),layout=await import('/src/cloud/layout.js');
              const account={clientId:'78a9834b-ab02-4123-ad31-37ad28ee2050',homeAccountId:'synthetic-startup-e2e'};
              localStorage.setItem('finance-onedrive-public-client-id-v1',account.clientId);
              localStorage.setItem('finance-msal-selected-account-v1:'+account.clientId,account.homeAccountId);
              const key={key:await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']),salt:btoa(String.fromCharCode(...new Uint8Array(16).fill(8))),dataSetId:null};
              const op=m.beginBrowserRetention(localStorage);await m.rememberBrowserKey(account,key,op.check);op.resume();
              const day=new Date().toLocaleDateString('sv-SE'),period=day.slice(0,7),year=day.slice(0,4),historic=String(Number(year)-8),oldMonth=historic+'-02';
              const statement=month=>({provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'paste',sourceName:'synthetic startup',billingMonth:month,paymentDate:month+'-27',statedTotal:12345,confirmation:'confirmed',warnings:[],rows:[{id:'row',usedOn:month+'-01',merchant:'synthetic merchant',amount:12345}]});
              const current={...mrg.emptyDocument(),records:[{id:'current',statement:statement(period)}]},past={...mrg.emptyDocument(),records:[{id:'past',statement:statement(oldMonth)}]};
              const files=[{year:historic,id:'old-file',etag:'old-revision'},{year,id:'new-file',etag:'new-revision'}];
              const assets=a.emptyAssets();assets.payrollAutoPassphrase='synthetic payroll credential';assets.birthMonth='2001-01';assets.cardPreferences={'rakuten-mizuho':{name:'SAMPLE CACHE CARD'}};
              assets.snapshots=[{id:'synthetic-balance',accountId:'rakuten-bank',balance:987654,observedAt:new Date().toISOString()},{id:'synthetic-cash',accountId:'cash-savings',balance:100000,observedAt:new Date().toISOString()},{id:'synthetic-nisa',accountId:'nisa',balance:200000,observedAt:new Date().toISOString()}];
              assets.oneTime=[{id:'cached-movement',name:'SAMPLE CACHE MOVEMENT',date:day,kind:'transfer',status:'planned',amount:1234,fromAccountId:'rakuten-bank',toAccountId:'cash-savings'}];
              assets.recurring=[{id:'cached-cost',name:'SAMPLE CACHE CONTRACT',kind:'expense',fromAccountId:'rakuten-bank',toAccountId:null,frequency:'monthly',dayOfMonth:15,monthOfYear:null,weekday:null,startOn:year+'-01-01',endOn:null,categoryId:null,enabled:true,amount:1300}];
              const index={format:'finance-cloud-index-v1',years:files.map(f=>f.year),coverage:[layout.describeYear(files[0],past),layout.describeYear(files[1],current)]};
              const rules={...r.emptyRules(),rules:[{id:'cache-rule',pattern:'synthetic merchant',displayName:'SAMPLE CACHE SHOP',cardId:null,mode:'exact',enabled:true,priority:0}]};
              const enc=new TextEncoder(),payrollSalt=c.freshSalt(),payrollKey=await c.deriveCloudKey(assets.payrollAutoPassphrase,payrollSalt);
              const b64=bytes=>btoa(String.fromCharCode(...bytes));
              async function payroll(kind,body){const iv=crypto.getRandomValues(new Uint8Array(12)),data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(kind==='index'?'Payroll OneDrive index v1':'Payroll OneDrive annual records v1')},payrollKey,enc.encode(JSON.stringify(body)));return JSON.stringify({format:'payroll-cloud-envelope-v1',kind,salt:payrollSalt,iterations:310000,iv:b64(iv),data:b64(new Uint8Array(data))});}
              const fiscal=String(Number(year)-(Number(period.slice(5))<4?1:0));
              const salary={id:101,revision:1,form:{targetMonth:period,paymentDate:period+'-01',job:'main',kind:'salary',net:'186543',gross:'230000',taxable:'220000'},originalId:'11111111-2222-4333-8444-555555555555',originalMonth:period,pdfSize:100,fileName:'synthetic-payroll.pdf'};
              const graphFiles={};
              function add(path,id,eTag,text){graphFiles[path]={id,eTag,name:path.split('/').at(-1),text};}
              add('finance/index.enc','index','index-revision',await c.encryptIndex(index,key.key,key.salt,null,'v4'));
              add('finance/statements/'+historic+'.enc','old-file','old-revision',await c.encryptDocument(past,key.key,key.salt));
              add('finance/statements/'+year+'.enc','new-file','new-revision',await c.encryptDocument(current,key.key,key.salt));
              add('finance/settings/assets.enc','assets','asset-revision',await c.encryptAssets(assets,key.key,key.salt));
              add('finance/rules/merchants.enc','rules','rules-revision',await c.encryptRules(rules,key.key,key.salt));
              add('payroll/index.enc','payroll-index','payroll-index-revision',await payroll('index',{format:'payroll-index-v2',years:[String(Number(fiscal)-1),fiscal]}));
              add('payroll/statements/'+fiscal+'.enc','payroll-year','payroll-year-revision',await payroll('year',{format:'payroll-annual-v1',records:[salary],deleted:[]}));
              add('payroll/statements/'+String(Number(fiscal)-1)+'.enc','payroll-year-old','payroll-old-revision',await payroll('year',{format:'payroll-annual-v1',records:[],deleted:[]}));
              if(await m.readRememberedDisplayCache(account,()=>{})||await m.readRememberedPayrollCache(account,()=>{}))throw Error('unexpected pre-existing cache');
              return {period:{current:period,historic:oldMonth},graphFiles};
            }''')
            remote.update(fixture['graphFiles']);period=fixture['period'];seed.close()
            first=context.new_page();first.on('pageerror',lambda exc:errors.append(str(exc)))
            first.goto(base,wait_until='domcontentloaded')
            expect(first.locator('#home-content')).to_contain_text('987,654',timeout=20000)
            expect(first.locator('#home-content')).to_contain_text('186,543',timeout=20000)
            # Wait for the actual committed cache transactions, not a sleep or a
            # manually injected display snapshot.
            cached=first.evaluate('''async()=>{
              const m=await import('/src/cloud/remembered-browser.js');
              const account={clientId:'78a9834b-ab02-4123-ad31-37ad28ee2050',homeAccountId:'synthetic-startup-e2e'},guard=m.browserLockEpoch(localStorage);
              for(let i=0;i<150;i++){
                const display=await m.readRememberedDisplayCache(account,guard),payroll=await m.readRememberedPayrollCache(account,guard);
                if(display&&payroll?.shards?.length===2)return {income:payroll.entries.some(e=>e.netPay===186543),milestones:window.financePerformanceReport().startupMilestonesMs};
                await new Promise(r=>setTimeout(r,100));
              }
              return null;
            }''')
            self.assertIsNotNone(cached,'ordinary synchronization must generate both caches')
            self.assertTrue(cached['income']);self.assertIsNone(cached['milestones']['homeCache'])
            for milestone in ['homeOnline','oneDriveVerified','payrollVerified']:
                self.assertIsInstance(cached['milestones'][milestone],(int,float))
            # A successful unchanged online refresh must retain the actual Home DOM.
            expect(first.locator('#cloud-live-refresh')).to_be_enabled(timeout=15000)
            before_refresh=first.evaluate('window.financePerformanceReport().requests["graph.get"]')
            # This success is a transient info toast, not a persisted activity row.
            # Observe the actual notification before clicking, even if Payroll
            # immediately replaces it. Require new Graph traffic as well.
            first.evaluate("""()=>{window.initialHomeMetrics=document.querySelector('#home-content .home-metrics');
              const message=document.querySelector('#toast .activity-message');
              const observer=new MutationObserver(()=>{if(message.textContent==='OneDriveから最新データを読み込みました。'){
                document.documentElement.dataset.fixtureRefreshDone='true';observer.disconnect();}});
              observer.observe(message,{childList:true,characterData:true,subtree:true});
              document.getElementById('cloud-live-refresh').click();}""")
            expect(first.locator('html')).to_have_attribute('data-fixture-refresh-done','true',timeout=20000)
            self.assertGreater(first.evaluate('window.financePerformanceReport().requests["graph.get"]'),before_refresh)
            self.assertTrue(first.evaluate("!!window.initialHomeMetrics && window.initialHomeMetrics===document.querySelector('#home-content .home-metrics')"))
            first.close()
            self.assertEqual(len(payroll_body_reads),2)
            self.assertEqual(len(payroll_year_lists),2)
            warm=context.new_page();warm.on('pageerror',lambda exc:errors.append(str(exc)))
            warm.goto(base,wait_until='domcontentloaded')
            warm.wait_for_function('() => window.financePerformanceReport?.().startupMilestonesMs.payrollVerified != null',timeout=20000)
            expect(warm.locator('#home-content')).to_contain_text('186,543')
            self.assertEqual(len(payroll_body_reads),2,'unchanged annual body must not be downloaded after navigation')
            self.assertEqual(len(payroll_year_lists),4)
            self.assertTrue(payroll_index_paths)
            self.assertTrue(all(path=='fixture-folder-0:/payroll/index.enc' for path in payroll_index_paths),payroll_index_paths)
            self.assertEqual(warm.evaluate("window.financePerformanceReport().phases['payroll.year-decode']?.count ?? 0"),0)
            warm.close();stalled=True
            page=context.new_page();page.on('pageerror',lambda exc:errors.append(str(exc)))
            page.goto(base+'?v=2.8.0#home',wait_until='domcontentloaded')
            expect(page.locator('html')).to_have_attribute('data-fixture-auth-stalled','true',timeout=15000)
            self.assertTrue(page.evaluate('()=>navigator.onLine'),'mocked authentication requires an online browser')
            expect(page.locator('#home-content')).to_contain_text('987,654',timeout=15000)
            self.assertIn('12,345',page.locator('#home-content').inner_text())
            expect(page.locator('#home-content')).to_contain_text('186,543',timeout=15000)
            expect(page.locator('#home-content')).to_contain_text('給与：前回取得分を使用中')
            self.assertEqual(page.locator('.display-cache-notice').count(),0)
            expect(page.locator('#toast .activity-message')).to_have_text('最新データを同期中…')
            milestones=page.evaluate('()=>window.financePerformanceReport().startupMilestonesMs')
            self.assertIsInstance(milestones['homeCache'],(int,float))
            self.assertIsNone(milestones['homeOnline'])
            self.assertIsNone(milestones['oneDriveVerified'])
            self.assertIsNone(milestones['payrollVerified'])
            missing_balance=page.evaluate('''async()=>{
              const {homeOverview}=await import('/src/home/overview.js'),{emptyAssets}=await import('/src/cloud/assets.js');
              const assets=emptyAssets();assets.payrollDepositAccount='rakuten-bank';
              assets.snapshots=[{id:'r',accountId:'rakuten-bank',balance:100000,observedAt:'2026-12-20T00:00:00Z'},{id:'m',accountId:'mizuho-bank',balance:20000,observedAt:'2026-12-20T00:00:00Z'}];
              const source={records:[],rules:[],categories:[],assets,payroll:{ready:true,stale:true,syncedAt:Date.parse('2026-12-25T00:00:00Z'),years:['2026'],entries:[]}};
              const model=homeOverview(source,'2027-01-15');
              return {rakuten:model.accounts.find(a=>a.id==='rakuten-bank').current,mizuho:model.accounts.find(a=>a.id==='mizuho-bank').current,monthEnd:model.monthEnd.rakuten};
            }''')
            self.assertEqual(missing_balance,{'rakuten':None,'mizuho':20000,'monthEnd':None})
            page.evaluate("()=>{window.dispatchEvent(new Event('online'));window.dispatchEvent(new Event('focus'));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));document.dispatchEvent(new Event('visibilitychange'));}")
            expect(page.locator('html')).to_have_attribute('data-fixture-auth-count','1')
            self.assertFalse(page.locator('#home-view').evaluate("el=>el.classList.contains('finance-cloud-gated')"))
            self.assertFalse(page.locator('#manage-view').evaluate("el=>el.classList.contains('finance-cloud-gated')"))
            self.assertFalse(page.locator('#import-view').evaluate("el=>el.classList.contains('finance-cloud-gated')"))
            page.locator('#nav-import').evaluate('el=>el.click()')
            csv='架空名義,****0000,三井住友カードＶＩＳＡ（ＮＬ）,,,\n2026/7/5,架空店舗,1300,1,1,1300\n,,,,,1300\n'
            page.locator('#file-input').set_input_files({'name':'202608.csv','mimeType':'text/csv','buffer':csv.encode('utf-8')})
            expect(page.locator('#amount-stated')).to_contain_text('1,300')
            expect(page.locator('#import-payment-date')).to_be_enabled()
            page.locator('#import-payment-date').fill('2026-08-10')
            expect(page.locator('#import-payment-date')).to_have_value('2026-08-10')
            expect(page.locator('#batch-import')).to_be_disabled()
            self.assertTrue(page.locator('#reports-view').evaluate("el=>el.classList.contains('finance-cloud-gated')"))
            page.locator('#nav-manage').evaluate('el=>el.click()')
            expect(page.locator('#manage-list')).to_contain_text('SAMPLE CACHE CARD')
            expect(page.locator('#manage-rows input[aria-label="利用先"]')).to_have_value('SAMPLE CACHE SHOP')
            for selector in ['#manage-delete','#manage-save','#manage-manual-zero-open']:
                expect(page.locator(selector)).to_be_disabled()
            for selector in ['#manage-add-row','#manage-rows input[aria-label="利用先"]','#manage-payment']:
                expect(page.locator(selector)).to_be_enabled()
            manager_field=page.locator('#manage-rows input[aria-label="利用先"]')
            manager_field.fill('CACHE STATEMENT DRAFT');manager_field.press('Tab')
            expect(page.locator('#manage-save')).to_be_disabled()
            expect(page.locator('#manage-clear-changes')).to_be_enabled()
            page.locator('#manage-clear-changes').click();expect(manager_field).to_have_value('SAMPLE CACHE SHOP')
            page.locator('#manage-period').evaluate("(el,value)=>{el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}));}",period['historic'])
            expect(page.locator('#manage-list')).to_contain_text('この期間の明細は未取得です')
            expect(page.locator('#manage-rows input')).to_have_count(0)
            page.locator('#manage-period').evaluate("(el,value)=>{el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}));}",period['current'])
            expect(page.locator('#manage-list')).to_contain_text('SAMPLE CACHE CARD')
            page.locator('#nav-rules').evaluate('el=>el.click()')
            expect(page.locator('#rules-list')).to_contain_text('SAMPLE CACHE SHOP')
            self.assertFalse(page.locator('#rules-form').evaluate('el=>el.inert'))
            expect(page.locator('#rules-list .rules-item-actions button').first).to_be_enabled()
            page.locator('#rules-list .rules-item-actions button').first.click()
            page.locator('#rule-pattern').fill('CACHE RULE DRAFT')
            expect(page.locator('#rule-save')).to_be_disabled()
            page.locator('#rules-search').fill('not-present')
            expect(page.locator('#rules-list')).not_to_contain_text('SAMPLE CACHE SHOP')
            page.locator('#rules-search').fill('')
            page.locator('#rules-category-jump').click();expect(page.locator('#categories-dialog')).to_be_visible()
            page.locator('#rules-category-name').fill('CACHE CATEGORY DRAFT');expect(page.locator('#categories-dialog-save')).to_be_disabled()
            page.locator('#categories-dialog-cancel').click();page.get_by_role('button',name='破棄する',exact=True).click()
            page.locator('#rules-pick-merchant').click();expect(page.locator('#recent-merchants-dialog')).to_be_visible()
            page.locator('#recent-merchants-period').fill(period['historic']);expect(page.locator('#recent-merchants-list')).to_contain_text('この期間の明細は未取得です')
            page.locator('#recent-merchants-close').click()
            page.locator('#nav-settings').evaluate('el=>el.click()')
            page.locator('#settings-card-disclosure > summary').click()
            expect(page.locator('#settings-card-list')).to_contain_text('SAMPLE CACHE CARD')
            expect(page.locator('#settings-card-save')).to_be_disabled()
            card_field=page.locator('#settings-card-list .card-setting-item:visible').get_by_label('表示名')
            expect(card_field).to_be_enabled();card_field.fill('CACHE CARD DRAFT')
            expect(page.locator('#assets-birth-month')).to_have_value('2001-01')
            page.locator('#nav-assets').evaluate('el=>el.click()')
            self.assertEqual(page.locator('.display-cache-notice').count(),0)
            expect(page.locator('#assets-account-main')).to_contain_text('987,654')
            expect(page.locator('#assets-once-list')).to_contain_text('SAMPLE CACHE MOVEMENT')
            expect(page.locator('#assets-once-add')).to_be_enabled()
            self.assertFalse(page.locator('#assets-account-main .assets-balance-form').first.evaluate('el=>el.inert'))
            bank=page.get_by_role('spinbutton',name='楽天銀行の残高',exact=True)
            bank.fill('12345');expect(page.get_by_role('button',name='楽天銀行の残高を保存')).to_be_disabled()
            page.locator('#assets-once-add').click();expect(page.locator('#assets-once-dialog')).to_be_visible()
            page.locator('#assets-once-name').fill('CACHE MOVEMENT DRAFT')
            expect(page.locator('#assets-once-save')).to_be_disabled()
            page.locator('#assets-once-cancel').click();page.get_by_role('button',name='破棄する',exact=True).click()
            expect(page.locator('#assets-once-dialog')).not_to_be_visible()
            page.locator('#nav-future').evaluate('el=>el.click()')
            expect(page.locator('#future-results .future-chart-svg')).to_be_visible(timeout=15000)
            page.locator('#nav-subscriptions').evaluate('el=>el.click()')
            expect(page.locator('#subscriptions-content')).to_contain_text('SAMPLE CACHE CONTRACT')
            expect(page.locator('#subscriptions-content .fixed-cost-registration-actions button').first).to_be_enabled()
            expect(page.locator('#subscriptions-content .fixed-cost-item-actions button').first).to_be_enabled()
            page.locator('#subscriptions-content .fixed-cost-item-actions button').first.click()
            expect(page.locator('.fixed-cost-dialog')).to_be_visible()
            page.locator('.fixed-cost-dialog [name="note"]').fill('CACHE COST DRAFT')
            expect(page.locator('.fixed-cost-dialog').get_by_role('button',name='保存',exact=True)).to_be_disabled()
            page.locator('.fixed-cost-dialog').get_by_role('button',name='閉じる',exact=True).click()
            page.get_by_role('button',name='破棄する',exact=True).click()
            page.locator('#nav-summary').evaluate('el=>el.click()')
            expect(page.locator('#monthly-content')).to_contain_text('12,345',timeout=15000)
            expect(page.locator('#monthly-content')).to_contain_text('186,543',timeout=15000)
            page.locator('#monthly-period').evaluate("(el,value)=>{el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}));}",period['historic'])
            expect(page.locator('#monthly-content')).to_contain_text('この期間の明細は未取得です',timeout=15000)
            self.assertNotIn('12,345',page.locator('#monthly-content').inner_text())
            page.locator('#nav-home').evaluate('el=>el.click()')
            page.evaluate("window.initialHomeMetrics=document.querySelector('#home-content .home-metrics')")
            page.evaluate('window.rejectFinanceAuth()')
            expect(page.locator('#cloud-live-refresh')).to_be_enabled(timeout=15000)
            self.assertEqual(page.locator('.display-cache-notice').count(),0)
            self.assertIn('987,654',page.locator('#home-content').inner_text())
            self.assertTrue(page.evaluate("!!window.initialHomeMetrics && window.initialHomeMetrics===document.querySelector('#home-content .home-metrics')"))
            self.assertFalse(page.locator('#cloud-connect-dialog').evaluate('el=>el.open'))
            page.locator('#nav-import').evaluate('el=>el.click()')
            expect(page.locator('#amount-stated')).to_contain_text('1,300')
            expect(page.locator('#import-payment-date')).to_have_value('2026-08-10')
            expect(page.locator('#batch-import')).to_be_disabled()
            page.locator('#nav-rules').evaluate('el=>el.click()');expect(page.locator('#rule-pattern')).to_have_value('CACHE RULE DRAFT')
            page.locator('#nav-settings').evaluate('el=>el.click()');expect(card_field).to_have_value('CACHE CARD DRAFT')
            # Close/reopen, then lock from another tab while auth is stalled.
            page.close();page=context.new_page();page.on('pageerror',lambda exc:errors.append(str(exc)))
            page.goto(base,wait_until='domcontentloaded')
            expect(page.locator('#home-content')).to_contain_text('987,654',timeout=15000)
            page.locator('#nav-manage').evaluate('el=>el.click()')
            expect(page.locator('#manage-list')).to_contain_text('SAMPLE CACHE CARD')
            page.locator('#manage-rows input[aria-label="利用先"]').fill('LOCKED STATEMENT DRAFT')
            page.locator('#manage-rows input[aria-label="利用先"]').press('Tab')
            page.locator('#nav-rules').evaluate('el=>el.click()')
            expect(page.locator('#rules-list')).to_contain_text('SAMPLE CACHE SHOP')
            page.locator('#nav-settings').evaluate('el=>el.click()')
            expect(page.locator('#settings-card-list')).to_contain_text('SAMPLE CACHE CARD')
            page.locator('#settings-card-disclosure > summary').click();page.locator('#settings-card-list .card-setting-item:visible').get_by_label('表示名').fill('LOCKED CARD DRAFT')
            page.locator('#nav-rules').evaluate('el=>el.click()');page.locator('#rules-list .rules-item-actions button').first.click();page.locator('#rule-pattern').fill('LOCKED RULE DRAFT')
            page.locator('#rules-category-jump').click();page.locator('#rules-category-name').fill('LOCKED CATEGORY DRAFT')
            page.locator('#nav-home').evaluate('el=>el.click()')
            other=context.new_page();other.goto(base+'seed.html')
            other.evaluate("async()=>{const m=await import('/src/cloud/remembered-browser.js');m.setManualLock(localStorage);m.notifyOtherFinanceTabs(localStorage);}")
            expect(page.locator('#home-view')).to_have_class(re.compile(r'\bfinance-cloud-gated\b'),timeout=15000)
            expect(page.locator('#home-content')).not_to_contain_text('987,654',timeout=15000)
            expect(page.locator('#monthly-content')).not_to_contain_text('12,345',timeout=15000)
            expect(page.locator('#assets-account-main')).not_to_contain_text('987,654')
            expect(page.locator('#assets-once-list')).not_to_contain_text('SAMPLE CACHE MOVEMENT')
            expect(page.locator('#subscriptions-content')).not_to_contain_text('SAMPLE CACHE CONTRACT')
            expect(page.locator('#future-results .future-chart-svg')).to_have_count(0)
            expect(page.locator('#manage-list')).not_to_contain_text('SAMPLE CACHE CARD')
            expect(page.locator('#manage-rows input')).to_have_count(0)
            expect(page.locator('#rules-list')).not_to_contain_text('SAMPLE CACHE SHOP')
            expect(page.locator('#settings-card-list')).not_to_contain_text('SAMPLE CACHE CARD')
            expect(page.locator('#rule-pattern')).to_have_value('')
            expect(page.locator('#categories-dialog')).not_to_be_visible();expect(page.locator('#rules-category-name')).to_have_value('')
            self.assertNotIn('LOCKED CARD DRAFT',page.locator('#settings-card-list input').evaluate_all('xs=>xs.map(x=>x.value)'))
            expect(page.locator('#assets-birth-month')).to_have_value('')
            page.reload(wait_until='domcontentloaded')
            expect(page.locator('html')).to_have_attribute('data-finance-ready','true',timeout=15000)
            self.assertTrue(page.locator('#home-view').evaluate("el=>el.classList.contains('finance-cloud-gated')"))
            expect(page.locator('#home-content')).not_to_contain_text('987,654',timeout=15000)
            self.assertFalse(errors,errors)
        finally:context.close()

    def test_remembered_browser_cross_tab_lock_after_commit(self):
        # Same-origin secure-context IndexedDB and storage events; no account or Finance data.
        page,context,errors=self.create_page()
        try:
            other=context.new_page();other.goto(self.base+'/tests/e2e/finance-fixture.html')
            page.evaluate('''async()=>{
              const mod=await import('/dist/src/cloud/remembered-browser.js');
              const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
              const context={clientId:'78a9834b-ab02-4123-ad31-37ad28ee2050',homeAccountId:'synthetic-browser-e2e'};
              const record={key,salt:btoa(String.fromCharCode(...new Uint8Array(16).fill(6))),dataSetId:null};
              const op=mod.beginBrowserRetention(localStorage);
              window.race={mod,context,record,op,events:0};
              window.addEventListener('storage',e=>{if(e.key===mod.CROSS_TAB_LOCK_KEY)race.events++;});
              await mod.rememberBrowserKey(context,record,op.check);
            }''')
            other.evaluate('''async()=>{const mod=await import('/dist/src/cloud/remembered-browser.js');mod.setManualLock(localStorage);mod.notifyOtherFinanceTabs(localStorage);}''')
            page.wait_for_function('race.events===1')
            self.assertTrue(page.evaluate('''()=>{try{race.op.resume();return false;}catch{return race.mod.isManuallyLocked(localStorage);}}'''))
            page.evaluate('''async()=>{const op=race.mod.beginBrowserRetention(localStorage);await race.mod.rememberBrowserKey(race.context,race.record,op.check);op.resume();}''')
            self.assertFalse(other.evaluate('''async()=>{const mod=await import('/dist/src/cloud/remembered-browser.js');return mod.isManuallyLocked(localStorage);}'''))
            self.assertTrue(page.evaluate('''async()=>!(await race.mod.readBrowserKey(race.context)).key.extractable'''))
            self.assertFalse(errors,errors)
        finally:context.close()


def parallel_tests(names):
    """Run the selected tests in two isolated processes, without retries."""
    loader = unittest.TestLoader()
    suite = (loader.loadTestsFromNames(names, module=sys.modules[__name__]) if names
             else loader.loadTestsFromModule(sys.modules[__name__]))

    def test_ids(tests):
        for item in tests:
            if isinstance(item, unittest.TestSuite):
                yield from test_ids(item)
            else:
                yield item.id().removeprefix('__main__.')

    ids = list(test_ids(suite))
    if loader.errors or not ids or len(ids) != len(set(ids)):
        raise SystemExit('E2E discovery failed: ' + '; '.join(loader.errors))
    shards = [ids[i::2] for i in range(2)]

    def run(shard):
        index, selected = shard
        if not selected:
            return 0
        print(f'[E2E {index + 1}/2] {len(selected)} tests', flush=True)
        with subprocess.Popen([sys.executable, '-u', str(Path(__file__).resolve()), *selected],
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              text=True, bufsize=1) as process:
            for line in process.stdout:
                print(f'[E2E {index + 1}/2] {line}', end='', flush=True)
            return process.wait()

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(run, enumerate(shards)))
    print(f'[E2E] {len(ids)} tests assigned; worker exit codes: {results}', flush=True)
    return 1 if any(results) else 0


# Daily PR coverage. The default CLI still runs every detailed scenario.
CRITICAL = ['FixtureMarkupTests'] + ['FinanceBrowserTests.' + name for name in (
    'test_first_connection_autofill_form_and_retry_without_settings',
    'test_microsoft_reconnect_silent_first_preserves_draft',
    'test_microsoft_startup_restores_only_pinned_session_and_respects_signout',
    'test_security_confirmation_typed_cleanup_and_rotation',
    'test_parallel_pdf_save_and_cold_unlock',
    'test_import_duplicate_keeps_preview_card_choice_and_revision',
    'test_manual_zero_registration_and_actual_replacement',
    'test_manual_zero_only_offers_unregistered_payment_months',
    'test_scoped_single_import_and_reviewed_replacement',
    'test_manager_scoped_period_and_direct_edit',
    'test_settings_recovery_keeps_card_drafts',
    'test_ordinary_confirmations_preserve_drafts_and_targets',
    'test_bank_warning_limits_save_and_show_uncertain_shortage',
    'test_card_and_asset_inflight_form_protection',
    'test_category_pending_input_saved_atomically_and_retried',
    'test_grouped_navigation_reachable_in_short_viewports',
    'test_mobile_import_preview_uses_document_scroll',
    'test_polish_dashboard_coverage_and_report_preview',
    'test_analysis_partial_totals_match_annual_comparison',
    'test_future_nisa_schedule_and_card_rule_lifecycle',
    'test_merchant_rule_save_original_names_and_category_palette',
    'test_fixed_cost_editor_modes_and_account_separation',
    'test_payroll_direct_annual_read_and_cutover',
    'test_payroll_revocation_and_late_results',
    'test_payroll_writer_busy_retries_without_discarding_income',
    'test_scoped_year_index_publication',
    'test_display_cache_real_indexeddb_reopen_and_revocation',
    'test_startup_display_precedes_auth_and_lock_revokes_it',
    'test_remembered_browser_cross_tab_lock_after_commit',
    'test_cloud_gate_pending_and_recovery_action_styles',
    'test_cloud_gate_all_ten_views_full_width_with_consistent_headings',
    'test_pwa_install_metadata_under_project_path',
)]

if __name__ == '__main__':
    if sys.argv[1:2] == ['--parallel']:
        raise SystemExit(parallel_tests(CRITICAL if sys.argv[2:] == ['--critical'] else sys.argv[2:]))
    unittest.main(verbosity=2)
