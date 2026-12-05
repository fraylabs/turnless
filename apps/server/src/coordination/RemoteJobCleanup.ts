// @effect-diagnostics nodeBuiltinImport:off -- Generates a bounded Linux cleanup script; no local filesystem operations.
import { Buffer } from "node:buffer";

/** Package downloads/toolchains only: application profiles, general .cache and logs are excluded. */
export const REMOTE_HOME_CACHE_ALLOWLIST = [
  ".npm/_cacache",
  ".npm/_npx",
  ".cache/pnpm",
  ".local/share/pnpm/store",
  ".cache/pip",
  ".cache/uv",
  ".cache/go-build",
  "go/pkg/mod",
  ".nvm/versions",
  ".nvm/.cache",
  ".nvm/alias",
  ".local/bin/uv",
  ".local/bin/uvx",
  ".local/share/uv/python",
  ".cargo/registry",
  ".cargo/git",
  ".cargo/bin",
  ".cargo/env",
  ".rustup/toolchains",
  ".rustup/downloads",
  ".rustup/settings.toml",
  ".bun/install/cache",
  ".cache/turnless-remote/build",
] as const;

/** Provider control-plane path: skip the path entirely, without reading or traversing it. */
export const REMOTE_CONTROL_PATH_EXCLUSIONS = [".ascii"] as const;
export const REMOTE_BUILD_CACHE_LIMIT = 3;

/** Relocated between jobs so no old source folder has to survive. */
export const REMOTE_BUILD_CACHE_ALLOWLIST = [
  { source: "node_modules", cache: "node_modules" },
  { source: "target", cache: "target" },
  { source: ".cache/task-laws/toolchain", cache: "bend-toolchain" },
] as const;

export interface RemoteControlKeyPin {
  readonly exists: boolean;
  /** Public provider authorized_keys only; kept on the host, never accepted from a job. */
  readonly contentBase64: string;
  readonly sha256: string;
}
export interface RemoteCleanupRoots {
  readonly home: string;
  readonly temporary: readonly string[];
  readonly uploads: string;
}
export interface RemoteCleanupInput {
  readonly phase: "start" | "restore" | "end";
  readonly jobId: string;
  readonly workdir: string;
  readonly cacheKey: string;
  readonly controlKeys: RemoteControlKeyPin;
  /** Fixture-only caller override. Production always uses /home/user and the two Linux temp roots. */
  readonly roots?: RemoteCleanupRoots;
  /** Fixture-only ownership policy; the real home anchor must still belong to the invoking UID. */
  readonly jobUid?: number;
}

