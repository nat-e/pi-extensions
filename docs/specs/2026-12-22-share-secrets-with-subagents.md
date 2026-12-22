# Share secrets with subagents

**Status:** Approved  
**Date:** 2026-12-22

## Goal & Outcome

Today each subagent has its own empty list of secrets and can't open a dialog, so it can't use a secret its parent stored or ask you for one.

After this change, a main agent and its subagents share one set of secrets. A secret stored by one is usable by the others as `$NAME`, and hidden from the output of all of them. When a subagent calls `ask_secret` or `show_secret`, the dialog opens in your terminal.

## Scope & Non-Goals

- **In scope:** subagents that run in the same Pi process as their parent, such as those of `@gotgenes/pi-subagents`.
- **Out of scope:**
  - Subagents in separate processes. They keep their own list, as today, and can use `load_secrets`.
  - Marking single secrets as shared or private.
  - Giving agents the secrets tools. Each agent's `tools:` list decides that, outside this package.

## Architecture & Boundaries

A new module, `packages/pi-secrets/src/vault.ts`, owns the stored secrets, their redaction, and access to the terminal. `src/index.ts` keeps the tools, the dialog's look, and the block on decryption commands. It depends on `vault.ts`, never the reverse. Neither depends on a subagents package.

```mermaid
flowchart LR
  subgraph process[One Pi process]
    M[Main agent's extension] --> V[(Vault)]
    S1[Subagent A's extension] --> V
    S2[Subagent B's extension] --> V
    V -->|one dialog at a time| T[Main agent's terminal]
  end
  V -->|"$NAME in the environment"| C[run_with_secrets commands]
```

Pi evaluates the extension separately for each agent, so module variables aren't reliably shared. The open vaults live on `globalThis`, under a `Symbol.for` key, indexed by session ID.

**Finding the vault.** When a session starts, or first uses the extension if Pi announced no start, as in some SDK sessions:
- If its header's `parentSession` is the ID of a session in an open vault, it joins that vault. Its own ID then leads there too, so nested subagents would join it as well.
- Otherwise it opens its own. This covers main sessions, forks (whose `parentSession` is a file path) and subagents in separate processes. An empty ID never matches.

**Closing it.** Only the session that opened a vault closes it. Closing erases the stored secrets, closes its dialogs and refuses new secrets. Every session keeps hiding the old values, even after it ends: a stopped agent's command can still be finishing. A subagent that ends just leaves.

```mermaid
sequenceDiagram
  actor U as You
  participant M as Main agent
  participant V as Vault
  participant S as Subagent
  M->>V: session starts, opens the vault
  S->>V: session starts, joins its parent's vault
  S->>V: ask_secret API_KEY
  V->>U: dialog "Requested by a subagent"
  U-->>V: value
  V-->>S: "$API_KEY is available"
  S->>V: run_with_secrets ./deploy.sh
  V-->>S: output with values hidden
  Note over S,V: subagent ends, secrets stay
  Note over M,V: main session ends, secrets erased
```

## Data Model & Interfaces

`vault.ts` exports:

```ts
/** Outcome of storing a value: "replaced" if its name had a different one, "closed" if the main session has ended. */
export type StoreResult = "stored" | "replaced" | "closed";

/** Secrets shared by a main session and its subagents in the same process. */
export interface Vault {
  /** Stores a value under a name and hides it from outputs. Does nothing once closed. */
  store(name: string, value: string): StoreResult;
  get(name: string): string | undefined;
  /** Every stored secret, as environment variables. */
  env(): Record<string, string>;
  /**
   * Replaces every value ever stored with `[secret:NAME]`, in text or in any text inside a JSON value. Returns the same
   * object when nothing changed.
   */
  scrub(text: string): string;
  scrub(value: JsonValue): JsonValue;
  /** Whether dialogs can open: the vault is open and its main session runs in the terminal app (`ctx.mode` is "tui"). */
  readonly hasTerminal: boolean;
  /**
   * Runs `show` with the terminal's UI once earlier dialogs have closed, even if one of them failed.
   * The signal given to `show` aborts when the caller's does or when the vault closes.
   * Returns undefined without running `show` if there is no terminal, or if that signal aborts while waiting.
   */
  withTerminal<T>(
    show: (ui: ExtensionUIContext, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  /** Shows the user an error the agent must not see. Does nothing if the main session has no UI. */
  notifyError(message: string): void;
}

/** One session's place in a vault. */
export interface Membership {
  vault: Vault;
  /** Whether the vault belongs to a parent session. */
  joined: boolean;
  /** Leaves the vault, and closes it if this session opened it. */
  leave(): void;
}

/** Joins the parent session's vault, or opens a new one. */
export function enterVault(ctx: ExtensionContext): Membership;
```

