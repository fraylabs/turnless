import { createFileRoute, redirect } from "@tanstack/react-router";
// Old link: every meeting is listed on the company page.
export const Route = createFileRoute("/_chat/meetings")({
  beforeLoad: () => {
    throw redirect({ to: "/company", hash: "meetings", replace: true });
  },
});
