// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";

import { base64UrlEncode } from "./phoneKeys.ts";
import { openRelayBytes, sealRelay, sealRelayBytes } from "./relayCodec.ts";

const KEY = new Uint8Array(32).fill(7);

describe("sealRelay", () => {
  // The phone's engine (Hermes) has no global `crypto`: the nonce must come from the source the
  // caller passes and from nowhere else.
  it("takes its nonce from the given random source", () => {
    const asked: number[] = [];
    const source = (length: number) => {
      asked.push(length);
      return new Uint8Array(length).fill(9);
    };
    const sealed = sealRelay(KEY, new TextEncoder().encode("hello"), source);
    expect(asked).toEqual([12]);
    expect(sealed.iv).toBe(base64UrlEncode(new Uint8Array(12).fill(9)));
  });

  it("opens what it sealed", () => {
    const sealed = sealRelayBytes(KEY, new TextEncoder().encode("hello"), (length) =>
      new Uint8Array(length).fill(4),
    );
    expect(new TextDecoder().decode(openRelayBytes(KEY, sealed))).toBe("hello");
  });
});
