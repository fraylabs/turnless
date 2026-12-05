import { createFileRoute } from "@tanstack/react-router";
import { HumanRouteView } from "../turnless/human/HumanRoutes";
// Turnless: one Work board of plain tasks across projects.
export const Route = createFileRoute("/_chat/work")({
  component: () => <HumanRouteView view="work" />,
});
