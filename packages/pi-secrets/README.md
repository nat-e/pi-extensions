# @nat-e/pi-secrets

Lets [Pi](https://pi.dev) use passwords, API keys and tokens without their values ever entering the conversation.

## Install

```bash
pi install npm:@nat-e/pi-secrets
```

## Tools

| Tool | What it does |
|---|---|
| `ask_secret` | Asks you for a secret in a masked dialog and keeps it in memory for this session. |
| `show_secret` | Shows you a stored secret, or the output of a command that prints one, in a private dialog, and copies it to the clipboard. |
| `load_secrets` | Runs a command that prints secrets, such as `sops decrypt --output-type json secrets.yaml`, and stores them. Only their names reach the assistant. Reads JSON, dotenv or raw output. |
| `run_with_secrets` | Runs a shell command with the stored secrets as `$NAME` environment variables. |

The assistant never sees the values:

- Secrets live in memory for the current session only. Nothing is read from or written to disk.
- Every stored value is replaced with `[secret:NAME]` in the output of every tool.
- Decrypting with `sops`, `age`, `chezmoi decrypt` or `chezmoi cat` is blocked in `bash` and `run_with_secrets`, so decrypted output can't reach the assistant. Use `load_secrets` instead.

`ask_secret` and `show_secret` open dialogs, so they need Pi's interactive mode. `load_secrets` opens none, so subagents can use it.

Copying uses `pbcopy` on macOS and `wl-copy`, `xclip` or `xsel` on Linux.

Redaction only catches exact values: encoded or partial secrets in an output stay visible. Clipboard history and terminal recordings can keep the values you display.

## Skill

The `secrets` skill tells the assistant to use these tools and never to ask for a secret in the chat.
