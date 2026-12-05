// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { acquireRemoteAdmission, cleanupStaleRemoteAdmissions } from "./RemoteAdmission.ts";

it("holds an admission lease through preparation and refuses a drain before starting", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-admission-"));
  try {
    const lease = acquireRemoteAdmission(root);
    expect(fs.readdirSync(path.join(root, "remote-admissions"))).toHaveLength(1);
    expect(lease.start(() => 42)).toBe(42);
    expect(() => lease.start(() => { throw new Error("start failed"); })).toThrow("start failed");
    const holder = new DatabaseSync(path.join(root, "remote-admission.sqlite"));
    holder.exec("BEGIN IMMEDIATE");
    try { expect(() => lease.start(() => 1)).toThrow("admission is in progress"); }
    finally { holder.close(); }
    expect(lease.start(() => 7)).toBe(7);
    fs.writeFileSync(path.join(root, "draining"), "");
    expect(() => lease.check()).toThrow("Turnless is updating");
    let started = false;
    expect(() => lease.start(() => { started = true; })).toThrow("Turnless is updating");
    expect(started).toBe(false);
    expect(() => acquireRemoteAdmission(root)).toThrow("Turnless is updating");
    expect(fs.readdirSync(path.join(root, "remote-admissions"))).toHaveLength(1);
    lease.release();
    expect(fs.readdirSync(path.join(root, "remote-admissions"))).toHaveLength(0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("cleans a dead owner's lease while retaining live and unreadable leases", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-admission-"));
  try {
    const lease = acquireRemoteAdmission(root);
    const dir = path.join(root, "remote-admissions");
    fs.writeFileSync(path.join(dir, "dead.json"), JSON.stringify({ ownerPid: 2147483647 }));
    fs.writeFileSync(path.join(dir, "bad.json"), "{");
    cleanupStaleRemoteAdmissions(root);
    expect(fs.existsSync(path.join(dir, "dead.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "bad.json"))).toBe(true);
    expect(fs.readdirSync(dir)).toHaveLength(2);
    lease.release();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
