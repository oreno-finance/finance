import {styleOrder} from './helpers/css-loading.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, writeFileSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
test('retired browser vault is absent from UI, runtime and generated modules',()=>{
  for(const file of ['public/index.html','dist/index.html','src/main.ts','dist/src/main.js','src/cloud/cloud-settings.ts','dist/src/cloud/cloud-settings.js']){
    assert.doesNotMatch(readFileSync(file,'utf8'),/legacy-cleanup|cloud-live-migrate|cloud-legacy-cleanup|encrypted-vault|migrateLegacy|onMigration/);
  }
  for(const file of ['src/storage/encrypted-vault.ts','src/storage/legacy-cleanup.ts','dist/src/storage/encrypted-vault.js','dist/src/storage/legacy-cleanup.js'])assert.equal(existsSync(file),false);
});
test('all major sections and connection status share one outer gutter',()=>{
  const css=readFileSync('public/styles/layout-v172.css','utf8');
  assert.match(css,/workspace > \.content/);
  assert.match(css,/#cloud-live-bar,#operation-result/);
  for(const id of ['#home-view','#summary-view','#manage-view','#settings-view'])assert.ok(css.includes(id));
  assert.match(styleOrder,/styles\/layout-v172.css/);
});
test('GitHub Pages deploy depends on incoming history Gitleaks and artifact scan',()=>{
  const yml=readFileSync('.github/workflows/pages.yml','utf8');
  assert.match(yml,/needs: security/);
  assert.match(yml,/fetch-depth: 0/);
  assert.match(yml,/node scripts\/audit-publication.mjs --source/);
  assert.match(yml,/node scripts\/audit-publication.mjs --dist/);
  assert.match(yml,/npm run audit:tree/);
  assert.match(yml,/git --redact --no-banner --log-opts="\$range"/);
  assert.match(yml,/ghcr.io\/gitleaks\/gitleaks@sha256:/);
  const hook=readFileSync('.githooks/pre-commit','utf8');
  assert.match(hook,/audit-publication.mjs --staged/);
  assert.match(hook,/gitleaks git --pre-commit --staged/);
});
test('publication audit blocks forbidden staged documents and personal email',()=>{
  const cwd=mkdtempSync(join(tmpdir(),'finance-v172-security-'));
  const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'});
  git('init','-q');git('config','user.name','Morbee');git('config','user.email','114388961+morbachev@users.noreply.github.com');
  mkdirSync(join(cwd,'scripts'));cpSync('scripts/audit-publication.mjs',join(cwd,'scripts/audit-publication.mjs'));
  cpSync('scripts/publication-policy.json',join(cwd,'scripts/publication-policy.json'));
  cpSync('scripts/finance-csp.mjs',join(cwd,'scripts/finance-csp.mjs'));
  writeFileSync(join(cwd,'package.json'),'{"type":"module"}');
  writeFileSync(join(cwd,'README.md'),'hello');git('add','README.md');git('commit','-qm','test baseline');
  writeFileSync(join(cwd,'secret.pdf'),'fake.pdf');git('add','secret.pdf');
  let result=spawnSync(process.execPath,['scripts/audit-publication.mjs','--staged'],{cwd,encoding:'utf8'});
  assert.notEqual(result.status,0);assert.match(result.stderr,/secret.pdf/);
  git('reset','-q');const privateEmail=['customer','example.invalid'].join('@');writeFileSync(join(cwd,'note.md'),privateEmail);git('add','note.md');
  result=spawnSync(process.execPath,['scripts/audit-publication.mjs','--staged'],{cwd,encoding:'utf8'});
  assert.notEqual(result.status,0);assert.match(result.stderr,/個人メールアドレス/);
  assert.ok(!result.stderr.includes(privateEmail),'never print the detected value');
});
