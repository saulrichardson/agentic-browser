import {spawn} from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {root} from './paths.mjs';

const exited=child=>child.exitCode!==null||child.signalCode!==null;
function waitForExit(child,timeout){
  if(exited(child))return Promise.resolve(true);
  return new Promise(resolve=>{
    const finish=value=>{clearTimeout(timer);child.off('exit',onExit);resolve(value);};
    const onExit=()=>finish(true),timer=setTimeout(()=>finish(false),timeout);
    child.once('exit',onExit);
    if(exited(child))finish(true);
  });
}

export class Worker extends EventEmitter {
  constructor(c){super();this.c=c;this.next=0;this.pending=new Map();}
  start(){
    if(this.closing)throw Error('Browser Use worker is closing');
    if(this.child)return;
    const log=fs.openSync(path.join(this.c.dataRoot,'worker.log'),'a',0o600);
    const child=this.child=spawn(this.c.workerLaunch?.command??this.c.python,[...(this.c.workerLaunch?.prefix??[]),'-u',path.join(root,'packages/browser-use-desktop/worker.py')],{
      cwd:this.c.workerCwd??root,stdio:['pipe','pipe',log],env:{...(this.c.workerEnv??process.env),ANONYMIZED_TELEMETRY:'false',BH_TELEMETRY:'0',BROWSER_USE_AUTO_LOGIN:'false',BU_DISABLE_UPDATE_CHECK:'1',PYTHONPATH:path.join(root,'packages/browser-use-desktop'),BU_DESKTOP_ROOT:this.c.dataRoot}
    });fs.closeSync(log);
    readline.createInterface({input:child.stdout}).on('line',line=>{
      if(this.child!==child)return;
      let m;try{m=JSON.parse(line);}catch{return;}
      if(m.event){this.emit('event',m);return;}
      const p=this.pending.get(m.id);if(!p)return;clearTimeout(p.timer);this.pending.delete(m.id);m.error?p.reject(Error(m.error)):p.resolve(m.result);
    });
    const gone=e=>{
      for(const [id,p]of this.pending)if(p.child===child){clearTimeout(p.timer);this.pending.delete(id);p.reject(Error(e?.message||'Browser Use worker exited'));}
      if(this.child===child){this.child=null;this.emit('exit');}
    };
    child.once('error',gone);child.once('exit',()=>gone());
  }
  request(op,args={},timeout=30000){
    if(this.closing)return Promise.reject(Error('Browser Use worker is closing'));
    this.start();const child=this.child,id=++this.next;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('Worker timeout: '+op));},timeout);
      this.pending.set(id,{resolve,reject,timer,child});
      child.stdin.write(JSON.stringify({id,op,...args})+'\n');
    });
  }
  close(){
    if(this.closing)return this.closing;
    const child=this.child;
    if(!child)return Promise.resolve();
    // Dispatch shutdown before marking closing; all other requests are refused
    // until this exact child exits. Never signal a later replacement child.
    const shutdown=exited(child)?Promise.resolve():this.request('shutdown',{},10000).catch(()=>{});
    const done=(async()=>{
      await shutdown;
      if(exited(child))return;
      child.kill('SIGTERM');
      if(await waitForExit(child,2000))return;
      child.kill('SIGKILL');
      if(!await waitForExit(child,2000))throw Error('Browser Use worker did not exit after SIGKILL');
    })();
    const closing=done.finally(()=>{if(this.closing===closing)this.closing=null;});
    this.closing=closing;return closing;
  }
}
