import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID,createHash} from 'node:crypto';
import {spawn,execFileSync} from 'node:child_process';
import {Worker} from '../../worker-client.mjs';
import {CDP} from '../../cdp.mjs';
import {InputState,editingCommands} from '../../input-state.mjs';
import {NativeDrag} from '../../native-drag.mjs';
import {prepareExtension,callExtension} from '../extension.mjs';
import {OfflineNetwork} from './offline-network.mjs';
import {ReplayBindings,protocolEntries} from '../trace.mjs';

const require=createRequire(import.meta.url),{wsServer:WebSocketServer}=require('playwright-core/lib/utilsBundle');
const sourceRevision=(await fs.readFile('/opt/browser/source-revision','utf8').catch(()=>'unversioned')).trim();
const directory='/var/lib/working-browser';await fs.mkdir(directory,{recursive:true});
const token=(await fs.readFile('/opt/browser/control-token','utf8')).trim(),workerToken=randomUUID();
const workerDirectory=directory+'/worker',browserDirectory=directory+'/browser',gatewayDirectory=directory+'/gateway';
const id=(name,kind)=>Number(execFileSync('/usr/bin/id',[kind,name],{encoding:'utf8'}).trim());
const workerUid=id('browser-worker','-u'),workerGid=id('browser-worker','-g'),browserUid=id('browser-runtime','-u'),browserGid=id('browser-runtime','-g');
for(const [dir,owner,group]of [[workerDirectory,workerUid,workerGid],[browserDirectory,browserUid,browserGid],[gatewayDirectory,workerUid,workerGid]]){await fs.mkdir(dir,{recursive:true,mode:0o700});await fs.chown(dir,owner,group);}
// The worker owns this directory: never follow a file it could replace with a
// symlink, including during a service restart. Change ownership through the FD.
await fs.rm(workerDirectory+'/runtime.json',{force:true});
const runtimeFile=await fs.open(workerDirectory+'/runtime.json','wx',0o600);
// recordedWait: this service records a timed wait as a replayed operation.
try{await runtimeFile.writeFile(JSON.stringify({port:18798,operatorToken:workerToken,recordedWait:true}));await runtimeFile.chown(workerUid,workerGid);}finally{await runtimeFile.close();}
const executable=(await fs.readFile('/opt/browser/chromium-path','utf8')).trim();
await fs.rm(directory+'/extension',{recursive:true,force:true});
const extension=await prepareExtension(directory,'/opt/browser/extension-manifest.json');
const chrome=spawn(executable,['--headless=new','--window-size=1280,1043','--no-sandbox','--no-first-run','--disable-background-networking','--remote-debugging-port=9222',`--user-data-dir=${browserDirectory}/profile`,`--disable-extensions-except=${extension.root}`,`--load-extension=${extension.root}`,...(process.env.WORKING_BROWSER_PROXY?['--proxy-server='+process.env.WORKING_BROWSER_PROXY]:[]),'about:blank'],{uid:browserUid,gid:browserGid,env:{...process.env,HOME:browserDirectory},stdio:['ignore','ignore','inherit']});
let version;for(let i=0;i<100;i++){try{version=await fetch('http://127.0.0.1:9222/json/version').then(r=>r.json());break;}catch{await new Promise(r=>setTimeout(r,100));}}
if(!version)throw Error('Guest Chrome did not start');
const control=new CDP(version.webSocketDebuggerUrl);await control.ready;
// The page viewport must be a property of the real browser window. An emulated
// size belongs to the debugging session that set it and disappears with that
// session, so a working copy or a later observation would see a different page.
const viewport={width:1280,height:900};let viewportError;
try{
 let page;for(let i=0;i<50&&!page;i++){page=(await control.send('Target.getTargets')).targetInfos.find(t=>t.type==='page');if(!page)await new Promise(r=>setTimeout(r,100));}
 if(!page)throw Error('no page target');
 const {sessionId}=await control.send('Target.attachToTarget',{targetId:page.targetId,flatten:true});
 try{
  // Measure after a rendered frame: a size read before first layout is not the page's size.
  const inner=async()=>JSON.parse((await control.send('Runtime.evaluate',{expression:'new Promise(r=>{const done=()=>r(JSON.stringify([innerWidth,innerHeight]));requestAnimationFrame(()=>requestAnimationFrame(done));setTimeout(done,250);})',awaitPromise:true,returnByValue:true},sessionId)).result.value);
  let size=await inner();
  // Each correction uses the measured difference, so an unknown window frame converges.
  for(let i=0;i<6&&(size[0]!==viewport.width||size[1]!==viewport.height);i++){
   const {windowId,bounds}=await control.send('Browser.getWindowForTarget',{targetId:page.targetId});
   await control.send('Browser.setWindowBounds',{windowId,bounds:{width:bounds.width+viewport.width-size[0],height:bounds.height+viewport.height-size[1]}});
   for(let j=0;j<20;j++){await new Promise(r=>setTimeout(r,50));const next=await inner();if(next[0]!==size[0]||next[1]!==size[1]){size=next;break;}}
  }
  if(size[0]!==viewport.width||size[1]!==viewport.height)throw Error(`window gives ${size.join('x')}`);
 }finally{await control.send('Target.detachFromTarget',{sessionId}).catch(()=>{});}
}catch(error){viewportError=`Guest browser viewport is not ${viewport.width}x${viewport.height}: ${error.message}`;}
const downloadDirectory=directory+'/downloads';await fs.mkdir(downloadDirectory,{recursive:true,mode:0o755});await fs.chown(downloadDirectory,browserUid,browserGid);await control.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloadDirectory});
let observing=false;
let recording=false,trace=[],nextConnection=0,activeTarget,worker,workerConnected=false;const connections=new Map(),dialogs=new Map();
const known=new Map(),rendererKnown=new Map(),replays=new Map();
let unhandledRejections=0,lastUnhandledRejection=null;
const networkReady=()=>Object.entries(os.networkInterfaces()).some(([name,addresses])=>/^(en|eth)/.test(name)&&addresses.some(a=>a.family==='IPv4'&&!a.internal));
let offlineNetwork;
const identityKeys=new Set(['browserContextId','sessionId','targetId','openerId','frameId','parentFrameId','loaderId','backendNodeId','backendDOMNodeId','nodeId','objectId','executionContextId','contextId','uniqueContextId']);
const rendererKeys=new Set(['backendNodeId','backendDOMNodeId','nodeId','objectId','executionContextId','contextId','uniqueContextId']);
const documentOf=async(c,sessionId)=>{const {frameTree}=await c.send('Page.getFrameTree',{},sessionId);return frameTree.frame.loaderId;};
const remember=(v,key='',documentId,sessionId)=>{
 if(identityKeys.has(key)&&v!==null&&typeof v!=='object'){
  let into=known;
  if(rendererKeys.has(key)){if(documentId===undefined)return;const scope=JSON.stringify([documentId,['nodeId','objectId'].includes(key)?sessionId:null]);into=rendererKnown.get(scope)??new Map();rendererKnown.set(scope,into);}
  const set=into.get(key)??new Set();set.add(v);into.set(key,set);
 }else if(v&&typeof v==='object')for(const[k,x]of protocolEntries(v,key))remember(x,Array.isArray(v)?key:k,documentId,sessionId);
};
const send=async(id,c,method,params={},sessionId)=>{
 // Auto-attached targets can be paused before their Page domain can answer.
 // Resuming them carries no renderer-local identity and must not await Page.
 const documentId=sessionId&&!['Runtime.runIfWaitingForDebugger','Page.handleJavaScriptDialog'].includes(method)?await documentOf(c,sessionId):undefined;
 const entry={documentId,observation:observing,connection:id,method,params:structuredClone(params),...(sessionId?{sessionId}:{}),started:performance.now()};if(recording)trace.push(entry);remember(params,'',documentId,sessionId);if(sessionId)remember(sessionId,'sessionId');
 try{const result=await c.send(method,params,sessionId);entry.replied=true;entry.result=structuredClone(result);if(result?.replayRefused||result?.replayProtocolError)throw Error(result.replayRefused??result.replayProtocolError);remember(result,'',documentId,sessionId);if(method==='Target.activateTarget')activeTarget=params.targetId;return result;}catch(e){entry.error=e.message;if(e.protocolError)entry.replied=true;throw e;}finally{entry.finished=performance.now();}
};
const connect=async()=>{const c=new CDP(version.webSocketDebuggerUrl);await c.ready;const id=++nextConnection;connections.set(id,c);c.once('disconnect',()=>connections.delete(id));c.on('event',e=>{remember(e);if(e.method==='Page.javascriptDialogOpening')dialogs.set(e.sessionId,{...e.params,sessionId:e.sessionId,connection:id});if(e.method==='Page.javascriptDialogClosed')dialogs.delete(e.sessionId);});return{id,c};};
const bridge=await connect(),nativeDrag=new NativeDrag((method,params,sid)=>send(bridge.id,bridge.c,method,params,sid)),input=new InputState((method,params,sid)=>nativeDrag.dispatch(method,params,sid)),inputSessions=new Map();
bridge.c.on('event',event=>{nativeDrag.event(event);if(event.method==='Target.detachedFromTarget')for(const [targetId,sid] of inputSessions)if(sid===event.params.sessionId)inputSessions.delete(targetId);});
const target=async()=>{const {targetInfos}=await control.send('Target.getTargets');if(!targetInfos.some(t=>t.targetId===activeTarget))activeTarget=targetInfos.find(t=>t.type==='page')?.targetId;return activeTarget;};
const extensionSession={directory,extension,control,raw:(_id,m,p,s)=>control.send(m,p,s),selectTarget:id=>{activeTarget=id;}};
const extensionKnown=new ReplayBindings();
const extensionCall=async(job,beforeDelivery)=>{const value=await callExtension(extensionSession,job,{beforeDelivery});extensionKnown.rememberExtension(job.namespace,value);return value;};
const handler=(workerOnly=false)=>async(req,res)=>{
 const reply=value=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));};
 try{
  if(req.headers.origin)throw Error('Browser-origin control requests are forbidden');
  if(workerOnly&&!['/json/version','/api/browser','/api/input','/api/input/release','/api/dialog','/api/bridge/call','/api/downloads','/api/wait'].includes(req.url))throw Error('Worker route is not available');
  const routeToken=workerOnly?workerToken:token;
  if(!(workerOnly&&req.url==='/json/version')&&req.url!=='/health'&&req.headers.authorization!=='Bearer '+routeToken)throw Error('Unauthorized guest control');
  if(req.url==='/json/version')return reply({...version,webSocketDebuggerUrl:'ws://127.0.0.1:'+ (workerOnly?18798:18799) +'/devtools/browser/'+routeToken});
  // Host access is exclusively through vsock. Loopback worker calls use token.
  let data='';for await(const chunk of req){data+=chunk;if(data.length>8e6)throw Error('Request too large');}const b=data?JSON.parse(data):{};
  if(req.url==='/shutdown-browser'){
   await worker?.close();
   if(chrome.exitCode===null&&chrome.signalCode===null){
    const exited=new Promise(resolve=>chrome.once('exit',resolve));chrome.kill('SIGTERM');
    let timer;try{await Promise.race([exited,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Browser did not shut down cleanly')),10000);})]);}finally{clearTimeout(timer);}
   }
   execFileSync('/bin/sync');return reply({browserStopped:true,synced:true});
  }
  if(req.url==='/flush'){execFileSync('/bin/sync');return reply({synced:true});}
  // Operator-only maintenance replaces the former root Python update path.
  // The worker gateway has no route to this handler or the operator token.
  if(req.url==='/install'){
   for(const file of b.files??[]){
    const relative=path.normalize(file.path);
    if(!relative.startsWith('packages/browser-use-desktop/')||relative.includes('..')||path.isAbsolute(relative))throw Error('Invalid guest source path');
    const destination=path.join('/opt/browser',relative);await fs.mkdir(path.dirname(destination),{recursive:true});await fs.writeFile(destination,Buffer.from(file.base64,'base64'));
   }
   execFileSync('/bin/sh',['/opt/browser/packages/browser-use-desktop/working/vm/guest-install.sh'],{timeout:240000});
   const digest=createHash('sha256');
   for(const file of [...b.files].sort((a,b)=>a.path.localeCompare(b.path))){digest.update(file.path+'\0');digest.update(await fs.readFile(path.join('/opt/browser',file.path)));}
   const installedRevision=digest.digest('hex');await fs.writeFile('/opt/browser/source-revision',installedRevision);
   execFileSync('/bin/sync');
   execFileSync('/bin/systemctl',['daemon-reload']);
   execFileSync('/usr/bin/systemd-run',['--quiet','--collect','--on-active=2s','/bin/systemctl','restart','working-browser.service','working-vsock.service']);
   return reply({installed:b.files?.length??0,sourceRevision:installedRevision,restartScheduled:true});
  }
  if(req.url==='/diagnostics')return reply({...(b.boot?{bootLog:execFileSync('/usr/bin/journalctl',['-b','-u','working-vsock.service','-u','working-browser.service','-n','120','--no-pager'],{encoding:'utf8',timeout:5000,maxBuffer:256*1024})}:{}),unhandled:{count:unhandledRejections,last:lastUnhandledRejection},system:{kernel:os.release(),uptime:os.uptime(),freeMemory:os.freemem(),totalMemory:os.totalmem(),load:os.loadavg(),processMemory:process.memoryUsage(),memory:await fs.readFile('/proc/meminfo','utf8'),pressure:await fs.readFile('/proc/pressure/memory','utf8'),vmstat:await fs.readFile('/proc/vmstat','utf8'),recording,traceEntries:trace.length,connections:connections.size},worker:await fs.readFile(directory+'/worker.log','utf8').catch(()=>''),trace:trace.slice(-10)});
  if(req.url==='/health')return reply({ready:true,sourceRevision,viewport:viewportError?null:viewport,viewportError,unhandledRejections,confinedWorker:true,timedWaits:true,documentScopedIdentities:true,workingProtocol:3,offlineRequests:true,nativeDrag:true,coordinateDrag:true,extensionIdentities:true,processId:process.pid,networkReady:networkReady()});
  if(req.url==='/working-network'){
   if(networkReady())throw Error('Request preview is only available in the disconnected working VM');
   if(!offlineNetwork){offlineNetwork=new OfflineNetwork(control);await offlineNetwork.start();}
   return reply(offlineNetwork.status());
  }
  if(req.url==='/checkpoint-info'){
   // Allocate backend node identities before the memory fork, including nodes
   // omitted from the accessibility tree. Equal post-fork integers are not proof.
   const documents=[];const {targetInfos}=await control.send('Target.getTargets');
   for(const t of targetInfos.filter(t=>t.type==='page'||t.type==='iframe')){
    const {sessionId}=await control.send('Target.attachToTarget',{targetId:t.targetId,flatten:true});
    try{const documentId=await documentOf(control,sessionId);const snapshot=await control.send('DOMSnapshot.captureSnapshot',{computedStyles:[]},sessionId);
     // Only current DOM nodes are preserved identities. Historical observations
     // from a destroyed document cannot authorize equal numbers in a new one.
     const backends=snapshot.documents.flatMap(d=>d.nodes.backendNodeId);
     documents.push({documentId,backends});
    }finally{await control.send('Target.detachFromTarget',{sessionId});}
   }
   for(const scope of rendererKnown.keys())if(!documents.some(d=>d.documentId===JSON.parse(scope)[0]))rendererKnown.delete(scope);
   return reply({documents,rendererIdentities:[...rendererKnown].filter(([scope])=>documents.some(d=>d.documentId===JSON.parse(scope)[0])).map(([scope,values])=>({scope:JSON.parse(scope),identities:Object.fromEntries([...values].filter(([key])=>!key.startsWith('backend')).map(([key,v])=>[key,[...v]]))})),identities:Object.fromEntries([...known].map(([k,v])=>[k,[...v]])),extensionIdentities:[...extensionKnown.maps].map(([kind,map])=>[kind,[...map.keys()]]),connections:[...connections.keys()]});}
  if(req.url==='/replay/open'){const reused=b.existing?connections.get(b.connection):null;if(b.existing&&!reused)throw Error('Original browser connection missing');const c=reused??(await connect()).c;
   // The host abandons this request when it stops; nobody would ever close the key.
   if(res.destroyed){if(!reused)c.close();throw Error('Replay open abandoned');}
   const key=randomUUID();replays.set(key,{c,reused,used:Date.now()});return reply({key});}
  if(req.url==='/replay/document'){const r=replays.get(b.key);if(!r)throw Error('Replay connection missing');return reply({documentId:await documentOf(r.c,b.sessionId)});}
  if(req.url==='/replay/send'){
   // Anything that fails before the command reaches the browser is a refusal:
   // nothing was delivered, so the host must not record the step as uncertain.
   const r=replays.get(b.key);if(!r)return reply({replayRefused:'Replay connection closed; nothing was sent'});
   r.used=Date.now();
   const open=()=>!res.destroyed&&replays.get(b.key)===r;
   const closed=()=>Object.assign(Error('Replay closed before dispatch'),{beforeDelivery:true});
   if(b.method==='BrowserUse.extension'){
    if(!open())return reply({replayRefused:'Replay closed before dispatch'});
    let value;
    // Waking the extension worker takes time; re-check immediately before the call is posted.
    try{value=await extensionCall(b.params,()=>{if(!open())throw closed();});}
    catch(error){if(error.beforeDelivery)return reply({replayRefused:error.message});if(error.acknowledged)return reply({replayProtocolError:error.message});throw error;}
    return reply({value,selectedTargetId:activeTarget});
   }
   if(b.method==='Page.handleJavaScriptDialog'){const until=Date.now()+10000;while(!dialogs.has(b.sessionId)&&Date.now()<until&&open())await new Promise(r=>setTimeout(r,20));if(!dialogs.has(b.sessionId))return reply({replayRefused:open()?'Replay dialog did not open; the answer was not sent':'Replay closed before dispatch'});}
   if(!open())return reply({replayRefused:'Replay closed before dispatch'});
   let result;
   // The gate throws before handing the command to the browser, so its error
   // is a refusal: nothing was sent by the call it stopped.
   const gated=(method,params,sessionId)=>{
    if(!open())throw Object.assign(Error('Replay closed before native dispatch'),{beforeDelivery:true});
    return r.c.send(method,params,sessionId);
   };
   try{result=await gated(b.method,b.params,b.sessionId);}
   catch(error){
    if(error.beforeDelivery)return reply({replayRefused:error.message});
    if(error.protocolError)return reply({replayProtocolError:error.message});
    throw error;
   }
   if(b.method==='Target.activateTarget')activeTarget=b.params.targetId;
   return reply(result);
  }
  if(req.url==='/replay/close'){const r=replays.get(b.key);if(r){/* No synthetic key/button releases: they can cause unreviewed live effects. */if(!r.reused)r.c.close();replays.delete(b.key);}return reply({closed:true});}
  if(req.url==='/trace'){if(req.method==='DELETE'){if(!offlineNetwork)throw Error('Recording requires an isolated working copy');trace=[];recording=true;}return reply(trace);}
  if(req.url==='/select'){activeTarget=b.targetId;return reply({selected:activeTarget});}
  if(req.url==='/execute'){
   worker??=new Worker({python:'/opt/browser-env/bin/python',dataRoot:directory,workerLaunch:{command:'/bin/sh',prefix:['/opt/browser/packages/browser-use-desktop/working/vm/worker-launch.sh']}});
   // Decorative action highlights mutate the page and create expiring object
   // handles. Keep them out of both preparation and replay, while ordinary
   // desktop workers retain their visible input feedback.
   if(!workerConnected){await worker.request('connect',{config:{cdpUrl:'http://127.0.0.1:18798',dataRoot:workerDirectory,highlightActions:false}});workerConnected=true;}
   let result;observing=b.fn==='observe'&&!b.code;
   try{result=await worker.request(b.code?'exec':'agent',{...b,workspace:workerDirectory+'/workspace',targetId:await target()},45000);}finally{observing=false;}
   for(const image of result.images??[])if(image.path){
    if(!path.resolve(image.path).startsWith(workerDirectory+'/workspace/'))throw Error('Worker image is outside its workspace');
    // Read with worker permissions even if it races a symlink after replying.
    image.data=execFileSync('/usr/sbin/runuser',['-u','browser-worker','--','/bin/cat',image.path],{maxBuffer:32*1024*1024,timeout:5000}).toString('base64');
   }
   return reply(result);
  }
  if(req.url==='/api/browser')return reply({targetId:await target(),dialogs:[...dialogs.values()]});
  if(req.url==='/api/input') {const targetId=b.targetId??await target();let sessionId=inputSessions.get(targetId);if(!sessionId){({sessionId}=await send(bridge.id,bridge.c,'Target.attachToTarget',{targetId,flatten:true}));inputSessions.set(targetId,sessionId);}return reply(await input.dispatch(targetId,sessionId,b.method,editingCommands(b.method,b.params)));}
  if(req.url==='/api/input/release'){const dragErrors=await nativeDrag.cancel(),result=await input.releaseAll({block:b.block!==false});result.errors.push(...dragErrors);return reply(result);}
  if(req.url==='/api/dialog'){const d=[...dialogs.values()][0];if(!d)throw Error('No dialog');return reply(await send(d.connection,connections.get(d.connection),'Page.handleJavaScriptDialog',{accept:b.accept,...(typeof b.promptText==='string'?{promptText:b.promptText}:{})},d.sessionId));}
  if(req.url==='/api/bridge/call'){const entry={observation:observing,connection:'extension',method:'BrowserUse.extension',params:b,started:performance.now()};if(recording)trace.push(entry);try{entry.result=await extensionCall(b);entry.replied=true;entry.selectedTargetId=activeTarget;return reply(entry.result);}catch(e){entry.error=e.message;if(e.acknowledged)entry.replied=true;throw e;}finally{entry.finished=performance.now();}}
  // A model's timed wait is a reviewed operation, not an unrecorded sleep: the
  // copy records it and live replay waits as long. A wait for a page condition
  // is different: what it waits for may never appear in a copy without a
  // backend, so it ends a prepared segment instead of being replayed.
  if(req.url==='/api/wait'){
   const milliseconds=Math.round(Number(b.milliseconds));
   if(!(milliseconds>=1&&milliseconds<=10000))throw Error('A timed wait must last between 1 and 10000 ms');
   const entry={observation:observing,connection:'wait',method:'BrowserUse.wait',params:{milliseconds},started:performance.now()};
   if(recording)trace.push(entry);
   await new Promise(resolve=>setTimeout(resolve,milliseconds));
   Object.assign(entry,{replied:true,result:{},finished:performance.now()});
   return reply({waitedMilliseconds:milliseconds});
  }
  if(req.url==='/api/downloads'){const names=await fs.readdir(downloadDirectory);return reply(await Promise.all(names.filter(n=>!n.endsWith('.crdownload')).map(async name=>({name,path:path.join(downloadDirectory,name),size:(await fs.stat(path.join(downloadDirectory,name))).size}))));}
  throw Error('Unknown guest route');
 }catch(e){res.statusCode=400;reply({error:e.message});}
};
const server=http.createServer(handler()),workerServer=http.createServer(handler(true));
const upgrades=(server,key)=>{const wss=new WebSocketServer({noServer:true});
server.on('upgrade',(req,socket,head)=>{if(req.headers.origin||req.url!=='/devtools/browser/'+key)return socket.destroy();wss.handleUpgrade(req,socket,head,async ws=>{ws.pause();const{id,c}=await connect();c.on('event',e=>{if(ws.readyState===1)ws.send(JSON.stringify(e));});ws.on('message',async data=>{const m=JSON.parse(String(data));try{const result=await send(id,c,m.method,m.params,m.sessionId);if(ws.readyState===1)ws.send(JSON.stringify({id:m.id,result,...(m.sessionId?{sessionId:m.sessionId}:{})}));}catch(e){if(ws.readyState===1)ws.send(JSON.stringify({id:m.id,error:{code:-32000,message:e.message},...(m.sessionId?{sessionId:m.sessionId}:{})}));}});ws.on('close',()=>c.close());ws.resume();});});};
upgrades(server,token);upgrades(workerServer,workerToken);
await fs.rm(gatewayDirectory+'/worker.sock',{force:true});
workerServer.listen(gatewayDirectory+'/worker.sock',async()=>{await fs.chown(gatewayDirectory+'/worker.sock',workerUid,workerGid);await fs.chmod(gatewayDirectory+'/worker.sock',0o600);});
server.listen(18799,'127.0.0.1');
process.on('SIGTERM',async()=>{await worker?.close();chrome.kill();process.exit(0);});
// A promise rejected with no handler is a harness defect, not a reason to stop
// the live browser, which shares this service's lifetime. Count and expose it.
process.on('unhandledRejection',error=>{unhandledRejections++;lastUnhandledRejection=String(error?.stack??error).slice(0,2000);console.error('Unhandled rejection (service kept running):',lastUnhandledRejection);});
// A replay connection serves one segment execution; close any that were abandoned.
setInterval(()=>{for(const [key,r]of replays)if(Date.now()-r.used>300000){if(!r.reused)r.c.close();replays.delete(key);}},30000).unref();
