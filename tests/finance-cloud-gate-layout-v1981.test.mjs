import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {FINANCE_CLOUD_GATE_PAGES} from '../dist/src/ui/cloud-gate.js';

const read=path=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
const pages=['home-view','import-view','manage-view','rules-view','assets-page','future-view',
  'summary-view','analysis-view','reports-view','subscriptions-view'];

test('one canonical heading and subtitle exists for all ten data routes',()=>{
  assert.deepEqual(FINANCE_CLOUD_GATE_PAGES.map(page=>page.id),pages);
  assert.equal(new Set(FINANCE_CLOUD_GATE_PAGES.map(page=>page.id)).size,10);
  for(const page of FINANCE_CLOUD_GATE_PAGES){
    assert.ok(page.title.trim(),page.id);
    assert.ok(page.subtitle.trim(),page.id);
    assert.equal('eyebrow' in page,false,page.id);
    assert.ok(read('public/index.html').includes(`id="${page.id}"`),page.id);
  }
  assert.ok(!FINANCE_CLOUD_GATE_PAGES.some(page=>page.id==='settings-view'));
});

test('the disconnected view hides original headings and gives every page full width',()=>{
  const css=read('public/styles/cloud-gate.css');
  const main=read('src/main.ts');
  assert.match(css,/finance-cloud-gated > :not\(\.finance-cloud-gate\)/);
  assert.match(css,/\.finance-cloud-gate\{[^}]*width:100%;max-width:none!important/s);
  assert.match(css,/\.finance-cloud-gate-panel\{[^}]*width:100%;max-width:none/s);
  assert.match(css,/#import-view\.finance-cloud-gated:not\(\.hidden\)/);
  assert.match(css,/#assets-page/);
  assert.match(main,/syncFinanceCloudGates\(\{/);
  assert.doesNotMatch(main,/maxWidth\s*=\s*650/);
});

test('locked and checking states preserve an explicit accessible title and safe actions',()=>{
  const module=read('src/ui/cloud-gate.ts');
  assert.match(module,/state\.locked\?'OneDrive保管庫はロックされています'/);
  assert.match(module,/state\.checking\?\(state\.progress\?\?'OneDriveに接続中…'\)/);
  assert.match(module,/appendAction\(actions,'保管庫を解除',state\.onUnlock,true\)/);
  assert.match(module,/appendAction\(actions,'Microsoftで再認証',state\.onReauthenticate,true\)/);
  assert.match(module,/const description=document\.createElement\('p'\);description\.textContent=displayMessage/);
  assert.doesNotMatch(module,/\.innerHTML\s*=/);
});

test('only the disconnected manager stops stretching; authenticated scroll rules stay intact',()=>{
  const gateCss=read('public/styles/cloud-gate.css');
  const appCss=read('public/styles/app.css');
  assert.match(gateCss, /@media \(min-width:981px\) \{\s*#manage-view\.finance-cloud-gated:not\(\.hidden\) \{\s*flex:0 0 auto!important;/s);
  assert.match(appCss, /#manage-view \.manage-index > \.statement-list \{[^}]*overflow-y:auto!important;/s);
  assert.match(appCss, /#manage-view #manage-content > \.table-scroll \{[^}]*overflow-y:auto!important;/s);
  assert.doesNotMatch(gateCss, /#manage-view:not\(\.hidden\)\s*\{\s*flex:0 0 auto/);
});

test('checking takes precedence over locked on every page, then manual unlock returns',async()=>{
  const {syncFinanceCloudGates}=await import('../dist/src/ui/cloud-gate.js');
  const node=(tag)=>({tag,dataset:{},classList:{toggle(){},contains(name){return name==='hidden'&&this.hidden===true;}},children:[],textContent:'',append(...items){this.children.push(...items);},prepend(item){this.children.unshift(item);item.remove=()=>{this.children=this.children.filter(n=>n!==item);};},replaceChildren(...items){this.children=items;},setAttribute(){},addEventListener(_,fn){this.click=fn;},querySelector(){return this.children.find(x=>x.className==='finance-cloud-gate')??null;}});
  const roots=new Map(pages.map(id=>[id,node()]));const old=globalThis.document;
  globalThis.document={getElementById:id=>roots.get(id),createElement:node,createTextNode:text=>({textContent:text,children:[]})};
  const flatten=n=>[n,...n.children.flatMap(flatten)];let unlocks=0,retries=0,settings=0,reauths=0;
  const base={blocked:true,locked:true,notice:{kind:'connected',message:''},onRetry(){retries++;},onReauthenticate(){reauths++;},onUnlock(){unlocks++;},onSettings(){settings++;}};
  try{
    syncFinanceCloudGates({...base,checking:true});
    for(const root of roots.values()){const items=flatten(root);assert.ok(items.some(n=>n.textContent==='OneDriveに接続中…'));assert.equal(items.filter(n=>n.tag==='button').length,0);assert.equal(items.filter(n=>n.tag==='section')[0].children.length,1);}
    syncFinanceCloudGates({...base,checking:true,progress:'保管庫を復号中…'});
    for(const root of roots.values()){const items=flatten(root);assert.ok(items.some(n=>n.textContent==='保管庫を復号中…'));assert.equal(items.filter(n=>n.tag==='button').length,0);}
    syncFinanceCloudGates({...base,checking:false});
    for(const root of roots.values()){const action=flatten(root).find(n=>n.textContent==='保管庫を解除');assert.ok(action);action.click();}
    const readablePages=['home-view','summary-view','analysis-view','assets-page','future-view','subscriptions-view','manage-view','rules-view'];
    for(const root of roots.values()){
      root.classList.toggle=(name,value)=>{if(name==='finance-cloud-gated')root.blocked=value;};
      const gate=root.querySelector();gate.remove=()=>{root.children=root.children.filter(n=>n!==gate);};
    }
    syncFinanceCloudGates({...base,checking:true,readablePages});
    for(const [id,root] of roots){assert.equal(root.blocked,!readablePages.includes(id));assert.equal(!!root.querySelector(),!readablePages.includes(id));}
    syncFinanceCloudGates({...base,checking:false});
    for(const root of roots.values())assert.ok(root.querySelector());
    assert.equal(unlocks,pages.length);
    let setups=0;
    syncFinanceCloudGates({...base,checking:false,locked:false,notice:{kind:'not-connected',message:''},onSetup(){setups++;}});
    for(const root of roots.values()){const buttons=flatten(root).filter(n=>n.tag==='button');assert.deepEqual(buttons.map(n=>n.textContent),['OneDriveに接続']);buttons[0].click();}
    assert.equal(setups,pages.length);
    syncFinanceCloudGates({...base,checking:false,locked:false,notice:{kind:'network',message:'通信失敗'}});
    for(const root of roots.values()){const buttons=flatten(root).filter(n=>n.tag==='button');assert.deepEqual(buttons.map(n=>n.textContent),['通信を再試行']);buttons[0].click();}
    assert.equal(retries,pages.length);assert.equal(settings,0);
    syncFinanceCloudGates({...base,checking:false,locked:false,notice:{kind:'reauth',message:'認証失敗'}});
    for(const root of roots.values()){const buttons=flatten(root).filter(n=>n.tag==='button');assert.deepEqual(buttons.map(n=>n.textContent),['Microsoftで再認証']);buttons[0].click();}
    assert.equal(reauths,pages.length);
    // Navigate between two blocked pages: only the visible page needs its DOM.
    for(const [id,root] of roots)root.classList.hidden=id!=='home-view';
    syncFinanceCloudGates({...base,checking:false});
    assert.deepEqual([...roots].filter(([,root])=>root.querySelector()).map(([id])=>id),['home-view']);
    roots.get('home-view').classList.hidden=true;roots.get('manage-view').classList.hidden=false;
    syncFinanceCloudGates({...base,checking:false});
    assert.deepEqual([...roots].filter(([,root])=>root.querySelector()).map(([id])=>id),['manage-view']);
    // Restore the synthetic all-visible fixture for the remaining cases.
    for(const root of roots.values())root.classList.hidden=false;
    syncFinanceCloudGates({...base,checking:false,locked:false});
    for(const root of roots.values()){assert.deepEqual(flatten(root).filter(n=>n.tag==='button').map(n=>n.textContent),['設定を開く']);}
    syncFinanceCloudGates({...base,checking:false,locked:false,recovery:true});
    for(const root of roots.values()){const items=flatten(root);assert.ok(items.some(n=>n.textContent==='保存ロックの確認が必要です'));assert.deepEqual(items.filter(n=>n.tag==='button').map(n=>n.textContent),['設定を開く']);}
  }finally{globalThis.document=old;}
});
