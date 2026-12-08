import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
const checks=[];
const check=(name,ok,detail)=>{checks.push(ok);console.log(`${ok?'OK':'MISSING'}  ${name}${detail?' — '+detail:''}`);};
check('Node.js',Number(process.versions.node.split('.')[0])>=22,process.versions.node);
try{await import('node:sqlite');check('node:sqlite',true);}catch{check('node:sqlite',false,'use Node 22.13+ or Node 24');}
check('Apple Silicon host',process.platform==='darwin'&&process.arch==='arm64',`${process.platform}/${process.arch}`);
for(const [name,args] of [['python3',['--version']],['cmake',['--version']],['limactl',['--version']],['xcrun',['--find','swiftc']]]){const p=spawnSync(name,args,{encoding:'utf8'});check(name,p.status===0,(p.stdout||p.stderr||'not installed').trim().split('\n')[0]);}
check('Node dependencies',fs.existsSync('node_modules/playwright-core'),'run npm ci');
console.log('\nThe browser VM and model weights are installed separately. See README.md.');
process.exitCode=checks.every(Boolean)?0:1;
