// Presentation inside an already isolated VM, never the isolation boundary.
// Cancel HTTP before Chromium replaces a submitted form with an error document.
// No response is fabricated and no request is released to the live browser.
// Every outbound attempt the copy could not complete is a fact, timed on the
// guest's performance.now() clock (the clock of trace `started`): cancelled
// requests, and what Fetch cannot intercept (WebSocket creation, frames sent,
// requests that failed without being paused). Lists are bounded; totals are not.
// No judgement about which requests matter: that is not knowable here.
const LIMIT=128;
export class OfflineNetwork {
 constructor(control,{now=()=>performance.now()}={}){
  Object.assign(this,{control,now,requests:[],count:0,errors:[],pending:new Set(),sessions:new Set(),uncompletable:[],uncompletableCount:0,byKind:{websockets:0,frames:0,failed:0},paused:new Set(),urls:new Map(),firstLossAt:null});
 }
 async start(){
  this.control.on('event',event=>this.event(event));
  await this.control.send('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:false,flatten:true});
  await Promise.allSettled([...this.pending]);
  return this.status();
 }
 track(task){this.pending.add(task);task.catch(error=>{if(this.errors.length<8)this.errors.push(error.message);}).finally(()=>this.pending.delete(task));}
 lost(at){if(this.firstLossAt===null||at<this.firstLossAt)this.firstLossAt=at;}
 // Request bookkeeping is bounded too: the oldest entries go first.
 remember(set,key,value){set.set?set.set(key,value):set.add(key);if(set.size>4096)set.delete(set.keys().next().value);}
 unable(kind,fact){
  const at=this.now();this.lost(at);this.uncompletableCount++;this.byKind[{websocket:'websockets',frame:'frames',failed:'failed'}[kind]]++;
  if(this.uncompletable.length<LIMIT)this.uncompletable.push({kind,...fact,at});
 }
 event(event){
  const key=`${event.sessionId}:${event.params?.requestId}`;
  if(event.method==='Target.attachedToTarget'){
   const {sessionId}=event.params;if(this.sessions.has(sessionId))return;this.sessions.add(sessionId);
   this.track((async()=>{
    // Some targets have no Fetch domain. Their network remains disconnected.
    await this.control.send('Fetch.enable',{patterns:[{urlPattern:'http://*',requestStage:'Request'},{urlPattern:'https://*',requestStage:'Request'}]},sessionId);
    // Network events show what Fetch cannot intercept. Not every target has them.
    await this.control.send('Network.enable',{},sessionId).catch(()=>{});
    await this.control.send('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:false,flatten:true},sessionId);
   })());
  }else if(event.method==='Fetch.requestPaused'){
   const {requestId,request,networkId}=event.params,at=this.now();this.count++;this.lost(at);
   if(networkId)this.remember(this.paused,`${event.sessionId}:${networkId}`);
   if(this.requests.length<LIMIT)this.requests.push({url:request.url,method:request.method,...(request.postData===undefined?{}:{body:request.postData.slice(0,4000),bodyTruncated:request.postData.length>4000}),at});
   this.track(this.control.send('Fetch.failRequest',{requestId,errorReason:'Aborted'},event.sessionId));
  }else if(event.method==='Network.requestWillBeSent')this.remember(this.urls,key,event.params.request?.url);
  else if(event.method==='Network.loadingFinished'){this.urls.delete(key);this.paused.delete(key);}
  else if(event.method==='Network.loadingFailed'){
   const url=this.urls.get(key);this.urls.delete(key);
   // Cancelled here already counted; cancelled by the page itself is not a loss.
   if(this.paused.delete(key)||event.params.canceled)return;
   this.unable('failed',{url,error:event.params.errorText});
  }else if(event.method==='Network.webSocketCreated'){this.remember(this.urls,key,event.params.url);this.unable('websocket',{url:event.params.url});}
  else if(event.method==='Network.webSocketFrameSent')this.unable('frame',{url:this.urls.get(key),bytes:String(event.params.response?.payloadData??'').length});
  else if(event.method==='Target.detachedFromTarget')this.sessions.delete(event.params.sessionId);
 }
 status(){return {requests:structuredClone(this.requests),total:this.count,omitted:Math.max(0,this.count-this.requests.length),errors:[...this.errors],uncompletable:{items:structuredClone(this.uncompletable),total:this.uncompletableCount,...this.byKind},firstLossAt:this.firstLossAt};}
}
