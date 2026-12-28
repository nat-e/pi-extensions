# @nat-e/pi-mcp-skills

[![npm version](https://img.shields.io/npm/v/@nat-e/pi-mcp-skills)](https://www.npmjs.com/package/@nat-e/pi-mcp-skills)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/nat-e/pi-extensions/blob/main/LICENSE)
[![CI](https://github.com/nat-e/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/nat-e/pi-extensions/actions/workflows/ci.yml)

Adds skills served by your MCP servers to [Pi](https://pi.dev).

MCP servers can serve [Agent Skills](https://agentskills.io) next to their tools, through the MCP skills extension [`io.modelcontextprotocol/skills`](https://github.com/modelcontextprotocol/ext-skills) ([SEP-2640](https://modelcontextprotocol.io/seps/2640-skills-extension)). Pi doesn't read them yet. With this package, the skills of the MCP servers you have set up in Pi are normal Pi skills: Pi lists them, the model loads them when they fit the task, and you can load one with `/skill:<name>`.

**A connected server can give Pi instructions.** Skills load without asking you, and a skill can tell the model to run commands or scripts on your machine. Only add servers you trust. See [Trust](#trust).

![Demo of @nat-e/pi-mcp-skills listing two skills of an MCP server, then Pi loading one with its supporting file to write release notes](https://raw.githubusercontent.com/nat-e/pi-extensions/main/packages/pi-mcp-skills/docs/demo.gif)

## Install

```bash
pi install npm:@nat-e/pi-mcp-skills
```

Try it for one session without installing:

```bash
pi -e npm:@nat-e/pi-mcp-skills
```

With `-e`, subagents may run without the extension and can't load these skills. Install it to use them there.

Requires Pi 1.0 or newer. There is nothing to configure: it uses the servers from `~/.pi/agent/mcp.json`, from `.pi/mcp.json` in projects you trust, and from other extensions, by [Pi's own rules](https://pi.dev/docs/latest/mcp). Run `/reload` after you add a server or sign in to one.

## Try it

Start Pi, or run `/reload`. The skills of your servers are in Pi's list of skills. Describe a task that fits one, or load it yourself:

```text
/skill:linear-triage the issues from this week
```

## Names

A skill's name starts with its server's name in your configuration. The skill `triage` of the server `linear` is `linear-triage`.

- Names have only lowercase letters, digits and hyphens, so the server `My_Server` gives `my-server-triage`.
- If two skills would get the same name, both get their longer path, such as `acme-billing-refunds` and `acme-support-refunds`, or a short code at the end. So does a name longer than 64 characters.
- If you have a skill of your own with the same name, Pi keeps yours and shows a warning.

## How it works

1. **At startup and on `/reload`**, it connects to each server and asks for its list of skills. It downloads none of their files. Pi gets a placeholder `SKILL.md` for each skill, with only its name and description.
2. **When a skill is first used**, through `/skill:<name>` or because the model opens its files, it downloads the `SKILL.md` and all supporting files, so that relative links and scripts work.
3. **Every file is checked** against the size and SHA-256 digest that the server listed, and the frontmatter of the `SKILL.md` against the listed one. If something differs, it asks the server for the skill's current version once. If that doesn't match either, the skill isn't loaded and you see why. The model never gets unchecked content or a placeholder instead of the skill.

It works in the terminal, in `pi --print` and in subagents. Subagents in the same Pi process use the list of their parent.

Pi doesn't share its connections with extensions, so this one opens its own and closes them right after listing or loading. **Local (stdio) servers therefore start a second time** for a moment at startup, and again when a skill is downloaded. A `!command` in `headers` or `env` runs again too.

## Sign-in

Pi handles sign-in. This extension never opens a sign-in page and never renews a token.

| Server | What happens |
|---|---|
| Needs no sign-in, or has credentials in `headers` or `auth` | It connects with those. |
| Signed in with `/mcp` | It uses the access token that Pi saved in `~/.pi/agent/mcp-auth.json`, which it only reads. |
| The token has expired | It waits up to 3 seconds for Pi to renew it, then skips the server. Run `/reload` later. |
| Not signed in | It skips the server. Sign in with `/mcp`, then run `/reload`. |

A token is only sent to the server name and URL it was saved for. Redirects to another origin are refused, and tokens and headers are never logged.

Pi doesn't document the format of `mcp-auth.json` for extensions. If it changes, the servers that need it are skipped until this extension is updated, and the others keep working.

## Limits

- **5 seconds to list skills.** Servers are asked at the same time, and Pi waits for them when it starts. The skills of a slower one are missing until `/reload`.
- **100 skills per server.**
- **512 files and 16 MiB per skill**, the limits of the MCP extension.
- **No generated skills.** Some servers mark a skill's content as `dynamic`, without digests, so it can't be checked.
- **No changes during a session.** New skills and changed descriptions show up on `/reload`. The content of a skill is current when it's first loaded.
- **Not every server offers its skills to Pi's default protocol version.** Some list them only on MCP `2026-07-28`. For those, set [`"protocol": "2026-07-28"`](https://pi.dev/docs/latest/mcp#protocol-versions) in the server's entry in `mcp.json`.

You see a notice when a server's skills are missing or one of its skills is skipped. Servers without skills are skipped silently.

## Trust

Adding an MCP server lets it write to your model's context. With this extension, that includes instructions the model follows, and scripts it can run with the tools you gave it.

- **Nothing asks you first.** Neither Pi nor this extension asks before a skill loads or before the model runs a command. The MCP extension's specification wants hosts to ask before a skill leads to running code. If you want that, use a permission extension or [a container](https://pi.dev/docs/latest/containerization).
- **The checks don't make a server trustworthy.** The digests come from the server too. They catch broken, outdated or swapped files, not a bad skill.
- **Skills get no extra permissions.** Of the frontmatter, only `name`, `description`, `license`, `compatibility` and `disable-model-invocation` are kept. Fields such as `allowed-tools` are dropped.
- **The model sees where a skill comes from.** Each loaded `SKILL.md` starts with the name of its server.
- **Files stay in their folder.** Names, URIs and paths are checked before anything is written.

## Files

Each session keeps its skills in its own folder, `~/.pi/agent/mcp-skills/<session>/<server>/<name>/`, readable only by you. Its subagents share it. Sessions never use or change each other's files. Saved files are checked again each time a tool uses them.

The folder is deleted when the session ends, so don't keep your own files in it. If you resume the session, the skills download again when they're used. Folders that a crash left behind are deleted after 30 days.

`pi --no-mcp`, or turning off Pi's built-in MCP support, turns this extension off too.
