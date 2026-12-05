// @effect-diagnostics nodeBuiltinImport:off - reads the process table and loopback sockets.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

/**
 * Which process holds the client end of a loopback connection. The agent
 * browser's token sits in a file any local process of the same user can read,
 * and Origin is just a header, so the socket also checks that the client end
 * belongs to this launch's Chromium: the browser process or one of its
 * descendants (the network service is a child of the browser process).
 */

// Full paths: a server started with a short PATH (no /usr/sbin) would find no
// lsof, and every connection would be refused. Both are stock on macOS.
const LSOF = "/usr/sbin/lsof";
const PS = "/bin/ps";

const run = (file: string, args: ReadonlyArray<string>) =>
  new Promise<string>((resolve) => {
    NodeChildProcess.execFile(
      file,
      args,
      { encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
      // lsof exits 1 when it finds nothing; its output is still the answer.
      (_error, stdout) => resolve(typeof stdout === "string" ? stdout : ""),
    );
  });

/** `pid ppid` pairs, one per line, to every pid below `root` (root included). */
export function descendantsIn(table: string, root: number): Set<number> {
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    children.set(ppid!, [...(children.get(ppid!) ?? []), pid!]);
  }
  const found = new Set([root]);
  const queue = [root];
  while (queue.length > 0)
    for (const child of children.get(queue.shift()!) ?? [])
      if (!found.has(child)) {
        found.add(child);
        queue.push(child);
      }
  return found;
}

async function processTable(platform: NodeJS.Platform): Promise<string> {
  if (platform !== "linux") return run(PS, ["-A", "-o", "pid=,ppid="]);
  const lines: string[] = [];
  for (const name of NodeFS.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = NodeFS.readFileSync(`/proc/${name}/stat`, "utf8");
      // The command name may hold spaces and parentheses; ppid follows the last ')'.
      const ppid = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
      lines.push(`${name} ${ppid}`);
    } catch {}
  }
  return lines.join("\n");
}

/** lsof -Fpn output to the pids whose socket is exactly client -> server on 127.0.0.1. */
export function lsofOwners(output: string, clientPort: number, serverPort: number): number[] {
  const want = `n127.0.0.1:${clientPort}->127.0.0.1:${serverPort}`;
  const owners = new Set<number>();
  let pid: number | undefined;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line === want && pid !== undefined) owners.add(pid);
  }
  return [...owners];
}

const hexPort = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");

/** /proc/net/tcp text to the socket inode of the client -> server connection on 127.0.0.1. */
export function procTcpInode(
  table: string,
  clientPort: number,
  serverPort: number,
): string | undefined {
  const local = `0100007F:${hexPort(clientPort)}`;
  const remote = `0100007F:${hexPort(serverPort)}`;
  for (const line of table.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] === local && fields[2] === remote && fields[9] && fields[9] !== "0")
      return fields[9];
  }
  return undefined;
}

/**
 * True only when the client end of the 127.0.0.1 connection from `clientPort`
 * to `serverPort` is held by `rootPid` or a process below it. Anything it
 * can't confirm is false.
 */
export async function peerDescendsFrom(
  rootPid: number,
  clientPort: number,
  serverPort: number,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const family = descendantsIn(await processTable(platform), rootPid);
  if (platform === "linux") {
    let inode: string | undefined;
    try {
      inode = procTcpInode(NodeFS.readFileSync("/proc/net/tcp", "utf8"), clientPort, serverPort);
    } catch {}
    if (inode === undefined) return false;
    const target = `socket:[${inode}]`;
    for (const pid of family) {
      let fds: string[];
      try {
        fds = NodeFS.readdirSync(`/proc/${pid}/fd`);
      } catch {
        continue;
      }
      for (const fd of fds) {
        try {
          if (NodeFS.readlinkSync(`/proc/${pid}/fd/${fd}`) === target) return true;
        } catch {}
      }
    }
    return false;
  }
  const output = await run(LSOF, [
    "-nP",
    "-a",
    "-p",
    [...family].join(","),
    `-iTCP@127.0.0.1:${clientPort}`,
    "-Fpn",
  ]);
  return lsofOwners(output, clientPort, serverPort).some((pid) => family.has(pid));
}
