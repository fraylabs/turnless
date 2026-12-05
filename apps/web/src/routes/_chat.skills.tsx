import { createFileRoute } from "@tanstack/react-router";
import { SkillsPage } from "../turnless/human/SkillsPage";
// Turnless: Skills as its own page (it used to sit under Settings).
export const Route = createFileRoute("/_chat/skills")({ component: SkillsPage });
