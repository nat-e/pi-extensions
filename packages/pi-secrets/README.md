# @nat-e/pi-secrets

Lets [Pi](https://pi.dev) use passwords, API keys and tokens while keeping their values out of the conversation.

**It prevents accidents, not attacks.** It stops an assistant from asking for a secret in the chat or printing one by mistake. It doesn't protect your secrets from an assistant that has been hijacked, for example by instructions hidden in a web page: see [Limits](#limits).

## Install

```bash
pi install npm:@nat-e/pi-secrets
```

## Tools

| Tool | What it does |
|---|---|
| `ask_secret` | Asks you for a secret in a masked dialog and keeps it in memory until the session ends. |
| `show_secret` | Shows you a stored secret, or the output of a command that prints one, in a private dialog, and copies it to the clipboard. |
| `load_secrets` | Runs a command that prints secrets, such as `sops decrypt --output-type json secrets.yaml`, and stores them. Only their names reach the assistant. Reads JSON, dotenv or raw output. |
| `run_with_secrets` | Runs a shell command with the stored secrets as `$NAME` environment variables. |

How it keeps values out of the conversation:

- Secrets live in memory until the session ends. The extension doesn't write them to disk.
- Every stored value of at least 4 characters is replaced with `[secret:NAME]` in the result of every tool, both for the assistant and in Pi's session file.
- Common ways to decrypt with `sops`, `age` and `chezmoi` are blocked in `bash` and `run_with_secrets`, to steer the assistant to `load_secrets`.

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
