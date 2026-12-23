# pi-extensions

Extensions for the [Pi](https://pi.dev) coding agent, published to npm under `@nat-e`.

| Package | What it adds |
|---|---|
| [`@nat-e/pi-usage`](packages/pi-usage) | A `/usage` command that shows how much of your Claude, ChatGPT and Google (Antigravity) subscription limits you've used. |
| [`@nat-e/pi-secrets`](packages/pi-secrets) | Tools and a skill to enter, show and use secrets while keeping their values out of the conversation. They prevent accidents, not attacks. |

Install one with `pi install npm:@nat-e/<package>`.

## Development

Needs Node 26 and pnpm 11.

```bash
pnpm install
pnpm lint        # Biome
pnpm typecheck   # tsc --noEmit
pnpm test        # node --test
```

`pnpm eval` runs the secrets skill's [Promptfoo](https://www.promptfoo.dev) evals: real Pi sessions, so they cost model tokens. `pnpm eval:view` opens the results. Promptfoo options pass through, such as `pnpm eval --repeat 1 --filter-pattern "sops"`. The subagent case runs Pi with a temporary config folder that loads only `pi-secrets` and `@gotgenes/pi-subagents`, and links to your Pi login in `~/.pi/agent/auth.json`.

The packages ship their TypeScript source, which Pi loads without a build. Try a package in place with `pi -e ./packages/<package>`.

## Releases

Commit with [Conventional Commits](https://www.conventionalcommits.org): `feat:` and `fix:` commits that touch a package open a release pull request for that package. Merging it tags the release and publishes the package to npm from GitHub Actions, with npm trusted publishing and provenance.
