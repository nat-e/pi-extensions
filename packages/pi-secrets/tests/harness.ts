import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";

/** A tool's result, as the extension returns it. */
export interface Result {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}
/** A tool's result, as Pi's `tool_result` event carries it. */
export interface ToolResult extends Result {
  details?: unknown;
  structuredContent?: unknown;
}
type Execute = (
  toolCallId: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  onUpdate: undefined,
  ctx: ExtensionContext,
) => Promise<Result>;
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

/** Returns a shell command that prints whether `$name` holds `value`, without printing the value. */
export function holds(name: string, value: string): string {
  return `[ "$${name}" = '${value}' ] && echo yes || echo no`;
}

/** Records clipboard copies in `copies`, leaving the user's clipboard alone until `restore` runs. */
export function recordCopies(): { copies: string[]; restore(): void } {
  const copies: string[] = [];
  const display = process.env.WAYLAND_DISPLAY;
  // Linux copies only with a display.
  process.env.WAYLAND_DISPLAY ??= "test";
  const execFile = mock.method(
    childProcess,
    "execFile",
    (_file: string, _args: string[], _options: unknown, done: () => void) => {
      setImmediate(done);
      const end = (value: string) => {
        copies.push(value);
      };
      return { stdin: { on: () => {}, end } };
    },
  );
  // Updates the extension's named import of execFile.
  syncBuiltinESMExports();

  return {
    copies,
    restore() {
      execFile.mock.restore();
      syncBuiltinESMExports();
      if (display === undefined) delete process.env.WAYLAND_DISPLAY;
    },
  };
}

/** A secrets dialog opened in a {@link Terminal}. */
export interface Dialog {
  /** Returns the dialog's text, without styling. */
  text(): string;
  /** Types text, then presses Enter. */
  submit(text?: string): void;
  /** Removes the dialog without an answer, as Pi does on `/reload`. */
  remove(): void;
  /** The dialog's answer, once it closes. */
  closed: Promise<unknown>;
}

/** The UI of a main session: records dialogs and notifications. */
export class Terminal {
  /** Every dialog opened so far, including closed ones. */
  readonly dialogs: Dialog[] = [];
  /** The text of every notification. */
  readonly notifications: string[] = [];
  private readonly openDialogs = new Set<Dialog>();
  private readonly waiters: Array<() => void> = [];

  /** Returns the dialogs open now. */
  open(): Dialog[] {
    return [...this.openDialogs];
  }

  /** Resolves with the dialog opened in position `count`, once that many have opened. */
  async opened(count: number): Promise<Dialog> {
    while (this.dialogs.length < count) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    return this.dialogs[count - 1];
  }

  /** The parts of Pi's UI the extension uses. */
  readonly ui = {
    notify: (message: string) => {
      this.notifications.push(message);
    },
    custom: <T>(
      factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: T) => void) => Component,
    ): Promise<T> => {
      const plain = (_color: string, text: string) => text;
      const theme = { fg: plain, bg: plain, bold: (text: string) => text };
      const tui = { terminal: { rows: 40 }, requestRender: () => {} };
      const keybindings = { matches: () => false };
      let finish = (_result: T) => {};
      const closed = new Promise<T>((resolve) => {
        finish = resolve;
      });
      const dialog: Dialog = {
        closed,
        // Like Pi, disposes the component once, whether the dialog closes or is removed.
        remove: () => {
          if (this.openDialogs.delete(dialog)) component.dispose();
        },
        text: () => component.render(80).join("\n"),
        submit: (text) => {
          if (text) component.handleInput(text);
          component.handleInput("\n");
        },
      };
      const component = factory(tui, theme, keybindings, (result) => {
        dialog.remove();
        finish(result);
      });
      this.dialogs.push(dialog);
      this.openDialogs.add(dialog);
      for (const wake of this.waiters.splice(0)) wake();
      return closed;
    },
  };
}

interface Component {
  render(width: number): string[];
  handleInput(data: string): void;
  dispose(): void;
}

