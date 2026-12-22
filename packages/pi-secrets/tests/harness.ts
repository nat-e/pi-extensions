import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";

export interface Result {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}
type Execute = (
  toolCallId: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  onUpdate: undefined,
  ctx: ExtensionContext,
) => Promise<Result>;
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

/** A secrets dialog open in a {@link Terminal}. */
export interface Dialog {
  /** The dialog's text, without styling. */
  text(): string;
  /** Types text, then presses Enter. */
  submit(text?: string): void;
  /** Settles when the dialog closes. */
  closed: Promise<unknown>;
}

/** The UI of a main session: records dialogs and notifications. */
export class Terminal {
  readonly dialogs: Dialog[] = [];
  readonly notifications: string[] = [];
  private readonly waiters: Array<() => void> = [];

  /** The dialogs open now. */
  open(): Dialog[] {
    return this.dialogs.filter((dialog) => !(dialog as OpenDialog).isClosed);
  }

  /** Resolves once `count` dialogs have opened in total. */
  async opened(count: number): Promise<Dialog> {
    while (this.dialogs.length < count) await new Promise<void>((resolve) => this.waiters.push(resolve));
    return this.dialogs[count - 1];
  }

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
      const dialog: OpenDialog = {
        isClosed: false,
        closed,
        text: () => component.render(80).join("\n"),
        submit: (text) => {
          if (text) component.handleInput(text);
          component.handleInput("\n");
        },
      };
      const component = factory(tui, theme, keybindings, (result) => {
        dialog.isClosed = true;
        component.dispose();
        finish(result);
      });
      this.dialogs.push(dialog);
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
interface OpenDialog extends Dialog {
  isClosed: boolean;
}

interface AgentOptions {
  /** The session ID of the parent, or a fork's file path. */
  parent?: string;
  /** Defaults to "tui" for a session with a terminal, "print" otherwise. */
  mode?: ExtensionContext["mode"];
  terminal?: Terminal;
  cwd?: string;
}

/** A session running its own instance of the extension, as Pi runs one per agent. */
export class Agent {
  readonly id = randomUUID();
  private readonly tools = new Map<string, Execute>();
  private readonly handlers = new Map<string, Handler[]>();
  private readonly ctx: ExtensionContext;

  constructor(options: AgentOptions = {}) {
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
    const mode = options.mode ?? (options.terminal ? "tui" : "print");
    // The extension reads only these fields of the context.
    this.ctx = {
      cwd: options.cwd ?? process.cwd(),
      mode,
      hasUI: mode === "tui" || mode === "rpc",
      ui: options.terminal?.ui,
      sessionManager: {
        getSessionId: () => this.id,
        getHeader: () => ({ type: "session", id: this.id, parentSession: options.parent }),
      },
    } as unknown as ExtensionContext;
  }

  /** Starts a main session, with a terminal unless `mode` says otherwise. */
  static main(options: Omit<AgentOptions, "parent"> = {}): Agent {
    return new Agent(options).start();
  }

  /** Starts a subagent of this session. */
  subagent(): Agent {
    return new Agent({ parent: this.id, cwd: this.ctx.cwd }).start();
  }

  start(): this {
    this.emit({ type: "session_start", reason: "startup" });
    return this;
  }

  end(): void {
    this.emit({ type: "session_shutdown", reason: "quit" });
  }

  call(tool: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Result> {
    const execute = this.tools.get(tool);
    if (!execute) throw new Error(`No tool ${tool}`);
    return execute("call", params, signal, /* onUpdate= */ undefined, this.ctx);
  }

  /** Stores a secret with load_secrets. */
  async load(name: string, value: string): Promise<Result> {
    return this.call("load_secrets", { command: `printf %s '${value}'`, format: "raw", name });
  }

  /** Runs a command with run_with_secrets and returns its output, after the exit code line. */
  async run(command: string): Promise<string> {
    const result = await this.call("run_with_secrets", { command });
    return result.content[0].text.replace(/^Exit code: \d+\n/, "").trim();
  }

  /** Returns a tool's text output as the agent would see it, once the extension hid the secrets. */
  seen(text: string): string {
    const event = { type: "tool_result", content: [{ type: "text", text }] };
    const results = this.emit(event) as Array<{ content: Array<{ text: string }> } | undefined>;
    return results.find((result) => result)?.content[0].text ?? text;
  }

  private emit(event: { type: string; [field: string]: unknown }): unknown[] {
    return (this.handlers.get(event.type) ?? []).map((handler) => handler(event, this.ctx));
  }
}
