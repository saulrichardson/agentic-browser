import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
// Check both Git checkouts and downloadable source ZIPs.
const skip=new Set(['.git','node_modules','.local','var','tmp','__pycache__']);
function walk(dir=''){
 return fs.readdirSync(path.join(root,dir),{withFileTypes:true}).flatMap(entry=>{
  if(skip.has(entry.name))return [];
  const relative=path.join(dir,entry.name);
  return entry.isDirectory()?walk(relative):entry.isFile()?[relative]:[];
 });
}
const files=walk();
const errors=[];let imports=0,links=0,artifacts=0;
for(const file of files){
 const full=path.join(root,file);
 if(/\.(mjs|js)$/.test(file)){
  const source=fs.readFileSync(full,'utf8');
  try{execFileSync(process.execPath,['--check',full],{stdio:'pipe'});}catch(e){errors.push(`Syntax: ${file}: ${e.stderr}`);}
  for(const match of source.matchAll(/\b(?:import|export)\s+(?:[^'";]*?\sfrom\s*)?['"](\.[^'"]+)['"]/g)){
   imports++;if(!fs.existsSync(path.resolve(path.dirname(full),match[1])))errors.push(`Missing import: ${file} -> ${match[1]}`);
  }
 }
 if(file.endsWith('.json')){try{JSON.parse(fs.readFileSync(full,'utf8'));}catch(e){errors.push(`JSON: ${file}: ${e.message}`);}}
 if(file.endsWith('.md')){
  const source=fs.readFileSync(full,'utf8').replace(/```[\s\S]*?```/g,'');
  for(const match of source.matchAll(/!?\[[^\]\n]*\]\(([^)\n]+)\)/g)){
   const target=match[1].split(' "')[0].replace(/^<|>$/g,'').split('#')[0];
   if(!target||/^[a-z][a-z0-9+.-]*:/i.test(target))continue;
   links++;const destination=path.resolve(path.dirname(full),decodeURIComponent(target));
   if(fs.existsSync(destination))continue;
   const relative=path.relative(root,destination);
   if(/^(var|work|outputs|\.local)\//.test(relative)){artifacts++;continue;}
   errors.push(`Broken link: ${file} -> ${target}`);
  }
 }
}
for(const e of errors)console.error(e);
console.log(JSON.stringify({files:files.length,imports,links,optionalLocalArtifacts:artifacts,errors:errors.length}));
process.exitCode=errors.length?1:0;
