// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { captureInboxOwnershipDiagnostics } from "./inbox-ownership-diagnostics.mjs";
NodeTest.test("captures load-fix producer and holders without argv credentials", async () => {
  const r = await captureInboxOwnershipDiagnostics(
    {
      journalPath: "/tmp/nonexistent-journal-fixture",
      launchdService: "gui/501/org.example.fixture-agent",
      knownProducerPaths: ["/load-final.noindex/live-service.mjs"],
    },
    async (file) => ({
      stdout: file.endsWith("lsof")
        ? "p22\ncnode\nf9u\nn/tmp/nonexistent-journal-fixture\n"
        : file.endsWith("ps")
          ? "22 1 /opt/node /load-final.noindex/live-service.mjs --token VERY_SECRET\n"
          : "state = running\n",
    }),
  );
  NodeAssert.equal(r.holders[0].pid, 22);
  NodeAssert.equal(r.processes[0].parentPid, 1);
  NodeAssert.equal(r.launchd.loaded, true);
  NodeAssert.equal(JSON.stringify(r).includes("VERY_SECRET"), false);
  NodeAssert.equal(r.grantsCustody, false);
});
NodeTest.test("bounded read failure remains unknown, never proves absence", async () => {
  const r = await captureInboxOwnershipDiagnostics(
    {
      journalPath: "/tmp/nonexistent-journal-fixture",
      launchdService: "gui/501/org.example.fixture-agent",
    },
    async () => {
      throw Object.assign(Error("private cause"), { code: "ETIMEDOUT" });
    },
  );
  NodeAssert.equal(r.launchd.loaded, null);
  NodeAssert.equal(r.lsof.complete, false);
  NodeAssert.equal(r.processSnapshot.complete, false);
  NodeAssert.equal(JSON.stringify(r).includes("private cause"), false);
});
NodeTest.test("launchd not-found and lsof no-match retain exact exit classifications", async () => {
  const r = await captureInboxOwnershipDiagnostics(
    {
      journalPath: "/tmp/nonexistent-journal-fixture",
      launchdService: "gui/501/org.example.fixture-agent",
    },
    async (file) => {
      if (file.endsWith("ps")) return { stdout: "" };
      throw { code: file.endsWith("lsof") ? 1 : 113 };
    },
  );
  NodeAssert.equal(r.launchd.loaded, false);
  NodeAssert.equal(r.lsof.complete, true);
  NodeAssert.equal(r.holders.length, 0);
});
