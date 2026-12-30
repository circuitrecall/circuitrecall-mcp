# circuitrecall-mcp

The local MCP bridge for [CircuitRecall](https://circuitrecall.com). It connects stdio-only MCP clients to `https://mcp.circuitrecall.com/mcp` and runs the PCB autorouter right on your own computer in Node.js using WebAssembly.

## What runs locally vs. on the server

- **Runs on your computer (local WebAssembly):** PCB autorouting (`route_board` and legacy `autoroute`). Routing runs in a background Node worker thread with no cloud time limits, so larger boards can take as long as they need without timing out. While it runs, the bridge streams live MCP `notifications/progress` updates back to your client.
- **Runs on the CircuitRecall server:** Circuit block catalog search, project and revision storage, layout FMEA and net-rule checks, SPICE and firmware simulation, KiCad DRC and manufacturing exports, and 2D/3D board renders. After a local route finishes, the bridge uploads the routed tracks and vias back to your project on the server so checks, renders, and exports all see the routed board.

If your client connects directly over HTTPS to `https://mcp.circuitrecall.com/mcp` without this package, the hosted server still routes your boards remotely.

## Requirements

- Node.js 18 or later
- No sign-in and no API key required

## Quick start

Not published to npm yet. Until then, run it from a local checkout or downloaded folder:

```json
{
  "mcpServers": {
    "circuitrecall": {
      "command": "node",
      "args": ["/path/to/packages/npm/circuitrecall-mcp.js"]
    }
  }
}
```

## Options and environment variables

CLI flags override environment variables. Run `node circuitrecall-mcp.js --help` to print the full list at any time.

| Option | Env var | Default | What it does |
| --- | --- | --- | --- |
| `--router <auto\|local\|remote>` | `CIRCUITRECALL_ROUTER_MODE` | `auto` | Controls where autorouting runs: `auto` routes locally via WebAssembly and falls back to the hosted server if local WASM cannot load or fails; `local` forces local routing and returns an error instead of falling back; `remote` always sends routing to the hosted server. |
| `--local` | `CIRCUITRECALL_LOCAL_ROUTER=force` | — | Shorthand for `--router local`. |
| `--remote` | `CIRCUITRECALL_LOCAL_ROUTER=0` | — | Shorthand for `--router remote`. |
| `--url <url>` | `CIRCUITRECALL_MCP_URL` (fallback `SOLDERWRIGHT_MCP_URL`) | `https://mcp.circuitrecall.com/mcp` | Target CircuitRecall MCP server URL. |
| `--wasm <path>` | `CIRCUITRECALL_ROUTER_WASM` | bundled `./router-core.wasm` | Optional path to a different `router-core.wasm` binary. |

### Examples

Force hosted routing (skip local WASM):

```json
{
  "mcpServers": {
    "circuitrecall": {
      "command": "node",
      "args": ["/path/to/packages/npm/circuitrecall-mcp.js", "--router", "remote"]
    }
  }
}
```

Force local routing only (fail instead of falling back to the server):

```json
{
  "mcpServers": {
    "circuitrecall": {
      "command": "node",
      "args": ["/path/to/packages/npm/circuitrecall-mcp.js", "--local"]
    }
  }
}
```

## Disclaimer

CircuitRecall is a design aid. Results are only as good as the AI model you connect and your own engineering review, and you are responsible for verifying any board you build or use.
