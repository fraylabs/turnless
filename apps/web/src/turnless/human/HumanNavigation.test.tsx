import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { cloneElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { HumanNavigation, placeForShortcut } from "./HumanNavigation";

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => [] }));
vi.mock("../../state/server", () => ({ primaryServerKeybindingsAtom: {} }));
vi.mock("../../keybindings", () => ({
  resolveShortcutCommand: () => null,
  shortcutLabelForCommand: () => null,
}));
// The menu components need a sidebar provider (a browser); these stand-ins keep their markup.
vi.mock("../../components/ui/sidebar", () => ({
  SidebarMenu: ({ children }: { children: unknown }) => <ul>{children as never}</ul>,
  SidebarMenuItem: ({ children }: { children: unknown }) => <li>{children as never}</li>,
  SidebarMenuBadge: ({ children, ...props }: { children: unknown }) => (
    <span {...props}>{children as never}</span>
  ),
  SidebarMenuButton: ({ render, children }: { render: ReactElement; children: unknown }) =>
    cloneElement(render, {}, children as never),
  useSidebar: () => ({ isMobile: false, setOpenMobile: () => {} }),
}));
vi.mock("./InboxCount", () => ({ useInboxCount: () => ({ count: 2, stale: false }) }));
vi.mock("./Outcomes", () => ({
  needYou: (count: number) => `${count} ${count === 1 ? "needs" : "need"} you`,
}));
vi.mock("./IssueFeed", () => ({ useIssueList: () => ({ open: 3 }) }));
vi.mock("./DeliveryHealth", () => ({
  DeliveryHealth: () => <p data-testid="delivery-warning">Usage check failed.</p>,
}));
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const html = () =>
  renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <HumanNavigation />
    </RouterContextProvider>,
  );
// The words of the menu entries, in page order.
const labels = (markup: string) =>
  [...markup.matchAll(/<span>([^<]*)<\/span>/g)].map((match) => match[1]);

it("#90-A the menu shows exactly Inbox, Work, Issues, Skills in that order, then the delivery warning", () => {
  const markup = html();
  expect(labels(markup)).toEqual(["Inbox", "Work", "Issues", "Skills"]);
  for (const dropped of ["Meetings", "Browser", "Memory", "Add secret", "Outcomes"])
    expect(markup).not.toContain(dropped);
  expect(markup).not.toMatch(/Needs\s+you/);
  expect(markup.indexOf("Skills")).toBeLessThan(markup.indexOf("delivery-warning"));
  // The Inbox keeps its count, Issues its open count.
  expect(markup).toContain("2 need you");
  expect(markup).toContain("3 open issues");
});

it("#240 R1-5 the four saved shortcut commands open the four menu entries", () => {
  expect(placeForShortcut("turnless.inbox")).toBe("/inbox");
  expect(placeForShortcut("turnless.work")).toBe("/work");
  expect(placeForShortcut("turnless.outcomes")).toBe("/issues");
  expect(placeForShortcut("turnless.memory")).toBe("/skills");
  expect(placeForShortcut("turnless.other" as never)).toBeNull();
});
