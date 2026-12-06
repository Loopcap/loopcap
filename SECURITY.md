# Security policy

LoopCap sits between your agent and your LLM provider, so it handles API keys and prompts. We take reports about that seriously.

## Reporting a vulnerability

Report privately through [GitHub's private vulnerability reporting](https://github.com/Loopcap/loopcap/security/advisories/new). Please don't open a public issue, discussion or pull request.

Include what you found, how to reproduce it, and the LoopCap version. We'll acknowledge the report within 3 business days and keep you updated until it's resolved. Fixes are released as a new version with a published advisory; we're happy to credit you.

## In scope

- API keys, `Authorization` or `x-api-key` headers, or prompt text being logged, stored, or shown on the dashboard
- Requests or credentials reaching a host other than the configured provider
- The proxy or dashboard being reachable from another machine with default settings
- Another website reading the dashboard or triggering trip/reset (CSRF, DNS rebinding)
- A breaker failing to trip, or tripping in a way that can be bypassed

## Supported versions

Only the latest release receives fixes.
