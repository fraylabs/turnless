import { createFileRoute } from "@tanstack/react-router";
import { HumanRouteView } from "../turnless/human/HumanRoutes";
export const Route = createFileRoute("/_chat/inbox")({
  validateSearch: (search: Record<string, unknown>): { secret?: true } =>
    search.secret === true || search.secret === "true" ? { secret: true } : {},
  component: () => <HumanRouteView view="inbox" />,
});
