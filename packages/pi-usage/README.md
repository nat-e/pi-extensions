# @nat-e/pi-usage

A `/usage` command for [Pi](https://pi.dev) that shows how much of your subscription limits you've used.

```text
╭─ Usage ──────────────────────────────────────────────────────────────╮
│                                                                      │
│  Claude                                                              │
│  Session  ██████████░░░░░░░░░░   48% used   in 2h 14m · 15:34        │
│  Week     ████░░░░░░░░░░░░░░░░   21% used   in 4d · Thu 09:00        │
│                                                                      │
│  ChatGPT                                                             │
│  Session  ██████████████████░░   91% used   in 38m · 13:58           │
│  Week     ███████░░░░░░░░░░░░░   35% used   in 6d · Sat 11:20        │
│                                                                      │
│  Google                                                              │
│  Login expired: run /login google                                    │
│                                                                      │
╰────────────────────────────────────────────────────────── Esc close ─╯
```

## Install

```bash
pi install npm:@nat-e/pi-usage
```

## What it shows

For each subscription you're signed in to, `/usage` shows the share of its five-hour session limit and its weekly limit you've used, and when each resets. Esc, `q` or Ctrl+C closes it.

| Service | Sign in with | Limits shown |
|---|---|---|
| Claude (Pro, Max) | `/login anthropic` | Session and week, across all models |
| ChatGPT (Plus, Pro) | `/login openai-codex` | Session and week |
| Google (Antigravity) | `/login google` from [`@cortexkit/pi-antigravity-auth`](https://www.npmjs.com/package/@cortexkit/pi-antigravity-auth) | The Gemini models' session and week |

`/usage` finds these logins by the server a provider's models call, not by the provider's name. A second account, or a provider added by another package, shows up too, titled with its provider name, such as `Claude · anthropic-2`. API-key logins have no subscription limits and aren't listed.

Each section loads on its own. If a login has expired, its section says which `/login` command renews it. `/usage` reads fresh numbers each time it opens and needs Pi's interactive mode.

## Warnings

- **Undocumented endpoints.** `/usage` reads the same endpoints as Claude Code, Codex and the Antigravity CLI. None is a public API: a provider can change or close them at any time, and `/usage` then shows an error until it's updated.
- **Claude login.** `/usage` sends your subscription login to Anthropic from outside its own apps, and identifies itself as Claude Code (`User-Agent: claude-code/2.1.0`). Anthropic [prohibits apps that misrepresent their identity](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account) and says it may enforce this, so it could restrict your account.
- **Antigravity login.** `/usage` sends your Antigravity login to Google from outside its own tools, and identifies itself as the Antigravity CLI. Google's [terms](https://antigravity.google/terms) prohibit using Antigravity credentials, such as OAuth tokens, in third-party software outside the official Antigravity runtime, so it could restrict your account.
