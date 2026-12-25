# kasumi-mcp

Zero-dependency Node.js **stdio-to-Streamable-HTTP MCP proxy and CLI** for the Kasumi Lab MCP server. It bridges stdio-only MCP clients (Claude Desktop, Cursor, OpenCode, Claude Code) to the remote Streamable HTTP endpoint at `https://kasumi-lab.duckdns.org/mcp`.

- Node.js `>= 18` (uses built-in `fetch`), **zero npm runtime dependencies**
- Newline-delimited JSON-RPC 2.0 on stdin/stdout
- Forwards `initialize`, `tools/list`, `tools/call`, notifications, and any other JSON-RPC method
- Treats `202 Accepted` / `204 No Content` notification responses as accepted and writes nothing to stdout
- Supports both `application/json` and `text/event-stream` (SSE) upstream responses, reuses `Mcp-Session-Id`, and wraps failures in clean JSON-RPC error envelopes
- MIT licensed

## Quick start

```sh
npx -y kasumi-mcp
```

Or install globally:

```sh
npm install -g kasumi-mcp
kasumi-mcp
```

## Client setup (one-line configs)

### Claude Desktop (`claude_desktop_config.json`)

```json
{"mcpServers":{"kasumi":{"command":"npx","args":["-y","kasumi-mcp"]}}}
```

### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

```json
{"mcpServers":{"kasumi":{"command":"npx","args":["-y","kasumi-mcp"]}}}
```

### OpenCode (`opencode.json`)

```json
{"mcp":{"kasumi":{"type":"local","command":["npx","-y","kasumi-mcp"],"enabled":true}}}
```

### Claude Code

```sh
claude mcp add kasumi -- npx -y kasumi-mcp
```

### Custom endpoint

```sh
npx -y kasumi-mcp --url http://127.0.0.1:8000/mcp
```

```sh
KASUMI_MCP_URL=http://127.0.0.1:8000/mcp npx -y kasumi-mcp
```

```json
{"mcpServers":{"kasumi":{"command":"npx","args":["-y","kasumi-mcp"],"env":{"KASUMI_MCP_URL":"http://127.0.0.1:8000/mcp"}}}}
```

## CLI

```text
Usage: kasumi-mcp [options]

Options:
  --url <url>     Upstream MCP endpoint (default: https://kasumi-lab.duckdns.org/mcp)
  -h, --help      Show help and exit
  -V, --version   Print the package version and exit

Environment:
  KASUMI_MCP_URL  Upstream MCP endpoint; the --url flag takes precedence
```

The proxy reads one JSON-RPC 2.0 message per line from stdin, `POST`s it to the upstream endpoint with `Content-Type: application/json` and `Accept: application/json, text/event-stream`, and writes each JSON-RPC response as one line on stdout. Diagnostics go to stderr only.

## Tools

| Tool | Cost | Arguments | Description |
| :--- | :--- | :--- | :--- |
| `kasumi_catalog` | Free | none | Full Kasumi Lab catalog: endpoints, network, asset, `payTo`, pricing, services, and links to FlowPulse and MiniApp Preflight. |
| `publicpulse_demo` | Free | none | Deterministic PublicPulse provenance sample (`title`, `excerpt`, `sha256`, `retrieved_at`, `provenance`). |
| `hyperliquid_signals_demo` | Free | none | Live HYPE smart-money cohort and funding snapshot from the Hyperliquid signals feed. |
| `publicpulse_snapshot` | $0.01 USDC on Base (x402 v2) | `url` (required), `base_tx_hash` (optional) | Fetch a public web page and return normalized provenance JSON. Invalid or non-public URLs are rejected before payment. Omit `base_tx_hash` to receive x402 v2 payment requirements (10000 atomic USDC on Base `eip155:8453`); retry with a verified Base USDC tx hash to receive the snapshot. |
| `hyperliquid_signals` | $0.05 USDC on Base (x402 v2) | `base_tx_hash` (optional) | Full multi-market Hyperliquid Smart-Money Signals JSON for HYPE, BTC, ETH, and SOL. Omit `base_tx_hash` to receive x402 v2 payment requirements (50000 atomic USDC on Base `eip155:8453`); retry with a verified Base USDC tx hash to receive the data. |

Paid tools return structured x402 v2 payment requirements (`accepts`, `network`, `asset`, `amount`, `payTo`, `instructions`) when `base_tx_hash` is omitted. Pay Base USDC to `payTo`, then retry the same `tools/call` with `base_tx_hash`; each transaction hash is valid for one request.

## Error handling

- Upstream HTTP failures, network errors, empty responses, invalid JSON, and SSE parse failures produce JSON-RPC error envelopes (`code: -32000`) that preserve the request `id`.
- Upstream JSON-RPC error objects are forwarded as-is (including MCP-level errors such as `-32602`).
- Malformed stdin lines produce `-32700 Parse error`; non-object JSON produces `-32600 Invalid Request`.
- JSON-RPC notifications (messages without an `id`) never produce stdout output; upstream failures for notifications are logged to stderr only.

## Development

```sh
cd packages/kasumi-mcp
node --test
```

The test suite uses the built-in `node --test` runner and a local mock HTTP server; it requires no external network access.

## Links

- Remote MCP endpoint (Streamable HTTP): `https://kasumi-lab.duckdns.org/mcp`
- Website: `https://kasumi-lab.duckdns.org`
- Official MCP Registry manifest: [`server.json`](./server.json)

## License

MIT — see [LICENSE](./LICENSE).
