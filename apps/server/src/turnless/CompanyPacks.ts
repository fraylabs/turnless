// @effect-diagnostics nodeBuiltinImport:off - Explicit human local pack import and private receipts.
import * as FS from "node:fs";
import * as Path from "node:path";
import * as Crypto from "node:crypto";
import * as OS from "node:os";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  CompanyPackError,
  CompanyPackManifest,
  CompanyPackInstallInput,
  CompanyPackInstallation,
  CommandId,
  ProjectId,
  ThreadId,
  type CompanyPackChecklistInput,
  type CompanyPackPreviewInput,
} from "@t3tools/contracts";
import { openExistingBoardStore } from "@turnless/board-engine";
import {
  readPack,
  readBundledStarter,
  validatePack,
} from "../../../../turnless/modules/company-packs.mjs";
import { putSeat } from "../../../../turnless/modules/coordination/roster.mjs";
import { writeNotes } from "../../../../turnless/modules/coordination/notes.mjs";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { make as makeBoard } from "../mcp/ProjectBoardService.ts";
import { ensureBoardCatalog, isTurnlessBoardRoot } from "../board/AutoProjectBoards.ts";
import { registerCompany, registerTeam, reconcileCompanies } from "../board/CompanyDirectory.ts";
import { storedCompanies } from "../board/CompanyDirectoryFile.ts";
import { expandHomePath } from "../pathExpansion.ts";

