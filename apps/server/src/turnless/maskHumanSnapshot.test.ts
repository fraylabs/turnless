import * as NodeCrypto from "node:crypto";
import type { TurnlessHumanSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { maskHumanSnapshot } from "./HumanSnapshotService.ts";

const SECRET = "https://admin:hunter2pass@api.example.com";
const ref = (title: string) => ({
  projectId: "p",
  taskId: "t",
  revision: "1",
  fingerprint: "f",
  title,
  state: "waiting" as const,
  waitingOn: null,
});

describe("maskHumanSnapshot", () => {
  it.each(["markdown", "copyText"] as const)("400 masks the approval preview %s", (field) => {
    const marker = NodeCrypto.randomUUID();
    const url = `https://demo:${marker}@example.test`;
    const approvalPreview = {
      markdown: field === "markdown" ? url : "Draft",
      copyText: field === "copyText" ? url : "Draft",
    };
    const snapshot = {
      status: "ready",
      agents: [],
      inbox: [{ kind: "question", title: "Draft", context: "Draft", approvalPreview }],
      work: { tasks: [] },
      outcomes: [],
      health: { summary: "Ready" },
    } as unknown as TurnlessHumanSnapshot;
    const result = maskHumanSnapshot(snapshot);
    const question = result.status === "ready" ? result.inbox[0] : undefined;
    const preview = question?.kind === "question" ? question.approvalPreview : undefined;
    expect(preview?.[field] === "https://demo:••••@example.test").toBe(true);
    expect(JSON.stringify(result).includes(marker)).toBe(false);
  });

  it.each([
    `https://github.com/acme/refunds/compare/${NodeCrypto.createHash("sha1").update("head").digest("hex")}`,
    "https://github.com/acme/customer-refund-management-service-for-everyone/pull/1234/files",
  ])("400 keeps the app's own link %s whole", (href) => {
    const link = { href, label: "View changes" };
    const snapshot = {
      status: "ready",
      agents: [],
      inbox: [
        {
          kind: "question",
          title: "Draft",
          context: "Draft",
          approvalPreview: { copyText: "Draft", link },
        },
      ],
      work: { tasks: [] },
      outcomes: [],
      health: { summary: "Ready" },
    } as unknown as TurnlessHumanSnapshot;
    const result = maskHumanSnapshot(snapshot);
    const question = result.status === "ready" ? result.inbox[0] : undefined;
    expect(question?.kind === "question" && question.approvalPreview?.link).toEqual(link);
  });

  it("400 preserves the absent optional preview fields", () => {
    const snapshot = {
      status: "ready",
      agents: [],
      inbox: [
        {
          kind: "question",
          title: "Draft",
          context: "Draft",
          approvalPreview: { copyText: "Draft" },
        },
      ],
      work: { tasks: [] },
      outcomes: [],
      health: { summary: "Ready" },
    } as unknown as TurnlessHumanSnapshot;
    const result = maskHumanSnapshot(snapshot);
    const question = result.status === "ready" ? result.inbox[0] : undefined;
    expect(question?.kind === "question" && question.approvalPreview).toStrictEqual({
      copyText: "Draft",
    });
  });

  it("masks health, waitsFor titles, recovery instructions and raw problem details like every other text", () => {
    const detail = `ProviderAdapterProcessError: fetch ${SECRET} failed`;
    const snapshot = {
      status: "ready",
      agents: [
        {
          threadId: "t",
          current: null,
          next: null,
          humanWait: null,
          problem: { reason: "Stuck", detail, incidentId: "incident", projectId: "p" },
        },
      ],
      inbox: [
        {
          kind: "problem",
          id: "incident",
          title: "Stuck",
          context: "",
          detail,
          fix: null,
          recovery: { kind: "instruction", text: `Retry against ${SECRET}` },
        },
      ],
      work: {
        tasks: [
          {
            ref: ref("Parent"),
            waitsFor: [
              {
                projectId: "p",
                taskId: "c",
                title: `Call ${SECRET}`,
                ownerName: "Builder",
                state: "unfinished",
              },
            ],
            waitReason: null,
            result: null,
          },
        ],
        queues: [],
      },
      outcomes: [],
      health: { summary: `Problem: ${SECRET} refused`, problem: true, known: true, fix: null },
    } as unknown as TurnlessHumanSnapshot;
    const masked = JSON.stringify(maskHumanSnapshot(snapshot));
    expect(masked).not.toContain("hunter2pass");
    expect(masked).toContain("https://admin:••••@api.example.com");
  });
});
