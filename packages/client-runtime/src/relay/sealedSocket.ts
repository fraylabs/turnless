import * as Effect from "effect/Effect";
import * as Socket from "effect/unstable/socket/Socket";

/**
 * Seals the text frames of a relay WebSocket end to end. The codec is injected, so this module
 * holds no key material: the app supplies the codec built from the pairing key. Text frames are
 * sealed on send and opened on receive; binary frames are refused, as the Mac refuses them.
 */
export interface RelayFrameCodec {
  readonly seal: (plaintext: string) => string;
  readonly open: (sealed: string) => string;
  /**
   * Opens this socket, when the codec's key belongs with headers the socket must carry (a phone's
   * relay session). Bound to this codec, so a socket never carries one session's name while sealing
   * with another's key. Unset: the usual WebSocket constructor.
   */
  readonly webSocketConstructor?: (
    url: string,
    protocols?: string | Array<string> | undefined,
  ) => globalThis.WebSocket;
}

const refused = (reason: string) =>
  new Socket.SocketError({
    reason: new Socket.SocketReadError({ cause: new Error(reason) }),
  });

export const sealedSocket = (base: Socket.Socket, codec: RelayFrameCodec): Socket.Socket =>
  Socket.make({
    runRaw: <_, E = never, R = never>(
      handler: (frame: string | Uint8Array) => Effect.Effect<_, E, R> | void,
      options?: { readonly onOpen?: Effect.Effect<void> | undefined },
    ) =>
      base.runRaw<_, Socket.SocketError | E, R>(
        (frame): Effect.Effect<_, Socket.SocketError | E, R> | void => {
          if (typeof frame !== "string") return Effect.fail(refused("Binary frame not sealed."));
          let plain: string;
          try {
            plain = codec.open(frame);
          } catch {
            return Effect.fail(refused("Frame did not open under the pairing key."));
          }
          return handler(plain);
        },
        options,
      ),
    writer: Effect.map(base.writer, (write) => (chunk) => {
      if (typeof chunk === "string") return write(codec.seal(chunk));
      if (chunk instanceof Uint8Array) {
        return Effect.fail(
          new Socket.SocketError({
            reason: new Socket.SocketWriteError({ cause: new Error("Binary frame not sealed.") }),
          }),
        );
      }
      return write(chunk);
    }),
  });
