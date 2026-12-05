import { createFileRoute } from "@tanstack/react-router";
import { HumanRouteView } from "../turnless/human/HumanRoutes";
export const Route = createFileRoute("/_chat/outcomes")({
  component: () => <HumanRouteView view="outcomes" />,
});
