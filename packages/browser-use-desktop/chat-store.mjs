import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';

export class ChatStore{
  constructor(root){this.root=root;this.db=new DatabaseSync(path.join(root,'chat.sqlite'));this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,data TEXT NOT NULL);');}
  get(id){const row=this.db.prepare('SELECT data FROM chats WHERE id=?').get(id);return row?JSON.parse(row.data):null;}
  save(t){t.updatedAt=new Date().toISOString();this.db.prepare('INSERT INTO chats VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(t.id,JSON.stringify(t));return t;}
  list(){return this.db.prepare('SELECT data FROM chats ORDER BY rowid DESC').all().map(r=>JSON.parse(r.data));}
  artifact(id){const r=this.db.prepare('SELECT data FROM artifacts WHERE id=?').get(id);return r?JSON.parse(r.data):null;}
  artifacts(threadId){return this.db.prepare('SELECT data FROM artifacts').all().map(r=>JSON.parse(r.data)).filter(a=>a.threadId===threadId);}
  async resolve(threadId,workspace,reference){
    if(typeof reference!=='string'||!reference.trim())throw Error('Provide a workspace path or artifact URI');
    if(reference.startsWith('artifact://')){
      const artifact=this.artifact(reference.slice('artifact://'.length));
      if(!artifact||artifact.threadId!==threadId)throw Error('Artifact not found in this conversation');
      return artifact;
    }
    return this.register(threadId,workspace,reference);
  }
  async register(threadId,workspace,filename){
    const base=await fs.realpath(workspace),source=await fs.realpath(path.resolve(base,filename));
    if(!source.startsWith(base+path.sep))throw Error('Attachments must be inside this conversation workspace');
    const stat=await fs.stat(source);if(!stat.isFile()||stat.size>25*1024*1024)throw Error('Attachment must be a regular file of at most 25 MB');
    const bytes=await fs.readFile(source),hash=createHash('sha256').update(bytes).digest('hex');
    if(bytes.length>25*1024*1024)throw Error('Attachment must be at most 25 MB');
    const existing=this.artifacts(threadId).find(a=>a.sha256===hash&&a.name===path.basename(source));if(existing)return existing;
    const id=randomUUID(),name=path.basename(source),ext=path.extname(name).toLowerCase();
    const mime={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.pdf':'application/pdf','.txt':'text/plain','.md':'text/markdown','.csv':'text/csv','.json':'application/json','.html':'text/html','.wav':'audio/wav','.mp3':'audio/mpeg','.mp4':'video/mp4','.webm':'video/webm'}[ext]||'application/octet-stream';
    const dir=path.join(this.root,'artifacts');await fs.mkdir(dir,{recursive:true,mode:0o700});
    const stored=path.join(dir,id);await fs.writeFile(stored,bytes,{mode:0o600,flag:'wx'});
    const a={id,threadId,name,mime,size:bytes.length,sha256:hash,path:stored,uri:`artifact://${id}`,createdAt:new Date().toISOString()};
    this.db.prepare('INSERT INTO artifacts VALUES(?,?)').run(id,JSON.stringify(a));return a;
  }
  close(){this.db.close();}
}
export const publicArtifact=({path,...a})=>a;
export function upsertItem(thread,item){
  let i=thread.items.findIndex(x=>x.id===item.id||(item.clientId&&x.clientId===item.clientId));
  if(i<0){thread.items.push(item);return item;}
  thread.items[i]={...thread.items[i],...item};return thread.items[i];
}
