import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { readCompanyServiceSeats } from "../../../../../../turnless/modules/company-seat-settings.mjs";
import { companyBasicsRoot } from "../../../board/CompanyDirectory.ts";
import * as Effect from "effect/Effect";
import { ProjectBoardFailure, ProjectBoardService, type ProjectBoardScope } from "../../ProjectBoardService.ts";
import { ServerConfig } from "../../../config.ts";
import { hasComputerUseSecretProvider, probeRenderLoginIdentifier, replaceComputerUsePurposeConfig } from "./computerUse.ts";
import { readComputerUsePurposeConfigAtPath, updateComputerUseSiteConfig } from "./computerUsePurposeConfig.ts";

type Request =
  | { readonly command: "computerUse.site.put"; readonly siteId: string; readonly entry: unknown }
  | { readonly command: "computerUse.site.list" }
  | { readonly command: "computerUse.site.probeRenderIdentifier" }
  | { readonly command: "computerUse.site.remove"; readonly siteId: string };

const fail = (code: ProjectBoardFailure["code"], detail: string) => new ProjectBoardFailure({ code, detail });

/** Company-admin-only runtime site config management. */
export const computerUseSiteConfig = Effect.fn("Turnless.computerUseSiteConfig")(function* (
  scope: ProjectBoardScope,
  input: Request,
) {
  const board = yield* ProjectBoardService;
  const admins = (yield* board.admins(scope, { command: "admins" })) as { readonly administrators: ReadonlyArray<string> };
  if (!admins.administrators.includes(scope.invokingThreadId))
    return yield* fail("permission_denied", "Only roster administrators can manage site sign-in configuration.");
  if (input.command === "computerUse.site.probeRenderIdentifier") {
    const environment = yield* HostProcessEnvironment;
    const root = environment.TURNLESS_EXPERIMENT_ROOT;
    if (!root) return yield* fail("source_unavailable", "The company has no Render diagnostic settings.");
    const { renderProbe, renderLoginDigest } = yield* Effect.try({
      try: () => readCompanyServiceSeats(companyBasicsRoot(root, scope.projectId)),
      catch: () => fail("permission_denied", "The company service seat settings are invalid."),
    });
    const target = scope.threads.find((thread) => thread.id === renderProbe && thread.archivedAt === null);
    if (!target || !renderLoginDigest)
      return yield* fail("source_unavailable", "The configured Render owner seat is not active or the probe is unset.");
    return yield* Effect.promise(() => probeRenderLoginIdentifier(target.id, renderLoginDigest));
  }
  const server = yield* ServerConfig;
  const configPath = `${server.stateDir.replace(/\/$/, "")}/computer-use.json`;
  if (input.command === "computerUse.site.list") {
    const result = readComputerUsePurposeConfigAtPath(configPath);
    if (result.error || !result.config)
      return yield* fail("query_failed", result.error ?? "The runtime computer-use config is unavailable.");
    return { sites: Object.entries(result.config.sites ?? {}).map(([siteId, config]) => ({ siteId, ...config })) };
  }
  if (!hasComputerUseSecretProvider())
    return yield* fail("board_unavailable", "The host secret provider is unavailable; runtime site config was not changed.");
  const before = readComputerUsePurposeConfigAtPath(configPath);
  const existed = Boolean(before.config?.sites?.[input.siteId]);
  const result = updateComputerUseSiteConfig(server.stateDir,
    input.command === "computerUse.site.put" ? "put" : "remove", input.siteId,
    input.command === "computerUse.site.put" ? input.entry : undefined);
  if (result.error || !result.config)
    return yield* fail("query_failed", result.error ?? "The runtime computer-use config could not be updated.");
  if (!replaceComputerUsePurposeConfig(result.config))
    return yield* fail("board_unavailable", "The host secret provider is unavailable; runtime site config was not activated.");
  return input.command === "computerUse.site.put"
    ? { siteId: input.siteId, updated: true }
    : { siteId: input.siteId, removed: existed };
});
