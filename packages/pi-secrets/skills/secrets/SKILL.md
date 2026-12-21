---
name: secrets
description: "Enter, show or use passwords, API keys and tokens without putting their values into the conversation."
---

Use the secrets tools (`ask_secret`, `show_secret`, `load_secrets`, `run_with_secrets`); never ask for secret values in chat.

- `ask_secret` opens a masked dialog; Enter submits.
- `show_secret` displays a stored value or command output privately, copies it to the clipboard, and closes on Enter. Commands run without another confirmation.
- `load_secrets` runs a decryption command, such as `sops decrypt --output-type json secrets.yaml`, stores the values and returns only their names. It opens no dialog, so subagents can use it.
- `run_with_secrets` runs a command with the stored secrets as `$NAME`.
- Dialogs require interactive Pi; subagents must ask their parent to handle `ask_secret` and `show_secret`. Clipboard history and terminal recording may retain displayed values.
- Nothing is preloaded from disk; only secrets entered, shown or loaded in the current session live in memory until the session closes, and those values are redacted from tool outputs.
- Decryption (`sops -d`/`decrypt`/`exec-env`/`exec-file`, `age -d`, `chezmoi decrypt`/`cat`) is blocked in `bash` and `run_with_secrets`: use `load_secrets`. Redaction only catches exact values: do not print encoded or partial secrets.

If the tools or required UI are unavailable, explain what is missing. Never request a secret in chat.
