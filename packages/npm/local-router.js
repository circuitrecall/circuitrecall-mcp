// Local WASM autorouting controller for the circuitrecall-mcp stdio bridge.
// MIT License (bridge logic). The bundled router-core.wasm is proprietary CircuitRecall software; see LICENSE.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_URL = "https://mcp.circuitrecall.com/mcp";
export const DEFAULT_WASM_PATH = join(here, "router-core.wasm");
const WORKER_PATH = join(here, "local-router-worker.js");
const CORE_JS_PATH = join(here, "local-router-core.mjs");

export const USAGE_TEXT = `circuitrecall-mcp — CircuitRecall MCP stdio bridge with local WebAssembly autorouting

Usage:
  circuitrecall-mcp [options]

Options:
  --url <url>                   Target CircuitRecall MCP server URL.
                                Default: CIRCUITRECALL_MCP_URL, else SOLDERWRIGHT_MCP_URL,
                                else https://mcp.circuitrecall.com/mcp.
  --router <auto|local|remote>  Where autorouting runs (default: auto).
                                  auto   — Run router-core.wasm locally in Node when available;
                                           automatically fall back to the hosted server if local
                                           WASM cannot load, fails, or the server lacks local-route
                                           endpoints.
                                  local  — Force local WASM routing; return an error instead of
                                           falling back to the hosted server if local routing fails.
                                  remote — Always relay routing calls to the hosted server.
  --local                       Shorthand for --router local.
  --remote                      Shorthand for --router remote.
  --wasm <path>                 Path to a router-core.wasm file.
                                Default: CIRCUITRECALL_ROUTER_WASM, else the bundled router-core.wasm.
  -h, --help                    Show this help message and exit.

Environment variables (CLI flags take precedence):
  CIRCUITRECALL_MCP_URL         MCP server URL (fallback: SOLDERWRIGHT_MCP_URL).
  CIRCUITRECALL_ROUTER_MODE     Routing mode: auto (default), local, or remote.
  CIRCUITRECALL_LOCAL_ROUTER    Legacy/boolean toggle when CIRCUITRECALL_ROUTER_MODE is unset:
                                  "force" -> local, "1"/"true" -> auto, "0"/"false" -> remote.
  CIRCUITRECALL_ROUTER_WASM     Override path to router-core.wasm.

Workflow:
  Non-routing tools (catalog search, project editing, FMEA, SPICE, KiCad DRC/exports, 3D views)
  always relay to the hosted MCP server. For route_board (action "route" or omitted) and autoroute
  in auto/local mode, the bridge asks the server for the compiled board input (prepare_local_route),
  routes it locally in Node with no server time limit while streaming MCP notifications/progress,
  and uploads the finished copper back to the server (submit_local_route) so checks, views, and
  exports see the routed board.
  route_board with action "inspect" or action "reroute" is sent to the hosted server even in local
  mode, so inspection and rerouting around locked copper keep the server's revision history.
  Progress notifications and job subscriptions use the same event stream as remote calls.
`;

function normalizeMode(raw, source) {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "auto" || val === "local" || val === "remote") return val;
  throw new Error(`Invalid routing mode "${raw}" from ${source}. Expected one of: auto, local, remote.`);
}

export function parseRouterConfig(argv = process.argv.slice(2), env = process.env) {
  let url = env.CIRCUITRECALL_MCP_URL || env.SOLDERWRIGHT_MCP_URL || DEFAULT_URL;
  let mode = "auto";
  if (env.CIRCUITRECALL_ROUTER_MODE != null && String(env.CIRCUITRECALL_ROUTER_MODE).trim() !== "") {
    mode = normalizeMode(env.CIRCUITRECALL_ROUTER_MODE, "CIRCUITRECALL_ROUTER_MODE");
  } else if (env.CIRCUITRECALL_LOCAL_ROUTER != null && String(env.CIRCUITRECALL_LOCAL_ROUTER).trim() !== "") {
    const v = String(env.CIRCUITRECALL_LOCAL_ROUTER).trim().toLowerCase();
    if (v === "0" || v === "false" || v === "off" || v === "remote") mode = "remote";
    else if (v === "force" || v === "local") mode = "local";
    else if (v === "1" || v === "true" || v === "on" || v === "auto") mode = "auto";
    else throw new Error(`Invalid CIRCUITRECALL_LOCAL_ROUTER="${env.CIRCUITRECALL_LOCAL_ROUTER}". Expected 1/true/auto, 0/false/remote, or force/local.`);
  }
  let wasmPath = env.CIRCUITRECALL_ROUTER_WASM || DEFAULT_WASM_PATH;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--url") {
      if (!argv[i + 1]) throw new Error("--url requires a URL argument.");
      url = argv[++i];
    } else if (arg.startsWith("--url=")) {
      url = arg.slice(6);
    } else if (arg === "--router") {
      if (!argv[i + 1]) throw new Error("--router requires one of: auto, local, remote.");
      mode = normalizeMode(argv[++i], "--router");
    } else if (arg.startsWith("--router=")) {
      mode = normalizeMode(arg.slice(9), "--router");
    } else if (arg === "--local") {
      mode = "local";
    } else if (arg === "--remote") {
      mode = "remote";
    } else if (arg === "--wasm") {
      if (!argv[i + 1]) throw new Error("--wasm requires a file path.");
      wasmPath = argv[++i];
    } else if (arg.startsWith("--wasm=")) {
      wasmPath = arg.slice(7);
    }
  }

  return { url, mode, wasmPath, help };
}

