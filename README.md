# Kasumi x402 Kit

Open integration kit, n8n workflow template, and CI GitHub Action for Kasumi Lab's x402 v2 Base USDC services.

## Live Services

| Service | Endpoint | Pricing (Base `eip155:8453` USDC) | Free Demo / Discovery |
|---|---|---|---|
| **Kasumi Lab Hub** (PublicPulse + Hyperliquid Signals) | `https://kasumi-lab.duckdns.org` | `$0.01` `/v1/public/snapshot`, `$0.05` `/v1/hyperliquid/signals` | `/v1/public/demo`, `/v1/hyperliquid/signals/demo`, `/signals`, `/v1/catalog`, `/llms.txt` |
| **MiniApp Preflight** | `https://miniapp.kasumi-lab.duckdns.org` | `$0.05` `POST /v1/preflight` | `/v1/demo`, `1/day` free check via `/`, `/v1/catalog`, `/llms.txt` |
| **FlowPulse** | `https://flowpulse.kasumi-lab.duckdns.org` | `9 USDC` / 30d Pro | Free 1-monitor tier, `/templates/n8n-heartbeat.json`, `/llms.txt` |

## Quickstart (`curl`)

```bash
# 1) Free demos (HTTP 200)
curl -s https://kasumi-lab.duckdns.org/v1/public/demo | jq
curl -s https://kasumi-lab.duckdns.org/v1/hyperliquid/signals/demo | jq
curl -s https://miniapp.kasumi-lab.duckdns.org/v1/demo | jq

# 2) Paid x402 v2 challenge (HTTP 402 + PAYMENT-REQUIRED header)
curl -i "https://kasumi-lab.duckdns.org/v1/public/snapshot?url=https://example.com"
```

## MiniApp Preflight GitHub Action

```yaml
- uses: Sa7cez/kasumi-x402-kit@main
  with:
    url: "https://your-miniapp.example.com"
    bot_username: "your_app_bot"
    fail_below: "70"
```

## FlowPulse n8n Heartbeat Template

Import [`templates/flowpulse-n8n-heartbeat.json`](templates/flowpulse-n8n-heartbeat.json) into n8n and set your monitor token from `https://flowpulse.kasumi-lab.duckdns.org`.
