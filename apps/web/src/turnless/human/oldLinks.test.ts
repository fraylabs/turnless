import { isRedirect } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";
import { Route as MeetingsRoute } from "../../routes/_chat.meetings";
import { Route as MemoryRoute } from "../../routes/_chat.memory";
import { Route as SecretRoute } from "../../routes/_chat.secret";
import { Route as SettingsSkillsRoute } from "../../routes/settings.skills";
import { browserLanding } from "./Browser.logic";

/** What an old route does when opened: the redirect it throws, or null. */
const redirectOf = (route: { options: { beforeLoad?: unknown } }, search: object = {}) => {
  try {
    (route.options.beforeLoad as (context: { search: object }) => void)({ search });
  } catch (thrown) {
    return isRedirect(thrown) ? thrown.options : null;
  }
  return null;
};

it("#90-E1 old links land on their new place, never an empty page", () => {
  expect(redirectOf(MemoryRoute)).toMatchObject({ to: "/company" });
  // A decision link keeps the decision it pointed at.
  expect(redirectOf(MemoryRoute, { decision: "d-12" })).toMatchObject({
    to: "/company",
    search: { decision: "d-12" },
  });
  expect(redirectOf(MeetingsRoute)).toMatchObject({ to: "/company", hash: "meetings" });
  expect(redirectOf(SecretRoute)).toMatchObject({ to: "/inbox", search: { secret: true } });
  expect(redirectOf(SettingsSkillsRoute)).toMatchObject({ to: "/skills" });
});

it("#90-E2 the old Browser address opens the first open page's live view, or the Inbox", () => {
  const tab = (seat: string, site: string) => ({ seat, site });
  expect(
    browserLanding({
      available: true,
      tabs: [tab("b", "mail"), tab("a", "stripe"), tab("a", "docs")],
    } as never),
  ).toEqual({ to: "/browser/$seat/$site", seat: "a", site: "docs" });
  expect(browserLanding({ available: true, tabs: [] } as never)).toEqual({ to: "/inbox" });
  expect(browserLanding(undefined)).toEqual({ to: "/inbox" });
});
