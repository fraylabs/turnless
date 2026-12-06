// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_CODEX_SUBSCRIPTION_POLICY,
  type ModelSelection,
  ProviderInstanceId,
  type ServerProvider,
  TextGenerationError,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import { TextGenerationAccountRefusal } from "../textGeneration/TextGeneration.ts";
import {
  answerFromPicture,
  type CameraAnswerDeps,
  newestSmallModel,
  pickCameraAnswerSelection,
  prepareForPicture,
} from "./cameraAnswer.ts";

const now = Date.parse("2026-11-28T10:00:00Z");
const policy = DEFAULT_CODEX_SUBSCRIPTION_POLICY;
const low = [{ id: "reasoningEffort", value: "low" }];

const account = (
  id: string,
  models: ReadonlyArray<string>,
  over: Record<string, unknown> = {},
): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(id),
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: { status: "authenticated" },
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    ...over,
  }) as unknown as ServerProvider;

const usage = (usedPercent: number) => ({
  usageLimits: {
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 1_000)),
    windows: [
      {
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent,
        resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
      },
    ],
  },
});

const setting = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6-luna", low);
const pick = (providers: ReadonlyArray<ServerProvider>, fallback: ModelSelection = setting) =>
  pickCameraAnswerSelection({ providers, fallback, policy, now });

