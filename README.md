# LoopCap

Agent token FinOps and a circuit breaker for runaway loops. LoopCap is a local proxy between your AI agent and the LLM provider. It tracks spend as responses stream and stops an agent that is stuck repeating itself or burning past its budget.

> **Status: v0.1, early release.** Tested with Claude Code. OpenAI support is implemented but has had less real-world testing.

## Quickstart

Requires Node.js 24 LTS or later.

```bash
# Start the proxy (:4000) and dashboard (http://localhost:4001)
npx loopcap start

# In a second terminal: watch the breaker catch a simulated runaway loop.
# Uses a built-in simulator, never a real provider, so it costs nothing.
npx loopcap demo
```

Without a config file LoopCap uses the defaults below. To customize them, run `npx loopcap init` to write `loopcap.config.yaml` in the current directory, then edit it. To install the command permanently, run `npm install -g loopcap`.

## Point your agent at LoopCap

Set the variable for your provider in the terminal where the agent runs. Your API key stays where it is.

```bash
# Anthropic Messages API (Claude Code, Anthropic SDKs). No /v1 suffix.
export ANTHROPIC_BASE_URL=http://localhost:4000

# OpenAI Chat Completions API (OpenAI SDKs, LangGraph, scripts). Needs /v1.
export OPENAI_BASE_URL=http://localhost:4000/v1
```

Only `POST /v1/messages` and `POST /v1/chat/completions` are in scope for v0.1. Tools that send requests from their own servers cannot reach a proxy on your `localhost`; check this for Cursor and other hosted editors.

## Circuit breakers

| Breaker | Trips when | Default |
|---|---|---|
| Identical loop | The same tool calls and arguments (or output) repeat in a row | 3 times |
| Session cap | One session's spend passes the cap | $2.00 |
| Burn rate | Spend per minute passes the limit | $0.75 |

Loop detection compares tool calls by name and arguments, ignoring key order and free-text fields listed in `ignoreArgKeys` (default: `description`). Requests are grouped by the tools they offer, so an agent's side requests (titles, summaries) don't interrupt a streak.

A tripped breaker answers in the provider's own response format (SSE or JSON) with a message explaining why, so the client ends its turn cleanly. You can also trip or reset it from the dashboard. Dollar figures for "saved" spend are estimates.

Settings live in [`loopcap.config.yaml`](loopcap.config.yaml). Prices live in [`pricing.json`](pricing.json); a model that isn't listed is metered as $0, and LoopCap warns about it.

To give each agent its own budget and loop history, send an `x-loopcap-session` header. Without one, all traffic shares a `default` session.

## Architecture

Every request passes the breakers first. If they allow it, the response streams through while LoopCap meters usage, records it and updates the dashboard.

```mermaid
flowchart LR
  A[Agent] -->|"/v1/messages, /v1/chat/completions"| P
  subgraph LoopCap
    P["Proxy :4000"] --> B{Breakers}
    B -->|open| T[Trip response]
    T --> P
    P --> U["Usage and cost meter"]
    U --> S[("Memory window + SQLite")]
    S --> B
    U --> E[Event bus]
    E --> D["Dashboard :4001"]
    D -->|trip / reset| B
  end
  B -->|closed| L[Anthropic / OpenAI]
  L -->|SSE stream| P
  P -->|streamed through| A
```

## Privacy and security

LoopCap runs entirely on your machine.

- **Local only.** The proxy and dashboard listen on `127.0.0.1`, so other machines on your network can't reach them. LoopCap warns at startup if you change this.
- **Keys are passed through, never kept.** `x-api-key` and `Authorization` headers go to the provider unchanged. They are never logged, stored or shown on the dashboard.
- **What's stored.** `~/.loopcap/loopcap.db` (owner-only folder) holds token counts, costs, models, timings and fingerprints of tool calls. It never holds prompts, responses or keys. Change the location with `storage.path`.
- **What the dashboard shows.** The live view includes short previews of tool calls and responses, so you can see a loop. These stay in memory and are never written to disk.
- **Browser protection.** The dashboard only answers to `localhost` and `127.0.0.1`, which blocks DNS-rebinding attacks. Trip and reset also require a request from the dashboard itself.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

To run from source:

```bash
git clone https://github.com/Loopcap/loopcap.git
cd loopcap
```

```bash
nvm use             # optional: picks the Node version in .nvmrc
npm install         # install dependencies
npm run typecheck   # type-check src/ and test/
npm test            # run unit tests
npm run build       # build the CLI and dashboard into dist/
```

`npm start` and `npm run demo` run straight from source. To release, bump the version in `package.json`, merge it, then push a matching tag (`git tag v0.1.1 && git push origin v0.1.1`); the release workflow publishes to npm with provenance and creates the GitHub release. The shared types for the proxy and dashboard live in [`src/types/events.ts`](src/types/events.ts). Work happens on short-lived branches that merge into `main` through pull requests.

## License

[MIT](LICENSE)
