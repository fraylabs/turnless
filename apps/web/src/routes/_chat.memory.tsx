import { createFileRoute, redirect } from "@tanstack/react-router";
// Old link: Memory is split. The rules and search are on the company page; each
// character's memory is on its own page.
export const Route = createFileRoute("/_chat/memory")({
  validateSearch: (search: Record<string, unknown>): { decision?: string } =>
    typeof search.decision === "string" ? { decision: search.decision } : {},
  beforeLoad: ({ search }) => {
    throw redirect({
      to: "/company",
      search: search.decision ? { decision: search.decision } : {},
      replace: true,
    });
  },
});
