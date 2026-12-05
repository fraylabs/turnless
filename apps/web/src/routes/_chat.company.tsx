import { createFileRoute } from "@tanstack/react-router";
import { CompanyPage } from "../turnless/human/CompanyPage";
// Turnless: the company's own page, behind its name: search, rules, meetings, messages.
export const Route = createFileRoute("/_chat/company")({
  validateSearch: (search: Record<string, unknown>): { decision?: string } =>
    typeof search.decision === "string" ? { decision: search.decision } : {},
  component: CompanyPage,
});