/** Run before unpack/launch, and after collection. Interrupted cleanup is repeated at the next start. */
export function remoteJobCleanupScript(input: RemoteCleanupInput): string {
  if (
    input.jobUid !== undefined &&
    (!input.roots || !Number.isSafeInteger(input.jobUid) || input.jobUid < 0)
  )
    throw new Error("A fixture job UID requires fixture roots and a non-negative integer");
  const config = {
    ...input,
    roots: input.roots ?? {
      home: "/home/user",
      temporary: ["/tmp", "/var/tmp"],
      uploads: "/var/tmp",
    },
    homeCaches: REMOTE_HOME_CACHE_ALLOWLIST,
    buildCaches: REMOTE_BUILD_CACHE_ALLOWLIST,
    controlPathExclusions: REMOTE_CONTROL_PATH_EXCLUSIONS,
    buildCacheLimit: REMOTE_BUILD_CACHE_LIMIT,
  };
  const encoded = Buffer.from(JSON.stringify(config)).toString("base64");
  return (
    `/usr/bin/python3 -I -S - <<'TURNLESS_JOB_WIPE_PY'\n` +
    String.raw`
import os,sys,json,base64,hashlib,stat,re,signal,time
from pathlib import Path
cfg=json.loads(base64.b64decode("` +
    encoded +
    String.raw`"))
uid=cfg.get('jobUid',os.getuid())
home=Path(cfg['roots']['home'])
phase=cfg['phase']
job=cfg['jobId']
workdir=cfg['workdir']
key=cfg['cacheKey']
if not re.fullmatch(r'[A-Za-z0-9-]{1,80}',job) or not re.fullmatch(r'[a-f0-9]{16,64}',key): raise RuntimeError('invalid cleanup identity')
if not workdir or workdir in ('.','..') or '/' in workdir or '\0' in workdir: raise RuntimeError('invalid cleanup work folder')
if not home.is_absolute() or home == Path('/') or home.is_symlink() or str(home.resolve()) != str(home): raise RuntimeError('invalid cleanup home')
if home.stat().st_uid != os.getuid(): raise RuntimeError('cleanup home owner mismatch')
roots=[Path(x) for x in cfg['roots']['temporary']]
for root in roots:
    if not root.is_absolute() or root in (Path('/'),home) or root in home.parents or home in root.parents or root.is_symlink() or str(root.resolve()) != str(root): raise RuntimeError('invalid cleanup temporary root')
    root.mkdir(parents=True,exist_ok=True)
keep=list(cfg['homeCaches'])
if cfg['controlKeys']['exists']: keep.append('.ssh/authorized_keys')
active=home/'.turnless-remote-active.json'
build=home/'.cache/turnless-remote/build'
result={'phase':phase,'removed':0,'cacheSaved':0,'cacheRestored':0,'controlKeysRestored':False,'controlKeysSha256':cfg['controlKeys']['sha256']}

def exists(p): return os.path.lexists(p)
def safe_parts(p):
    relative=p.relative_to(home)
    cursor=home
    for part in relative.parts:
        cursor=cursor/part
        if cursor.is_symlink(): return False
        if exists(cursor) and cursor.lstat().st_uid!=uid: raise RuntimeError('cleanup home entry owner mismatch')
    return True

def skipped_foreign(label):
    # Only a fixed root label and entry count leave the machine; no user paths.
    counts=result.setdefault('foreignSkipped',{})
    counts[label]=counts.get(label,0)+1

def protected_home(parts):
    relative='/'.join(parts)
    # Home scratch may contain system data. Require ownership only on paths
    # needed for the current job, pinned SSH access, or retained cache reuse.
    if relative in ('work','.ssh','.turnless-remote-active.json','.turnless-remote-process.json'): return True
    targets=['work/'+workdir,'.ssh/authorized_keys']+list(cfg['homeCaches'])
    return any(relative==x or relative.startswith(x+'/') or x.startswith(relative+'/') for x in targets)

def remove(p,temporary_label=None,verify_only=False):
    if not exists(p): return
    root=next((r for r in ([home] if temporary_label is None else roots) if r in p.parents),None)
    if root is None: raise RuntimeError('cleanup removal escaped root')
    flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
    root_fd=os.open(str(root),flags)
    device=os.fstat(root_fd).st_dev
    label=temporary_label or 'home'
    def identity(st): return (st.st_dev,st.st_ino,st.st_uid,stat.S_IFMT(st.st_mode))
    def owned(st,relative,count_skipped=True):
        if st.st_uid==uid: return True
        if temporary_label is None and (verify_only or protected_home(relative)):
            raise RuntimeError('cleanup '+label+' entry owner mismatch')
        if count_skipped: skipped_foreign(label)
        return False
    def open_directory(parent,name,before):
        if before.st_dev!=device: raise RuntimeError('cleanup crossed device')
        child=os.open(name,flags,dir_fd=parent)
        after=os.fstat(child)
        if identity(after)!=identity(before):
            os.close(child)
            raise RuntimeError('cleanup directory changed')
        return child
    def inspect(parent,name,relative):
        # Critical work/cache conflicts fail before mutation. Other foreign home
        # scratch is not traversed here and is counted once by the removal pass.
        st=os.stat(name,dir_fd=parent,follow_symlinks=False)
        if not owned(st,relative,False): return
        if st.st_dev!=device: raise RuntimeError('cleanup crossed device')
        if stat.S_ISDIR(st.st_mode):
            child=open_directory(parent,name,st)
            try:
                for entry in os.listdir(child): inspect(child,entry,relative+(entry,))
            finally: os.close(child)
    def mutate_parent(parent,operation):
        before=os.fstat(parent)
        if before.st_dev!=device or (parent!=root_fd and before.st_uid!=uid): raise RuntimeError('cleanup parent changed')
        try: operation()
        except PermissionError:
            opened=os.fstat(parent)
            if opened.st_dev!=device or opened.st_uid!=uid: raise RuntimeError('cleanup parent owner mismatch')
            mode=stat.S_IMODE(opened.st_mode)|stat.S_IWUSR|stat.S_IXUSR
            if mode!=stat.S_IMODE(opened.st_mode): os.fchmod(parent,mode)
            operation()
    def unlink_owned(parent,name,relative):
        st=os.stat(name,dir_fd=parent,follow_symlinks=False)
        if not owned(st,relative): return False
        if st.st_dev!=device: raise RuntimeError('cleanup crossed device')
        if stat.S_ISDIR(st.st_mode):
            child=open_directory(parent,name,st)
            try:
                complete=True
                for entry in os.listdir(child):
                    if not unlink_owned(child,entry,relative+(entry,)): complete=False
                if not complete: return False # Keep ancestors of skipped system data too.
                if identity(os.stat(name,dir_fd=parent,follow_symlinks=False))!=identity(st): raise RuntimeError('cleanup tree changed')
                mutate_parent(parent,lambda:os.rmdir(name,dir_fd=parent))
            finally: os.close(child)
        else:
            if identity(os.stat(name,dir_fd=parent,follow_symlinks=False))!=identity(st): raise RuntimeError('cleanup entry changed')
            mutate_parent(parent,lambda:os.unlink(name,dir_fd=parent))
        return True
    fd=root_fd
    try:
        parts=p.relative_to(root).parts
        for index,part in enumerate(parts[:-1]):
            st=os.stat(part,dir_fd=fd,follow_symlinks=False)
            if not owned(st,parts[:index+1]): return
            child=open_directory(fd,part,st)
            if fd!=root_fd: os.close(fd)
            fd=child
        if temporary_label is None: inspect(fd,parts[-1],parts)
        if verify_only: return
        if unlink_owned(fd,parts[-1],parts): result['removed']+=1
    finally:
        if fd!=root_fd: os.close(fd)
        os.close(root_fd)

def private_directory(p):
    # Never follow an old job's redirected cache or parent directory.
    if not safe_parts(p): raise RuntimeError('redirected cleanup cache')
    p.mkdir(mode=0o700,parents=True,exist_ok=True)
    if p.stat().st_uid != uid: raise RuntimeError('cleanup cache owner mismatch')

def valid_record(record):
    return isinstance(record,dict) and record.get('version')==1 and re.fullmatch(r'[A-Za-z0-9-]{1,80}',str(record.get('jobId',''))) and isinstance(record.get('workdir'),str) and record['workdir'] not in ('','.','..') and '/' not in record['workdir'] and re.fullmatch(r'[a-f0-9]{16,64}',str(record.get('cacheKey','')))

def settled_process():
    state=home/'.turnless-remote-process.json'
    if not exists(state): return
    if state.is_symlink() or not state.is_file(): raise RuntimeError('redirected job process record')
    if state.lstat().st_uid!=uid: raise RuntimeError('cleanup home entry owner mismatch')
    record=json.loads(state.read_text())
    if not isinstance(record,dict) or record.get('version')!=1 or not re.fullmatch(r'[A-Za-z0-9-]{1,80}',str(record.get('jobId',''))) or not isinstance(record.get('pid'),int) or record['pid']<=1: raise RuntimeError('invalid job process record')
    pid=record['pid']
    proc=Path('/proc')/str(pid)
    try:
        status=(proc/'stat').read_text().rsplit(')',1)[1].split()[0]
        if status=='Z': return
        argv=(proc/'cmdline').read_bytes().split(b'\0')
    except FileNotFoundError: return
    owned=any(value.endswith(('/turnless-run-'+record['jobId']+'.sh').encode()) for value in argv)
    if phase=='start':
        if owned: raise RuntimeError('previous job process is still alive; refuse new job')
        result['staleProcessRecord']=True
        return
    if record['jobId']!=job or not owned: raise RuntimeError('job process ownership is uncertain')
    # The wrapper's TERM trap kills its command group. Refuse rather than kill an unrelated/reused PID.
    os.kill(pid,signal.SIGTERM)
    for attempt in range(100):
        try:
            if (proc/'stat').read_text().rsplit(')',1)[1].split()[0]=='Z': return
        except FileNotFoundError: return
        time.sleep(.05)
    raise RuntimeError('job process did not settle before wipe')

def save_caches(record):
    if not valid_record(record): raise RuntimeError('invalid previous job cache record')
    folder=home/'work'/record['workdir']
    if not safe_parts(folder): raise RuntimeError('redirected job cache source')
    for cache in cfg['buildCaches']:
        source=folder/cache['source']
        if not exists(source): continue
        if not safe_parts(source) or not source.is_dir():
            # A symlink is never followed into another job/home or retained as a cache root.
            remove(source)
            continue
        remove(source,verify_only=True)
        target=build/record['cacheKey']/cache['cache']
        private_directory(target.parent)
        remove(target)
        source.rename(target)
        result['cacheSaved']+=1

def evict_build_caches():
    if not exists(build): return
    if not safe_parts(build) or not build.is_dir(): raise RuntimeError('redirected build cache pool')
    candidates=[]
    for item in list(build.iterdir()):
        if item.is_symlink() or not item.is_dir() or not re.fullmatch(r'[a-f0-9]{16,64}',item.name):
            remove(item)
            continue
        if item.stat().st_uid!=uid: raise RuntimeError('saved build cache owner mismatch')
        remove(item,verify_only=True)
        # Reusing a source counts as a cache use, even if dependencies did not change.
        if item.name==key: os.utime(item,None)
        candidates.append(item)
    candidates.sort(key=lambda item:(item.stat().st_mtime_ns,item.name),reverse=True)
    for item in candidates[cfg['buildCacheLimit']:]:
        remove(item)
        result['cacheEvicted']=result.get('cacheEvicted',0)+1

def prune(directory,relative=''):
    for item in list(directory.iterdir()):
        path=relative+'/'+item.name if relative else item.name
        if path in cfg['controlPathExclusions']: continue
        exact=path in keep
        ancestor=any(x.startswith(path+'/') for x in keep)
        if item.lstat().st_uid!=uid:
            if protected_home(tuple(path.split('/'))):
                raise RuntimeError('preserved cache owner mismatch' if exact or ancestor else 'cleanup home entry owner mismatch')
            skipped_foreign('home')
            continue
        if item.is_symlink():
            # Do not keep redirected whitelist ancestors or roots.
            remove(item)
        elif exact:
            if path=='.ssh/authorized_keys' and not stat.S_ISREG(item.lstat().st_mode):
                remove(item)
                continue
            if item.stat().st_uid != uid: raise RuntimeError('preserved cache owner mismatch')
            remove(item,verify_only=True)
        elif ancestor and item.is_dir(): prune(item,path)
        else: remove(item)

if phase=='restore':
    folder=home/'work'/workdir
    if not safe_parts(folder) or not folder.is_dir(): raise RuntimeError('missing job source after wipe')
    for cache in cfg['buildCaches']:
        source=build/key/cache['cache']
        if not exists(source): continue
        if not safe_parts(source) or not source.is_dir(): raise RuntimeError('redirected saved build cache')
        remove(source,verify_only=True)
        target=folder/cache['source']
        if exists(target): raise RuntimeError('source upload unexpectedly contains a cache')
        private_directory(target.parent)
        source.rename(target)
        result['cacheRestored']+=1
    if active.is_symlink(): raise RuntimeError('redirected job control record')
    active.write_text(json.dumps({'version':1,'jobId':job,'workdir':workdir,'cacheKey':key}))
    active.chmod(0o600)
else:
    settled_process()
    if exists(active):
        if active.is_symlink() or not active.is_file(): raise RuntimeError('redirected previous job control record')
        if active.lstat().st_uid!=uid: raise RuntimeError('cleanup home entry owner mismatch')
        previous=json.loads(active.read_text())
        if phase=='end' and previous.get('jobId')!=job: raise RuntimeError('successor job owns the workspace; refuse late wipe')
        save_caches(previous)
    if phase=='start': evict_build_caches()
    pin=cfg['controlKeys']
    expected=base64.b64decode(pin['contentBase64'],validate=True)
    if len(expected)>65536 or hashlib.sha256(expected).hexdigest()!=pin['sha256']: raise RuntimeError('invalid host control key pin')
    keypath=home/'.ssh/authorized_keys'
    current=keypath.read_bytes() if safe_parts(keypath) and keypath.is_file() and keypath.stat().st_size<=65536 else None
    result['controlKeysRestored']=(current!=expected) if pin['exists'] else exists(keypath)
    # Public SSH access is pinned; the separate .ascii exclusion is never opened or traversed.
    prune(home)
    if pin['exists']:
        ssh=home/'.ssh'
        ssh.mkdir(mode=0o700,exist_ok=True)
        ssh.chmod(0o700)
        if current!=expected or not keypath.exists():
            pending=ssh/'authorized_keys.turnless-pending'
            with pending.open('xb') as stream: stream.write(expected)
            pending.chmod(0o600)
            pending.replace(keypath)
        keypath.chmod(0o600)
    preserved=set()
    if phase=='start':
        uploads=Path(cfg['roots']['uploads'])
        if not uploads.is_absolute() or uploads.is_symlink(): raise RuntimeError('invalid current upload root')
        for prefix,suffix in [('turnless-src-','.tgz'),('turnless-run-','.sh'),('turnless-prep-','.sh')]:
            preserved.add(str(uploads/(prefix+job+suffix)))
    for index,root in enumerate(roots):
        for item in list(root.iterdir()):
            if str(item) in preserved:
                st=item.lstat()
                if st.st_uid!=uid or not stat.S_ISREG(st.st_mode): raise RuntimeError('current upload owner or type mismatch')
                continue
            # Mixed-owner system trees may live under user-owned temp entries in a fresh
            # machine image. Skip foreign entries at EVERY depth, not just at this level.
            remove(item,'temporary-'+str(index))
    result['complete']=True
print('wiped: '+json.dumps(result,separators=(',',':')))
TURNLESS_JOB_WIPE_PY
`
  );
}

/** Private host probe: public access keys only; never print its reply in a job log. */
export function remoteControlKeyProbeScript(): string {
  return String.raw`/usr/bin/python3 -I -S - <<'TURNLESS_CONTROL_KEYS_PY'
# turnless-control-keys
import base64,hashlib,json,os
from pathlib import Path
home=Path('/home/user')
ssh=home/'.ssh'
p=ssh/'authorized_keys'
if ssh.is_symlink() or p.is_symlink(): raise RuntimeError('redirected provider control keys')
exists=p.exists()
if exists and (not p.is_file() or p.stat().st_uid!=os.getuid() or p.stat().st_size>65536): raise RuntimeError('invalid provider control keys')
value=p.read_bytes() if exists else b''
if b'PRIVATE KEY' in value: raise RuntimeError('provider control path is not public-key data')
print(json.dumps({'exists':exists,'contentBase64':base64.b64encode(value).decode(),'sha256':hashlib.sha256(value).hexdigest()}))
TURNLESS_CONTROL_KEYS_PY`;
}
