/**
 * The custody receiver's request ceiling: 1 MiB, the same bound as the native ActAs HTTPS
 * transport's responses (ActAsNativeEnrollmentTransport maxResponseBytes). A full policy
 * compare-and-swap with its bindings must fit in one request.
 */
export const custodyBodyLimitBytes = 1024 * 1024;

/** The fixed refusal for an oversized custody request; it never echoes the body. */
export const custodyBodyTooLarge = { error: "ActAs custody request too large.", code: "custody_body_too_large", limitBytes: custodyBodyLimitBytes } as const;

/** Count bytes as they stream and stop before buffering anything past the ceiling. */
export async function readCustodyBody(
  request: AsyncIterable<Buffer | string>,
  limitBytes: number = custodyBodyLimitBytes,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false }> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > limitBytes) return { ok: false };
    chunks.push(buffer);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}
