import { createFileRoute } from "@tanstack/react-router";
import { CharacterPage } from "../turnless/human/CharacterPage";
// Turnless: one character's own page: what it remembers, its role, a button to chat.
export const Route = createFileRoute("/_chat/character/$threadId")({
  component: function CharacterRoute() {
    const { threadId } = Route.useParams();
    return <CharacterPage threadId={threadId} />;
  },
});
