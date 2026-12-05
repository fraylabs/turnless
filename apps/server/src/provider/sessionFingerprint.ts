// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - one hash per session start.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";

/**
 * What a provider session started with. A prompt-cache miss with no idle gap or
 * account switch means an input in front of the conversation changed; comparing a
 * thread's fingerprints shows which one. Long inputs are recorded only as hashes,
 * never as text.
 */
export interface SessionFingerprint {
  readonly provider: string;
  readonly threadId: string;
  /** The provider instance (account) the session runs on. */
  readonly account: string;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly cliVersion: string | undefined;
  /** The skills the CLI loads, or is told to disable. */
  readonly skills: unknown;
  /** The instructions Turnless adds to the system or developer prompt. */
  readonly instructions: unknown;
  /** The tool list the CLI offers the model. */
  readonly tools: unknown;
}

/** 64 bits: enough to tell inputs apart, short enough to compare by eye. */
const HASH_HEX_CHARS = 16;

export const fingerprintHash = (value: unknown): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex")
    .slice(0, HASH_HEX_CHARS);

/** One `provider.session.fingerprint` span in the server trace for each session start. */
export const recordSessionFingerprint = (fingerprint: SessionFingerprint) => {
  const parts = {
    account: fingerprint.account,
    model: fingerprint.model ?? "",
    effort: fingerprint.effort ?? "",
    cliVersion: fingerprint.cliVersion ?? "",
    skills: fingerprintHash(fingerprint.skills),
    instructions: fingerprintHash(fingerprint.instructions),
    tools: fingerprintHash(fingerprint.tools),
  };
  return Effect.withSpan(Effect.void, "provider.session.fingerprint", {
    attributes: {
      "provider.kind": fingerprint.provider,
      "provider.thread_id": fingerprint.threadId,
      "provider.instance_id": parts.account,
      "session.model": parts.model,
      "session.effort": parts.effort,
      "session.cli_version": parts.cliVersion,
      "session.skills_hash": parts.skills,
      "session.instructions_hash": parts.instructions,
      "session.tools_hash": parts.tools,
      // Equal for two starts exactly when every part above is.
      "session.fingerprint": fingerprintHash(parts),
    },
  });
};
