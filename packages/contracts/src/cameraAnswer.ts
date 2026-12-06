// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Schema from "effect/Schema";

/**
 * Camera answer: the phone sends one picture, the Mac sends back the answer in text.
 *
 * The phone builds from its own line of this package, so this file is the same on
 * both lines: a change here is made on both or the request stops decoding.
 */

/** The request name on the wire. */
export const CAMERA_ANSWER_METHOD = "turnless.cameraAnswer";

/**
 * Sent when the camera answer screen opens, before any picture: the Mac gets ready so
 * the first picture is answered as fast as the rest. Nothing is taken or sent with it.
 */
export const CAMERA_ANSWER_READY_METHOD = "turnless.cameraAnswerReady";

/** Room for a picture of about 3 MB once it is written as base64 text. */
const CAMERA_ANSWER_MAX_IMAGE_DATA_URL_CHARS = 4_200_000;

/** The picture kinds the Mac accepts. */
export const CAMERA_ANSWER_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

export const CameraAnswerInput = Schema.Struct({
  /** `data:image/jpeg;base64,...` */
  imageDataUrl: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CAMERA_ANSWER_MAX_IMAGE_DATA_URL_CHARS),
  ),
});
export type CameraAnswerInput = typeof CameraAnswerInput.Type;

export const CameraAnswerResult = Schema.Struct({
  answer: Schema.String,
});
export type CameraAnswerResult = typeof CameraAnswerResult.Type;

export const CameraAnswerReadyInput = Schema.Struct({});
export type CameraAnswerReadyInput = typeof CameraAnswerReadyInput.Type;

export const CameraAnswerReadyResult = Schema.Struct({
  /** False when the Mac has no account to answer with, or could not get ready. */
  ready: Schema.Boolean,
});
export type CameraAnswerReadyResult = typeof CameraAnswerReadyResult.Type;

/**
 * Why no answer came back:
 * - `bad-picture`: what arrived is not a picture the Mac accepts.
 * - `no-account`: no signed-in OpenAI account on the Mac has room for the call.
 * - `timed-out`: the model did not answer in time.
 * - `failed`: the call ran and failed.
 */
export const CameraAnswerFailure = Schema.Literals([
  "bad-picture",
  "no-account",
  "timed-out",
  "failed",
]);
export type CameraAnswerFailure = typeof CameraAnswerFailure.Type;

export class CameraAnswerError extends Schema.TaggedErrorClass<CameraAnswerError>()(
  "CameraAnswerError",
  {
    reason: CameraAnswerFailure,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Camera answer failed (${this.reason}): ${this.detail}`;
  }
}
