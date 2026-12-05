import { createFileRoute } from "@tanstack/react-router";
import { IssuesPage } from "../turnless/human/Issues";
export const Route = createFileRoute("/_chat/issues")({ component: IssuesPage });
