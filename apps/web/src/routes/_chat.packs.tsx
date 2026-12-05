import { createFileRoute } from "@tanstack/react-router";
import { PacksPage } from "../turnless/human/PacksPage";
export const Route = createFileRoute("/_chat/packs")({ component: PacksPage });