const Stage = Schema.Struct({
  manifest: CompanyPackManifest,
  files: Schema.Record(Schema.String, Schema.String),
  digest: Schema.String,
});
const Receipt = Schema.Struct({
  input: CompanyPackInstallInput,
  createdAt: Schema.String,
  seeded: Schema.Array(Schema.String),
  result: CompanyPackInstallation,
  complete: Schema.Boolean,
});
type Receipt = typeof Receipt.Type;
const active = new Set<string>();
const error = (message: string) => new CompanyPackError({ message });
const boundedId = (value: string) => {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(value))
    throw error("Invalid pack operation. Choose the pack again.");
  return value;
};
function privateFolder(folder: string) {
  FS.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (FS.realpathSync(folder) !== folder || !FS.lstatSync(folder).isDirectory())
    throw error("Pack storage is redirected. Choose a local data folder.");
}
function read<A>(filename: string, schema: Schema.Codec<A>): A {
  if (!FS.lstatSync(filename).isFile() || FS.realpathSync(filename) !== filename)
    throw error("Pack storage is redirected.");
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(FS.readFileSync(filename, "utf8"));
}
function save<A>(filename: string, schema: Schema.Codec<A>, value: A) {
  privateFolder(Path.dirname(filename));
  if (
    FS.existsSync(filename) &&
    (!FS.lstatSync(filename).isFile() || FS.realpathSync(filename) !== filename)
  )
    throw error("Pack storage is redirected.");
  const pending = `${filename}.${Crypto.randomUUID()}.pending`;
  FS.writeFileSync(pending, Schema.encodeSync(Schema.fromJsonString(schema))(value), {
    flag: "wx",
    mode: 0o600,
  });
  FS.renameSync(pending, filename);
}
/** Pending companies are not exposed until every native identity and seed is durable. */
export function pendingPackCompanies(root: string): Set<string> {
  const folder = Path.join(root, "packs", "installations");
  if (!FS.existsSync(folder)) return new Set();
  privateFolder(folder);
  const pending = new Set<string>();
  for (const file of FS.readdirSync(folder).filter((name) => name.endsWith(".json"))) {
    const receipt = read(Path.join(folder, file), Receipt);
    if (!receipt.complete) pending.add(receipt.result.companyId);
  }
  return pending;
}
export const make = Effect.gen(function* () {
  const configuredRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
  const registry = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const query = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const board = yield* makeBoard(configuredRoot, query);
  const root = () => {
    if (
      !isTurnlessBoardRoot(configuredRoot) ||
      FS.realpathSync(configuredRoot) !== Path.resolve(configuredRoot)
    )
      throw error("Open the local Turnless app to install a pack.");
    return configuredRoot;
  };
  const attempt = <A>(run: () => A) => {
    let diagnostic: string | null = null;
    return Effect.try({
      try: run,
      catch: (cause) => {
        if (Schema.is(CompanyPackError)(cause)) return cause;
        if (cause instanceof Error && cause.message.startsWith("This pack can't be installed:"))
          return error(cause.message);
        diagnostic = `${cause instanceof Error ? cause.name : "unknown"} ${cause && typeof cause === "object" && "code" in cause ? String(cause.code) : ""}`;
        return error(
          "The pack could not be read or saved. Check the selected folder and try again.",
        );
      },
    }).pipe(
      Effect.tapError(() =>
        diagnostic
          ? Effect.logWarning("Company pack local storage failed", diagnostic)
          : Effect.void,
      ),
    );
  };
  const preview = (input: CompanyPackPreviewInput) =>
    attempt(() => {
      const dataRoot = root();
      const staged = Schema.decodeUnknownSync(Stage)(
        input.source === "bundled:starter"
          ? readBundledStarter()
          : readPack(expandHomePath(input.source)),
      );
      if (
        (input.expectedId && staged.manifest.id !== input.expectedId) ||
        (input.expectedVersion && staged.manifest.version !== input.expectedVersion)
      )
        throw error(
          "The pack content does not match the download. Refresh the catalogue and try again.",
        );
      const stageId = staged.digest;
      save(Path.join(dataRoot, "packs", "stages", `${stageId}.json`), Stage, staged);
      return { stageId, digest: staged.digest, manifest: staged.manifest };
    });
  const installationFile = (operationId: string) =>
    Path.join(root(), "packs", "installations", `${boundedId(operationId)}.json`);
  const install = (input: typeof CompanyPackInstallInput.Type) =>
    Effect.gen(function* () {
      if (!input.companyName.trim()) return yield* error("Give the new company a name.");
      const dataRoot = yield* attempt(root);
      const file = yield* attempt(() => installationFile(input.operationId));
      if (active.has(dataRoot))
        return yield* error("A pack is already being installed. Wait a moment and retry.");
      active.add(dataRoot);
      return yield* Effect.gen(function* () {
        const staged = yield* attempt(() => {
          if (!/^[a-f0-9]{64}$/.test(input.stageId) || input.stageId !== input.digest)
            throw error("The pack selection changed. Choose it again.");
          const value = read(
            Path.join(dataRoot, "packs", "stages", `${input.stageId}.json`),
            Stage,
          );
          const validated = validatePack(new Map(Object.entries(value.files)));
          if (validated.digest !== input.digest)
            throw error("The staged pack changed. Choose it again.");
          return value;
        });
        const manifest = staged.manifest;
        const companyId = `pack-company-${input.operationId}`;
        const project = (id: string) => ProjectId.make(`pack-team-${input.operationId}-${id}`);
        const thread = (id: string) => ThreadId.make(`pack-agent-${input.operationId}-${id}`);
        const lead = manifest.agents.find((a) => a.role === "owner" && a.reportsTo === null)!;
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        let receipt = yield* attempt(() => {
          if (FS.existsSync(file)) {
            const current = read(file, Receipt);
            if (
              Schema.encodeSync(Schema.fromJsonString(CompanyPackInstallInput))(
                Schema.decodeUnknownSync(CompanyPackInstallInput)(current.input),
              ) !== Schema.encodeSync(Schema.fromJsonString(CompanyPackInstallInput))(input)
            )
              throw error(
                "This installation already started with another selection. Restore it and retry.",
              );
            return current;
          }
          const value: Receipt = {
            input,
            createdAt,
            seeded: [],
            complete: false,
            result: {
              operationId: input.operationId,
              companyId,
              companyName: input.companyName.trim(),
              packId: manifest.id,
              version: manifest.version,
              leadThreadId: thread(lead.id),
              agents: manifest.agents.map((a) => ({
                id: a.id,
                threadId: thread(a.id),
                projectId: project(a.team),
              })),
              checklist: [
                ...manifest.setup.map((s) => ({
                  id: `setup:${s.id}`,
                  title: s.title,
                  description: s.description,
                  required: true,
                  checked: false,
                })),
                ...manifest.integrations.map((i) => ({
                  id: `integration:${i.id}`,
                  title: i.name,
                  description: i.description,
                  required: i.required,
                  checked: false,
                  ...(i.url ? { url: i.url } : {}),
                })),
              ],
            },
          };
          save(file, Receipt, value);
          return value;
        });
        if (receipt.complete) return receipt.result;
        const provider = (yield* registry.getProviders).find(
          (p) => p.instanceId === input.instanceId,
        );
        if (
          !provider?.enabled ||
          provider.status !== "ready" ||
          !provider.models.some((m) => m.slug === input.model)
        )
          return yield* error("Choose a signed-in account and an available model, then retry.");
        const workFolder = yield* attempt(() => {
          const selectedParent = input.workFolder.trim() || Path.join(OS.homedir(), "Turnless");
          if (!Path.isAbsolute(expandHomePath(selectedParent)))
            throw error("Choose a local parent folder with its full path.");
          const chosen = Path.resolve(expandHomePath(selectedParent));
          if (!FS.existsSync(chosen)) FS.mkdirSync(chosen, { recursive: true, mode: 0o700 });
          if (FS.realpathSync(chosen) !== chosen || !FS.lstatSync(chosen).isDirectory())
            throw error("The company folder location is redirected.");
          FS.accessSync(chosen, FS.constants.W_OK);
          const companyFolder = input.companyFolder
            ? expandHomePath(input.companyFolder)
            : Path.join(chosen, companyId);
          if (!Path.isAbsolute(companyFolder))
            throw error("Choose a company folder with its full path.");
          const folder = Path.resolve(companyFolder);
          if (!folder.startsWith(`${chosen}${Path.sep}`) && folder !== chosen)
            throw error("The company folder must be inside its selected parent.");
          if (!FS.existsSync(folder)) FS.mkdirSync(folder, { mode: 0o700 });
          if (FS.realpathSync(folder) !== folder || !FS.lstatSync(folder).isDirectory())
            throw error("The company folder is redirected.");
          const marker = Path.join(folder, ".turnless-pack.json");
          if (!FS.existsSync(marker)) {
            if (FS.readdirSync(folder).length)
              throw error("The company folder already contains unrelated files.");
            FS.writeFileSync(
              marker,
              JSON.stringify({ operationId: input.operationId, digest: input.digest }),
              { flag: "wx", mode: 0o600 },
            );
          }
          if (
            FS.realpathSync(marker) !== marker ||
            FS.readFileSync(marker, "utf8") !==
              JSON.stringify({ operationId: input.operationId, digest: input.digest })
          )
            throw error("The company folder belongs to another installation.");
          return folder;
        });
        const before = yield* query.getShellSnapshot();
        yield* attempt(() => {
          ensureBoardCatalog(dataRoot);
          reconcileCompanies(dataRoot, before.projects, before.threads);
        });
        for (const [index, team] of manifest.teams.entries()) {
          const folder = Path.join(workFolder, team.folder);
          yield* attempt(() => {
            if (!FS.existsSync(folder)) FS.mkdirSync(folder, { mode: 0o700 });
            if (FS.realpathSync(folder) !== folder || !FS.lstatSync(folder).isDirectory())
              throw error("A working folder is redirected.");
            if (index === 0)
              registerCompany(dataRoot, {
                companyId,
                companyName: input.companyName.trim(),
                teamName: team.name,
                companyFolder: workFolder,
                teamFolder: folder,
                projectId: project(team.id),
                threadId: thread(
                  manifest.agents.find((agent) => agent.team === team.id)?.id ?? "empty-team",
                ),
              });
            else
              registerTeam(dataRoot, project(manifest.teams[0]!.id), {
                projectId: project(team.id),
                name: team.name,
                folder,
              });
          });
          yield* engine.dispatch({
            type: "project.create",
            commandId: CommandId.make(`pack-project:${input.operationId}:${team.id}`),
            projectId: project(team.id),
            title: team.name,
            workspaceRoot: folder,
            createWorkspaceRootIfMissing: true,
            createdAt: receipt.createdAt,
          });
        }
        const currentSettings = yield* settings.getSettings;
        // Only bootstrap an administrator for an empty installation. Importing
        // another company pack must not add its lead to the global Settings list.
        if (currentSettings.rosterAdministrators.length === 0)
          yield* settings.updateSettings({ rosterAdministrators: [thread(lead.id)] });
        const ordered = [...manifest.agents].sort((a, b) => {
          const depth = (id: string): number => {
            const agent = manifest.agents.find((v) => v.id === id);
            return agent?.reportsTo ? 1 + depth(agent.reportsTo) : 0;
          };
          return depth(a.id) - depth(b.id);
        });
        for (const agent of ordered) {
          yield* engine.dispatch({
            type: "thread.create",
            kind: "character",
            commandId: CommandId.make(`pack-agent:${input.operationId}:${agent.id}`),
            threadId: thread(agent.id),
            projectId: project(agent.team),
            title: agent.name,
            modelSelection: { instanceId: input.instanceId, model: input.model },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: receipt.createdAt,
          });
          const snapshot = yield* query.getShellSnapshot();
          yield* board.execute(
            {
              projectId: project(agent.team),
              invokingThreadId: thread(agent.id),
              threads: snapshot.threads,
              setupMember: thread(agent.id),
            },
            {
              command: "roster.put",
              key: `pack-roster:${input.operationId}:${agent.id}`,
              id: thread(agent.id),
              expectedVersion: 0,
              role: agent.role,
              reportsTo: agent.reportsTo ? thread(agent.reportsTo) : "owner",
              lifecycle: "active",
              aliases: [],
            },
          );
        }
        const seed = (key: string, run: () => void) =>
          attempt(() => {
            if (receipt.seeded.includes(key)) return;
            run();
            receipt = { ...receipt, seeded: [...receipt.seeded, key] };
            save(file, Receipt, receipt);
          });
        const company = storedCompanies(dataRoot).companies.find((c) => c.id === companyId)!;
        for (const agent of manifest.agents) {
          yield* seed(`brief:${agent.id}`, () => {
            const team = manifest.teams.find((t) => t.id === agent.team)!;
            const file = Path.join(
              workFolder,
              team.folder,
              ".agents",
              "company-pack",
              "briefs",
              `${agent.id}.md`,
            );
            privateFolder(Path.dirname(file));
            if (FS.existsSync(file)) {
              if (
                !FS.lstatSync(file).isFile() ||
                FS.realpathSync(file) !== file ||
                FS.readFileSync(file, "utf8") !== staged.files[agent.brief]
              )
                throw error(
                  "A character instruction file was changed. Restore it before retrying.",
                );
            } else FS.writeFileSync(file, staged.files[agent.brief]!, { flag: "wx", mode: 0o600 });
            const store = openExistingBoardStore({ path: company.database, readOnly: false });
            try {
              putSeat(
                store,
                project(agent.team),
                thread(agent.id),
                { kind: agent.role, outcome: agent.purpose },
                { title: `${agent.name}: starting brief`, body: staged.files[agent.brief]! },
              );
            } finally {
              store.close();
            }
          });
          yield* seed(`notes:${agent.id}`, () => {
            const context = `Starting role from ${manifest.name} ${manifest.version}: ${agent.name}. Read .agents/company-pack/briefs/${agent.id}.md in your working folder before your first work. Setup and integrations require the user's review; importing a pack does not grant spending, publishing, sign-in or integration authority.\n\n`;
            writeNotes(
              dataRoot,
              thread(agent.id),
              context + (agent.notes ? staged.files[agent.notes]! : ""),
            );
          });
        }
        for (const document of manifest.documents ?? [])
          yield* seed(`document:${document}`, () => {
            const target = Path.join(workFolder, ".agents", "company-pack", "documents", document);
            privateFolder(Path.dirname(target));
            if (FS.existsSync(target)) {
              if (
                FS.realpathSync(target) !== target ||
                !FS.lstatSync(target).isFile() ||
                FS.readFileSync(target, "utf8") !== staged.files[document]
              )
                throw error("A pack document changed. Restore it before retrying.");
            } else FS.writeFileSync(target, staged.files[document]!, { flag: "wx", mode: 0o600 });
          });
        const snapshot = yield* query.getShellSnapshot();
        const scope = {
          projectId: project(lead.team),
          invokingThreadId: thread(lead.id),
          threads: snapshot.threads,
          setupMember: thread(lead.id),
        };
        if (manifest.company.basics && !receipt.seeded.includes("basics")) {
          yield* board.company(scope, {
            command: "company.write",
            text: staged.files[manifest.company.basics]!,
            announce: false,
          });
          yield* seed("basics", () => {});
        }
        for (const decision of manifest.company.decisions)
          yield* board.execute(scope, {
            command: "decision.record",
            key: `pack-decision:${input.operationId}:${decision.id}`,
            text: `Pack starting decision: ${decision.text}`,
            decidedBy: "self",
            source: `${manifest.name} ${manifest.version}`,
          });
        for (const skill of manifest.skills)
          for (const agentId of skill.agents) {
            const agent = manifest.agents.find((a) => a.id === agentId)!;
            const team = manifest.teams.find((t) => t.id === agent.team)!;
            yield* seed(`skill:${skill.id}:${agent.team}`, () => {
              const destination = Path.join(workFolder, team.folder, ".agents", "skills", skill.id);
              for (const [filename, text] of Object.entries(staged.files))
                if (filename.startsWith(skill.path + "/")) {
                  const target = Path.join(destination, filename.slice(skill.path.length + 1));
                  privateFolder(Path.dirname(target));
                  if (FS.existsSync(target)) {
                    if (
                      !FS.lstatSync(target).isFile() ||
                      FS.realpathSync(target) !== target ||
                      FS.readFileSync(target, "utf8") !== text
                    )
                      throw error(
                        "A skill file was changed. Restore it before retrying installation.",
                      );
                  } else FS.writeFileSync(target, text, { flag: "wx", mode: 0o600 });
                }
            });
          }
        yield* attempt(() => {
          receipt = { ...receipt, complete: true };
          save(file, Receipt, receipt);
        });
        return receipt.result;
      }).pipe(Effect.ensuring(Effect.sync(() => active.delete(dataRoot))));
    }).pipe(
      Effect.catch((cause) =>
        Schema.is(CompanyPackError)(cause)
          ? Effect.fail(cause)
          : Effect.fail(
              error("Installation could not finish. Retry with the same selection to resume it."),
            ),
      ),
    );
  const checklist = (input: CompanyPackChecklistInput) =>
    attempt(() => {
      const file = installationFile(input.operationId);
      let receipt = read(file, Receipt);
      if (!receipt.complete) throw error("Finish installing the company before reviewing setup.");
      if (input.itemId !== undefined) {
        if (
          input.checked === undefined ||
          !receipt.result.checklist.some((item) => item.id === input.itemId)
        )
          throw error("That setup item is unavailable.");
        receipt = {
          ...receipt,
          result: {
            ...receipt.result,
            checklist: receipt.result.checklist.map((item) =>
              item.id === input.itemId ? { ...item, checked: input.checked! } : item,
            ),
          },
        };
        save(file, Receipt, receipt);
      }
      return receipt.result;
    });
  return { preview, install, checklist };
});
