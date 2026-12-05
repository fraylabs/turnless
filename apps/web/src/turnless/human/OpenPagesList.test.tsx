import type { TurnlessBrowserTab } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

type LinkProps = {
  to: string;
  params?: Record<string, string>;
  children?: unknown;
  [key: string]: unknown;
};
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params = {}, children }: LinkProps) => (
    <a href={to.replace(/\$(\w+)/g, (_, key: string) => params[key] ?? "")}>{children as never}</a>
  ),
  useCanGoBack: () => false,
  useNavigate: () => () => {},
  useRouter: () => ({ history: { back: () => {} } }),
}));
vi.mock("./BrowserFeed", () => ({
  browserFeedOf: () => undefined,
  useBrowserTabs: () => ({ read: { status: "loading" }, refresh: () => {} }),
  useCloseBrowserTab: () => async () => true,
}));
vi.mock("./HumanFeed", () => ({ useHumanFeed: () => ({ read: { status: "loading" } }) }));

const { OpenPagesList } = await import("./Browser");

const tab = (seat: string, site: string) =>
  ({
    seat,
    site,
    origin: `https://${site}.example.test`,
    path: "/",
    tabs: 1,
    state: "idle",
  }) as TurnlessBrowserTab;

it("#90-M2 the live view lists every open page, each with its live view and Close", () => {
  const html = renderToStaticMarkup(
    <OpenPagesList
      tabs={[tab("b", "mail"), tab("b", "docs"), tab("gone", "bank"), tab("a", "stripe")]}
      seats={[
        { id: "a", name: "Ada", current: null },
        { id: "b", name: "Bo", current: null },
      ]}
      current={{ seat: "b", site: "docs" }}
      closing={null}
      onClose={() => {}}
    />,
  );
  // A seat with two sites keeps both; a seat with no row is listed as a Former seat.
  for (const path of [
    "/browser/b/mail",
    "/browser/b/docs",
    "/browser/gone/bank",
    "/browser/a/stripe",
  ])
    expect(html).toContain(`href="${path}"`);
  expect(html).toContain("Former seat");
  for (const site of ["mail", "docs", "bank", "stripe"])
    expect(html).toContain(`aria-label="Close ${site}"`);
  expect(html).toContain("All open pages");
});
