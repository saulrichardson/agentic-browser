import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const root='packages/browser-use-desktop';
const tests=fs.readdirSync(root,{recursive:true}).filter(f=>/(^|\/)test-[^/]+\.mjs$/.test(f)).sort().map(f=>path.join(root,f));
for(const [command,args] of [[process.execPath,['--test',...tests]],['python3',['-B',root+'/working/vm/test-guest-vsock.py']]]){
 const result=spawnSync(command,args,{stdio:'inherit'});
 if(result.error)throw result.error;
 if(result.status!==0)process.exit(result.status??1);
}
