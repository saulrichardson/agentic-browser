import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
const source=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../..');
const [destination,image,manifest]=process.argv.slice(2);
if(process.platform!=='darwin'||process.arch!=='arm64'||!destination||!image||!manifest)throw Error('Usage on Apple Silicon: node provision.mjs NEW_DIRECTORY UBUNTU_24_ARM64_QCOW2 PUBLIC_EXTENSION_MANIFEST');
const root=path.resolve(destination);await fs.mkdir(root,{recursive:false,mode:0o700});
const home=await fs.mkdtemp(path.join(os.tmpdir(),'bu-vm-')),env={...process.env,LIMA_HOME:home};
await fs.writeFile(path.join(root,'provision-home.txt'),home);const log=await fs.open(path.join(root,'provision.log'),'a',0o600);
const run=(command,args,{input,environment=process.env,cwd=source}={})=>new Promise((resolve,reject)=>{const child=spawn(command,args,{cwd,env:environment,stdio:[input?'pipe':'ignore',log.fd,log.fd]});if(input)fsSync.createReadStream(input).pipe(child.stdin);const timer=setTimeout(()=>child.kill('SIGTERM'),20*60*1000);child.on('error',reject);child.on('exit',code=>{clearTimeout(timer);code===0?resolve():reject(Error(command+' exited '+code+'; see '+root+'/provision.log'));});});
const lima=(args,options={})=>run('limactl',args,{...options,environment:env});
try{
 console.log('Building the native VM controller');
 await run('xcrun',['swiftc','packages/browser-use-desktop/working/vm/Runner.swift','-o',root+'/vm-runner']);
 await run('codesign',['--force','--sign','-','--entitlements','packages/browser-use-desktop/working/vm/entitlements.plist',root+'/vm-runner']);
 const config={vmType:'vz',arch:'aarch64',images:[{location:path.resolve(image),arch:'aarch64'}],cpus:2,memory:'2GiB',disk:'16GiB',mounts:[],containerd:{system:false,user:false},hostResolver:{enabled:false},ssh:{loadDotSSHPubKeys:false,forwardAgent:false},portForwards:[{guestPortRange:[1,65535],ignore:true}]};
 await fs.writeFile(root+'/guest.yaml',JSON.stringify(config,null,2));
 console.log('Provisioning a dedicated Linux guest (no host mounts)');
 await lima(['start','--tty=false','--name=browser','--mount-none','--timeout=4m',root+'/guest.yaml']);
 await run('tar',['--no-xattrs','-chf',root+'/source.tar','packages/browser-use-desktop','node_modules/playwright-core']);
 await lima(['shell','browser','sudo','mkdir','-p','/opt/browser']);
 await lima(['shell','browser','sudo','tar','-xf','-','-C','/opt/browser'],{input:root+'/source.tar'});
 await fs.writeFile(root+'/control-token',randomUUID(),{mode:0o600});await lima(['shell','browser','sudo','sh','-c','cat > /opt/browser/control-token; chmod 600 /opt/browser/control-token'],{input:root+'/control-token'});
 await lima(['shell','browser','sudo','tee','/opt/browser/extension-manifest.json'],{input:path.resolve(manifest)});
 console.log('Installing pinned Browser Use dependencies and Chromium');
 await lima(['shell','browser','sudo','sh','-c',"rm -f /etc/resolv.conf; printf 'nameserver 1.1.1.1\\n' > /etc/resolv.conf; apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-venv libatomic1 && python3 -m venv /opt/browser-env && /opt/browser-env/bin/pip install playwright==1.61.0 && /opt/browser-env/bin/python -m playwright install --with-deps chromium && /opt/browser-env/bin/pip install -r /opt/browser/packages/browser-use-desktop/requirements.lock && sh /opt/browser/packages/browser-use-desktop/working/vm/guest-install.sh"]);
 await lima(['stop','browser']);
 // Copy out the stopped Lima disk with a regular copy for the native VM runner.
 await fs.mkdir(root+'/live');await fs.copyFile(root+'/control-token',root+'/live/control-token');for(const [from,to]of[['diffdisk','disk.raw'],['vz-efi','efi']])await run('/bin/cp',['-p',path.join(home,'browser',from),path.join(root,'live',to)]);
 console.log('Provisioned '+root+'; launch with npm run agent');
}finally{await lima(['stop','browser']).catch(()=>{});await log.close();}
