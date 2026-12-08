// Slow is not dead: guest requests wait on liveness, forks respect a disk floor.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {VirtualMachine} from './machine.mjs';

async function guest(t,{slowMs,healthy}){
 const server=http.createServer((req,res)=>{
  if(req.url==='/health'){if(!healthy())return res.writeHead(503).end(JSON.stringify({error:'down'}));return res.end(JSON.stringify({ready:true}));}
  setTimeout(()=>res.end(JSON.stringify({ok:true})),slowMs);
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{server.closeAllConnections?.();server.close();});
 const vm=new VirtualMachine({runner:'/nonexistent',directory:'/nonexistent'});vm.api='http://127.0.0.1:'+server.address().port;vm.controlToken='token';return vm;
}
const limits=VirtualMachine.liveness;
test.afterEach(()=>{VirtualMachine.liveness=limits;});

test('a slow guest request completes while the guest keeps answering health checks',async t=>{
 VirtualMachine.liveness={intervalMs:20,silentMs:100,capMs:5000};
 const vm=await guest(t,{slowMs:400,healthy:()=>true});
 assert.deepEqual(await vm.request('/execute',{fn:'observe'}),{ok:true});
});
test('a guest that stops answering health checks fails the request early',async t=>{
 VirtualMachine.liveness={intervalMs:20,silentMs:100,capMs:5000};
 const vm=await guest(t,{slowMs:3000,healthy:()=>false});const started=Date.now();
 await assert.rejects(vm.request('/execute',{fn:'observe'}),/stopped answering health checks/);
 assert(Date.now()-started<1500);
});
test('a deliberate pause for a fork is not mistaken for a dead guest',async t=>{
 VirtualMachine.liveness={intervalMs:20,silentMs:100,capMs:5000};
 const vm=await guest(t,{slowMs:400,healthy:()=>false});vm.paused=true;
 assert.deepEqual(await vm.request('/execute',{fn:'observe'}),{ok:true});
});
test('a request is still capped when the guest is alive but never answers it',async t=>{
 VirtualMachine.liveness={intervalMs:20,silentMs:100,capMs:300};
 const vm=await guest(t,{slowMs:3000,healthy:()=>true});
 await assert.rejects(vm.request('/execute',{fn:'observe'}),/exceeded/);
});
test('a fork below the free-disk floor is refused before the live VM is paused',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'fork-floor-'));const calls=[];
 const vm=new VirtualMachine({runner:'/nonexistent',directory:dir});vm.command=async op=>{calls.push(op);return {};};
 await assert.rejects(vm.fork(path.join(dir,'fork'),{floorBytes:Number.MAX_SAFE_INTEGER}),e=>e.diskFloor===true&&/Not enough free disk space for a working copy/.test(e.message)&&/Nothing was prepared/.test(e.message));
 assert.deepEqual(calls,[]);await assert.rejects(fs.stat(path.join(dir,'fork')));
 await fs.rm(dir,{recursive:true,force:true});
});
