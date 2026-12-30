#!/usr/bin/env node
// CircuitRecall MCP stdio bridge with local WebAssembly autorouting. MIT License (bridge); see LICENSE.
// Relays JSON-RPC between a local MCP client (stdio) and the CircuitRecall server over HTTP,
// while running autorouting (route_board / autoroute) locally in Node via bundled router-core.wasm
// by default (no server time limits, no AWS cost) with automatic fallback to the hosted server.
// Server-sent events (progress notifications and job resource updates) are forwarded to the client as they arrive.
// Newline-delimited JSON is the MCP stdio transport. Content-Length framing is also understood.
import { stdin, stdout, stderr, exit } from "node:process";
import {
  USAGE_TEXT,
  parseRouterConfig,
  isRoutingToolCall,
  handleLocalRouteCall,
} from "./local-router.js";

const VERSION = "0.5.0";

let config;
try {
  config = parseRouterConfig(process.argv.slice(2), process.env);
} catch (e) {
  stderr.write(`circuitrecall-mcp: ${e instanceof Error ? e.message : String(e)}\n\n${USAGE_TEXT}`);
  exit(2);
}

if (config.help) {
  stderr.write(USAGE_TEXT);
  exit(0);
}

const { url, mode, wasmPath } = config;
let sessionId = null;
let framing = "line";
let inFlight = 0;
let stdinEnded = false;

function maybeExit() {
  if (stdinEnded && inFlight === 0) exit(0);
}

function send(message) {
  const json = JSON.stringify(message);
  if (framing === "line") {
    stdout.write(json + "\n");
    return;
  }
  const body = Buffer.from(json, "utf8");
  stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  stdout.write(body);
}

function fromReply(text, contentType) {
  if (contentType.includes("text/event-stream")) {
    const out = [];
    for (const block of text.split(/\n\n/)) {
      const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (!data) continue;
      try { out.push(JSON.parse(data)); } catch { /* keepalive */ }
    }
    return out;
  }
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function isNotification(msg) {
  return Boolean(msg && typeof msg === "object" && typeof msg.method === "string" && msg.id === undefined);
}

let eventStreamActive = false;

async function streamSseBody(body, onMessage) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    for (;;) {
      const split = pending.indexOf("\n\n");
      if (split < 0) break;
      const block = pending.slice(0, split);
      pending = pending.slice(split + 2);
      const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (!data) continue;
      try { onMessage(JSON.parse(data)); } catch { /* keepalive */ }
    }
  }
}

function ensureEventStream() {
  if (eventStreamActive || !sessionId) return;
  eventStreamActive = true;
  (async () => {
    while (sessionId) {
      try {
        const res = await fetch(url, {
          method: "GET",
          headers: {
            accept: "text/event-stream",
            "mcp-session-id": sessionId,
            "user-agent": `circuitrecall-mcp-bridge/${VERSION}`,
          },
        });
        if (!res.ok || !res.body) break;
        await streamSseBody(res.body, (msg) => send(msg));
      } catch {
        break;
      }
    }
    eventStreamActive = false;
  })();
}

/**
 * Relay one JSON-RPC message to the server.
 * Notifications from an SSE reply are passed to emit as soon as they arrive.
 * JSON-RPC responses are returned so the caller can send them (or, for the
 * bridge's own prepare_local_route / submit_local_route calls, read them).
 */
async function forward(message, emit = send) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "user-agent": `circuitrecall-mcp-bridge/${VERSION}`,
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(message) });
  const sid = res.headers.get("mcp-session-id");
  if (sid) sessionId = sid;
  if (message && message.method === "resources/subscribe") ensureEventStream();
  const isRequest = message && message.id !== undefined;
  const ct = res.headers.get("content-type") || "";
  const replies = [];
  const take = (msg) => {
    if (isNotification(msg)) emit(msg);
    else replies.push(msg);
  };
  if (ct.includes("text/event-stream") && res.body) {
    let sawAny = false;
    await streamSseBody(res.body, (msg) => {
      sawAny = true;
      take(msg);
    });
    if (!sawAny && isRequest) {
      replies.push({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: `empty SSE stream from ${url} (HTTP ${res.status})` } });
    }
    return replies;
  }
  const text = await res.text();
  if (!isRequest) return [];
  if (!text.trim()) {
    return [{ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: `empty reply from ${url} (HTTP ${res.status})` } }];
  }
  try {
    for (const reply of fromReply(text, ct)) take(reply);
  } catch {
    replies.push({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: `bad reply from ${url} (HTTP ${res.status})` } });
  }
  return replies;
}

async function handle(message) {
  inFlight++;
  try {
    const replies = mode !== "remote" && isRoutingToolCall(message)
      ? await handleLocalRouteCall(message, {
          forward: (req) => forward(req, send),
          send,
          mode,
          wasmPath,
          log: (s) => stderr.write(s),
        })
      : await forward(message, send);
    for (const reply of replies) send(reply);
  } catch (e) {
    if (message && message.id !== undefined) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: String((e && e.message) || e).slice(0, 300) } });
    } else {
      stderr.write(`circuitrecall-mcp: ${String((e && e.message) || e)}\n`);
    }
  } finally {
    inFlight--;
    maybeExit();
  }
}

function parseLine(text) {
  let message;
  try { message = JSON.parse(text); } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  handle(message);
}

let buf = Buffer.alloc(0);
stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const head = buf.subarray(0, 32).toString("utf8").replace(/^\s+/, "");
    if (/^content-length\s*:/i.test(head)) {
      framing = "header";
      const crlf = buf.indexOf("\r\n\r\n");
      const lf = buf.indexOf("\n\n");
      const end = crlf >= 0 ? crlf : lf;
      const sep = crlf >= 0 ? 4 : 2;
      if (end < 0) break;
      const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, end).toString("utf8"));
      const start = end + sep;
      if (!m) { buf = buf.subarray(start); continue; }
      const len = Number(m[1]);
      if (buf.length < start + len) break;
      const json = buf.subarray(start, start + len).toString("utf8");
      buf = buf.subarray(start + len);
      parseLine(json);
      continue;
    }
    const nl = buf.indexOf("\n");
    if (nl < 0) break;
    const line = buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
    buf = buf.subarray(nl + 1);
    if (line.trim()) { framing = "line"; parseLine(line); }
  }
});
stdin.on("end", () => {
  stdinEnded = true;
  maybeExit();
});
stdin.resume();
