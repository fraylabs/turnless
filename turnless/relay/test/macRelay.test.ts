// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { MacRelay } from "../src/macRelay.ts";

/** A socket the fake Durable Object state can tag; records what it is sent and told. */
class FakeSocket {
  readonly sent: unknown[] = [];
  closedWith: number | null = null;
  send(data: unknown) {
    this.sent.push(data);
  }
  close(code?: number) {
    this.closedWith = code ?? 1000;
  }
}

/** Listing follows `sockets`; tags stay readable after a socket is unlisted, as in Workers. */
function fakeState(sockets: Array<{ ws: FakeSocket; tags: string[] }>) {
  const tags = new Map(sockets.map((s) => [s.ws, s.tags]));
  return {
    acceptWebSocket(ws: FakeSocket, socketTags: string[] = []) {
      sockets.push({ ws, tags: socketTags });
      tags.set(ws, socketTags);
    },
    getWebSockets(tag?: string) {
      return sockets.filter((s) => tag === undefined || s.tags.includes(tag)).map((s) => s.ws);
    },
    getTags(ws: FakeSocket) {
      return tags.get(ws) ?? [];
    },
    setWebSocketAutoResponse() {},
  };
}

beforeAll(() => {
  (globalThis as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair =
    function WebSocketRequestResponsePair() {};
});

describe("MacRelay Mac socket generations", () => {
  const setup = () => {
    const oldMac = new FakeSocket();
    const newMac = new FakeSocket();
    const phone = new FakeSocket();
    const sockets = [
      { ws: oldMac, tags: ["mac", "macgen:000000000000001-a"] },
      { ws: newMac, tags: ["mac", "macgen:000000000000002-b"] },
      { ws: phone, tags: ["phone", "phone:s1"] },
    ];
    const relay = new MacRelay(fakeState(sockets) as never);
    return { relay, oldMac, newMac, phone, sockets };
  };

  it("ignores frames from a replaced Mac socket", () => {
    const { relay, oldMac, newMac, phone } = setup();
    relay.webSocketMessage(oldMac, JSON.stringify({ type: "ws-data", id: "s1", text: "stale" }));
    expect(phone.sent).toEqual([]);
    relay.webSocketMessage(newMac, JSON.stringify({ type: "ws-data", id: "s1", text: "fresh" }));
    expect(phone.sent).toEqual(["fresh"]);
  });

  it("keeps phones up when a replaced socket closes, and drops them when the Mac does", () => {
    const { relay, oldMac, newMac, phone, sockets } = setup();
    relay.webSocketClose(oldMac, 1012, "Replaced");
    expect(phone.closedWith).toBeNull();
    // The runtime may already have unlisted the closing socket.
    sockets.splice(
      sockets.findIndex((s) => s.ws === newMac),
      1,
    );
    relay.webSocketClose(newMac, 1006, "gone");
    expect(phone.closedWith).toBe(1012);
  });
});
