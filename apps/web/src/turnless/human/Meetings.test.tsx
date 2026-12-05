import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { MeetingsSection } from "./Meetings";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ params, children }: { params: { id: string }; children: unknown }) => (
    <a href={`/meetings/${params.id}`}>{children as never}</a>
  ),
  useNavigate: () => () => {},
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => null }));
vi.mock("../../state/turnlessHuman", () => ({ turnlessHumanEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => () => null }));
vi.mock("./HumanFeed", () => ({ useHumanFeed: () => ({ read: { status: "loading" } }) }));
vi.mock("../../components/ui/skeleton", () => ({ Skeleton: () => null }));
const meeting = (id: string, extra: object) => ({
  id,
  title: `Meeting ${id}`,
  state: "open",
  unread: false,
  started_at: "2026-11-19T08:00:00.000Z",
  closed_at: null,
  decisionCount: 0,
  last: null,
  ...extra,
});
let meetings: object[] = [];
vi.mock("./MeetingFeed", () => ({
  useMeetingFeed: () => ({ status: "ready", meetings, options: [], refresh: () => {} }),
}));

it("#90-D3 the Meetings section lists every meeting, open and closed, with the unread count and Start a meeting", () => {
  meetings = [
    meeting("a", { unread: true }),
    meeting("b", { unread: true }),
    meeting("c", { state: "closed", closed_at: "2026-11-18T08:00:00.000Z", decisionCount: 1 }),
  ];
  const html = renderToStaticMarkup(<MeetingsSection />);
  expect(html).toContain('aria-label="2 unread meetings"');
  for (const id of ["a", "b", "c"]) expect(html).toContain(`href="/meetings/${id}"`);
  expect(html).toContain("Open");
  expect(html).toContain("Closed · 1 decision");
  expect(html).toContain("Start a meeting");
  expect(html).toContain('id="meetings"');
});

it("#90-D3 shows no unread count when everything is read", () => {
  meetings = [meeting("a", {})];
  expect(renderToStaticMarkup(<MeetingsSection />)).not.toContain("unread meeting");
});
