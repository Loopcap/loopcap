# LoopCap

[![npm](https://img.shields.io/npm/v/loopcap)](https://www.npmjs.com/package/loopcap)
[![CI](https://github.com/Loopcap/loopcap/actions/workflows/ci.yml/badge.svg)](https://github.com/Loopcap/loopcap/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Stop runaway AI agents before they burn your budget.**

LoopCap is a local proxy between your coding agent and Anthropic or OpenAI. It shows what every request costs, warns an agent that's stuck repeating itself, and stops it if it keeps going.

![LoopCap dashboard: an agent repeats the same tool call, LoopCap warns it, then blocks the session](docs/demo.gif)

## Quickstart

```bash
npx loopcap start                                 # proxy on :4000, dashboard on http://localhost:4001
export ANTHROPIC_BASE_URL=http://localhost:4000   # in your agent's terminal
claude                                            # Claude Code, or any Anthropic SDK client
```

Using an OpenAI client? Set `OPENAI_BASE_URL=http://localhost:4000/v1` instead. Your API key stays where it is.

> **Early release (v0.2).** Needs Node.js 24 or later. **Only tested with Claude Code so far.** OpenAI support is built and checked against the official OpenAI SDK, but hasn't been tested with real OpenAI traffic yet. Reports from other agents are welcome.

## Try it in 10 seconds

No agent or API key needed: the demo runs two simulated agents against LoopCap and never calls a provider.

```bash
npx loopcap demo
```

![Terminal running npx loopcap demo: one agent takes LoopCap's warning and stops, the other keeps looping and gets blocked](docs/terminal.gif)

## How it works

Every request passes three circuit breakers before it reaches the provider:

| Breaker | Trips when | Default |
|---|---|---|
| **Loop** | The same tool call (or output) repeats in a row | Warn at 3, block after 5 |
| **Session cap** | One session's spend passes the cap | $2.00 |
| **Burn rate** | Spend per minute passes the limit | $0.75 |

**Loops get a warning first.** On the 3rd identical call, LoopCap adds a short note to the agent's next request:

> [LoopCap] Loop warning: your last 3 responses made the identical tool call Bash({"command":"npm test"}). Repeating it is unlikely to change the result. Try a different approach, or stop and tell the user what is blocking you. If you repeat it 2 more times, LoopCap will stop this session until the user resets it.

Most agents take the hint, and legitimate repetition (like polling a CI run) can carry on. If the agent keeps going, LoopCap blocks it after the 5th identical call. A blocked request gets a normal response in the provider's own format explaining why, so the agent ends its turn cleanly instead of crashing. Reset it from the dashboard to continue.

## Install

| Method | Command |
|---|---|
| npx (no install) | `npx loopcap start` |
| npm | `npm install -g loopcap` |
| Homebrew | `brew install loopcap/tap/loopcap` |
| Docker | `docker run --rm -p 127.0.0.1:4000:4000 -p 127.0.0.1:4001:4001 -v loopcap:/data ghcr.io/loopcap/loopcap` |

With Docker, keep the `127.0.0.1:` prefixes: a bare `-p 4000:4000` exposes the proxy to your whole network.

## Configuration

LoopCap works with no config. To change the defaults, run `npx loopcap init` to create `loopcap.config.yaml`, then edit it:

```yaml
breakers:
  loop:
    identicalLoopThreshold: 3   # warn from this many identical calls
    mode: nudge                 # nudge | stop (block without warning) | nudge-only (never block)
    stopAfter: 7                # block after this many (default 5)
  spend:
    maxSessionSpendUsd: 2.00
    maxBurnRatePerMinUsd: 0.75
```

<details>
<summary><b>More options</b></summary>

- **Separate budgets per agent:** send an `x-loopcap-session` header. Without one, all traffic shares a `default` session.
- **Free-text arguments:** loop detection compares tool calls by name and arguments, ignoring key order and fields listed in `ignoreArgKeys` (default: `description`). Requests are grouped by the tools they offer, so side requests (titles, summaries) don't break a streak.
- **Prices:** live in [`pricing.json`](pricing.json). A model that isn't listed is metered as $0, and LoopCap warns about it. "Saved" figures are estimates.
- **What's metered:** `POST /v1/messages` (Anthropic) and `POST /v1/chat/completions` (OpenAI). Tools that call providers from their own servers can't reach a proxy on your `localhost`; check this for Cursor and other hosted editors.

All settings and their defaults are in [`loopcap.config.yaml`](loopcap.config.yaml).

</details>

<details>
<summary><b>Docker Compose sidecar</b></summary>

Point the agent at the service name:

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

To change settings, mount your own config at `/etc/loopcap/loopcap.config.yaml`, and keep `server.host: 0.0.0.0` in it so the container stays reachable. The image runs as a non-root user and is published for amd64 and arm64.

</details>

## FAQ and troubleshooting

<details>
<summary><b>Nothing shows up on the dashboard</b></summary>

The agent must be started from a terminal where `ANTHROPIC_BASE_URL=http://localhost:4000` (or `OPENAI_BASE_URL=http://localhost:4000/v1`) is set. Check with `echo $ANTHROPIC_BASE_URL`, then restart the agent. Some editors and hosted tools call providers from their own servers, which can't reach a proxy on your `localhost`.

</details>

<details>
<summary><b>"LoopCap needs Node.js 24 or newer"</b></summary>

LoopCap uses Node's built-in SQLite. Upgrade Node, or use Homebrew or Docker instead.

</details>

<details>
<summary><b>Port 4000 or 4001 is already in use</b></summary>

Run `npx loopcap init`, set `server.proxyPort` and `server.dashboardPort` in `loopcap.config.yaml`, and use the new port in your base URL.

</details>

<details>
<summary><b>My agent got blocked. How do I continue?</b></summary>

Click **Reset** on the dashboard. If it blocked real progress, raise `stopAfter` or switch to `mode: nudge-only`, and please [open an issue](https://github.com/Loopcap/loopcap/issues/new?template=bug_report.yml) with the repeated call (remove anything private).

</details>

<details>
<summary><b>A model shows "no price" and costs $0</b></summary>

It isn't in [`pricing.json`](pricing.json) yet. Its spend isn't counted toward caps until it's added; pull requests with the provider's pricing link are welcome.

</details>

<details>
<summary><b>Does it work with Codex, Aider, Cline or other agents?</b></summary>

Anything that lets you set an Anthropic or OpenAI base URL should work, but only Claude Code has been tested. Tried another one? Please [file a compatibility report](https://github.com/Loopcap/loopcap/issues/new?template=compatibility.yml).

</details>

## LoopCap Teams

One dashboard for your whole team's agent spend: monthly budgets per developer and per team, team-wide breaker rules, and Slack alerts when an agent is stopped or a budget runs low.

![LoopCap Teams dashboard with made-up data: team spend, daily chart, budget meters per developer, and breaker settings](docs/teams.gif)

<sub>Shown with made-up demo data.</sub>

**[Start a 14-day free trial →](https://buy.polar.sh/polar_cl_4lSIl59oTzDlYalYXzwN30sj7eiAhb7JoF1HA2m4kQm)** $12 per developer per month, or $120 per year. Billing is handled by [Polar](https://polar.sh). See the [Terms of Service](https://loopcap-teams.fly.dev/terms) and [Privacy Policy](https://loopcap-teams.fly.dev/privacy).

The client is built into this CLI and is **off unless you set `teams.url`** in `loopcap.config.yaml` and put a team token in `LOOPCAP_TEAM_TOKEN`. It sends only token counts, costs, model names, timings and breaker events ([the full list](src/types/teams.ts)), never prompts, responses, tool calls or keys. If the service is down, your agents are unaffected.

## Privacy and security

LoopCap runs entirely on your machine.

- **Local only:** the proxy and dashboard listen on `127.0.0.1`, and LoopCap warns at startup if you change that.
- **Nothing leaves your machine** unless you turn on LoopCap Teams.
- **Requests go through as sent.** The loop warning is the only change LoopCap ever makes; `mode: stop` turns it off.
- **Keys are passed through, never kept:** never logged, stored or shown on the dashboard.
- **Stored locally:** `~/.loopcap/loopcap.db` holds token counts, costs, models, timings and tool-call fingerprints, never prompts, responses or keys. The dashboard's short previews of tool calls stay in memory only.
- **Browser protection:** the dashboard only answers to `localhost` and `127.0.0.1` (blocking DNS rebinding), and trip and reset only work from the dashboard itself.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

<details>
<summary><b>Architecture</b></summary>

Every request passes the breakers first. If they allow it, the response streams straight through while LoopCap meters usage, records it and updates the dashboard.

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

</details>

<details>
<summary><b>Development</b></summary>

```bash
git clone https://github.com/Loopcap/loopcap.git && cd loopcap
npm install
npm run typecheck   # type-check src/, test/ and the dashboard
npm test            # unit tests
npm run build       # CLI and dashboard into dist/
npm start           # run from source (npm run demo for the demo)
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [changelog](CHANGELOG.md). The shared types for the proxy and dashboard live in [`src/types/events.ts`](src/types/events.ts). Work happens on short-lived branches merged into `main` through pull requests.

**Releasing:** bump the version in `package.json` and merge it, then push a matching tag (`git tag v0.2.1 && git push origin v0.2.1`). The release workflow publishes to npm with provenance, creates the GitHub release and pushes the Docker image. Then update the formula in [Loopcap/homebrew-tap](https://github.com/Loopcap/homebrew-tap) with the new tarball URL and checksum.

</details>

## License

[MIT](LICENSE)
