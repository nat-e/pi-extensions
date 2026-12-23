---
name: secrets
description: "Enter, show or use passwords, API keys and tokens without putting their values into the conversation."
---

Use the secrets tools (`ask_secret`, `show_secret`, `load_secrets`, `run_with_secrets`); never ask for secret values in chat.

- `ask_secret` opens a masked dialog; Enter submits.
- `show_secret` displays a stored value or command output privately, copies it to the clipboard, and closes on Enter.
- `load_secrets` runs a decryption command, such as `sops decrypt --output-type json secrets.yaml`, stores the values and returns only their names. It opens no dialog, so it works without interactive Pi.
- `run_with_secrets` runs a command with the stored secrets as `$NAME`.
- `show_secret`, `load_secrets` and `run_with_secrets` run commands without asking the user, with every stored secret in their environment.
- Dialogs require interactive Pi; a subagent's dialogs open in the user's terminal. Clipboard history and terminal recording may retain displayed values.
- A main agent and its subagents share stored secrets. To hand a secret to a subagent, store it, then pass only its `$NAME`, never the value.
- Nothing is preloaded from disk; only secrets entered, shown or loaded in the current session or its subagents live in memory until the main session closes, and exact values of at least 4 characters are redacted from tool outputs.
- Decryption commands (such as `sops decrypt` or `age -d`) are blocked in `bash` and `run_with_secrets`: use `load_secrets`. This catches only common, direct calls: never print decrypted secrets with other tools either. Do not print encoded or partial secrets, which redaction misses.

If the tools or required UI are unavailable, explain what is missing. Never request a secret in chat.
