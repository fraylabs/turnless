// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";

import {
  canonicalJson,
  redactActivityPair,
  redactToolResultImages,
  toolCallIdOf,
} from "./imageRedaction.ts";

describe("tool result image redaction", () => {
  it("32-A retains text and replaces nested image blocks without changing the input", () => {
    const input = {
      data: {
        content: [
          { type: "text", text: "kept" },
          { type: "image", data: "synthetic-image", mimeType: "image/png" },
        ],
      },
    };
    const result = redactToolResultImages(input);
    expect(result).toEqual({
      value: {
        data: {
          content: [
            { type: "text", text: "kept" },
            { type: "text", text: "[Image removed]" },
          ],
        },
      },
      images: 1,
    });
    expect(input.data.content[1]?.data).toBe("synthetic-image");
  });

  it("32-B redacts a matching event and projection pair and refuses scope or copy mismatches", () => {
    const payload = {
      content: [
        { type: "text", text: "kept" },
        { type: "image", data: "synthetic" },
      ],
    };
    const event = {
      threadId: "thread",
      activity: { id: "activity", kind: "tool.completed", payload },
    };
    const redacted = redactActivityPair(event, payload, "thread", "activity");
    expect(redacted.images).toBe(1);
    expect((redacted.eventPayload as typeof event).activity.payload).toEqual(
      redacted.projectionPayload,
    );
    expect(JSON.stringify(redacted)).not.toContain("synthetic");
    expect(() => redactActivityPair(event, payload, "other", "activity")).toThrow("scope mismatch");
    expect(() => redactActivityPair(event, payload, "thread", "other")).toThrow("scope mismatch");
    expect(() => redactActivityPair(event, { content: [] }, "thread", "activity")).toThrow(
      "copies differ",
    );
    // Two different images must not pass as equal because both become the placeholder.
    expect(() =>
      redactActivityPair(
        event,
        {
          content: [
            { type: "text", text: "kept" },
            { type: "image", data: "different" },
          ],
        },
        "thread",
        "activity",
      ),
    ).toThrow("copies differ");
    const notTool = { ...event, activity: { ...event.activity, kind: "tool.started" } };
    expect(() => redactActivityPair(notTool, payload, "thread", "activity")).toThrow(
      "scope mismatch",
    );
  });

  it("32-C compares copies by value, not key order, and reads the tool call ID", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [{ y: 1, x: 2 }] } })).toBe(
      canonicalJson({ a: { c: [{ x: 2, y: 1 }], d: 2 }, b: 1 }),
    );
    expect(toolCallIdOf({ toolCallId: "call-1" })).toBe("call-1");
    expect(toolCallIdOf({ toolCallId: "" })).toBeUndefined();
    expect(toolCallIdOf(null)).toBeUndefined();
  });
});
