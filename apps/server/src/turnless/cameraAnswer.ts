// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * Camera answer: one picture from the phone in, the answer in text out.
 *
 * The call is a single model request on an OpenAI account already signed in on
 * this Mac, using the newest small fast model that account lists. Nothing of it is
 * kept: no thread in the app, no history, and the picture is deleted as soon as the
 * call ends.
 */
import {
  CAMERA_ANSWER_IMAGE_MIME_TYPES,
  CameraAnswerError,
  type CameraAnswerInput,
  type CameraAnswerReadyResult,
  type CameraAnswerResult,
  type CodexSubscriptionPolicy,
  type ModelSelection,
  type ServerProvider,
  type ServerSettingsError,
  TextGenerationError,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { parseBase64DataUrl } from "../imageMime.ts";
import { accountQuotaState, isAccountRunnable } from "../provider/accountPool.ts";
import { accountRefusal, type TextGeneration } from "../textGeneration/TextGeneration.ts";

const isTextGenerationError = Schema.is(TextGenerationError);

const SMALL_MODEL = /^gpt-(\d+)(?:\.(\d+))?-luna$/;

/** The newest small fast ("luna") model among model slugs, if any is listed. */
export function newestSmallModel(slugs: ReadonlyArray<string>): string | undefined {
  let best: { readonly slug: string; readonly major: number; readonly minor: number } | undefined;
  for (const slug of slugs) {
    const match = SMALL_MODEL.exec(slug);
    if (!match) continue;
    const major = Number(match[1]);
    const minor = Number(match[2] ?? 0);
    if (!best || major > best.major || (major === best.major && minor > best.minor)) {
      best = { slug, major, minor };
    }
  }
  return best?.slug;
}

/** The options every camera answer call runs with: speed over depth. */
const CAMERA_ANSWER_OPTIONS = [{ id: "reasoningEffort", value: "low" }] as const;

/**
 * Which account and model answer. Only subscription OpenAI accounts that are signed
 * in and have room: never an account that bills per call. The account the app's
 * text-generation setting names goes first; an account whose usage is known to have
 * room goes before one whose usage has not been read. With no small model listed
 * anywhere, the text-generation setting itself is used when its account is usable.
 */
export function pickCameraAnswerSelection(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly fallback: ModelSelection;
  readonly policy: CodexSubscriptionPolicy;
  readonly now: number;
}): ModelSelection | undefined {
  const ranked = input.providers
    .filter((p) => p.driver === "codex" && p.auth.type !== "apiKey" && isAccountRunnable(p))
    .map((provider) => ({
      provider,
      state: accountQuotaState(provider, input.policy, input.now).state,
    }))
    .filter(({ state }) => state === "ready" || state === "unknown")
    .map(({ provider, state }, index) => ({
      provider,
      rank:
        (provider.instanceId === input.fallback.instanceId ? 0 : 2) + (state === "ready" ? 0 : 1),
      index,
    }))
    .toSorted((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ provider }) => provider);

  for (const provider of ranked) {
    const model = newestSmallModel(provider.models.map((m) => m.slug));
    if (model) return createModelSelection(provider.instanceId, model, CAMERA_ANSWER_OPTIONS);
  }
  const own = ranked.find(
    (p) =>
      p.instanceId === input.fallback.instanceId &&
      p.models.some((m) => m.slug === input.fallback.model),
  );
  return own ? input.fallback : undefined;
}

const EXTENSION_BY_MIME_TYPE: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
} satisfies Record<(typeof CAMERA_ANSWER_IMAGE_MIME_TYPES)[number], string>;

export interface CameraAnswerDeps {
  readonly providers: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly settings: Effect.Effect<
    {
      readonly textGenerationModelSelection: ModelSelection;
      readonly codexSubscriptionPolicy: CodexSubscriptionPolicy;
    },
    ServerSettingsError
  >;
  readonly textGeneration: Pick<
    TextGeneration["Service"],
    "generateCameraAnswer" | "prepareCameraAnswer"
  >;
}

