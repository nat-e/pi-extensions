# @nat-e/pi-secrets

[![npm version](https://img.shields.io/npm/v/@nat-e/pi-secrets)](https://www.npmjs.com/package/@nat-e/pi-secrets)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/nat-e/pi-extensions/blob/main/LICENSE)
[![CI](https://github.com/nat-e/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/nat-e/pi-extensions/actions/workflows/ci.yml)

Tools for [Pi](https://pi.dev) agents to ask for, load, use and show passwords, API keys and tokens without pasting them in chat, plus a skill that teaches agents when and how to use them.

**Zero setup, bring your own vault.** There is no separate encrypted store to manage. Secrets live only in memory for the current session (shared with subagents), and `load_secrets` reads from any CLI secret store, password manager, encrypted file or `.env` file.

- **`ask_secret`** — Opens a masked popup to enter or paste a secret into the in-memory vault.
- **`load_secrets`** — Runs a command from any CLI secret store and loads its `json`, `dotenv` or `raw` output into memory, returning only the variable names.
- **`run_with_secrets`** — Runs a shell command with the stored secrets injected as `$NAME` environment variables, redacting their exact values from the output sent back to the model and saved in Pi's session file.
- **`show_secret`** — Opens a private popup to display a secret from the vault (or a command's output) and copies it to the clipboard.

**It prevents accidents, not attacks.** It stops an assistant from asking for a secret in chat or printing one by mistake. It doesn't protect your secrets from a hijacked assistant, for example through prompt injection: see [Limits](#limits).

![Demo of @nat-e/pi-secrets: asking for API_KEY in a masked popup, loading WEBHOOK_SECRET with curl, verifying it with run_with_secrets while redacting the output, and displaying it privately with show_secret](https://raw.githubusercontent.com/nat-e/pi-extensions/main/packages/pi-secrets/docs/demo.gif)

## Install

```bash
pi install npm:@nat-e/pi-secrets
```

Try it for one session without installing:

```bash
pi -e npm:@nat-e/pi-secrets
```

Requires Pi 1.2 or newer.

## Try it

After installing, ask Pi in plain language:

```text
Fetch the staging webhook secret, verify it with ./verify-webhook.sh, and show it to me.
```

Pi opens a masked popup for the API key (`ask_secret`), loads the webhook secret from the API (`load_secrets`), runs your script with `$WEBHOOK_SECRET` while redacting any accidental print (`run_with_secrets`), and shows the secret privately with clipboard copy (`show_secret`).

## Works with any vault

`load_secrets` has no vault-specific plugins: it runs any command and parses stdout as `json`, `dotenv` or `raw`. Ask Pi to load a secret from whatever you already use:

| Source | Example command | Format |
|---|---|---|
| 1Password | `op read "op://Prod/DB/password"` | `raw` |
| Bitwarden | `bw get password stripe-api-key` | `raw` |
| HashiCorp Vault | `vault kv get -format=json secret/app` | `json` |
| AWS Secrets Manager | `aws secretsmanager get-secret-value --secret-id prod/db --query SecretString --output text` | `json` |
| `sops` / `age` | `sops decrypt --output-type json secrets.yaml` | `json` |
| `pass` / macOS Keychain | `pass show api/openai` | `raw` |
| `.env` files | `cat .env` | `dotenv` |

## How it works

- **In-memory vault:** secrets live only in memory until the main session ends (or on `/new`, `/resume`, `/fork` and `/reload`). The extension doesn't write them to disk.
- **Any CLI store:** `load_secrets` parses `json` (nested keys join with `_` in upper case), `dotenv` (`KEY=VALUE`) or `raw` output from any command—no separate vault to set up.
- **Automatic redaction:** every stored value of at least 4 characters is replaced with `[secret:NAME]` in every tool result, both for the assistant and in Pi's session file.
- **Decryption guard:** direct calls to `sops`, `age` and `chezmoi decrypt`/`cat` are blocked in `bash` and `run_with_secrets`, steering the assistant to `load_secrets`.

`ask_secret` and `show_secret` open dialogs, so they need Pi's interactive mode. `load_secrets` opens none, so it works in `pi -p` too.

Copying uses `pbcopy` on macOS and `wl-copy`, `xclip` or `xsel` on Linux. Clipboard history and terminal recordings can keep the values you display.

## Limits

- **Commands run without asking you.** `show_secret`, `load_secrets` and `run_with_secrets` each run any shell command, with every stored secret in its environment. The command can write a secret to a file or send it over the network. Permission extensions that check only `bash` don't cover these tools.
- **Only exact values are hidden.** An encoded, JSON-escaped or partial value stays visible to the assistant and in the session file. So does one shorter than 4 characters.
- **Pi can save outputs to disk.** Its `bash` tool writes long outputs to a temporary file, with any secrets they contain.
- **The decryption block is easy to get around.** It recognizes direct calls to `sops`, `age` and `chezmoi`, not scripts that call them or other tools, such as `gpg`, `pass`, `op` and `vault`.
- **Load only files you trust.** The names in them become environment variables, and some variables change how commands run. `load_secrets` refuses well-known ones, such as `PATH`, `NODE_OPTIONS` and `HTTPS_PROXY`, but can't know them all.

## Subagents

A main agent shares its secrets with the subagents it runs in the same Pi process, such as those of [`@gotgenes/pi-subagents`](https://www.npmjs.com/package/@gotgenes/pi-subagents):

- A secret stored by one agent is usable by the others as `$NAME`, and hidden from the output of all of them. Agents pass each other the name, never the value.
- A subagent's `ask_secret` and `show_secret` open in your terminal, marked "Requested by a subagent". Dialogs open one at a time.
- A subagent's secrets stay after it ends. All of them are erased when the main session ends, or on `/new`, `/resume`, `/fork` and `/reload`.

Any subagent that has `show_secret`, `load_secrets` or `run_with_secrets` in its `tools:` list can use every shared secret. Give these tools only to agents you trust with them. Subagents in separate Pi processes keep their own secrets and can use `load_secrets`.

## Skill

The `secrets` skill tells the assistant to use these tools and never to ask for a secret in the chat.
