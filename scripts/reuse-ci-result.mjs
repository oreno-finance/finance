// A successful PR run may cover the identical merge tree. No receipt means full CI.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const sha=/^[0-9a-f]{40}$/;
export function mergeTree(before,head,parents,tree){
  if(![before,head,tree].every(v=>sha.test(v??''))||parents.length!==2||parents[0]!==before||parents[1]!==head)return null;
  return {base:before,head,tree};
}
export function matchesReceipt(receipt,expected,run,repo){
  return !!receipt&&run.event==='pull_request'&&run.status==='completed'&&run.conclusion==='success'&&
    run.head_sha===expected.head&&run.head_repository?.full_name===repo&&
    Number.isSafeInteger(run.id)&&Number.isSafeInteger(run.run_attempt)&&run.run_attempt>0&&
    receipt.repository===repo&&receipt.runId===String(run.id)&&receipt.attempt===String(run.run_attempt)&&
    receipt.base===expected.base&&receipt.head===expected.head&&receipt.tree===expected.tree;
}
function actualTree(base,head){
  return mergeTree(base,head,git('show','-s','--format=%P','HEAD').split(' '),git('rev-parse','HEAD^{tree}'));
}
function gh(...args){return execFileSync('gh',args,{encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']});}
function writeReceipt(){
  const e=process.env;
  if(e.GITHUB_EVENT_NAME!=='pull_request'||e.GITHUB_BASE_REF!=='main'||git('rev-parse','HEAD')!==e.GITHUB_SHA)return;
  const expected=actualTree(e.FINANCE_PR_BASE_SHA,e.FINANCE_PR_HEAD_SHA);
  if(!expected)return;
  writeFileSync(join(e.RUNNER_TEMP,'finance-ci-receipt.json'),JSON.stringify({...expected,repository:e.GITHUB_REPOSITORY,runId:e.GITHUB_RUN_ID,attempt:e.GITHUB_RUN_ATTEMPT}));
  appendFileSync(e.GITHUB_OUTPUT,'ready=true\n');
}
function reuse(){
  const e=process.env;
  if(e.GITHUB_EVENT_NAME!=='push'||e.GITHUB_REF!=='refs/heads/main'||git('rev-parse','HEAD')!==e.GITHUB_SHA)return;
  const head=git('show','-s','--format=%P','HEAD').split(' ')[1];
  const expected=actualTree(e.FINANCE_PUSH_BEFORE_SHA,head);
  if(!expected)return;
  const repo=e.GITHUB_REPOSITORY;
  const runs=JSON.parse(gh('api',`repos/${repo}/actions/workflows/pages.yml/runs?event=pull_request&head_sha=${head}&status=success&per_page=3`)).workflow_runs;
  for(const run of runs){
    if(run.event!=='pull_request'||run.status!=='completed'||run.conclusion!=='success'||run.head_sha!==head||run.head_repository?.full_name!==repo||!Number.isSafeInteger(run.id)||!Number.isSafeInteger(run.run_attempt)||run.run_attempt<1)continue;
    const dir=mkdtempSync(join(e.RUNNER_TEMP,'finance-ci-receipt-'));
    try{
      gh('run','download',String(run.id),'--repo',repo,'--name',`finance-tested-tree-${run.run_attempt}`,'--dir',dir);
      const receipt=JSON.parse(readFileSync(join(dir,'finance-ci-receipt.json'),'utf8'));
      if(!matchesReceipt(receipt,expected,run,repo))continue;
      console.log(`Reusing full PR validation: run ${run.id}, tree ${expected.tree}`);
      appendFileSync(e.GITHUB_OUTPUT,'verified=true\n');return;
    }catch{/* Missing, expired or invalid receipt: try another run or execute full CI. */}
    finally{rmSync(dir,{recursive:true,force:true});}
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv[2]==='record')writeReceipt();
  else if(process.argv[2]==='reuse'){
    try{reuse();}catch{/* Unavailable API or unexpected merge: full CI, never fail open. */}
  }else throw Error('Expected record or reuse');
}
