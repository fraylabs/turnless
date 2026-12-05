import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { CompanyHeader } from "./CompanyHeader";

type LinkProps = { to: string; children?: unknown; [key: string]: unknown };
vi.mock("@tanstack/react-router", () => ({
  Link: (props: LinkProps) => (
    <a href={props.to} aria-label={props["aria-label"] as string}>
      {props.children as never}
    </a>
  ),
  useNavigate: () => () => {},
}));
vi.mock("../../components/ui/sidebar", () => ({
  SidebarHeader: ({ children }: { children: unknown }) => <header>{children as never}</header>,
  SidebarTrigger: () => <button type="button" aria-label="Toggle main sidebar" />,
}));
vi.mock("../../uiStateStore", () => ({
  resolveTeamSwitcherCollapsed: () => false,
  useUiStateStore: () => ({}),
}));
vi.mock("./CompanyScope", () => ({
  useCompanyScope: () => ({
    current: { id: "north", name: "Northwind Studio", teams: [], projectIds: [] },
    companies: [{ id: "north", name: "Northwind Studio" }],
    select: () => {},
  }),
}));
let meetings: Array<{ unread: boolean }> = [];
vi.mock("./MeetingFeed", () => ({ useMeetingFeed: () => ({ meetings }) }));

beforeEach(() => {
  meetings = [];
});

it("#90-D1 the company's name opens the company page; a small arrow beside it holds the company menu", () => {
  const html = renderToStaticMarkup(<CompanyHeader />);
  expect(html).toContain('href="/company"');
  expect(html).toContain("Northwind Studio");
  expect(html).toContain('aria-label="Switch company"');
  // The arrow is a separate control from the name's link.
  expect(html.indexOf('href="/company"')).toBeLessThan(html.indexOf('aria-label="Switch company"'));
  expect(html).not.toContain("Unread meeting");
});

it("#90-D2 a grey dot shows on the company's picture while a meeting is unread", () => {
  meetings = [{ unread: false }, { unread: true }];
  expect(renderToStaticMarkup(<CompanyHeader />)).toContain('aria-label="Unread meeting"');
});
