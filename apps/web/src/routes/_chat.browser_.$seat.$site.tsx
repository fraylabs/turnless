import { createFileRoute } from "@tanstack/react-router";
import { BrowserTabRouteView } from "../turnless/human/Browser";
// Turnless: one seat site in the agent browser, with Close tab.
export const Route = createFileRoute("/_chat/browser_/$seat/$site")({
  component: function BrowserTabRoute() {
    const { seat, site } = Route.useParams();
    return <BrowserTabRouteView seat={seat} site={site} />;
  },
});
