// Read installed production dependency metadata; never install or execute a package.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const output=path.join(root,'turnless/notices/npm');
const sha=b=>createHash('sha256').update(b).digest('hex');
const seen=new Set(),packages=new Map(),missing=[];
const workspace=await fs.readFile(path.join(root,'pnpm-workspace.yaml'),'utf8');
const excludedOverrides=new Set([...workspace.matchAll(/"([^"\n]+)": "-"/g)].map(m=>m[1]));
const supplemental=JSON.parse(await fs.readFile(path.join(root,'turnless/notices/supplemental-inventory.json'),'utf8')).packages;
async function locate(from,name){
 for(let dir=from;;dir=path.dirname(dir)){
  const candidate=path.join(dir,'node_modules',name);
  try{return await fs.realpath(candidate);}catch{}
  if(path.dirname(dir)===dir) return null;
 }
}
async function visit(dir){
 dir=await fs.realpath(dir);if(seen.has(dir))return;seen.add(dir);
 const bytes=await fs.readFile(path.join(dir,'package.json')),p=JSON.parse(bytes);
 if(p.name==='@turnless/board-engine'){
  const bundled=execFileSync('tar',['-xOf',path.join(root,'turnless/vendor/board.tgz'),'package/package.json']);
  if(sha(bytes)!==sha(bundled))throw Error('Installed Board metadata differs from bundled archive; reinstall the frozen dependency before collecting notices.');
 }
 const local=!dir.includes(`${path.sep}node_modules${path.sep}`);
 if(!local){
  const id=`${p.name}@${p.version}`,folder=encodeURIComponent(id);
  if(!packages.has(id)){
   const notices=[];
   for(const name of (await fs.readdir(dir)).sort()){
    if(!/^(license|licence|notice|copying|copyright)([.\-_]|$)/i.test(name))continue;
    const src=path.join(dir,name),stat=await fs.lstat(src);if(!stat.isFile())continue;
    const text=await fs.readFile(src);await fs.mkdir(path.join(output,folder),{recursive:true});
    await fs.writeFile(path.join(output,folder,name),text);notices.push({path:`npm/${folder}/${name}`,sha256:sha(text)});
   }
   if(!notices.length){
    for(const name of (await fs.readdir(dir)).filter(n=>/^readme(?:\.|$)/i.test(n))){
     const text=await fs.readFile(path.join(dir,name),'utf8');
     const match=text.match(/(?:^|\n)#{1,3}[^\n]*(?:license|licence|copyright)[^\n]*\n[\s\S]*/i);
     if(!match)continue;
     const content=match[0].trimStart();await fs.mkdir(path.join(output,folder),{recursive:true});
     await fs.writeFile(path.join(output,folder,'README-LICENSE.txt'),content);
     notices.push({path:`npm/${folder}/README-LICENSE.txt`,sourceFile:name,sha256:sha(content)});break;
    }
   }
   packages.set(id,{name:p.name,version:p.version,declaredLicense:p.license??p.licenses??null,repository:p.repository??null,metadataSha256:sha(bytes),notices,...(supplemental[id]?{supplemental:supplemental[id]}:{})});
  }
 }
 for(const [name]of Object.entries({...p.dependencies,...p.optionalDependencies}).sort()){
  const dep=await locate(dir,name);
  if(dep)await visit(dep);else missing.push({from:`${p.name}@${p.version}`,dependency:name,optional:name in (p.optionalDependencies??{}),...(excludedOverrides.has(`${p.name}>${name}`)?{excludedByOverride:true}:{})});
 }
}
for(const relative of ['apps/server','apps/desktop','apps/web'])await visit(path.join(root,relative));
const inventory={schema:1,scope:'Installed production dependency closure of desktop, server and web workspaces; platform optional dependencies are listed when installed.',packages:[...packages.values()].sort((a,b)=>`${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)),uninstalled:missing};
await fs.writeFile(path.join(root,'turnless/notices/npm-inventory.json'),JSON.stringify(inventory,null,2)+'\n');
console.log(JSON.stringify({packages:packages.size,metadataOnly:inventory.packages.filter(p=>!p.notices.length&&!p.supplemental).map(p=>({name:p.name,version:p.version,license:p.declaredLicense})),missingRequired:missing.filter(p=>!p.optional&&!p.excludedByOverride)},null,2));
if(missing.some(p=>!p.optional&&!p.excludedByOverride))process.exitCode=1;
