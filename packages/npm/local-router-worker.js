// Worker thread that runs CircuitRecall's router-core.wasm locally in Node.
// Keeps the main stdio bridge event loop responsive so MCP notifications/progress stream live.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { bindWorkerCore, route2 } from "./local-router-core.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const wasmPath = workerData?.wasmPath || join(here, "router-core.wasm");

try {
  const bytes = readFileSync(wasmPath);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const mod = new WebAssembly.Module(bytes);
  bindWorkerCore(mod, sha);

  const started = performance.now();
  const options = {
    ...(workerData?.options || {}),
    // Local Node execution has no cloud timeout. Use a 24-hour finite deadline because router-core.wasm
    // computes internal pass budgets from (deadline - now).
    deadlineMs: Number.isFinite(workerData?.deadlineMs) ? workerData.deadlineMs : 86_400_000,
    onProgress(progress, message) {
      parentPort?.postMessage({ type: "progress", progress, message: String(message ?? "") });
    },
  };

  const result = route2(workerData.input, options);
  const ms = Math.round(performance.now() - started);
  parentPort?.postMessage({ type: "done", result, ms });
} catch (err) {
  parentPort?.postMessage({
    type: "error",
    message: err instanceof Error ? err.message : String(err),
  });
}
