import { createFileRoute } from "@tanstack/react-router";
import { IssueDetail } from "../turnless/human/Issues";
export const Route = createFileRoute("/_chat/issues_/$number")({ component: IssueRoute });
function IssueRoute() {
  const { number } = Route.useParams();
  return <IssueDetail number={number} />;
}
