import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {Worker} from './worker-client.mjs';

async function fixture(t,{ignoreTerm=false}={}){
  const dataRoot=await fs.mkdtemp(path.join(os.tmpdir(),'worker-ownership-'));
  const executable=path.join(dataRoot,'protocol-child');
  await fs.writeFile(executable,`#!${process.execPath}
const readline=require('node:readline');
process.on('SIGTERM',()=>{${ignoreTerm?'':'setTimeout(()=>process.exit(0),250);'}});
readline.createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line);
  if(request.op!=='block')process.stdout.write(JSON.stringify({id:request.id,result:{pid:process.pid,ok:true}})+'\\n');
});
`,{mode:0o700});
  const worker=new Worker({dataRoot,python:executable}),children=new Set();
  const start=worker.start.bind(worker);
  worker.start=()=>{start();if(worker.child)children.add(worker.child);};
  t.after(async()=>{
    await worker.close();
    for(const child of children)if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}
    await fs.rm(dataRoot,{recursive:true,force:true});
  });
  await worker.request('ping');
  return worker;
}

test('worker close holds admission until its actual child exits', {timeout:5000}, async t=>{
  const worker=await fixture(t),child=worker.child;
  let settled=false;
  const closing=worker.close();closing.then(()=>{settled=true;});
  assert.equal(worker.close(),closing,'Concurrent cleanup must share ownership');
  await assert.rejects(worker.request('ping'),/closing/);
  await sleep(50);assert.equal(settled,false);assert.equal(child.exitCode,null);
  await closing;
  assert.equal(child.exitCode,0);assert.equal(worker.child,null);
  const next=await worker.request('ping');assert.notEqual(next.pid,child.pid);
});

test('worker close escalates an uncooperative owned child and awaits SIGKILL', {timeout:6000}, async t=>{
  const worker=await fixture(t,{ignoreTerm:true}),child=worker.child;
  await worker.close();
  assert.equal(child.exitCode,null);assert.equal(child.signalCode,'SIGKILL');
  assert.equal(worker.child,null);
  assert.throws(()=>process.kill(child.pid,0),{code:'ESRCH'});
});

test('a late old-worker exit cannot clear a replacement child or reject its requests', {timeout:5000}, async t=>{
  const worker=await fixture(t),old=worker.child;
  // ChildProcess can emit error before its eventual exit. Inject that boundary
  // while keeping both real processes observable independently.
  old.emit('error',Error('Process error before final exit'));
  await worker.request('ping');const replacement=worker.child;
  const blocked=worker.request('block');const rejected=assert.rejects(blocked,/worker exited/);
  const oldExit=once(old,'exit');old.kill('SIGTERM');await oldExit;
  assert.equal(worker.child,replacement);
  assert.equal(worker.pending.size,1);
  assert.equal((await worker.request('ping')).pid,replacement.pid);
  await worker.close();await rejected;
});
