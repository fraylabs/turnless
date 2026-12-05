// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
export interface ValidatedPack {
  manifest: unknown;
  files: Record<string, string>;
  digest: string;
}
/** Read and validate a local pack folder or ZIP. Validation errors use setup terminology. */
export function readPack(source: string): ValidatedPack;
export function readBundledStarter(): ValidatedPack;
/** Validate the pack contents and report invalid fields in setup terminology. */
export function validatePack(files: Map<string, string>): ValidatedPack;
