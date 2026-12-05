// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentAccessFor, validateAgentAccess } from "../modules/coordination/access-context.mjs";
import { formatTaskWake } from "../modules/coordination/task-wake.mjs";
const access = {
  projectId: "product",
  actor: "builder",
  email: "builder@example.test",
  resources: [
    {
      reference: "Vault example/mail",
      operations: "read assigned mail credential; send product test email",
    },
  ],
  technicalContact: "infra",
};
test("access is exact recipient/project scoped, expires, and never inherited", () => {
  assert.deepEqual(agentAccessFor([access], "product", "builder"), access);
  assert.equal(agentAccessFor([access], "other", "builder"), null);
  assert.equal(agentAccessFor([access], "product", "builder/child"), null);
  assert.equal(
    agentAccessFor([{ ...access, expiresAt: "2020-01-01" }], "product", "builder"),
    null,
  );
  assert.equal(agentAccessFor(undefined, "product", "builder"), null);
});
test("credential payload fields, duplicate scope and unbounded context are rejected", () => {
  assert.throws(() => validateAgentAccess([{ ...access, apiKey: "secret" }]));
  assert.throws(() =>
    validateAgentAccess([
      { ...access, resources: [{ reference: "mail", operations: "read", value: "secret" }] },
    ]),
  );
  assert.throws(() => validateAgentAccess([access, access]));
  assert.throws(() => validateAgentAccess([{ ...access, technicalContact: "x".repeat(200) }]));
});
test("resume provides available scoped references directly without old brief", () => {
  const rendered = formatTaskWake({
    event: { task_id: "t", version: 2, reason: "continuing" },
    message: { title: "Mail integration", body: "old brief" },
    task: { next_action: "Finish mail integration" },
    access,
  });
  assert.match(rendered, /builder@example.test/);
  assert.match(rendered, /Vault example\/mail/);
  assert.match(rendered, /Technical contact: infra/);
  assert.ok(!rendered.includes("old brief"));
  assert.ok(rendered.length < 1000);
});

test("question includes only the supplied recipient access", () => {
  const rendered = formatTaskWake({
    event: { task_id: "t", version: 2, reason: "question" },
    message: { title: "Dependency" },
    question: { id: "q", text: "Repair auth" },
    access,
  });
  assert.match(rendered, /builder@example.test/);
  assert.match(rendered, /questionId=q/);
});