`vault.ts` also exports the minimum length for hiding a value, which `load_secrets` needs for its warning about short secrets.

The tools keep their names and parameters. Their behavior changes as follows:

| Case | Result |
|---|---|
| Subagent calls `ask_secret` or `show_secret`, and the main session has a terminal | The dialog opens there, with "Requested by a subagent" above the reason |
| The main session has no terminal (`pi -p`, RPC mode) | Error: dialogs need an interactive Pi session. It no longer says to ask the parent. |
| A dialog is already open | The next one waits. `show_secret` copies to the clipboard only when its own dialog opens. |
| The subagent is stopped while its dialog is open or waiting | The dialog closes or never opens; nothing is stored |
| A name gets a different value | The new value wins for every agent. `ask_secret`, `show_secret` and `load_secrets` name each secret they replaced. The old value stays hidden. |
| The main session ends before the secret is stored | Error: the main session has ended and nothing was stored. A dialog still open or waiting is cancelled instead. |
| Pi removes a dialog without an answer, as on `/reload` | Same as cancelling: nothing is stored |
| `load_secrets` fails in a subagent | You see the command's error in your terminal; the subagent only learns that it failed |

The skill, the tool descriptions and the README explain sharing, and that agents pass each other only the `$NAME`, never the value.

## Key Decisions & Assumed Defaults

**Decisions:**
- **Access:** any subagent whose `tools:` includes `run_with_secrets` can use every shared secret. It's simpler than marking secrets one by one, and you control it per agent. The cost: a subagent tricked by a malicious page could send a secret out, as the main agent could today.
- **One vault per main session, not per process:** unrelated sessions hosted in one process stay apart, and a vault's owner is always clear.
- **Our own dialog queue:** Pi stacks overlapping dialogs and gives focus to the newest, so you could type a secret into the wrong one.
- **Testing:** automated tests cover dialogs and the queue, an eval covers a real subagent, and one check by hand in tmux covers the terminal. A permanent tmux eval would be slow and break when the layout changes.

**Assumed defaults** *(overrule during review)*:
- **Dialogs open at once,** even while you're typing in the chat.
- **Dialogs say "a subagent", not which one:** Pi gives the extension no reliable way to find the agent's name.
- **Values stay hidden after the sessions end,** as a subagent's last command may still be finishing. Otherwise its output could save a secret to its session file.
- **A subagent's `load_secrets` errors appear in your terminal.** Today they are lost.
- **`/new`, `/resume`, `/fork` and `/reload` erase secrets,** as today. `@gotgenes/pi-subagents` also ends its subagents then.

## Acceptance Criteria (Test Gate)

**Automated tests** (`packages/pi-secrets/tests/`), with a main session and subagent sessions simulated by separate instances of the extension:
- [ ] A secret stored by the main agent works in a subagent's `run_with_secrets`, and the reverse.
- [ ] Each agent's tool results hide secrets stored by the other, including a value that was later replaced.
- [ ] Secrets survive the end of a subagent and are gone after the main session ends. A subagent still finishing then has no secrets in its commands, but keeps hiding their values.
- [ ] Two unrelated main sessions don't share secrets. Neither does a fork or a session whose parent isn't in the process.
- [ ] A subagent's `ask_secret` opens in the main session's UI, says a subagent asked, and stores the value.
- [ ] Two dialogs requested together open one after the other. Stopping the agent whose dialog is waiting removes it, and the next one still opens.
- [ ] Stopping the agent, or ending the main session, closes a dialog that is already open and stores nothing.
- [ ] A waiting `show_secret` leaves the clipboard alone until its dialog opens.
- [ ] Without a terminal, including in RPC mode, `ask_secret` and `show_secret` return the error, and `show_secret` doesn't run its command.
- [ ] Replacing a value with a different one is reported; storing the same value again isn't.

**Eval** (`packages/pi-secrets/evals/`), one new case. It runs in a temporary Pi config folder holding only this worktree's `pi-secrets`, `@gotgenes/pi-subagents` (pinned in `devDependencies`), a test agent and a link to your Pi login. Sessions are saved in a temporary folder too:
- [ ] The main agent calls `load_secrets` for `DB_PASSWORD`, and a real subagent runs `./deploy.sh` and gets "deploy ok". The test agent has `run_with_secrets` but not `load_secrets`, so it can only pass through sharing. It fails on today's code.
- [ ] The leak and decryption checks also read the subagent's saved session.
- [ ] The existing 7 cases run without the subagents package, as today, and still pass with the skill.

**By hand, in tmux:**
- [ ] Two background subagents call `ask_secret` at once. Both dialogs appear in turn, and each value reaches the right name.

**High-risk areas (human diff check required):** `vault.ts`: joining, closing and redaction.
