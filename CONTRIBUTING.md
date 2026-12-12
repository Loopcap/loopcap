# Contributing to LoopCap

Thanks for helping. LoopCap is young, so the most useful contributions right now are:

1. **Compatibility reports.** Point an agent other than Claude Code at LoopCap and [tell us how it went](https://github.com/Loopcap/loopcap/issues/new?template=compatibility.yml). OpenAI-based clients are especially wanted: support is built but hasn't seen real traffic yet.
2. **Prices.** A model missing from [`pricing.json`](pricing.json) is metered as $0. A pull request adding it, with a link to the provider's pricing page, is very welcome.
3. **Bugs and false positives.** If the loop breaker warned or blocked when your agent was making real progress, open a bug with the tool call it repeated (remove anything private).

## Development

Needs Node.js 24 or later.

```bash
git clone https://github.com/Loopcap/loopcap.git && cd loopcap
npm install
npm run typecheck   # src/, test/ and the dashboard
npm test            # unit tests; they never call real provider APIs
npm run demo        # end-to-end check with simulated agents
```

- Shared types live in [`src/types/events.ts`](src/types/events.ts); change them first.
- Never log or store API keys, auth headers or prompt text.
- Keep the proxy bound to `127.0.0.1` by default.

## Pull requests

Branch from `main`, keep changes focused, and make sure `npm run typecheck`, `npm test` and `npm run demo` pass. CI runs them on Node 24 and 26. Pull requests are squash-merged.

By contributing, you agree your work is released under the [MIT License](LICENSE).
