import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { CompanyPage } from "./CompanyPage";

vi.mock("@tanstack/react-router", () => ({ useLocation: () => ({ hash: "" }) }));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "env-1" }));
vi.mock("./CompanyScope", () => ({
  useCompanyScope: () => ({ current: { id: "north", name: "Northwind Studio" } }),
}));
vi.mock("./TurnlessPage", () => ({
  PageHint: ({ children }: { children: unknown }) => <span>{children as never}</span>,
  TurnlessPage: ({ title, children }: { title: string; children: unknown }) => (
    <main aria-label={title}>{children as never}</main>
  ),
}));
vi.mock("./Meetings", () => ({
  MeetingsSection: () => <section aria-label="Meetings" id="meetings" />,
}));
vi.mock("./Memory", () => ({
  CompanySearch: () => <input aria-label="Search the company’s history" />,
  CompanyRules: () => <p>rules list</p>,
  CompanyMessages: () => <p>messages list</p>,
}));

it("#90-D4 the company page holds search, the rules the company follows, every meeting and messages", () => {
  const html = renderToStaticMarkup(<CompanyPage />);
  expect(html).toContain('aria-label="Northwind Studio"');
  const order = [
    "Search the company’s history",
    "Rules the company follows",
    'aria-label="Meetings"',
    'aria-label="Messages"',
  ].map((word) => html.indexOf(word));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
  for (const dropped of ["Decisions", "Memory"]) expect(html).not.toContain(dropped);
  expect(html).not.toMatch(/Needs\s+you/);
});
