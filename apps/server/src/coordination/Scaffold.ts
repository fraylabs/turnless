/**
 * Turnless deliveries repeat scaffolding in every user message: the tool-change
 * note, the agent's notes (up to 16 KB) and, on a fresh conversation, the "where
 * you are" view (or the old long-memory trial view). Searching the thread as is
 * would match the notes in every delivery, so search reads each message without
 * them, with a short marker instead.
 */
const TOOL_NOTE = /^Turnless note: the turnless tool has new or changed commands[^\n]*\n\n/;
const NOTES_HEADER = "Your notes (what you chose to remember; update them with notes.write):\n\n";
const VIEWS = [
  // The where-you-are view.
  {
    start: "Where you are (from your Board record",
    end: "and decision.list.\n\n---\n\n",
  },
  // An old history-tree view, still seen in old transcripts.
  {
    start: "Your long memory (your whole conversation",
    end: "history.view shows this view again.\n\n---\n\n",
  },
  // The long-memory trial's view, still in older deliveries.
  {
    start: "Your long memory\n\n<chat>\n",
    end: "history.date {id} gives the date and time of message id.\n\n\n---\n\n",
  },
];
// What follows the notes block: a view or the delivery itself.
const AFTER_NOTES =
  /\n\n---\n\n(?=Where you are \(from your Board record|Your long memory(?:\n\n<chat>\n| \(your whole conversation)|Turnless (?:assignment|resume|question|messages)\b)/;

export function stripScaffolding(text: string): string {
  let out = text.replace(TOOL_NOTE, "");
  const notes = out.indexOf(NOTES_HEADER);
  if (notes !== -1) {
    const rest = out.slice(notes + NOTES_HEADER.length);
    const end = rest.search(AFTER_NOTES);
    if (end !== -1)
      out = `${out.slice(0, notes)}[agent notes omitted]\n\n${rest.slice(end + "\n\n---\n\n".length)}`;
  }
  for (const view of VIEWS) {
    const start = out.indexOf(view.start);
    if (start === -1) continue;
    const end = out.indexOf(view.end, start);
    if (end !== -1)
      out = `${out.slice(0, start)}[view omitted]\n\n${out.slice(end + view.end.length)}`;
  }
  return out;
}
