# Changelog

## 0.2.0 (2026-12)

- **Loop warnings before blocking.** On the 3rd identical tool call, LoopCap adds a short note to the agent's next request; it blocks only after the 5th. Configure with `mode` (`nudge`, `stop`, `nudge-only`) and `stopAfter`.
- Loop detection ignores free-text arguments listed in `ignoreArgKeys` (default `description`) and isn't broken by side requests such as titles and summaries.
- Optional LoopCap Teams reporting (off unless `teams.url` is set).
- Docker image on `ghcr.io/loopcap/loopcap` (amd64 and arm64) and a Homebrew tap.

## 0.1.0 (2026-12)

- First release: local proxy for Anthropic and OpenAI with per-request cost metering, loop and spend circuit breakers, a live dashboard and an offline demo.
