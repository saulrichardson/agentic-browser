import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
export class VirtualMachine {
 constructor({runner,directory,isolated=false,disposable=false}){Object.assign(this,{runner,directory,isolated,disposable});this.next=0;this.pending=new Map();this.requests=new Set();}
 async open(){
  this.controlToken=(await fs.readFile(path.join(this.directory,'control-token'),'utf8')).trim();
  this.lock=await fs.open(path.join(this.directory,'owner.lock'),'wx',0o600);await this.lock.writeFile(JSON.stringify({pid:process.pid,started:new Date().toISOString()}));
  this.child=spawn(this.runner,[this.directory,...(this.isolated?['--isolated']:[])],{stdio:['pipe','pipe','pipe']});
  this.stderr='';this.child.stderr.on('data',d=>{this.stderr=(this.stderr+d).slice(-32000);});
  this.ready=new Promise((resolve,reject)=>{this.pending.set(0,{resolve,reject});});
  readline.createInterface({input:this.child.stdout}).on('line',line=>{const m=JSON.parse(line),p=this.pending.get(m.id);if(p){clearTimeout(p.timer);this.pending.delete(m.id);m.error?p.reject(Error(m.error)):p.resolve(m);}});
  this.child.on('error',e=>this.fail(e));this.child.on('exit',()=>this.fail(Error('VM runner exited: '+this.stderr)));const ready=await this.ready;if(this.isolated&&ready.isolated!==true)throw Error('Runner did not confirm isolated networking');return this;
 }
 fail(error){for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(error);}this.pending.clear();}
 command(op,args={}){const id=++this.next;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('VM command timed out: '+op));},90000);this.pending.set(id,{resolve,reject,timer});this.child.stdin.write(JSON.stringify({id,op,...args})+'\n');});}
 async connect(){
  this.cdpPort=(await this.command('forward',{port:10700})).port;this.apiPort=(await this.command('forward',{port:10701})).port;
  this.endpoint='http://127.0.0.1:'+this.cdpPort;this.api='http://127.0.0.1:'+this.apiPort;
  let last;const deadline=Date.now()+(this.isolated?30000:90000);while(Date.now()<deadline){if(this.child.exitCode!==null||this.child.signalCode!==null)throw Error('VM exited while connecting');try{const health=await this.request('/health');if(!this.isolated&&health.networkReady===false)throw Error('Live guest network is not ready');this.health=health;return this;}catch(e){last=e;await new Promise(r=>setTimeout(r,500));}}last.bootDiagnostics=await this.bootDiagnostics();throw last;
 }
 async bootDiagnostics(){
  try{const {port}=await this.command('forward',{port:10702});return await fetch('http://127.0.0.1:'+port+'/diagnostics',{headers:{authorization:'Bearer '+this.controlToken},signal:AbortSignal.timeout(5000)}).then(r=>r.json());}catch(error){return {unavailable:error.message};}
 }
 cancelRequests(reason=Error('VM operation cancelled')){for(const controller of this.requests)controller.abort(reason);}
 // A slow guest (swapping, a heavy page) is not a dead one. A request waits
 // while the guest keeps answering health checks, fails once it stops answering
 // (ignoring a deliberate pause for a fork), and is capped. Operator routes that
 // block the guest service synchronously (installs) have only the cap.
 static liveness={intervalMs:5000,silentMs:30000,capMs:300000};
 async request(route,body,method){
  const controller=new AbortController();this.requests.add(controller);
  const {intervalMs,silentMs,capMs}=VirtualMachine.liveness,watched=route!=='/health'&&!['/install','/install-browser'].includes(route);
  const timer=setTimeout(()=>controller.abort(Error(route==='/health'?'Guest request timed out: /health':`Guest request exceeded ${Math.round(capMs/1000)} s: ${route}`)),route==='/health'?2000:capMs);
  let watchdog;
  if(watched){let answered=Date.now(),probing=false;watchdog=setInterval(async()=>{
   if(probing||controller.signal.aborted)return;probing=true;
   try{await this.request('/health');answered=Date.now();}catch{if(this.paused)answered=Date.now();else if(Date.now()-answered>=silentMs)controller.abort(Error(`Guest stopped answering health checks during ${route}`));}
   finally{probing=false;}
  },intervalMs);}
  try{const response=await fetch(this.api+route,{method:method??(body?'POST':'GET'),headers:{'Content-Type':'application/json',authorization:'Bearer '+this.controlToken},...(body?{body:JSON.stringify(body)}:{}),signal:controller.signal});const value=await response.json();if(!response.ok)throw Error(value.error??'Guest request failed');return value;}
  finally{clearTimeout(timer);clearInterval(watchdog);this.requests.delete(controller);}
 }

 async start(){await this.open();await this.command('start');return this.connect();}
 // A working copy writes the guest's touched memory and grows a copy-on-write
 // disk clone (including guest swap) on the host SSD. Below this floor the fork
 // is refused with a clear message instead of filling the disk.
 static forkFloorBytes=8*2**30;
 async fork(directory,{floorBytes=VirtualMachine.forkFloorBytes}={}){
  if(this.isolated)throw Error('Only the live VM can create a working branch');
  const {bavail,bsize}=await fs.statfs(path.dirname(path.resolve(directory))),free=bavail*bsize,gib=n=>(n/2**30).toFixed(1);
  if(free<floorBytes)throw Object.assign(Error(`Not enough free disk space for a working copy: ${gib(free)} GiB free, ${gib(floorBytes)} GiB required. Nothing was prepared; free disk space and try again.`),{diskFloor:true});
  await fs.mkdir(directory,{recursive:false,mode:0o700});const state=path.join(directory,'memory.vzstate');
  // The live VM is paused while its memory is saved; record how long, so slow
  // saves under memory pressure are visible rather than silent.
  const started=performance.now();let saved,cloned,resumed;
  await this.command('pause');this.paused=true;
  try{
   await this.command('save',{path:state});saved=performance.now();
   for(const name of ['disk.raw','efi','machine-id','control-token'])await exec('/bin/cp',['-c',path.join(this.directory,name),path.join(directory,name)]);
   cloned=performance.now();
  }finally{await this.command('resume');this.paused=false;resumed=performance.now();}
  const clone=new VirtualMachine({runner:this.runner,directory,isolated:true,disposable:true});
  try{
   await clone.open();const opened=performance.now();
   await clone.command('restore',{path:state});const restored=performance.now();
   await clone.command('resume');await clone.connect();const connected=performance.now();
   const ms=n=>Math.round(n);
   clone.forkTimings={livePausedMs:ms(resumed-started),saveMs:ms(saved-started),diskCloneMs:ms(cloned-saved),restoreMs:ms(restored-opened),connectMs:ms(connected-restored),totalMs:ms(connected-started),stateBytes:(await fs.stat(state)).size,freeBytesBefore:free};
   return clone;
  }catch(e){await clone.close();throw e;}
 }
 async close(){
  return this.closing??=(async()=>{
   try{
    if(!this.child?.pid||this.child.exitCode!==null||this.child.signalCode!==null)return;
    try{if(this.api&&!this.disposable){this.shutdownReceipt=await this.request('/shutdown-browser',{});}}catch(error){this.shutdownReceipt={error:error.message,clean:false};}
    let guestStopped=false;
    if(!this.disposable){
     try{
      await this.command('shutdown');const deadline=Date.now()+10000;
      while(Date.now()<deadline){if((await this.command('status')).state===0){guestStopped=true;break;}await new Promise(r=>setTimeout(r,100));}
     }catch(error){this.shutdownError=error.message;}
    }
    this.guestStopped=guestStopped;
    if(!guestStopped)try{await this.command('stop');}catch{}
    this.child.stdin.end();await Promise.race([new Promise(r=>this.child.once('exit',r)),new Promise(r=>setTimeout(r,3000))]);
    if(this.child.exitCode===null&&this.child.signalCode===null){this.child.kill('SIGKILL');await new Promise(r=>this.child.once('exit',r));}
   }finally{if(this.lock){await this.lock.close();await fs.rm(path.join(this.directory,'owner.lock'),{force:true});this.lock=null;}}
  })();
 }
}
