import { createFileRoute } from "@tanstack/react-router";

import { CompanyFoldersSettings } from "../components/settings/CompanyFoldersSettings";

export const Route = createFileRoute("/settings/company-folders")({
  component: CompanyFoldersSettings,
});
