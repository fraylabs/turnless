// Minimal Effect-RPC-over-WebSocket client (RpcSerialization JSON), with no
// workspace imports, so the bench runs against a built server from any Node 24.
// Frames are measured, never kept.

export class RpcSocket {
  constructor(url, { label = "socket", pingMs = 5_000, pingTimeoutMs = 15_000 } = {}) {
    this.label = label;
    this.nextId = 1;
    this.handlers = new Map();
    this.events = [];
    this.openedAtMs = undefined;
    this.pongs = [];
    this.missedPongs = 0;
    this.startedAt = performance.now();
    this.ws = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => {
        this.openedAtMs = Math.round(performance.now() - this.startedAt);
        resolve();
      });
      this.ws.addEventListener("error", (event) => {
        this.note("error", { message: String(event?.message ?? event?.error ?? "error") });
        reject(new Error(`${label}: websocket error before open`));
      });
    });
    this.ws.addEventListener("close", (event) => {
      this.note("close", { code: event.code, reason: String(event.reason ?? "").slice(0, 200) });
      for (const handler of this.handlers.values()) handler.onClose?.(event.code);
      this.handlers.clear();
      clearInterval(this.pingTimer);
    });
    this.ws.addEventListener("message", (event) => this.onMessage(event.data));
    this.pendingPing = undefined;
    this.pingTimer = setInterval(() => {
      if (this.ws.readyState !== 1) return;
      if (this.pendingPing !== undefined) {
        const waited = performance.now() - this.pendingPing;
        if (waited >= pingTimeoutMs && !this.pingTimedOut) {
          // The app's RpcClient gives up here and reconnects.
          this.pingTimedOut = true;
          this.note("ping-timeout", { waitedMs: Math.round(waited) });
        }
        return;
      }
      this.pendingPing = performance.now();
      this.send({ _tag: "Ping" });
    }, pingMs);
  }

  note(kind, detail = {}) {
    this.events.push({ kind, atMs: Math.round(performance.now() - this.startedAt), wallMs: Date.now(), ...detail });
  }

  send(message) {
    this.ws.send(JSON.stringify(message));
  }

  onMessage(data) {
    const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    const bytes = Buffer.byteLength(text, "utf8");
    const receivedAt = performance.now();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.note("bad-frame", { bytes });
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) {
      if (message._tag === "Pong") {
        if (this.pendingPing !== undefined) this.pongs.push(Math.round(receivedAt - this.pendingPing));
        this.pendingPing = undefined;
        continue;
      }
      const handler = this.handlers.get(String(message.requestId));
      if (!handler) continue;
      if (message._tag === "Chunk") {
        this.send({ _tag: "Ack", requestId: String(message.requestId) });
        handler.onChunk?.(message.values, { bytes: messages.length === 1 ? bytes : undefined, receivedAt });
      } else if (message._tag === "Exit") {
        this.handlers.delete(String(message.requestId));
        handler.onExit?.(message.exit, { bytes, receivedAt });
      } else if (message._tag === "Defect") {
        this.handlers.delete(String(message.requestId));
        handler.onExit?.({ _tag: "Failure", cause: [{ _tag: "Die", defect: message.defect }] }, { bytes });
      }
    }
  }

  /** Starts a request; returns its id. Handlers: onChunk(values, meta), onExit(exit, meta), onClose(code). */
  request(tag, payload, handlers) {
    const id = String(this.nextId++);
    this.handlers.set(id, handlers);
    this.send({ _tag: "Request", id, tag, payload, headers: [] });
    return id;
  }

  interrupt(id) {
    if (!this.handlers.has(id)) return;
    this.handlers.delete(id);
    if (this.ws.readyState === 1) this.send({ _tag: "Interrupt", requestId: id });
  }

  /** Unary call → { ok, value | error, ms, bytes }. */
  call(tag, payload, timeoutMs = 150_000) {
    const startedAt = performance.now();
    return new Promise((resolve) => {
      let id;
      const timer = setTimeout(() => {
        this.interrupt(id);
        resolve({ ok: false, timedOut: true, ms: Math.round(performance.now() - startedAt) });
      }, timeoutMs);
      id = this.request(tag, payload, {
        onExit: (exit, meta) => {
          clearTimeout(timer);
          const ms = Math.round(performance.now() - startedAt);
          if (exit._tag === "Success") resolve({ ok: true, value: exit.value, ms, bytes: meta.bytes });
          else resolve({ ok: false, error: JSON.stringify(exit.cause).slice(0, 300), ms, bytes: meta.bytes });
        },
        onClose: (code) => {
          clearTimeout(timer);
          resolve({ ok: false, closed: code, ms: Math.round(performance.now() - startedAt) });
        },
      });
    });
  }

  close() {
    clearInterval(this.pingTimer);
    try {
      this.ws.close();
    } catch {}
  }
}
