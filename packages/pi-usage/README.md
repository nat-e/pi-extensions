# @nat-e/pi-usage

[![npm version](https://img.shields.io/npm/v/@nat-e/pi-usage)](https://www.npmjs.com/package/@nat-e/pi-usage)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/nat-e/pi-extensions/blob/main/LICENSE)
[![CI](https://github.com/nat-e/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/nat-e/pi-extensions/actions/workflows/ci.yml)

A `/usage` command for [Pi](https://pi.dev) that shows your Claude, ChatGPT and Google (Antigravity) subscription limits on one screen—no configuration and no background requests.

**Account risk:** `/usage` reads undocumented endpoints and identifies itself as Claude Code and the Antigravity CLI, which Anthropic and Google prohibit. See [Warnings](#warnings) before installing.

![Demo of @nat-e/pi-usage: running /usage opens an overlay with session and weekly usage bars and reset countdowns for Claude, ChatGPT and Google](https://raw.githubusercontent.com/nat-e/pi-extensions/main/packages/pi-usage/docs/demo.gif)

## Install

```bash
pi install npm:@nat-e/pi-usage
```

Try it for one session without installing:

```bash
pi -e npm:@nat-e/pi-usage
```

Requires Pi 1.5 or newer. Other usage extensions may also define `/usage`; if you have another one installed, only one can own the command.

## Try it

Run `/usage` in Pi's interactive mode. Each subscription you're signed in to loads on its own, showing its five-hour session limit, weekly limit and reset time. Press `Esc`, `q` or `Ctrl+C` to close.

## What it shows

| Service | Sign in with | Limits shown |
|---|---|---|
| Claude (Pro, Max) | `/login anthropic` | Session and week, across all models |
| ChatGPT (Plus, Pro) | `/login openai-codex` | Session and week |
| Google (Antigravity) | `/login google` from [`@cortexkit/pi-antigravity-auth`](https://www.npmjs.com/package/@cortexkit/pi-antigravity-auth) | The Gemini models' session and week |

`/usage` finds these logins by the server a provider's models call, not by the provider's name. A second account, or a provider added by another package, shows up too, titled with its provider name, such as `Claude · anthropic-2`. API-key logins have no subscription limits and aren't listed.

If a login has expired, its section tells you which `/login` command renews it. `/usage` fetches fresh numbers only when you open it and adds nothing to the model's context.

## Warnings

- **Undocumented endpoints.** `/usage` reads the same endpoints as Claude Code, Codex and the Antigravity CLI. None is a public API: a provider can change or close them at any time, and `/usage` then shows an error until it's updated.
- **Claude login.** `/usage` sends your subscription login to Anthropic from outside its own apps, and identifies itself as Claude Code (`User-Agent: claude-code/2.1.0`). Anthropic [prohibits apps that misrepresent their identity](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account) and says it may enforce this, so it could restrict your account.
- **Antigravity login.** `/usage` sends your Antigravity login to Google from outside its own tools, and identifies itself as the Antigravity CLI. Google's [terms](https://antigravity.google/terms) prohibit using Antigravity credentials, such as OAuth tokens, in third-party software outside the official Antigravity runtime, so it could restrict your account.