/** The account and model a picture would be answered with right now, if any. */
const currentSelection = (deps: CameraAnswerDeps) =>
  Effect.gen(function* () {
    const settings = yield* deps.settings;
    return pickCameraAnswerSelection({
      providers: yield* deps.providers,
      fallback: settings.textGenerationModelSelection,
      policy: settings.codexSubscriptionPolicy,
      now: yield* Clock.currentTimeMillis,
    });
  });

/**
 * Gets the Mac ready before the first picture. Never fails: a Mac that cannot get
 * ready says so, and the picture that follows gives the reason.
 */
export const prepareForPicture = Effect.fn("cameraAnswer.prepareForPicture")(function* (
  deps: CameraAnswerDeps,
): Effect.fn.Return<CameraAnswerReadyResult> {
  const prepare = deps.textGeneration.prepareCameraAnswer;
  return yield* currentSelection(deps).pipe(
    Effect.flatMap((modelSelection) =>
      modelSelection && prepare
        ? prepare({ modelSelection }).pipe(Effect.as({ ready: true }))
        : Effect.succeed({ ready: modelSelection !== undefined }),
    ),
    Effect.catch((error) =>
      Effect.logWarning("camera answer: could not get ready", {
        detail: isTextGenerationError(error) ? error.detail : "settings unreadable",
      }).pipe(Effect.as({ ready: false })),
    ),
  );
});

const failed = (reason: CameraAnswerError["reason"], detail: string) =>
  new CameraAnswerError({ reason, detail });

/** The phone's picture written to a folder of its own, answered, and removed. */
export const answerFromPicture = Effect.fn("cameraAnswer.answerFromPicture")(function* (
  input: CameraAnswerInput,
  deps: CameraAnswerDeps,
): Effect.fn.Return<CameraAnswerResult, CameraAnswerError, FileSystem.FileSystem | Path.Path> {
  const parsed = parseBase64DataUrl(input.imageDataUrl);
  const extension =
    parsed && Object.hasOwn(EXTENSION_BY_MIME_TYPE, parsed.mimeType)
      ? EXTENSION_BY_MIME_TYPE[parsed.mimeType]
      : undefined;
  if (!parsed || !extension) {
    return yield* failed("bad-picture", "The picture is not a JPEG, PNG or WebP.");
  }
  const bytes = Buffer.from(parsed.base64, "base64");
  if (bytes.byteLength === 0) return yield* failed("bad-picture", "The picture is empty.");

  const generate = deps.textGeneration.generateCameraAnswer;
  const modelSelection = yield* currentSelection(deps).pipe(
    Effect.mapError(() => failed("failed", "The Mac's settings could not be read.")),
  );
  if (!generate || !modelSelection) {
    return yield* failed(
      "no-account",
      "No signed-in OpenAI account on this Mac has room to answer right now.",
    );
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.gen(function* () {
    const folder = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "turnless-camera-answer-" })
      .pipe(Effect.mapError(() => failed("failed", "The Mac could not store the picture.")));
    const imagePath = path.join(folder, `picture.${extension}`);
    yield* fileSystem
      .writeFile(imagePath, bytes)
      .pipe(Effect.mapError(() => failed("failed", "The Mac could not store the picture.")));
    const { answer } = yield* generate({ imagePath, modelSelection }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("camera answer: model call failed", {
          model: modelSelection.model,
          detail: error.detail,
        }),
      ),
      Effect.mapError((error) =>
        accountRefusal(error) || error.detail.includes("Generation was not started")
          ? failed("no-account", "The OpenAI account on this Mac is out of usage or signed out.")
          : error.detail.includes("timed out")
            ? failed("timed-out", "The model took too long to answer.")
            : failed("failed", "The model call failed on the Mac."),
      ),
    );
    if (answer.length === 0) return yield* failed("failed", "The model sent back no answer.");
    return { answer };
  }).pipe(Effect.scoped);
});
