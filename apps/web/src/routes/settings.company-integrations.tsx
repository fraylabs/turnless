import { createFileRoute } from "@tanstack/react-router";

import { CompanyIntegrationsPanel } from "../components/settings/CompanyIntegrationsSettings";

export const Route = createFileRoute("/settings/company-integrations")({
  component: CompanyIntegrationsPanel,
});
