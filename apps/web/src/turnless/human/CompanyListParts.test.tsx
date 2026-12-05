import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { AgentListItem, ListTabs, MeetingRow, StateDot } from "./CompanyListParts";
import { GlobeLink } from "./GlobeLink";

type LinkProps = {
  to: string;
  params?: Record<string, string>;
  hash?: string;
  children?: unknown;
  [key: string]: unknown;
};
const href = ({ to, params = {}, hash }: LinkProps) =>
  to.replace(/\$(\w+)/g, (_, key: string) => params[key] ?? "") + (hash ? `#${hash}` : "");
vi.mock("@tanstack/react-router", () => ({
  Link: (props: LinkProps) => (
    <a
      href={href(props)}
      aria-label={props["aria-label"] as string}
      data-hint={props.title as string}
    >
      {props.children as never}
    </a>
  ),
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "env-1" }));
vi.mock("./TeamCharacter", () => ({
  TeamCharacter: ({ id }: { id: string }) => <i data-character={id} />,
}));
let feed: unknown = { tabs: [{ seat: "video", site: "tiktok" }] };
vi.mock("./BrowserFeed", () => ({ useSidebarBrowser: () => feed }));

it("#90-B1 the list has three tabs; the amber count is on Characters only", () => {
  const html = renderToStaticMarkup(<ListTabs tab="characters" onTab={() => {}} attention={2} />);
  const tabs = [
    ...html.matchAll(/role="tab"[^>]*aria-selected="(true|false)"[^>]*>(.*?)<\/button>/g),
  ];
  expect(
    tabs.map((tab) => [
      tab[1],
      tab[2]!
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    ]),
  ).toEqual([
    ["true", "Characters 2"],
    ["false", "Agents"],
    ["false", "Chats"],
  ]);
  expect(html).toContain("text-amber-700");
  expect(html).toContain('aria-label="2 need you"');
  const none = renderToStaticMarkup(<ListTabs tab="chats" onTab={() => {}} attention={0} />);
  expect(none).not.toContain("need you");
});

it("#90-B2 row dots: Working is sky blue, Waiting on you amber, Stuck red, Ready and Off none", () => {
  const dot = (state: Parameters<typeof StateDot>[0]["state"]) =>
    renderToStaticMarkup(<StateDot state={state} />);
  expect(dot("Working")).toContain("bg-sky-500");
  expect(dot("Waiting on you")).toContain("bg-amber-500");
  expect(dot("Stuck")).toContain("bg-red-500");
  expect(dot("Ready")).toBe("");
  expect(dot("Off")).toBe("");
});

it("#90-B3 an agent row has a diamond, what it runs and its character's small picture", () => {
  const html = renderToStaticMarkup(
    <AgentListItem
      agent={{ id: "run-1", name: "cut-reel", characterId: "video", characterName: "Video" }}
    />,
  );
  expect(html).toContain("lucide-diamond");
  expect(html).toContain("cut-reel");
  expect(html).toContain("Video · running");
  expect(html).toContain('data-character="video"');
  // The character holds an open page, so its agent's row carries the globe too.
  expect(html).toContain('href="/browser/video/tiktok"');
});

it("#90-B4 a globe opens the live view of the page; no globe without an open page", () => {
  const html = renderToStaticMarkup(<GlobeLink seat="video" site="tiktok" />);
  expect(html).toContain('href="/browser/video/tiktok"');
  expect(html).toContain('data-hint="Has a page open"');
  feed = { tabs: [] };
  expect(
    renderToStaticMarkup(
      <AgentListItem
        agent={{ id: "r", name: "x", characterId: "growth", characterName: "Growth" }}
      />,
    ),
  ).not.toContain("/browser/");
});

it("#90-B5 a running meeting is a row in the Chats tab, with a grey dot while unread", () => {
  const html = renderToStaticMarkup(
    <MeetingRow room={{ id: "m1", title: "Launch plan", unread: true }} />,
  );
  expect(html).toContain('href="/meetings/m1"');
  expect(html).toContain("Launch plan");
  expect(html).toContain('aria-label="Unread"');
  expect(renderToStaticMarkup(<MeetingRow room={{ id: "m2", title: "Retro" }} />)).not.toContain(
    "Unread",
  );
});
