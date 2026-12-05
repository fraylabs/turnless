import { createFileRoute } from "@tanstack/react-router";
import { BrowserRedirect } from "../turnless/human/Browser";
// Old link: the Browser page is gone. A globe on the row of whoever has a page open
// leads to its live view; this goes to the first open page, or the Inbox.
export const Route = createFileRoute("/_chat/browser")({
  component: BrowserRedirect,
});