export function isRoutingToolCall(message) {
  if (!message || message.method !== "tools/call") return false;
  const params = message.params;
  if (!params || typeof params !== "object") return false;
  const name = params.name;
  const args = (params.arguments && typeof params.arguments === "object") ? params.arguments : {};
  if (args.engine === "freerouting") return false;
  if (name === "autoroute") return true;
  if (name === "route_board") {
    const action = args.action;
    return action === undefined || action === null || action === "" || action === "route";
  }
  return false;
}

export function checkLocalWasm(wasmPath = DEFAULT_WASM_PATH) {
  if (!existsSync(CORE_JS_PATH)) {
    return { ok: false, reason: `local router bundle missing at ${CORE_JS_PATH}` };
  }
  if (!existsSync(WORKER_PATH)) {
    return { ok: false, reason: `local router worker missing at ${WORKER_PATH}` };
  }
  if (!existsSync(wasmPath)) {
    return { ok: false, reason: `router-core.wasm not found at ${wasmPath}` };
  }
  try {
    const bytes = readFileSync(wasmPath);
    if (!WebAssembly.validate(bytes)) {
      return { ok: false, reason: `${wasmPath} is not a valid WebAssembly module` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function runLocalWasmRoute(input, options = {}, { wasmPath = DEFAULT_WASM_PATH, onProgress, deadlineMs } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, {
      workerData: { wasmPath, input, options, deadlineMs },
    });
    let settled = false;
    worker.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "progress") {
        onProgress?.(msg.progress, msg.message);
      } else if (msg.type === "done") {
        settled = true;
        resolve({ result: msg.result, ms: msg.ms });
      } else if (msg.type === "error") {
        settled = true;
        reject(new Error(msg.message || "local WASM router error"));
      }
    });
    worker.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    worker.on("exit", (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`local WASM router worker exited with code ${code}`));
      }
    });
  });
}

function toolErrorReply(id, text) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text }],
      structuredContent: { summary: text },
      isError: true,
    },
  };
}

function extractToolResponse(replies) {
  const reply = Array.isArray(replies) ? replies.find((r) => r && (r.result !== undefined || r.error !== undefined)) : null;
  if (!reply) return { ok: false, error: "empty reply from server", unknownTool: false };
  if (reply.error) {
    const msg = String(reply.error.message || "server RPC error");
    return { ok: false, error: msg, unknownTool: /unknown tool/i.test(msg), raw: reply };
  }
  const res = reply.result || {};
  const data = res.structuredContent && typeof res.structuredContent === "object" ? res.structuredContent : null;
  const text = Array.isArray(res.content) ? res.content.map((c) => c?.text || "").join("\n") : "";
  if (res.isError) {
    const msg = String(data?.summary || text || "server tool error");
    return { ok: false, error: msg, unknownTool: /unknown tool/i.test(msg), raw: reply };
  }
  return { ok: true, data, raw: reply };
}

let internalSeq = 1;

