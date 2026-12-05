export const PERSON_RESULT_GUIDANCE =
  "Results a person reads (tasks the user gave you, which show in Outcomes) and every to-do: result first, what changed and where to look, under 140 characters, no IDs or timestamps; the to-do body adds to the title, never repeats it. Results of tasks another agent assigned you go to that agent: include the IDs, commits, paths and detail it needs.";

/** How to write for a person who has not read your internal conversation. */
export const HUMAN_WRITING_GUIDANCE =
  "Write human-facing messages for someone who has not read your internal conversation. Lead with the outcome or the specific question/action needed, then briefly explain why and what happens next. Use familiar words and readable sentences; put task IDs, hashes, logs and implementation details in linked evidence unless needed for the decision. For a question that lands in the user's Inbox, ask one concrete question with meaningful choices when useful, and state your recommendation and its consequence. Check whether existing instructions or completed work already resolve it before asking. Route agent-resolvable dependencies to the responsible agent. Preserve uncertainty and material risks; never turn missing evidence into a success claim or a human approval. These writing rules do not change authority or task lifecycle guards.";

/** Shared guidance for agent-authored human messages; not a permission or lifecycle gate. */
export const HUMAN_COMMUNICATION_GUIDANCE = PERSON_RESULT_GUIDANCE + " " + HUMAN_WRITING_GUIDANCE;
