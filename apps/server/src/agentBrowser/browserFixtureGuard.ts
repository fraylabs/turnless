/** The process-launching browser fixture is restricted to opted-in Boat jobs. */
export const mayRunBrowserFixture = (platform: string, boatOptIn: string | undefined): boolean =>
  platform === "linux" && boatOptIn === "1";
