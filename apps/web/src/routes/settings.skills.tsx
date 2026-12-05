import { createFileRoute, redirect } from "@tanstack/react-router";
// Old link: Skills left Settings and is its own page.
export const Route = createFileRoute("/settings/skills")({
  beforeLoad: () => {
    throw redirect({ to: "/skills", replace: true });
  },
});
