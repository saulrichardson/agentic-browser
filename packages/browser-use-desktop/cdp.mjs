import {EventEmitter} from 'node:events';

// Browser lifecycle and extension plumbing only. Agent page actions use Browser Use.
export class CDP extends EventEmitter {
  constructor(url) {
    super(); this.next=0; this.pending=new Map();
    this.ws=new WebSocket(url);
    this.ready=new Promise((resolve,reject)=>{
      this.ws.addEventListener('open',resolve,{once:true});
      this.ws.addEventListener('error',()=>reject(Error('CDP connection failed')),{once:true});
    });
    this.ws.addEventListener('message',e=>{
      const m=JSON.parse(e.data);
      if(m.id) {const p=this.pending.get(m.id); if(!p)return; clearTimeout(p.timer);this.pending.delete(m.id);m.error?p.reject(Object.assign(Error(m.error.message),{protocolError:true,code:m.error.code})):p.resolve(m.result);}
      else this.emit('event',m);
    });
    this.ws.addEventListener('close',()=>{for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(Error('Browser disconnected'));}this.pending.clear();this.emit('disconnect');});
  }
  async send(method,params={},sessionId,timeout=10000) {
    await this.ready; const id=++this.next;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('CDP timeout: '+method));},timeout);
      this.pending.set(id,{resolve,reject,timer});
      this.ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
    });
  }
  close(){this.ws.close();}
}
