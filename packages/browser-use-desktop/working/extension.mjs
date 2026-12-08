import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
const namespaces=['tabs','windows','bookmarks','history','downloads','sessions','tabGroups','contentSettings'];
export async function prepareExtension(directory,manifestPath){
  if(!manifestPath)return null;
  const original=JSON.parse(await fs.readFile(manifestPath,'utf8'));
  if(!original.key)throw Error('Working extension needs the live extension public identity');
  const root=path.join(directory,'extension');await fs.mkdir(root);
  const manifest={manifest_version:3,name:'Isolated browser facilities',version:'1.0.0',key:original.key,permissions:original.permissions.filter(p=>!['sidePanel','clipboardRead','clipboardWrite','offscreen'].includes(p)),host_permissions:original.host_permissions,background:{service_worker:'worker.js'}};
  await fs.writeFile(path.join(root,'manifest.json'),JSON.stringify(manifest));await fs.writeFile(path.join(root,'worker.js'),'globalThis.workingBrowserReady=true;');
  const id=[...createHash('sha256').update(Buffer.from(original.key,'base64')).digest().subarray(0,16)].map(b=>String.fromCharCode(97+(b>>4),97+(b&15))).join('');
  return {root,id};
}
// beforeDelivery is the caller's final authority check. It runs immediately
// before the call can change anything, after any slow worker wake-up.
export async function callExtension(session,job,{beforeDelivery}={}){
  if(job.args!==undefined&&!Array.isArray(job.args))throw Error('Browser API args must be an array of positional arguments, for example [{}]');
  if(job.namespace==='clipboard'){
    beforeDelivery?.();
    if(job.method==='readText')return session.clipboard??'';
    if(job.method==='writeText'){session.clipboard=String(job.args?.[0]??'');return {written:true};}
    throw Error('Working clipboard supports readText/writeText');
  }
  if(!namespaces.includes(job.namespace)||!/^\w+(\.\w+)*$/.test(job.method))throw Error('Unsupported browser API');
  if(!session.extension)throw Error('This working browser has no extension; launch with extension-enabled Chrome for Testing and the live manifest');
  const {targetInfos}=await session.control.send('Target.getTargets');
  const matches=t=>t.type==='service_worker'&&t.url==='chrome-extension://'+session.extension.id+'/worker.js';
  let target=targetInfos.find(matches);
  if(!target){
    // MV3 workers stop when idle. Wake the installed registration through a
    // page inspector; absence from Target.getTargets does not mean uninstalled.
    const page=targetInfos.find(t=>t.type==='page');
    if(!page)throw Error('Cannot wake browser facilities without an open page');
    const {sessionId}=await session.raw(0,'Target.attachToTarget',{targetId:page.targetId,flatten:true});
    try{
      await session.raw(0,'ServiceWorker.enable',{},sessionId);
      await session.raw(0,'ServiceWorker.startWorker',{scopeURL:'chrome-extension://'+session.extension.id+'/'},sessionId);
      for(let i=0;i<30;i++){
        target=(await session.control.send('Target.getTargets')).targetInfos.find(matches);
        if(target)break;
        await new Promise(r=>setTimeout(r,100));
      }
    }finally{await session.raw(0,'Target.detachFromTarget',{sessionId});}
  }
  if(!target)throw Error('The working browser did not load its isolated extension');
  const {sessionId}=await session.raw(0,'Target.attachToTarget',{targetId:target.targetId,flatten:true});
  try{
    await session.raw(0,'Runtime.runIfWaitingForDebugger',{},sessionId);
    for(let i=0;i<30;i++){const ready=await session.raw(0,'Runtime.evaluate',{expression:'typeof chrome !== \"undefined\"',returnByValue:true},sessionId);if(ready.result.value)break;await new Promise(r=>setTimeout(r,100));}
    const expression='(async job=>{let object=chrome[job.namespace];const parts=job.method.split(".");for(const p of parts.slice(0,-1))object=object[p];return await object[parts.at(-1)](...(job.args||[]));})('+JSON.stringify(job)+')';
    // The caller's final authority check: waking the worker can take seconds,
    // and nothing above this line has changed the browser.
    beforeDelivery?.();
    const result=await session.raw(0,'Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},sessionId);
    // The browser API ran and reported failure: an answered call, not a lost one.
    if(result.exceptionDetails)throw Object.assign(Error(result.exceptionDetails.exception?.description??'Browser API failed'),{acknowledged:true});
    if(session.selectTarget){
      // Chrome's tab IDs and CDP target IDs are different identities. Ask Chrome
      // which tab is actually active, rather than guessing from a URL or result
      // shape (create, switch, close and window operations all use this path).
      const selected=await session.raw(0,'Runtime.evaluate',{expression:'(async()=>{const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});if(!tab)return null;return (await chrome.debugger.getTargets()).find(t=>t.tabId===tab.id)?.id??null;})()',awaitPromise:true,returnByValue:true},sessionId);
      if(selected.exceptionDetails)throw Error(selected.exceptionDetails.exception?.description??'Could not observe active browser tab');
      if(selected.result.value)session.selectTarget(selected.result.value);
    }
    return result.result.value??null;
  }finally{await session.raw(0,'Target.detachFromTarget',{sessionId});}
}
