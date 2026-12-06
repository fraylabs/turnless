// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * The Starter a new company gets: a .turnless folder in its working folder, with one
 * product card, one shared prompt, one skill and the model the person chose. No workflow
 * yet, so nothing runs on a schedule until the person or their character writes one.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FOLDER_NAME } from "./turnlessFolder.ts";

export interface StarterInput {
  readonly companyName: string;
  readonly purpose: string;
  /** The first character, who would own a workflow. */
  readonly agentName: string;
  /** The account (provider instance) and model the first character runs on. */
  readonly instanceId: string;
  readonly model: string;
}

export const productSlug = (companyName: string) =>
  companyName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "company";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export function starterFiles(input: StarterInput): Record<string, string> {
  const product = productSlug(input.companyName);
  const name = oneLine(input.companyName) || "My company";
  return {
    "README.md": `# .turnless

${name}'s setup, written as files. Turnless runs what these files say.

- \`products/\` — one card per product: what it is, who it is for, the facts you may say, the voice.
- \`prompts/\` — words several skills share.
- \`skills/<name>/SKILL.md\` — one piece of work an agent does. Its header names the model,
  the card parts it \`needs\`, the prompts it \`uses\`, and optionally the skill that \`review\`s it.
- \`workflows/<name>.yaml\` — a product, steps in order (each step is a skill), what done means,
  and optionally a schedule. There is none yet; an example is below.
- \`models\` — the models a skill may name, as \`short-name account/model options\`.

Change a file, then ask your character to plan or apply the folder:

- **Plan** shows what would change in Turnless, line by line, or names each fault in plain words.
- **Apply** makes Turnless match the folder: skills, one item per workflow where its runs are
  recorded, and its schedule. If the folder is in git, apply commits it first.
- **Run** starts one workflow now. Its schedule does the same by itself.

An example workflow, \`workflows/weekly-update.yaml\`:

\`\`\`yaml
name: weekly-update
product: ${product}
owner: ${oneLine(input.agentName) || "Helper"}
schedule: 0 9 * * 1
steps:
  - goal-to-delivery
done: A short update on the week's work is in the run folder.
\`\`\`

\`state/\` is Turnless's own working state; leave it out of git.
`,
    ".gitignore": "state/\n",
    models: `# Models a skill may name in its \`model:\` line.
# short name   account/model   options
main           ${input.instanceId}/${input.model}
`,
    [`products/${product}.md`]: `---
name: ${product}
sides:
---
# ${name}

## What it is

${oneLine(input.purpose) || "Not written yet."}

## Who it is for

Not written yet.

## Facts we may say

Not written yet. Only what is written here is said as fact.

## Voice

Plain, short sentences.
`,
    "prompts/house-rules.md": `Never spend or buy, publish, send messages or contact anyone without the person's
approval of that exact action. Signing up for accounts, accepting terms, and phone or identity
checks are the person's to do. Never show secrets or unrelated private material.
Mark facts, guesses and unknowns apart, and never invent results or approvals.
`,
    "skills/goal-to-delivery/SKILL.md": `---
name: goal-to-delivery
description: Turn one goal into a finished piece of work and a clear handoff.
model: main
needs: what it is
uses: house-rules
---

# Goal to delivery

Read the goal, the product card and earlier answers. Say what a useful result lets the person do.
Define the smallest complete piece of work and two or three ways to tell it is right. Separate
what blocks the work from guesses you can label. Make it, check it in its real form and fix what
falls short. Hand back where it is, what you checked, what it can't do yet and one next step.

Follow the house rules in prompts/house-rules.md.
`,
  };
}

/** Writes the Starter into <workspaceRoot>/.turnless unless a .turnless folder is already there. */
export function writeStarterFolder(workspaceRoot: string, input: StarterInput): boolean {
  const here = NodePath.join(workspaceRoot, FOLDER_NAME);
  if (NodeFS.existsSync(here)) return false;
  const staging = NodePath.join(workspaceRoot, `${FOLDER_NAME}.starting-${process.pid}`);
  NodeFS.rmSync(staging, { recursive: true, force: true });
  for (const [path, text] of Object.entries(starterFiles(input))) {
    const at = NodePath.join(staging, path);
    NodeFS.mkdirSync(NodePath.dirname(at), { recursive: true });
    NodeFS.writeFileSync(at, text);
  }
  NodeFS.renameSync(staging, here);
  return true;
}
