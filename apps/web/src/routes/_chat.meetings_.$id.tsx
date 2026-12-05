import { createFileRoute } from "@tanstack/react-router";
import { MeetingChat } from "../turnless/human/MeetingChat";
export const Route = createFileRoute("/_chat/meetings_/$id")({ component: MeetingRoute });
function MeetingRoute() {
  const { id } = Route.useParams();
  return <MeetingChat id={id} />;
}
