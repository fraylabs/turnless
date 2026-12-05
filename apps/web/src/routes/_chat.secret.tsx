import { createFileRoute, redirect } from "@tanstack/react-router";
// Old link: Add secret is a button on the Inbox; this opens its form there.
export const Route = createFileRoute("/_chat/secret")({
  beforeLoad: () => {
    throw redirect({ to: "/inbox", search: { secret: true }, replace: true });
  },
});
