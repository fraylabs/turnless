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
  "meetings",
  "schedules",
  "actas",
  "browser",
  "boat",
  "computer",
] as const;
export type HelpGroup = (typeof HELP_GROUPS)[number];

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
    "project.create",
    "project.scratch",
  ],
  memory: [
    "history.search",
    "history.view",
    "history.zoom",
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
    "workflow.list",
    "workflow.read",
    "workflow.propose",
    "issue.draft",
    "issue.readDraft",
    "issue.editDraft",
    "issue.dropDraft",
    "issue.publishDraft",
    "step.source",
    "step.handIn",
    "pr.read",
    "pr.open",
    "pr.requestReviewer",
    "pr.merge",
    "issue.list",
    "issue.read",
    "issue.open",
    "issue.comment",
    "issue.assign",
    "issue.close",
    "issue.reopen",
    "issue.update",
    "outcome.create",
    "outcome.update",
    "outcome.list",
    "outcome.get",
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
  ],
  meetings: ["meeting.start", "meeting.say", "meeting.read", "meeting.close"],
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
): string {
  const { intro, sections } = splitGuide(guide);
  const lines = HELP_GROUPS.map((group) => {
    const title = sections.find((section) => section.group === group)?.title ?? group;
    const commands = commandsFor(group);
    const detail = commands.length > 0 ? commands.join(", ") : unavailable[group];
    return `- ${group} (${title})${detail ? `: ${detail}` : ""}`;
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