interface AgentOptions {
  /** The UI the session runs in, if any. */
  terminal?: Terminal;
  /** Defaults to "tui" with a terminal, "print" without. */
  mode?: ExtensionContext["mode"];
  cwd?: string;
}
interface ChildOptions extends AgentOptions {
  /** The session ID of the parent, or a fork's file path. */
  parent?: string;
}

/** A session running its own instance of the extension, as Pi runs one per agent. */
export class Agent {
  readonly id = randomUUID();
  private readonly tools = new Map<string, Execute>();
  private readonly handlers = new Map<string, Handler[]>();
  private readonly ctx: ExtensionContext;

  constructor(options: ChildOptions = {}) {
    const pi = {
      on: (event: string, handler: Handler) => {
        this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
      },
      registerTool: (tool: { name: string; execute: Execute }) => {
        this.tools.set(tool.name, tool.execute);
      },
    };
    // The extension calls only `on` and `registerTool`.
    extension(pi as unknown as ExtensionAPI);
    // The extension reads only these fields of the context.
    this.ctx = {
      cwd: options.cwd ?? process.cwd(),
      mode: options.mode ?? (options.terminal ? "tui" : "print"),
      hasUI: options.terminal !== undefined,
      ui: options.terminal?.ui,
      sessionManager: {
        getSessionId: () => this.id,
        getHeader: () => ({ type: "session", id: this.id, parentSession: options.parent }),
      },
    } as unknown as ExtensionContext;
  }

  /** Starts a main session, in print mode unless given a terminal or a mode. */
  static main(options: AgentOptions = {}): Agent {
    return new Agent(options).start();
  }

  /** Starts a subagent of this session. */
  subagent(): Agent {
    return new Agent({ parent: this.id, cwd: this.ctx.cwd }).start();
  }

  /** Emits session_start. */
  start(): this {
    this.emit({ type: "session_start", reason: "startup" });
    return this;
  }

  /** Emits session_shutdown. */
  end(): void {
    this.emit({ type: "session_shutdown", reason: "quit" });
  }

  /** Calls one of the extension's tools. */
  call(tool: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Result> {
    const execute = this.tools.get(tool);
    if (!execute) throw new Error(`No tool ${tool}`);
    return execute(/* toolCallId= */ "call", params, signal, /* onUpdate= */ undefined, this.ctx);
  }

  /** Stores a secret with load_secrets. */
  async load(name: string, value: string): Promise<Result> {
    return this.call("load_secrets", { command: `printf %s '${value}'`, format: "raw", name });
  }

  /** Runs a command with run_with_secrets and returns the output the agent sees, after the exit code line. */
  async run(command: string): Promise<string> {
    const result = this.finalResult(await this.call("run_with_secrets", { command }));
    return result.content[0].text.replace(/^Exit code: \d+\n/, "").trim();
  }

  /** Returns a tool's text output as the agent would see it, once the extension hid the secrets. */
  seen(text: string): string {
    const { content } = this.finalResult({ content: [{ type: "text", text }], isError: false });
    return content[0].text;
  }

  /** Returns a tool's result as Pi gives it to the agent and saves it, once the extension's tool_result handler ran. */
  finalResult(result: ToolResult): ToolResult {
    const final = { ...result };
    let changes: Partial<ToolResult> | undefined;
    try {
      // The extension has one tool_result handler, and Pi's types check that it returns such changes.
      [changes] = this.emit({ type: "tool_result", ...result }) as Array<Partial<ToolResult> | undefined>;
    } catch {
      // Pi reports a handler's error to the user, then uses the result unchanged.
    }
    if (!changes) return final;
    // Pi drops structured content when a handler returns content without it, and ignores undefined fields.
    if (changes.content !== undefined) delete final.structuredContent;
    const defined = Object.entries(changes).filter(([, value]) => value !== undefined);
    return Object.assign(final, Object.fromEntries(defined));
  }

  private emit(event: { type: string; [field: string]: unknown }): unknown[] {
    return (this.handlers.get(event.type) ?? []).map((handler) => handler(event, this.ctx));
  }
}
