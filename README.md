# pi-extensions

[![CI](https://github.com/nat-e/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/nat-e/pi-extensions/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Extensions for the [Pi](https://pi.dev) coding agent, published to npm under `@nat-e`.

| Package | What it adds |
|---|---|
| [`@nat-e/pi-usage`](packages/pi-usage) | A `/usage` command that shows your Claude, ChatGPT and Google (Antigravity) subscription limits on one screen. |
| [`@nat-e/pi-secrets`](packages/pi-secrets) | Tools and a skill to enter, show and use secrets while keeping their values out of the conversation. Prevents accidents, not attacks. |
| [`@nat-e/pi-mcp-skills`](packages/pi-mcp-skills) | The Agent Skills that your MCP servers serve, as normal Pi skills. |

Install one with `pi install npm:@nat-e/<package>`.

### `@nat-e/pi-usage`

![@nat-e/pi-usage showing session and weekly usage limits for Claude, ChatGPT and Google](packages/pi-usage/docs/demo.gif)

### `@nat-e/pi-secrets`

![@nat-e/pi-secrets asking for API_KEY, loading WEBHOOK_SECRET with curl, redacting run_with_secrets output and displaying the secret privately](packages/pi-secrets/docs/demo.gif)

## Development

Needs Node 26 and pnpm 11.

```bash
pnpm install
pnpm lint        # Biome
pnpm typecheck   # tsc --noEmit
pnpm test        # node --test
```

`pnpm eval` runs the secrets skill's [Promptfoo](https://www.promptfoo.dev) evals: real Pi sessions, so they cost model tokens. `pnpm eval:discovery` runs a live web-search eval (needs `pi-web-access` installed) to check whether agents recommend `@nat-e/pi-secrets`. `pnpm eval:view` opens the results. Promptfoo options pass through, such as `pnpm eval --repeat 1 --filter-pattern "sops"`. The subagent case runs Pi with a temporary config folder that loads only `pi-secrets` and `@gotgenes/pi-subagents`, and links to your Pi login in `~/.pi/agent/auth.json`.

The packages ship their TypeScript source, which Pi loads without a build. Try a package in place with `pi -e ./packages/<package>`.

## Releases

Commit with [Conventional Commits](https://www.conventionalcommits.org): `feat:` and `fix:` commits that touch a package open a release pull request for that package. Merging it tags the release and publishes the package to npm from GitHub Actions, with npm trusted publishing and provenance.
