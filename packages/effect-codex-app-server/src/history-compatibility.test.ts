import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as CodexSchema from "./schema.ts";

const decodeHistoryItem = Schema.decodeUnknownSync(CodexSchema.V2ThreadResumeParams__ResponseItem);
const isSubAgentActivityKind = Schema.is(CodexSchema.V2ThreadResumeResponse__SubAgentActivityKind);

it("accepts current function-output history shapes when resuming", () => {
  const items = [
    {
      type: "function_call_output",
      call_id: "call-text",
      output: "plain text output",
    },
    {
      type: "function_call_output",
      call_id: "call-content",
      output: [
        { type: "input_text", text: "structured text" },
        { type: "input_image", image_url: "https://example.test/image.png", detail: "original" },
        { type: "input_audio", audio_url: "data:audio/wav;base64,AA==" },
        { type: "encrypted_content", encrypted_content: "opaque-history" },
      ],
    },
    {
      type: "custom_tool_call_output",
      call_id: "call-custom",
      name: "example",
      output: [{ type: "input_text", text: "custom output" }],
    },
  ] as const;

  for (const item of items) {
    assert.deepEqual(decodeHistoryItem(item), item);
  }
});

it("keeps completed subagent history decodable", () => {
  assert.equal(isSubAgentActivityKind("completed"), true);
});
