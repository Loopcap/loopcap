# LoopCap

Agent token FinOps and a circuit breaker for runaway loops. LoopCap is a local proxy between your AI agent and the LLM provider. It tracks spend as responses stream and stops an agent that is stuck repeating itself or burning past its budget.

> **Status: early development.** The project is scaffolded; the proxy, CLI and dashboard are not implemented yet. The commands below describe the planned v0.1.

## Quickstart

Requires Node.js 24 LTS or later.

```bash
# 1. Get the source
git clone https://github.com/Loopcap/loopcap.git
cd loopcap

# 2. Install dependencies, build, and put the `loopcap` command on your PATH
npm install && npm run build && npm link

# 3. Write a default loopcap.config.yaml in the current directory
loopcap init

# 4. Start the proxy (:4000) and dashboard (http://localhost:4001)
loopcap start

# 5. In a second terminal: simulate a runaway loop, with no API spend
loopcap demo
```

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
| Burn rate | Spend per minute passes the limit | $0.50 |

A tripped breaker answers in the provider's own response format (SSE or JSON) with a message explaining why, so the client ends its turn cleanly. You can also trip or reset it from the dashboard. Dollar figures for "saved" spend are estimates.

Settings live in [`loopcap.config.yaml`](loopcap.config.yaml).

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

## Privacy

LoopCap runs on your machine and binds to `127.0.0.1`. API keys are forwarded to the provider and are not meant to be logged or stored.

## Development

```bash
nvm use             # optional: picks the Node version in .nvmrc
npm install         # install dependencies
npm run typecheck   # type-check src/ and test/
npm test            # run unit tests
npm run build       # build the CLI and dashboard into dist/
```

`typecheck`, `test` and `build` will work once source code lands. Work happens on short-lived branches that merge into `main` through pull requests. Conventions for contributors and coding agents are in [`AGENTS.md`](AGENTS.md).

## License

[MIT](LICENSE)