it("takes the newest small model an account lists", () => {
  expect(newestSmallModel(["gpt-5.6-luna", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra"])).toBe(
    "gpt-6-luna",
  );
  expect(newestSmallModel(["gpt-6-luna", "gpt-6.2-luna", "gpt-6.1-terra"])).toBe("gpt-6.2-luna");
  expect(newestSmallModel(["gpt-10-luna", "gpt-9.9-luna"])).toBe("gpt-10-luna");
  expect(newestSmallModel(["gpt-6.2-sol", "claude-haiku-4-5", "gpt-6-luna-preview"])).toBe(
    undefined,
  );
});

it("answers on the newest small model of a subscription account with room", () => {
  expect(pick([account("codex", ["gpt-5.6-luna", "gpt-6-luna", "gpt-6.2-sol"])])).toEqual({
    instanceId: "codex",
    model: "gpt-6-luna",
    options: low,
  });
});

it("skips an account that is out of usage, signed out, or bills per call", () => {
  const full = account("codex", ["gpt-6-luna"], usage(100));
  const signedOut = account("codex_2", ["gpt-6-luna"], { auth: { status: "unauthenticated" } });
  const perCall = account("codex_key", ["gpt-6-luna"], {
    auth: { status: "authenticated", type: "apiKey" },
  });
  const other = account("codex_3", ["gpt-5.6-luna"], usage(20));
  expect(pick([full, signedOut, perCall, other])).toEqual({
    instanceId: "codex_3",
    model: "gpt-5.6-luna",
    options: low,
  });
  expect(pick([full, signedOut, perCall])).toBe(undefined);
  expect(pick([account("claude", ["gpt-6-luna"], { driver: "claudeAgent" })])).toBe(undefined);
});

it("puts the text-generation setting's account first, then accounts known to have room", () => {
  const unread = account("codex_a", ["gpt-6-luna"], {
    usageLimits: { unavailable: { reason: "error" } },
  });
  const roomy = account("codex_b", ["gpt-6-luna"], usage(10));
  const named = account("codex", ["gpt-6-luna"], usage(30));
  expect(pick([unread, roomy])?.instanceId).toBe("codex_b");
  expect(pick([unread, roomy, named])?.instanceId).toBe("codex");
  expect(pick([unread])?.instanceId).toBe("codex_a");
});

it("falls back to the text-generation setting when no small model is listed", () => {
  const custom = createModelSelection(ProviderInstanceId.make("codex"), "gpt-6.2-sol", low);
  expect(pick([account("codex", ["gpt-6.2-sol"])], custom)).toEqual(custom);
  expect(pick([account("codex", ["gpt-6.2-astra"])], custom)).toBe(undefined);
});

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const jpegUrl = `data:image/jpeg;base64,${JPEG.toString("base64")}`;

const deps = (
  generate: NonNullable<CameraAnswerDeps["textGeneration"]["generateCameraAnswer"]>,
  providers: ReadonlyArray<ServerProvider> = [account("codex", ["gpt-6-luna"])],
): CameraAnswerDeps => ({
  providers: Effect.succeed(providers),
  settings: Effect.succeed({
    textGenerationModelSelection: setting,
    codexSubscriptionPolicy: policy,
  }),
  textGeneration: { generateCameraAnswer: generate },
});

it.layer(NodeServices.layer)("answerFromPicture", (it) => {
  it.effect("hands the model the picture as a file, returns its answer, and removes the file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let seen: { cwd: string; imagePath: string; model: string } | undefined;
      const result = yield* answerFromPicture(
        { imageDataUrl: jpegUrl },
        deps((input) =>
          Effect.gen(function* () {
            seen = {
              cwd: path.dirname(input.imagePath),
              imagePath: input.imagePath,
              model: input.modelSelection.model,
            };
            const stored = yield* fileSystem.readFile(input.imagePath).pipe(Effect.orDie);
            expect(Buffer.from(stored).equals(JPEG)).toBe(true);
            return { answer: "B. 3 hours 25 minutes" };
          }),
        ),
      );
      expect(result).toEqual({ answer: "B. 3 hours 25 minutes" });
      expect(seen?.model).toBe("gpt-6-luna");
      expect(path.basename(seen!.imagePath)).toBe("picture.jpg");
      expect(yield* fileSystem.exists(seen!.cwd)).toBe(false);
    }),
  );

  it.effect("removes the picture when the model call fails, and says why in plain reasons", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folders: Array<string> = [];
      const failing = (error: TextGenerationError) =>
        answerFromPicture(
          { imageDataUrl: jpegUrl },
          deps((input) => {
            folders.push(path.dirname(input.imagePath));
            return Effect.fail(error);
          }),
        ).pipe(Effect.flip);
      const error = (detail: string, cause?: unknown) =>
        new TextGenerationError({ operation: "generateCameraAnswer", detail, cause });

      expect((yield* failing(error("Codex CLI request timed out."))).reason).toBe("timed-out");
      expect((yield* failing(error("Codex CLI command failed: boom"))).reason).toBe("failed");
      expect(
        (yield* failing(
          error(
            "refused",
            new TextGenerationAccountRefusal({ reason: "usage-limit", status: 429 }),
          ),
        )).reason,
      ).toBe("no-account");
      expect(
        (yield* failing(error("Usage resets later. Generation was not started."))).reason,
      ).toBe("no-account");
      const leaked = yield* failing(error("Codex CLI command failed: scout@example.com token"));
      expect(leaked.detail).not.toContain("scout@example.com");
      expect(folders.length).toBe(5);
      for (const folder of folders) expect(yield* fileSystem.exists(folder)).toBe(false);
    }),
  );

  it.effect("refuses what is not a picture, and an empty answer, without guessing", () =>
    Effect.gen(function* () {
      let calls = 0;
      const never = deps(() => {
        calls += 1;
        return Effect.succeed({ answer: "" });
      });
      const reasonOf = (imageDataUrl: string, with_ = never) =>
        answerFromPicture({ imageDataUrl }, with_).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      expect(yield* reasonOf("data:text/plain;base64,aGVsbG8=")).toBe("bad-picture");
      expect(yield* reasonOf("data:image/heic;base64,AAAA")).toBe("bad-picture");
      expect(yield* reasonOf("not a data url")).toBe("bad-picture");
      expect(yield* reasonOf("data:image/jpeg;base64,")).toBe("bad-picture");
      expect(calls).toBe(0);
      expect(yield* reasonOf(jpegUrl)).toBe("failed");
      expect(calls).toBe(1);
      expect(
        yield* reasonOf(
          jpegUrl,
          deps(() => Effect.succeed({ answer: "x" }), []),
        ),
      ).toBe("no-account");
    }),
  );

  it.effect("gets the Mac ready on the model a picture would use, and never fails", () =>
    Effect.gen(function* () {
      const prepared: Array<string> = [];
      const withPrepare = (
        prepare: NonNullable<CameraAnswerDeps["textGeneration"]["prepareCameraAnswer"]>,
        providers?: ReadonlyArray<ServerProvider>,
      ): CameraAnswerDeps => ({
        ...deps(() => Effect.succeed({ answer: "x" }), providers),
        textGeneration: { prepareCameraAnswer: prepare },
      });
      const ready = withPrepare((input) =>
        Effect.sync(() => {
          prepared.push(input.modelSelection.model);
        }),
      );
      expect(yield* prepareForPicture(ready)).toEqual({ ready: true });
      expect(prepared).toEqual(["gpt-6-luna"]);

      const broken = withPrepare(() =>
        Effect.fail(
          new TextGenerationError({ operation: "generateCameraAnswer", detail: "no session" }),
        ),
      );
      expect(yield* prepareForPicture(broken)).toEqual({ ready: false });
      expect(yield* prepareForPicture(withPrepare(() => Effect.void, []))).toEqual({
        ready: false,
      });
      expect(prepared.length).toBe(1);
    }),
  );
});
