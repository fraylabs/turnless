import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Socket from "effect/unstable/socket/Socket";

import { sealedSocket, type RelayFrameCodec } from "./sealedSocket.ts";

// A stand-in codec: the real envelope is tested where the keys live. This checks the wrapping only.
const codec: RelayFrameCodec = {
  seal: (plain) => `sealed:${plain}`,
  open: (sealed) => {
    if (!sealed.startsWith("sealed:")) throw new Error("not sealed");
    return sealed.slice("sealed:".length);
  },
};

const fakeBase = (inbound: Array<string | Uint8Array>, written: Array<unknown>) =>
  Socket.make({
    runRaw: (handler) =>
      Effect.forEach(inbound, (frame) => {
        const result = handler(frame);
        return Effect.isEffect(result) ? result : Effect.void;
      }).pipe(Effect.asVoid),
    writer: Effect.succeed((chunk) =>
      Effect.sync(() => {
        written.push(chunk);
      }),
    ),
  });

describe("sealedSocket", () => {
  it("seals outgoing text frames", async () => {
    const written: Array<unknown> = [];
    const socket = sealedSocket(fakeBase([], written), codec);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const write = yield* socket.writer;
          yield* write("hello");
        }),
      ),
    );
    expect(written).toEqual(["sealed:hello"]);
  });

  it("opens incoming text frames and hands the plaintext to the handler", async () => {
    const seen: Array<string> = [];
    const socket = sealedSocket(fakeBase(["sealed:ping"], []), codec);
    await Effect.runPromise(socket.runRaw((frame) => {
      seen.push(String(frame));
    }));
    expect(seen).toEqual(["ping"]);
  });

  it("refuses a binary frame in either direction", async () => {
    const written: Array<unknown> = [];
    const socket = sealedSocket(fakeBase([new Uint8Array([1])], written), codec);
    const inbound = await Effect.runPromiseExit(socket.runRaw(() => {}));
    expect(Exit.isFailure(inbound)).toBe(true);
    const outbound = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const write = yield* socket.writer;
          yield* write(new Uint8Array([1]));
        }),
      ),
    );
    expect(Exit.isFailure(outbound)).toBe(true);
    expect(written).toEqual([]);
  });

  it("refuses an inbound text frame that does not open", async () => {
    const socket = sealedSocket(fakeBase(["plain text"], []), codec);
    const exit = await Effect.runPromiseExit(socket.runRaw(() => {}));
    expect(Exit.isFailure(exit)).toBe(true);
  });
});
