# LoopCap

**Stop runaway AI agents before they burn your budget.** LoopCap is a local proxy between your agent and Anthropic or OpenAI. It meters token spend live and trips a circuit breaker when an agent loops on the same tool call or passes its spend cap.

![LoopCap dashboard: an agent repeats the same bash call three times, the breaker trips, and the fourth request is blocked](docs/demo.gif)

<sub>Recorded from <code>npx loopcap demo</code>: a simulated agent loops on <code>npm test</code> and LoopCap blocks the 4th call.</sub>

```bash
npx loopcap start                                 # proxy on :4000, dashboard on http://localhost:4001
export ANTHROPIC_BASE_URL=http://localhost:4000   # in your agent's terminal
claude                                            # Claude Code, or any Anthropic SDK client
```

For OpenAI clients, set `OPENAI_BASE_URL=http://localhost:4000/v1` instead.

No agent handy? `npx loopcap demo` runs a simulated runaway loop and trips the breaker in a few seconds, without calling any provider.

> **Status: v0.2, early release.** Requires Node.js 24 LTS or later. **Only tested with Claude Code so far.** OpenAI Chat Completions support is implemented and checked against the official OpenAI SDK, but has not yet been tested with real OpenAI traffic. Reports from other agents are welcome.

## Configuration

LoopCap runs with sensible defaults (see [Circuit breakers](#circuit-breakers)). To change them, run `npx loopcap init` to write `loopcap.config.yaml` in the current directory, then edit it. To install the command permanently, run `npm install -g loopcap`, or on macOS and Linux `brew install loopcap/tap/loopcap`.

## Docker

```bash
docker run --rm -p 127.0.0.1:4000:4000 -p 127.0.0.1:4001:4001 -v loopcap:/data ghcr.io/loopcap/loopcap
```

Keep the `127.0.0.1:` prefixes: a bare `-p 4000:4000` publishes the proxy to your whole network. The image runs as a non-root user and keeps its log in the `/data` volume. Images are published for amd64 and arm64 with each release, starting with v0.2.0.

As a sidecar in Docker Compose, point the agent at the service name:

```yaml
services:
  loopcap:
    image: ghcr.io/loopcap/loopcap
    ports: ["127.0.0.1:4001:4001"]   # dashboard on the host
    volumes: [loopcap:/data]
  agent:
    build: .
    environment:
      ANTHROPIC_BASE_URL: http://loopcap:4000
volumes:
  loopcap:
```

To change settings, mount your own config at `/etc/loopcap/loopcap.config.yaml`. Keep `server.host: 0.0.0.0` in it, or the container won't be reachable.

## Point your agent at LoopCap

Set the variable for your provider in the terminal where the agent runs. Your API key stays where it is.

```bash
# Anthropic Messages API (Claude Code, Anthropic SDKs). No /v1 suffix.
export ANTHROPIC_BASE_URL=http://localhost:4000

# OpenAI Chat Completions API (OpenAI SDKs, LangGraph, scripts). Needs /v1.
export OPENAI_BASE_URL=http://localhost:4000/v1
```

Only `POST /v1/messages` and `POST /v1/chat/completions` are metered. Tools that send requests from their own servers cannot reach a proxy on your `localhost`; check this for Cursor and other hosted editors.

## Circuit breakers

| Breaker | Trips when | Default |
|---|---|---|
| Identical loop | The same tool calls and arguments (or output) repeat in a row | Warns the agent at 3, blocks after 5 |
| Session cap | One session's spend passes the cap | $2.00 |
| Burn rate | Spend per minute passes the limit | $0.75 |

### Loops: nudge first, then stop

When an agent repeats the same call 3 times in a row, LoopCap lets its next request through but adds a short note at the end:

> [LoopCap] Loop warning: your last 3 responses made the identical tool call Bash({"command":"npm test"}). Repeating it is unlikely to change the result. Try a different approach, or stop and tell the user what is blocking you. If you repeat it 2 more times, LoopCap will stop this session until the user resets it.

Most agents take the hint and change course, which also lets legitimate repetition (polling a CI run, say) carry on. If the agent keeps going, LoopCap blocks the request after the 5th identical call, as for the other breakers.

```yaml
breakers:
  loop:
    identicalLoopThreshold: 3   # warn from this many identical calls
    mode: nudge                 # nudge | stop | nudge-only
    stopAfter: 7                # nudge mode: block after this many (default 5)
```

`mode: stop` blocks at the threshold without warning (the v0.1 behavior); `mode: nudge-only` never blocks for loops. The note is the only change LoopCap ever makes to a request. It goes after everything the agent sent, so prompt caching keeps working, and each one shows on the dashboard.

Loop detection compares tool calls by name and arguments, ignoring key order and free-text fields listed in `ignoreArgKeys` (default: `description`). Requests are grouped by the tools they offer, so an agent's side requests (titles, summaries) don't interrupt a streak.

A tripped breaker answers in the provider's own response format (SSE or JSON) with a message explaining why, so the client ends its turn cleanly. You can also trip or reset it from the dashboard. Dollar figures for "saved" spend are estimates.

Settings live in [`loopcap.config.yaml`](loopcap.config.yaml). Prices live in [`pricing.json`](pricing.json); a model that isn't listed is metered as $0, and LoopCap warns about it.

To give each agent its own budget and loop history, send an `x-loopcap-session` header. Without one, all traffic shares a `default` session.

## LoopCap Teams (coming soon)

A hosted service for teams: everyone's agent spend in one place, monthly budgets per developer and per team, team-wide breaker settings, and Slack alerts. The client is built into this CLI and is **off unless you set `teams.url`** in `loopcap.config.yaml` and put a team token in `LOOPCAP_TEAM_TOKEN`. When it's on, it sends only token counts, costs, model names, timings and breaker events (see [`src/types/teams.ts`](src/types/teams.ts)). It never sends prompts, responses, tool calls or keys. If the service is down, your agents are unaffected.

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
- **Nothing is sent anywhere else** unless you turn on [LoopCap Teams](#loopcap-teams-coming-soon), which sends usage totals only.
- **Requests are forwarded as sent,** except for the loop warning described in [Loops: nudge first, then stop](#loops-nudge-first-then-stop). Set `mode: stop` to turn it off.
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

`npm start` and `npm run demo` run straight from source. To release, bump the version in `package.json`, merge it, then push a matching tag (`git tag v0.2.1 && git push origin v0.2.1`); the release workflow publishes to npm with provenance, creates the GitHub release and pushes the Docker image. Then update the formula in [Loopcap/homebrew-tap](https://github.com/Loopcap/homebrew-tap) with the new tarball URL and checksum. The shared types for the proxy and dashboard live in [`src/types/events.ts`](src/types/events.ts). Work happens on short-lived branches that merge into `main` through pull requests.

## License

[MIT](LICENSE)
