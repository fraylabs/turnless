import { describe, expect, it } from "vite-plus/test";

import { stripScaffolding } from "./Scaffold.ts";

const notes =
  "Your notes (what you chose to remember; update them with notes.write):\n\n# Notes\nKeep it.\n\n---\n\n";
const view =
  "Where you are (from your Board record; your conversation was new or compacted)\n\nYour open tasks:\n- t1 (queued) Ship\n\nBefore asking the user or redoing work, look things up: history.search and decision.list.\n\n---\n\n";
const oldView =
  "Your long memory\n\n<chat>\n0+1|user: an old decision\n</chat>\n\nNavigating ... history.date {id} gives the date and time of message id.\n\n\n---\n\n";
const toolNote =
  'Turnless note: the turnless tool has new or changed commands since your session loaded it. Call {command:"help"}.\n\n';

describe("delivery scaffolding in thread search", () => {
  it("keeps the delivery and drops the tool note, notes and view", () => {
    const task = "Turnless assignment · t1 · Ship it\n\nDo the thing.";
    expect(stripScaffolding(toolNote + notes + view + task)).toBe(
      "[agent notes omitted]\n\n[view omitted]\n\n" + task,
    );
    expect(stripScaffolding(notes + oldView + task)).toBe(
      "[agent notes omitted]\n\n[view omitted]\n\n" + task,
    );
  });

  it("handles message turns and deliveries without a view", () => {
    const messages = "Turnless messages\n\nFrom Operator · hello";
    expect(stripScaffolding(notes + messages)).toBe("[agent notes omitted]\n\n" + messages);
  });

  it("leaves ordinary messages and unterminated blocks alone", () => {
    expect(stripScaffolding("Plain reply from a person.")).toBe("Plain reply from a person.");
    const odd = `${notes.slice(0, 40)} and no separator`;
    expect(stripScaffolding(odd)).toBe(odd);
  });
});