export async function handleLocalRouteCall(message, { forward, send, mode = "auto", wasmPath = DEFAULT_WASM_PATH, log = () => {}, deadlineMs } = {}) {
  const id = message.id;
  const origArgs = (message.params?.arguments && typeof message.params.arguments === "object")
    ? { ...message.params.arguments }
    : {};
  delete origArgs.action; // route_board action: "route" is implicit for prepare/submit

  const progressToken = message.params?._meta?.progressToken;
  const emitProgress = (progress, msg) => {
    if (progressToken === undefined || progressToken === null) return;
    send({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken,
        progress: Math.max(0, Math.min(100, Math.round(progress))),
        total: 100,
        message: msg,
      },
    });
  };

  const fallbackOrError = async (reason) => {
    if (mode === "local") {
      return [toolErrorReply(id, `Local routing failed (${reason}). Pass --router auto or --router remote (or set CIRCUITRECALL_ROUTER_MODE=remote) to route on the hosted server.`)];
    }
    log(`circuitrecall-mcp: local router unavailable (${reason}); falling back to hosted server.\n`);
    return await forward(message);
  };

  const wasmCheck = checkLocalWasm(wasmPath);
  if (!wasmCheck.ok) {
    return await fallbackOrError(wasmCheck.reason);
  }

  const callServerTool = async (name, toolArgs) => {
    const req = {
      jsonrpc: "2.0",
      id: `__local_route_${internalSeq++}`,
      method: "tools/call",
      params: {
        name,
        arguments: toolArgs,
        ...(message.params?._meta ? { _meta: message.params._meta } : {}),
      },
    };
    const replies = await forward(req);
    return extractToolResponse(replies);
  };

  emitProgress(2, "Preparing board for local WebAssembly autorouting...");
  const prep = await callServerTool("prepare_local_route", origArgs);
  if (!prep.ok) {
    if (prep.unknownTool) return await fallbackOrError("server does not support prepare_local_route yet");
    // Domain error (missing project_id, invalid layers, already routed, etc.) -> return directly.
    return [prep.raw ? { ...prep.raw, id } : toolErrorReply(id, prep.error)];
  }

  const prepared = prep.data;
  if (!prepared || !prepared.input) {
    return await fallbackOrError("prepare_local_route returned no router input");
  }

  const candidates = Array.isArray(prepared.layer_policy?.candidates) && prepared.layer_policy.candidates.length
    ? prepared.layer_policy.candidates
    : [prepared.layers];
  const isAutoLayers = prepared.layer_policy?.mode === "auto" && candidates.length > 1;

  let best = null;
  const tried = [];
  const startedAll = performance.now();

  try {
    for (let idx = 0; idx < candidates.length; idx++) {
      const layerCount = candidates[idx];
      let stepInput = prepared.input;
      let stepOptions = prepared.options || {};

      if (idx > 0) {
        emitProgress(
          Math.min(85, 5 + Math.round((idx / candidates.length) * 80)),
          `Trying ${layerCount}-layer stackup locally...`,
        );
        const nextPrep = await callServerTool("prepare_local_route", { ...origArgs, layer_count: layerCount });
        if (!nextPrep.ok || !nextPrep.data?.input) break;
        stepInput = nextPrep.data.input;
        stepOptions = nextPrep.data.options || {};
      }

      const sliceStart = 5 + Math.round((idx / candidates.length) * 80);
      const sliceSpan = Math.max(10, Math.round(80 / candidates.length));

      emitProgress(sliceStart, `Routing ${layerCount}-layer board locally in Node (WebAssembly)...`);
      const { result, ms } = await runLocalWasmRoute(stepInput, stepOptions, {
        wasmPath,
        deadlineMs,
        onProgress(pct, msg) {
          const mapped = sliceStart + Math.round((Math.max(0, Math.min(100, pct)) / 100) * sliceSpan);
          emitProgress(Math.min(88, mapped), `local ${layerCount}L: ${msg}`);
        },
      });

      const unroutedCount = Array.isArray(result.unrouted) ? result.unrouted.length : 0;
      tried.push({
        count: layerCount,
        connections: result.stats?.connections ?? 0,
        routed: result.stats?.routed ?? 0,
        unrouted: unroutedCount,
        ms,
      });

      if (!best || unroutedCount < best.unroutedCount) {
        best = { layers: layerCount, result, ms, unroutedCount };
      }

      if (unroutedCount === 0 || !isAutoLayers) break;
    }
  } catch (err) {
    return await fallbackOrError(err instanceof Error ? err.message : String(err));
  }

  if (!best) {
    return await fallbackOrError("local router produced no result");
  }

  const totalMs = Math.round(performance.now() - startedAll);
  emitProgress(90, `Saving ${best.layers}-layer local route and running checks...`);

  const submitted = await callServerTool("submit_local_route", {
    ...origArgs,
    layers: best.layers,
    result: best.result,
    ms: totalMs,
    tried,
  });

  if (!submitted.ok) {
    if (submitted.unknownTool) return await fallbackOrError("server does not support submit_local_route yet");
    return [submitted.raw ? { ...submitted.raw, id } : toolErrorReply(id, submitted.error)];
  }

  emitProgress(100, `Local route complete (${best.layers}L, ${best.result.stats?.routed ?? 0}/${best.result.stats?.connections ?? 0} connected).`);
  return [{ ...submitted.raw, id }];
}
