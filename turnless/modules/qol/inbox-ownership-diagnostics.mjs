// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/** Read-only cutover evidence. Failure/absence of output is never custody proof. */
import * as NodeChildProcess from 'node:child_process';
import * as NodeUtil from 'node:util';
import * as NodeFSP from 'node:fs/promises';
import * as NodePath from 'node:path';
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
export async function captureInboxOwnershipDiagnostics({ journalPath, launchdService, knownProducerPaths = [] }, run = exec) {
  if (!NodePath.isAbsolute(journalPath) || !/^gui\/\d+\/[A-Za-z0-9._-]+$/.test(launchdService)) throw Error('Explicit journal and launchd service required');
  const paths = [journalPath, `${journalPath}.owner`, `${journalPath}.owner.recovery`, `${journalPath}.inapp-executor.sqlite`];
  const bounded = async (file, args) => {
    try { const result = await run(file,args,{encoding:'utf8',timeout:5000,maxBuffer:1024*1024}); return {ok:true,code:0,stdout:result.stdout}; }
    catch (e) { return {ok:false,code:typeof e.code==='number'?e.code:null,stdout:typeof e.stdout==='string'?e.stdout:''}; }
  };
  const [open, process, job, files] = await Promise.all([
    bounded('/usr/sbin/lsof',['-nP','-Fpcfna','--',...paths]),
    bounded('/bin/ps',['-axo','pid=,ppid=,command=']),
    bounded('/bin/launchctl',['print',launchdService]),
    Promise.all(paths.map(async path => { try {const s=await NodeFSP.lstat(path);return {path,present:true,canonicalPath:await NodeFSP.realpath(path),device:s.dev,inode:s.ino,mode:s.mode&511,uid:s.uid,symlink:s.isSymbolicLink()};}catch(e){return {path,present:e.code==='ENOENT'?false:null};} })),
  ]);
  const holders=[];let current;
  for(const line of open.stdout.split('\n')) {
    if(line[0]==='p'){current={pid:Number(line.slice(1)),command:'',descriptors:[]};holders.push(current);}
    else if(current&&line[0]==='c') current.command=line.slice(1,81);
    else if(current&&line[0]==='f') current.descriptors.push({fd:line.slice(1,25)});
    else if(current&&line[0]==='n'&&current.descriptors.length) current.descriptors.at(-1).path=line.slice(1);
  }
  const holderIds=new Set(holders.map(x=>x.pid));
  const processes=process.stdout.split('\n').flatMap(line=>{
    const m=/^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);if(!m)return [];
    const pid=Number(m[1]),args=m[3]; const matches=knownProducerPaths.filter(p=>args.includes(p));
    if(!holderIds.has(pid)&&!matches.length)return [];
    // Never persist argv: provider/session bearer credentials may occur there.
    return [{pid,parentPid:Number(m[2]),executable:NodePath.basename(args.split(/\s+/)[0]),knownProducerPaths:matches,journalHandleObserved:holderIds.has(pid)}];
  });
  return {at:new Date().toISOString(),files,holders:holders.slice(0,128),processes:processes.slice(0,128),
    lsof:{complete:open.ok||open.code===1,exitCode:open.code},processSnapshot:{complete:process.ok,exitCode:process.code},
    launchd:{service:launchdService,loaded:job.ok?true:job.code===113?false:null,exitCode:job.code,state:/^\s*state = (.+)$/m.exec(job.stdout)?.[1]??null},
    grantsCustody:false};
}
