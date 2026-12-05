# AGENTS.md

Guidance for coding agents and contributors working on LoopCap.

## What this is

A local HTTP/SSE proxy and dashboard between AI agents and LLM providers (Anthropic Messages, OpenAI Chat Completions). It meters token spend and trips a circuit breaker on runaway loops or spend caps.

**Current state:** scaffold only. No source code yet.

## Stack

- TypeScript (strict, ESM) on Node.js 24+
- Hono for the proxy; `node:sqlite` for storage (no native modules)
- React, Vite and Tailwind CSS for the dashboard
- Vitest for tests

## Layout (planned)

- `src/proxy/`: forwarding, SSE interception, usage and cost, breakers
- `src/cli/`: `init`, `start`, `demo`
- `web/`: dashboard
- `test/`: unit tests

## Commands

```bash
npm install
npm run typecheck
npm test
npm run build
```

## Build order

1. Scaffold (done)
2. Proxy, SSE interceptor, cost calculator, loop detector
3. CLI and offline demo
4. Dashboard wired to live events

## Rules

- Never log or store API keys, `Authorization` or `x-api-key` headers.
- Bind to `127.0.0.1` by default.
- Do not buffer SSE streams; forward chunks as they arrive.
- A tripped breaker returns a valid provider-format response, never a dropped socket.
- Dashboard actions that change state (trip, reset) must check the request origin.
- Model prices live in `pricing.json`, not in code. Verify them against the provider's pricing page.
- Tests and the demo must not call real provider APIs.
- Keep modules small and typed. No large mock files.

## Git workflow

- Branch from `main` (`feat/...`, `fix/...`), open a pull request, squash-merge.
- Never commit secrets, `.env` files or local databases.
