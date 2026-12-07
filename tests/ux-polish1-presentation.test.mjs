import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const read=file=>readFileSync(new URL(`../${file}`,import.meta.url),'utf8');
const main=read('dist/src/main.js');
test('明細のPDF原本ボタンは保存済みの参照がある場合だけ表示し、処理中は無効にする',()=>{
  const start=main.indexOf("const originalButton = $('manage-original-download');");
  const end=main.indexOf("$('manage-add-row').disabled",start);
  assert.ok(start>=0&&end>start);
  const snippet=main.slice(start,end);
  for(const {saved,unlocked,original,busy,scopedMode=false,cached=false,expected} of [
    {saved:true,unlocked:true,original:true,busy:false,expected:[false,false]},
    {saved:true,unlocked:true,original:true,busy:true,expected:[false,true]},
    {saved:true,unlocked:true,original:false,busy:false,expected:[true,true]},
    {saved:false,unlocked:true,original:true,busy:false,expected:[true,true]},
    {saved:true,unlocked:false,original:true,busy:false,expected:[true,true]},
    {saved:true,unlocked:true,original:true,busy:false,scopedMode:true,expected:[false,false]},
    {saved:true,unlocked:true,original:false,busy:false,scopedMode:true,expected:[true,true]},
    {saved:true,unlocked:true,original:true,busy:false,cached:true,expected:[true,true]},
  ]){
    const s={},button={hidden:false,disabled:false,classList:{toggle(name,value){assert.equal(name,'hidden');button.hidden=value;}}};
    vm.runInNewContext(snippet,{$:()=>button,s,cached,savedIds:new Map(saved?[[s,'record-a']]:[]),scopedMode,originalSaved:new Set(original?[s]:[]),liveVault:{unlocked,readonlyRecords:()=>{assert.equal(scopedMode,false);return [{id:'record-a',originalId:original?'original-a':null}];}},batchBusy:busy,filesBusy:false,yearConflict:false});
    assert.deepEqual([button.hidden,button.disabled],expected);
  }
});
test('表示文言の整理後も保存・差し替え・照合の確認情報を保持する',()=>{
 const html=read('public/index.html');
 assert.doesNotMatch(html,/長い明細は入力欄の中だけスクロール|id="verification-ok"/);
 assert.match(html,/id="import-revision-accept"[^>]*>差し替える<\/button>/);
 assert.match(html,/差し替えは取込待ちに追加され、保存操作でOneDriveへ反映されます/);
 assert.match(html,/id="import-revision-override-accept"/);
 assert.match(main,/button\.textContent = batchBusy \? '保存中…' : eligible\.length/);
 assert.match(main,/button\.disabled = !eligible\.length \|\| batchBusy/);
 const list=main.slice(main.indexOf('function renderRuleList()'),main.indexOf('function openCategoryDialog()'));
 assert.ok(list.length>0);
 assert.match(list,/metaLine\.append\(category \? categoryChip\(category\)/);
 assert.match(list,/metaLine\.append\(cardLabel\)/);
 assert.doesNotMatch(list,/rule\.priority|ruleModes\[|完全一致|前方一致|部分一致/);
 assert.match(html,/id="rule-priority"[^>]*value="100"/);
 assert.match(main,/filtered\.length > recentLimit \?/);
 assert.match(main,/filtered\.slice\(start, recentLimit\)/);
 assert.doesNotMatch(html,/id="recent-merchants-more"|id="manage-status"/);
 assert.doesNotMatch(read('src/cloud/cloud-settings.ts'),/npm install → npm run build/);
});
