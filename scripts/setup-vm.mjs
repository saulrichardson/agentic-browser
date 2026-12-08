import fs from 'node:fs/promises';
import path from 'node:path';
import {generateKeyPairSync} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const args=process.argv.slice(2);
if(args.includes('--help')||args.length!==2){console.log('Usage: npm run setup:vm -- NEW_VM_DIRECTORY UBUNTU_ARM64_IMAGE');process.exit(args.includes('--help')?0:1);}
if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('The browser VM requires an Apple Silicon Mac.');
const destination=path.resolve(args[0]),image=path.resolve(args[1]);
await fs.access(image);
try{await fs.access(destination);throw Error('Use a new VM directory; existing installations are never overwritten.');}catch(e){if(e.code!=='ENOENT')throw e;}
const config=path.join(root,'.local/setup');await fs.mkdir(config,{recursive:true,mode:0o700});
const manifest=path.join(config,'extension-manifest.json');
try{await fs.access(manifest);}catch(e){if(e.code!=='ENOENT')throw e;const {publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});await fs.writeFile(manifest,JSON.stringify({key:publicKey.export({type:'spki',format:'der'}).toString('base64'),permissions:['tabs','windows','bookmarks','history','downloads','sessions','tabGroups','contentSettings','debugger'],host_permissions:['<all_urls>']},null,2)+'\n',{mode:0o600});}
const result=spawnSync(process.execPath,[path.join(root,'packages/browser-use-desktop/working/vm/provision.mjs'),destination,image,manifest],{cwd:root,stdio:'inherit'});
if(result.error)throw result.error;
process.exitCode=result.status??1;
