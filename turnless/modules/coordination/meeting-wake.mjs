// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Return meeting members woken by a line. A mention must name a whole alias;
// strings such as @owner-extra must not also wake @owner.
export function meetingWakeMembers({ members, author, body, replyAuthor }) {
  const text = String(body ?? "");
  const tokens = new Set(
    [...text.matchAll(/(?:^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_-]+)/gu)].map((m) => m[1].toLowerCase()),
  );
  const identifiers = (member) => {
    const displayName = member.display_name ?? member.name;
    return [
      ...new Set(
        [
          member.actor,
          ...(member.aliases ?? []),
          ...(typeof displayName === "string" && /^[\p{L}\p{N}_-]+$/u.test(displayName)
            ? [displayName]
            : []),
        ].map((name) => name.toLowerCase()),
      ),
    ];
  };
  const claims = new Map();
  for (const member of members)
    for (const name of identifiers(member)) {
      const actors = claims.get(name) ?? new Set();
      actors.add(member.actor);
      claims.set(name, actors);
    }
  const human = author === "human:desktop";
  const hasResolvedMention = [...tokens].some((token) => claims.get(token)?.size === 1);
  return members.filter((member) => {
    if (member.kind === "human" || member.actor === author) return false;
    if (identifiers(member).some((name) => tokens.has(name) && claims.get(name)?.size === 1))
      return true;
    if (human && replyAuthor === member.actor) return true;
    return human && replyAuthor === undefined && !hasResolvedMention;
  });
}
