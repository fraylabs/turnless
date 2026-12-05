// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workspaceDirName } from './modules/workspace-dir.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const now = () => new Date().toISOString();
const write = (file, value) => {
  const temporary = file + '.next';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
};
const hash = (file) => new Promise((resolve, reject) => {
  const digest = createHash('sha256');
  const stream = fs.createReadStream(file);
  stream.on('data', chunk => digest.update(chunk));
  stream.on('end', () => resolve(digest.digest('hex')));
  stream.on('error', reject);
});
export function readRun(folder) {
  if (!path.isAbsolute(folder) || fs.lstatSync(folder).isSymbolicLink()) throw Error('Expected the original absolute RC run folder.');
  const run = fs.realpathSync(folder);
  const file = path.join(run, 'rc-receipt.json');
  if (fs.lstatSync(file).isSymbolicLink()) throw Error('Receipt cannot be redirected.');
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  const scratch = path.dirname(run);
  const parent = path.dirname(scratch);
  if (receipt.schema !== 'turnless.rc-clean-home.v1' || receipt.run !== run || !path.basename(run).startsWith('clean-install.') || !path.basename(scratch).startsWith('r.') || path.basename(parent) !== 'tmp' || path.basename(path.dirname(parent)) !== workspaceDirName() || receipt.scratchParent !== parent) throw Error('Not this harness’s RC run.');
  return { run, file, receipt };
}
export function checkpoint(folder, label, status = 'pass') {
  const state = readRun(folder);
  if (!['licence','signed-out','sign-in-start','ready','first-owner','welcome','first-todo','pick-done','automatic-updates','no-host-paths','clips-reviewed'].includes(label)) throw Error('Unknown checkpoint.');
  if (!['pass','fail'].includes(status)) throw Error('Checkpoint status must be pass or fail.');
  if (state.receipt.cleanedAt) throw Error('Run already cleaned.');
  const at = now();
  state.receipt.checkpoints.push({ label, status, at, secondsSinceLaunch: (Date.parse(at) - Date.parse(state.receipt.startedAt)) / 1000 });
  write(state.file, state.receipt);
}
export function cleanup(folder) {
  const { run, file, receipt } = readRun(folder);
  if (receipt.cleanedAt) return receipt;
  const exited = path.join(run, 'exit-code.txt');
  if (!fs.existsSync(exited)) throw Error('Quit this app and wait for the launch command to exit before cleanup.');
  if (receipt.claudeSignedIn) throw Error('Run the scoped Claude CLI auth logout and clear claudeSignedIn in the reviewed receipt before deleting its home. Never delete/read a keychain item manually.');
  const tmp = receipt.temporaryDirectory;
  if (typeof tmp !== 'string' || path.dirname(tmp) !== receipt.scratchParent || !path.basename(tmp).startsWith('t.') || fs.lstatSync(tmp).isSymbolicLink()) throw Error('Temporary directory was redirected.');
  // Refuse redirection before deleting anything. rm removes internal symlinks,
  // never follows them (bootstrap’s OS-keychain link is not traversed).
  for (const name of ['home','data','tmp']) {
    const target = path.join(run, name);
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw Error('Cleanup root was redirected.');
  }
  const licenceFile = path.join(run,'data/chromium/turnless-licence.json');
  if (fs.existsSync(licenceFile)) {
    if (fs.lstatSync(licenceFile).isSymbolicLink()) throw Error('Licence receipt was redirected.');
    const accepted = JSON.parse(fs.readFileSync(licenceFile,'utf8'));
    if (typeof accepted.version !== 'string' || typeof accepted.acceptedAt !== 'string' || !Number.isFinite(Date.parse(accepted.acceptedAt))) throw Error('Invalid licence receipt; preserve the run for review.');
    receipt.licenceAcceptance = {version:accepted.version,acceptedAt:accepted.acceptedAt};
  }
  for (const name of ['home','data','tmp']) fs.rmSync(path.join(run, name), { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true });
  // Raw logs can contain authorization URLs; retain hashes/timings, not logs.
  fs.rmSync(path.join(run, 'launch.log'), { force: true });
  receipt.cleanedAt = now();
  receipt.providerHomesRemoved = true;
  receipt.appDataRemoved = true;
  write(file, receipt);
  return receipt;
}
async function launch(bundle, port = '9423', fixture = '') {
  if (process.platform !== 'darwin') throw Error('RC .app launch needs macOS. Contract dry-runs can run on boat.');
  if (!path.isAbsolute(bundle) || !bundle.endsWith('.app')) throw Error('Pass an absolute RC .app path.');
  if (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) throw Error('Choose a free loopback CDP port from 1024 to 65535.');
  if (!['','stub-success','stub-failure','stub-cancel','stub-hang'].includes(fixture)) throw Error('Unknown stub scenario.');
  const app = fs.realpathSync(bundle);
  const plist = key => execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print ' + key, path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
  const executable = plist('CFBundleExecutable');
  if (!executable || executable.includes('/') || ['.','..'].includes(executable)) throw Error('Invalid executable name.');
  const binary = path.join(app, 'Contents/MacOS', executable);
  const workspaceTmp = path.resolve(here, '../../..', workspaceDirName(), 'tmp');
  // This script is installed under <workspace>/repos/<repo>/turnless.
  fs.mkdirSync(workspaceTmp, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(workspaceTmp), 'r.'));
  fs.chmodSync(scratch, 0o700);
  const asar = path.join(app, 'Contents/Resources/app.asar');
  const hashes = { executable: await hash(binary), ...(fs.existsSync(asar) ? { appAsar: await hash(asar) } : {}) };
  const startedAt = now();
  const child = spawn('/bin/bash', [path.join(here, 'clean-install.sh'), scratch, app, port, '', fixture, '', 'rc-empty'], { stdio: ['ignore','pipe','inherit'] });
  let output = '', state;
  child.stdout.on('data', chunk => {
    output += chunk.toString();
    const match = output.match(/^Isolated run: (.+)$/m);
    if (!match || state) return;
    const run = fs.realpathSync(match[1]);
    state = { schema: 'turnless.rc-clean-home.v1', run, scratchParent: path.dirname(scratch), temporaryDirectory: fs.readFileSync(path.join(run, 'tmp-path.txt'),'utf8').trim(), app: { path: app, version: plist('CFBundleShortVersionString'), build: plist('CFBundleVersion'), identifier: plist('CFBundleIdentifier'), hashes }, providerHomeEmptyAtLaunch: true, fixture: fixture || null, cdpPort: Number(port), nodeVersion: process.version, platform: process.platform, architecture: process.arch, startedAt, checkpoints: [], claudeSignedIn: false };
    write(path.join(run, 'rc-receipt.json'), state);
    console.log('RC run: ' + run);
    console.log('CDP: http://127.0.0.1:' + port);
    console.log('Sign in to Codex in the Turnless window that just opened.');
    console.log('After capture, quit the app, then: bash turnless/rc-clean-home.sh cleanup ' + run);
  });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  if (state) {
    const { file, receipt } = readRun(state.run);
    receipt.exitedAt = now(); receipt.exitCode = code;
    receipt.secondsOpen = (Date.parse(receipt.exitedAt) - Date.parse(receipt.startedAt)) / 1000;
    receipt.cliVersions = {};
    for (const provider of ['codex','claude']) {
      const cli = [path.join(state.run,'data/home/.local/bin',provider), '/opt/homebrew/bin/'+provider, '/usr/local/bin/'+provider].find(candidate => fs.existsSync(candidate));
      if (!cli) { receipt.cliVersions[provider] = 'not installed'; continue; }
      try {
        receipt.cliVersions[provider] = execFileSync(cli,['--version'], {timeout:5000,encoding:'utf8',env:{HOME:path.join(state.run,'data/home'),CODEX_HOME:path.join(state.run,'data/home/.codex'),CLAUDE_CONFIG_DIR:path.join(state.run,'data/home/.claude'),PATH:'/usr/bin:/bin'}}).trim().slice(0,200);
      } catch { receipt.cliVersions[provider] = 'version probe failed'; }
    }
    if (fs.existsSync(path.join(state.run,'launch.log'))) receipt.launchLogSha256 = await hash(path.join(state.run,'launch.log'));
    write(file, receipt);
  }
  process.exitCode = code ?? 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'launch') await launch(...args);
  else if (command === 'checkpoint') checkpoint(...args);
  else if (command === 'cleanup') console.log(JSON.stringify(cleanup(args[0]), null, 2));
  else throw Error('Usage: rc-clean-home.sh launch ABS_RC.app [PORT] [stub-success|stub-failure|stub-cancel|stub-hang] | checkpoint ABS_RUN LABEL [pass|fail] | cleanup ABS_RUN');
}
