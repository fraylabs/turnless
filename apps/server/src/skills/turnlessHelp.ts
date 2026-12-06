import { INTERNAL_TOOLS_INCLUDED } from "@t3tools/contracts";

/**
 * The turnless help, split by group. The guide (turnless-help.md) opens with a short
 * intro, then one `## <group>: <Title>` section per group below. Plain help is the
 * intro plus one line per group; `help` with `group` returns that group's section.
 */
export const HELP_GROUPS = [
  "work",
  "todo",
  "people",
  "memory",
  "issues",
  "skills",
  "schedules",
  "actas",
  "browser",
  "boat",
  "computer",
] as const;
export type HelpGroup = (typeof HELP_GROUPS)[number];

/** Groups that need the company's own machinery; builds without internal tools have none of them. */
const INTERNAL_HELP_GROUPS: ReadonlySet<HelpGroup> = new Set(["actas", "boat", "computer"]);

export const helpGroupVisible = (group: HelpGroup, internalTools = INTERNAL_TOOLS_INCLUDED) =>
  internalTools || !INTERNAL_HELP_GROUPS.has(group);

/** The groups this build offers. */
export const VISIBLE_HELP_GROUPS: ReadonlyArray<HelpGroup> = HELP_GROUPS.filter((group) =>
  helpGroupVisible(group),
);

/** Every turnless command except help, in exactly one group. */
export const HELP_GROUP_COMMANDS: Readonly<Record<HelpGroup, ReadonlyArray<string>>> = {
  work: [
    "message",
    "announce",
    "digest",
    "list",
    "read",
    "task.assign",
    "task.get",
    "task.dispose",
    "task.reassign",
    "task.cancel",
    "inbox",
    "heartbeat.scan",
  ],
  todo: [
    "todo.create",
    "task.answer",
    "integration.put",
    "integration.list",
    "secret.deliver",
    "secret.shape",
  ],
  people: [
    "roster.list",
    "roster.put",
    "admins",
    "admins.set",
    "agent.catalog",
    "agent.create",
    "agent.run",
    "agent.wait",
    "agent.done",
    "agent.answer",
    "agent.budget",
    "agent.interrupt",
    "agent.archive",
    "agent.unarchive",
    "agent.restart",
    "thread.rename",
    "thread.archive",
    "thread.images.purge",
    "thread.model.get",
    "thread.model.set",
    "thread.runtime.set",
    "accounts.get",
    "write-boundary.set",
  ],
  memory: [
    "history.search",
    "decision.list",
    "decision.record",
    "notes.read",
    "notes.write",
    "notes.add",
    "notes.remove",
    "notes.history",
    "notes.restore",
    "company.read",
    "company.write",
  ],
  issues: [
    "issue.list",
    "issue.read",
    "issue.open",
    "issue.comment",
    "issue.assign",
    "issue.close",
    "issue.reopen",
    "issue.update",
  ],
  skills: [
    "skills.list",
    "skills.read",
    "skills.create",
    "skills.import",
    "skills.update",
    "skills.revert",
    "skills.propose",
    "skills.proposal",
    "skills.accept",
    "skills.decline",
    "skills.runs",
    "folder.plan",
    "folder.apply",
    "folder.run",
  ],
  schedules: ["schedule.create", "schedule.get", "schedule.list", "schedule.update"],
  actas: [
    "actas.connect",
    "actas.management.import",
    "actas.management.status",
    "actas.access.snapshot",
    "actas.access.negativeCheck",
    "actas.runners.custody",
    "actas.seatBearer.custody",
    "actas.management.custodyOwner.set",
    "actas.management.request",
  ],
  browser: ["browser.open", "browser.close", "browser.list"],
  boat: ["remote.run", "remote.get", "remote.cancel", "remote.reconcile", "review.run"],
  computer: [
    "computerUse.site.put",
    "computerUse.site.list",
    "computerUse.site.remove",
    "computerUse.site.probeRenderIdentifier",
    "computerUse.receipt.reconcile",
  ],
};

/** A command from a group this build does not offer. */
export function commandHidden(command: string, internalTools = INTERNAL_TOOLS_INCLUDED): boolean {
  if (internalTools) return false;
  return [...INTERNAL_HELP_GROUPS].some((group) => HELP_GROUP_COMMANDS[group].includes(command));
}

const GROUP_HEADING = /^## ([a-z]+): (.*)$/gm;

interface GuideSection {
  readonly group: string;
  readonly title: string;
  readonly text: string;
}

/** The guide's intro and its group sections, in order. */
export function splitGuide(guide: string): {
  readonly intro: string;
  readonly sections: ReadonlyArray<GuideSection>;
} {
  const heads = [...guide.matchAll(GROUP_HEADING)];
  const sections = heads.map((head, index) => ({
    group: head[1]!,
    title: head[2]!,
    text: guide.slice(head.index, heads[index + 1]?.index ?? guide.length).trimEnd(),
  }));
  return { intro: guide.slice(0, heads[0]?.index ?? guide.length).trimEnd(), sections };
}

/** Plain help: how to call, then one line per group with its command names. */
export function helpIndex(
  guide: string,
  commandsFor: (group: HelpGroup) => ReadonlyArray<string>,
  unavailable: Partial<Record<HelpGroup, string>> = {},
  internalTools = INTERNAL_TOOLS_INCLUDED,
): string {
  const { intro, sections } = splitGuide(guide);
  // A group this Board left without a section or commands (an issues-only Board's
  // meetings) is not listed; internal groups are hidden from the public build.
  const lines = HELP_GROUPS.filter((group) => helpGroupVisible(group, internalTools)).flatMap((group) => {
    const section = sections.find((entry) => entry.group === group);
    const commands = commandsFor(group);
    if (!section && commands.length === 0 && !unavailable[group]) return [];
    const title = section?.title ?? group;
    const detail = commands.length > 0 ? commands.join(", ") : unavailable[group];
    return [`- ${group} (${title})${detail ? `: ${detail}` : ""}`];
  });
  return `${intro}\n\nGroups:\n${lines.join("\n")}\n`;
}

/** One group's help: its field signatures, then its guide section. */
export function helpGroup(
  guide: string,
  group: HelpGroup,
  signatures: ReadonlyArray<string>,
  extra = "",
): string {
  const section = splitGuide(guide).sections.find((entry) => entry.group === group);
  const fields =
    signatures.length > 0 ? `Fields (? = optional):\n${signatures.join("\n")}\n\n` : "";
  return `${fields}${section?.text ?? `## ${group}`}\n${extra ? `\n${extra}\n` : ""}`;
}
