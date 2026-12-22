import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

/** The shortest value hidden from outputs; shorter ones would hide common words. */
export const MIN_SCRUB_LENGTH = 4;
// Lines of a multi-line value, such as a PEM key, stay hidden when an output reflows it.
const MIN_LINE_SCRUB_LENGTH = 16;

/** Secrets shared by a main session and its subagents in the same process. */
export interface Vault {
  /** Stores a value under a name and hides it from outputs. Tells whether it replaced a different value. Does nothing once closed. */
  store(name: string, value: string): { replaced: boolean };
  get(name: string): string | undefined;
  /** Every stored secret, as environment variables. */
  env(): Record<string, string>;
  /** Replaces every value ever stored with `[secret:NAME]`, in text or in any text inside a JSON value. */
  scrub<T extends JsonValue>(value: T): T;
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

// Pi evaluates the extension once per session, so module variables aren't shared: the open vaults live on
// globalThis, under the ID of every session in them. Change the key's version when SharedVault changes shape.
const REGISTRY_KEY = Symbol.for("@nat-e/pi-secrets/vaults/v1");
const registry = sharedRegistry();

function sharedRegistry(): Map<string, SharedVault> {
  const global = globalThis as { [REGISTRY_KEY]?: Map<string, SharedVault> };
  global[REGISTRY_KEY] ??= new Map();
  return global[REGISTRY_KEY];
}

/** Joins the parent session's vault, or opens a new one. */
export function enterVault(ctx: ExtensionContext): Membership {
  const id = ctx.sessionManager.getSessionId();
  // A fork's parentSession is a file path, which never matches a session ID.
  const parentId = ctx.sessionManager.getHeader()?.parentSession;
  const parentVault = parentId ? registry.get(parentId) : undefined;
  const vault = parentVault ?? new SharedVault(ctx);
  if (id) registry.set(id, vault);
  vault.members++;

  let left = false;
  return {
    vault,
    joined: parentVault !== undefined,
    leave() {
      if (left) return;
      left = true;
      if (registry.get(id) === vault) registry.delete(id);
      if (!parentVault) vault.close();
      vault.members--;
      if (vault.closed && vault.members === 0) vault.forget();
    },
  };
}

class SharedVault implements Vault {
  members = 0;
  closed = false;
  private readonly values = new Map<string, string>();
  // Every value stored stays hidden, even after its name gets a new value.
  private readonly hidden = new Map<string, string>();
  private pattern: RegExp | undefined;
  // Set only while the main session is open: its context throws once stale.
  private owner: ExtensionContext | undefined;
  private readonly closing = new AbortController();
  // Settles once every dialog requested so far has closed.
  private queue: Promise<void> = Promise.resolve();

  constructor(owner: ExtensionContext) {
    this.owner = owner;
  }

  get hasTerminal(): boolean {
    return this.owner?.mode === "tui";
  }

  store(name: string, value: string): { replaced: boolean } {
    if (this.closed) return { replaced: false };
    const previous = this.values.get(name);
    this.values.set(name, value);
    const lines = value.includes("\n")
      ? value
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length >= MIN_LINE_SCRUB_LENGTH)
      : [];
    for (const part of [value, ...lines]) {
      if (part.length >= MIN_SCRUB_LENGTH) this.hidden.set(part, name);
    }
    this.pattern = undefined;
    return { replaced: previous !== undefined && previous !== value };
  }

  get(name: string): string | undefined {
    return this.values.get(name);
  }

  env(): Record<string, string> {
    return Object.fromEntries(this.values);
  }

  scrub<T extends JsonValue>(value: T): T {
    if (this.hidden.size === 0) return value;
    return this.scrubJson(value) as T;
  }

  async withTerminal<T>(
    show: (ui: ExtensionUIContext, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    if (!this.hasTerminal) return undefined;
    const stop = signal ? AbortSignal.any([signal, this.closing.signal]) : this.closing.signal;

    // This dialog's turn ends after the previous one's, even if it stops waiting early.
    const previous = this.queue;
    let finish = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.queue = previous.then(() => finished);
    try {
      await untilAborted(previous, stop);
      const ui = this.owner?.ui;
      if (stop.aborted || !ui) return undefined;
      return await show(ui, stop);
    } finally {
      finish();
    }
  }

  notifyError(message: string): void {
    if (this.owner?.hasUI) this.owner.ui.notify(message, "error");
  }

  /** Erases the stored secrets, closes the dialogs and refuses new secrets. Values stay hidden. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.values.clear();
    this.closing.abort();
    this.owner = undefined;
    for (const [id, vault] of registry) {
      if (vault === this) registry.delete(id);
    }
  }

  /** Drops the hidden values, once no session can produce output with them. */
  forget(): void {
    this.hidden.clear();
    this.pattern = undefined;
  }

  // One pass, longest value first, so a value never matches inside another's placeholder.
  private scrubText(text: string): string {
    if (this.hidden.size === 0 || text.length < MIN_SCRUB_LENGTH) return text;
    this.pattern ??= new RegExp(
      [...this.hidden.keys()]
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp)
        .join("|"),
      "g",
    );
    return text.replace(this.pattern, (match) => `[secret:${this.hidden.get(match)}]`);
  }

  // Returns the same object when nothing changed, so callers can tell.
  private scrubJson(value: JsonValue): JsonValue {
    if (typeof value === "string") return this.scrubText(value);
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      const next = value.map((item) => this.scrubJson(item));
      return next.some((item, index) => item !== value[index]) ? next : value;
    }
    let changed = false;
    const next: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      next[key] = this.scrubJson(item);
      if (next[key] !== item) changed = true;
    }
    return changed ? next : value;
  }
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Resolves when `promise` settles or `signal` aborts. */
function untilAborted(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    promise.then(done, done);
  });
}
