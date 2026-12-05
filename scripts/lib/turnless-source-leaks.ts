// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Packaged-output scan runs as a plain Node check.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Asar from "@electron/asar";

const SCRIPT_EXTENSIONS = [".js", ".cjs", ".mjs"] as const;
// A map reference is a //# or /*# comment; bundled code may mention the word in
// regexes that parse other files' comments, which is not a leak.
const LEAK_MARKERS = [
  { name: "sourceMappingURL=", pattern: /^\s*\/\/[#@]\s*sourceMappingURL=|\/\*[#@]\s*sourceMappingURL=/m },
  { name: '"sourcesContent"', pattern: /"sourcesContent"/ },
] as const;
// Electron's own default app ships beside app.asar; it is Electron's code, not ours.
const THIRD_PARTY_ARCHIVES = ["default_app.asar"] as const;
const MAX_REPORTED_LEAKS = 20;

interface AsarFileEntry {
  readonly size?: number;
  readonly unpacked?: boolean;
  readonly link?: string;
  readonly files?: Record<string, unknown>;
}

function isScript(name: string): boolean {
  return SCRIPT_EXTENSIONS.some((extension) => name.endsWith(extension));
}

// Installed dependencies are open source and keep their own map comments; only
// our bundled code must carry no map reference or sources. Their .map files are
// still caught by name.
const isDependency = (name: string) => /(^|\/)node_modules\//.test(name);

function contentLeaks(name: string, content: string): string[] {
  if (isDependency(name)) return [];
  return LEAK_MARKERS.filter((marker) => marker.pattern.test(content)).map(
    (marker) => `${name} contains ${marker.name}`,
  );
}

function nameLeaks(name: string): string[] {
  return name.endsWith(".map") ? [`${name} is a source map`] : [];
}

async function scanDirectory(root: string, prefix = ""): Promise<string[]> {
  const leaks: string[] = [];
  const entries = await NodeFSP.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolute = NodePath.join(root, entry.name);
    leaks.push(...nameLeaks(relative));
    if (entry.isDirectory()) {
      // Native unpacked siblings of app.asar are scanned by scanAsar, which
      // always visits them alongside the archive header.
      if (entry.name.endsWith(".asar.unpacked")) continue;
      leaks.push(...(await scanDirectory(absolute, relative)));
    } else if (entry.name.endsWith(".asar")) {
      if (THIRD_PARTY_ARCHIVES.some((archive) => entry.name === archive)) continue;
      leaks.push(...(await scanAsar(absolute)));
    } else if (isScript(entry.name) && !isDependency(relative)) {
      leaks.push(...contentLeaks(relative, await NodeFSP.readFile(absolute, "utf8")));
    }
  }
  return leaks;
}

function walkAsarHeader(
  files: Record<string, AsarFileEntry>,
  prefix: string,
  visit: (relative: string, entry: AsarFileEntry) => void,
) {
  for (const [name, entry] of Object.entries(files)) {
    const relative = prefix ? `${prefix}/${name}` : name;
    visit(relative, entry);
    if (entry.files) walkAsarHeader(entry.files as Record<string, AsarFileEntry>, relative, visit);
  }
}

async function scanAsar(asarPath: string): Promise<string[]> {
  const leaks: string[] = [];
  const { header } = Asar.getRawHeader(asarPath);
  walkAsarHeader(header.files as Record<string, AsarFileEntry>, "", (relative, entry) => {
    leaks.push(...nameLeaks(relative));
    if (entry.files || entry.link !== undefined || entry.unpacked) return;
    if (isScript(relative) && !isDependency(relative)) {
      leaks.push(...contentLeaks(relative, Asar.extractFile(asarPath, relative).toString("utf8")));
    }
  });
  const unpackedDir = `${asarPath}.unpacked`;
  if (
    await NodeFSP.stat(unpackedDir).then(
      (stat) => stat.isDirectory(),
      () => false,
    )
  ) {
    leaks.push(...(await scanDirectory(unpackedDir)));
  }
  return leaks;
}

/**
 * Fails when a packaged output carries source maps or sources. Accepts a
 * directory (scanned recursively, with any `*.asar` archive opened and its
 * `*.asar.unpacked` sibling scanned) or an `app.asar` path directly.
 */
export async function assertNoSourceLeaks(target: string): Promise<void> {
  const leaks = target.endsWith(".asar") ? await scanAsar(target) : await scanDirectory(target);
  if (leaks.length === 0) return;
  const shown = leaks.slice(0, MAX_REPORTED_LEAKS);
  const more = leaks.length > shown.length ? `\n  ...and ${leaks.length - shown.length} more` : "";
  throw new Error(
    `Packaged output at ${target} ships source maps or sources; Turnless builds must not:\n  ${shown.join("\n  ")}${more}`,
  );
}
