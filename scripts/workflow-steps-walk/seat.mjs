// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// One seat's turnless tool over HTTP, as its provider session calls it.
export class Seat {
  #next = 1;
  constructor(url, token) {
    this.url = url;
    this.token = token;
    this.session = null;
  }

  async #post(body) {
    const reply = await fetch(this.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(this.session
          ? { "mcp-session-id": this.session, "mcp-protocol-version": "2025-06-18" }
          : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
      signal: AbortSignal.timeout(120_000),
    });
    const session = reply.headers.get("mcp-session-id");
    if (session) this.session = session;
    const text = await reply.text();
    if (!reply.ok) throw Error(`MCP ${body.method}: HTTP ${reply.status} ${text.slice(0, 300)}`);
    if (!text) return undefined;
    const json =
      text.startsWith("{") || text.startsWith("[")
        ? text
        : text
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5))
            .join("");
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed[0] : parsed;
  }

  async open() {
    if (this.session) return;
    await this.#post({
      id: this.#next++,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "workflow-walk", version: "1" },
      },
    });
    await this.#post({ method: "notifications/initialized" });
  }

  async tools() {
    await this.open();
    return (await this.#post({ id: this.#next++, method: "tools/list", params: {} })).result.tools;
  }

  /** {ok: true, result} or {ok: false, text}: the text is what the agent reads. */
  async call(request) {
    await this.open();
    const reply = await this.#post({
      id: this.#next++,
      method: "tools/call",
      params: { name: "turnless", arguments: { request } },
    });
    if (reply.error) return { ok: false, text: reply.error.message };
    const text = (reply.result.content ?? []).map((part) => part.text ?? "").join("\n");
    if (reply.result.isError) return { ok: false, text };
    const value = reply.result.structuredContent ?? safeJson(text);
    return { ok: true, result: value?.result ?? value, text };
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
