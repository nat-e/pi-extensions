import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { Readable } from "node:stream";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
  getShellConfig,
  isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  decodeKittyPrintable,
  matchesKey,
  renderFakeCursor,
  Text,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { enterVault, type Membership, MIN_SCRUB_LENGTH } from "./vault.ts";

type Request = {
  mode: "ask" | "show";
  name: string;
  reason?: string;
  value?: string;
  error?: boolean;
  /** Whether a subagent asked for the dialog. */
  subagent?: boolean;
};
type Answer = { value?: string; shown?: boolean; copied?: boolean; cancelled?: boolean };
type ShellResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
};
type Token = { text: string; quoted: boolean };
type Format = "json" | "dotenv" | "raw";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Variables that change which code later commands run, or where they connect. The list can't be complete. Names that
// commonly hold credentials, such as NPM_TOKEN or PIP_INDEX_URL, stay allowed.
const RESERVED_NAMES = new Set([
  // Shells and the system
  ...["PATH", "HOME", "SHELL", "USER", "LOGNAME", "PWD", "OLDPWD", "TMPDIR", "TERM"],
  ...["IFS", "ENV", "BASH_ENV", "ZDOTDIR", "CDPATH", "FPATH", "SHELLOPTS", "BASHOPTS"],
  ...["PS0", "PS1", "PS2", "PS3", "PS4", "PROMPT_COMMAND"],
  // Languages: options, startup files and library paths
  ...["NODE_OPTIONS", "NODE_PATH"],
  ...["PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "PYTHONUSERBASE"],
  ...["PERL5OPT", "PERL5LIB", "PERL5DB", "PERLLIB"],
  ...["RUBYOPT", "RUBYLIB"],
  ...["JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH"],
  // Proxies
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"],
  ...["http_proxy", "https_proxy", "all_proxy", "no_proxy"],
  // TLS trust
  ...["NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "SSL_CERT_FILE", "SSL_CERT_DIR"],
  ...["CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "SSLKEYLOGFILE"],
  // Programs that other commands start
  ...["EDITOR", "VISUAL", "PAGER", "BROWSER", "LESSOPEN", "LESSCLOSE"],
]);
const RESERVED_PREFIXES = [/^(LD|DYLD|GIT|BASH_FUNC|PI)_/, /^npm_config_/i];
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 100_000;
const SHELL_WRAPPERS = new Set(["sudo", "command", "exec", "env", "time", "nice", "nohup"]);
const SUBSHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const NO_TERMINAL = "Secret dialogs require an interactive Pi session.";
const MAIN_SESSION_ENDED = "The main session has ended; nothing was stored.";
const WITHHELD = "The stored secrets couldn't be hidden, so this output was withheld.";

function validateName(name: string): string | undefined {
  if (!NAME.test(name)) return "Use a valid environment variable name.";
  if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((prefix) => prefix.test(name))) {
    return "This variable changes how commands run or connect; choose another secret name.";
  }
  return undefined;
}

function splitShellCommands(command: string): Token[][] {
  const segments: Token[][] = [];
  let tokens: Token[] = [];
  let current = "";
  let inToken = false;
  let quoted = false;
  let quote: "'" | '"' | null = null;
  const quoteStack: ("'" | '"' | null)[] = [];

  const pushToken = () => {
    if (!inToken) return;
    tokens.push({ text: current, quoted });
    current = "";
    inToken = false;
    quoted = false;
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[++i];
      inToken = true;
      continue;
    }
    // Treat $(...) and `...` as separate command segments even inside double quotes.
    if (ch === "$" && command[i + 1] === "(") {
      pushSegment();
      quoteStack.push(quote);
      quote = null;
      i++;
      continue;
    }
    if (ch === "`") {
      pushSegment();
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      quoted = true;
      continue;
    }
    if (ch === "#") {
      if (!inToken) {
        while (i < command.length && command[i] !== "\n") i++;
        pushSegment();
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === ")") {
      pushSegment();
      if (quoteStack.length) quote = quoteStack.pop() ?? null;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&" || ch === "(") {
      pushSegment();
      if ((ch === "|" || ch === "&") && command[i + 1] === ch) i++;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    current += ch;
    inToken = true;
  }
  pushSegment();
  return segments;
}

function isDecryptCommand(command: string, depth = 0): boolean {
  if (depth > 3) return false;
  for (const segment of splitShellCommands(command)) {
    let idx = 0;
    while (idx < segment.length) {
      const word = segment[idx].text;
      if (!segment[idx].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        idx++;
        continue;
      }
      const cmd = basename(word);
      if (SHELL_WRAPPERS.has(cmd)) {
        idx++;
        while (idx < segment.length && segment[idx].text.startsWith("-")) idx++;
        continue;
      }
      if (cmd === "timeout") {
        idx += 2;
        continue;
      }
      break;
    }
    if (idx >= segment.length) continue;
    const cmd = basename(segment[idx].text);
    const args = segment.slice(idx + 1);

    if (SUBSHELLS.has(cmd)) {
      const cIdx = args.findIndex((t) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t.text));
      if (cIdx !== -1 && args[cIdx + 1] && isDecryptCommand(args[cIdx + 1].text, depth + 1)) return true;
      continue;
    }
    if (cmd === "sops") {
      for (const arg of args) {
        if (!arg.quoted && arg.text === "--") break;
        if (
          arg.text === "decrypt" ||
          arg.text === "exec-env" ||
          arg.text === "exec-file" ||
          arg.text === "--decrypt" ||
          /^-[a-zA-Z]*d[a-zA-Z]*$/.test(arg.text)
        )
          return true;
      }
    } else if (cmd === "age") {
      for (const arg of args) {
        if (!arg.quoted && arg.text === "--") break;
        if (arg.text === "--decrypt" || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(arg.text)) return true;
      }
    } else if (cmd === "chezmoi") {
      // Both print decrypted files. Only the subcommand counts, not a later word such as a commit message.
      const subcommand = args.find((t) => !t.text.startsWith("-"))?.text;
      if (subcommand === "decrypt" || subcommand === "cat") return true;
    }
  }
  return false;
}

// Use local clipboard programs: no secret arguments, files or terminal escape sequences.
async function copy(value: string, signal?: AbortSignal): Promise<boolean> {
  const commands: [string, string[]][] =
    process.platform === "darwin"
      ? [["/usr/bin/pbcopy", []]]
      : [
          ...(process.env.WAYLAND_DISPLAY ? [["wl-copy", []] as [string, string[]]] : []),
          ...(process.env.DISPLAY
            ? [
                ["xclip", ["-selection", "clipboard"]] as [string, string[]],
                ["xsel", ["--clipboard", "--input"]] as [string, string[]],
              ]
            : []),
        ];
  for (const [command, args] of commands) {
    if (signal?.aborted) return false;
    const copied = await new Promise<boolean>((resolve) => {
      const child = execFile(command, args, { timeout: 5000, maxBuffer: 4096, signal }, (error) => resolve(!error));
      child.stdin?.on("error", () => {});
      child.stdin?.end(value);
    });
    if (copied) return true;
  }
  return false;
}

// Reads a secrets command's output as [name, value] pairs. Errors never quote the output. A dotenv line without a value
// is skipped by number, not name: read as dotenv, a bare base64 secret such as c2VjcmV0= becomes a name.
// A value of only = signs is refused: with == padding, the secret would become a name with the value "=".
function parseSecrets(
  output: string,
  format: Format,
  name?: string,
  prefix?: string,
): { entries: [string, string][]; skipped: string[] } | { error: string } {
  const entries: [string, string][] = [];
  const skipped: string[] = [];
  const named = (key: string) => (prefix ? `${prefix}_${key}` : key);
  if (format === "raw") {
    if (!name) return { error: "The raw format needs a name." };
    return { entries: [[name, output.replace(/\r?\n$/, "")]], skipped };
  }
  if (format === "json") {
    let data: unknown;
    try {
      data = JSON.parse(output);
    } catch {
      return { error: "The output is not valid JSON." };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "The output is not a JSON object." };
    // Nested keys join with _ in upper case: db.password gives DB_PASSWORD. Only text values count:
    // storing true or 5432 would redact them from every later output.
    const walk = (value: unknown, path: string[]) => {
      const key = named(path.join("_"))
        .replace(/[^A-Za-z0-9_]/g, "_")
        .toUpperCase();
      if (typeof value === "string") entries.push([key, value]);
      else if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const [child, nested] of Object.entries(value)) walk(nested, [...path, child]);
      } else skipped.push(`${key} (not text)`);
    };
    walk(data, []);
    return { entries, skipped };
  }
  for (const [index, line] of output.split(/\r?\n/).entries()) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(text);
    if (!match || /^=[=\s]*$/.test(match[2])) return { error: `Line ${index + 1} is not KEY=VALUE.` };
    let value = match[2];
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length > 1 && value.endsWith(quote)) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, "\n");
    }
    if (value) entries.push([named(match[1]), value]);
    else skipped.push(`line ${index + 1} (empty)`);
  }
  return { entries, skipped };
}

function literal(value: string): string {
  return value.replace(/\t/g, "    ").replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: escapes control characters so the terminal can't act on them.
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
    (character) => `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}

async function dialog(ui: ExtensionUIContext, request: Request, signal?: AbortSignal): Promise<Answer> {
  const asking = request.mode === "ask";
  const copied = !asking && !request.error ? await copy(request.value ?? "", signal) : false;
  if (signal?.aborted) return { cancelled: true };
  return ui.custom<Answer>(
    (tui, theme, keybindings, done) => {
      let characters: string[] = [];
      let cursor = 0;
      let paste: string | undefined;
      let scroll = 0;
      let focused = false;
      let settled = false;
      const settle = (answer: Answer) => {
        if (settled) return;
        settled = true;
        done(answer);
      };
      const close = () => {
        settle(asking ? { cancelled: true } : { shown: true, copied });
      };
      const abort = () => {
        settle({ cancelled: true });
      };
      signal?.addEventListener("abort", abort, { once: true });
      const insert = (text: string) => {
        const added = Array.from(text.replace(/\0/g, ""));
        characters = characters.slice(0, cursor).concat(added, characters.slice(cursor));
        cursor += added.length;
      };
      const component = {
        get focused() {
          return focused;
        },
        set focused(value: boolean) {
          focused = value;
        },
        render(width: number): string[] {
          // A filled, fully bordered card stands out from the chat behind it; Pi overlays cannot dim it.
          const inner = Math.max(1, width - 6);
          const fill = (value: string) => theme.bg("customMessageBg", value);
          const edge = (value: string) => fill(theme.fg(request.error ? "error" : "borderAccent", value));
          // Truncation can end in a full reset, so the padding after the content gets its own fill.
          const row = (content: string) => {
            const shown = truncateToWidth(content, inner, "");
            return (
              edge("│") +
              fill("  ") +
              fill(shown) +
              fill(`${" ".repeat(Math.max(0, inner - visibleWidth(shown)))}  `) +
              edge("│")
            );
          };
          const text = (value: string) => new Text(value, 0, 0).render(inner);
          const footerText = asking
            ? "Enter submits · Esc cancels"
            : request.error
              ? "Command failed · Enter closes"
              : `${copied ? "Copied to clipboard" : "Clipboard unavailable"} · Enter closes`;
          const footer = text(theme.fg(!asking && !copied && !request.error ? "warning" : "dim", footerText));
          const maxHeight = Math.max(1, Math.min(Math.floor(tui.terminal.rows * 0.9), tui.terminal.rows - 2));
          const header = [
            ...text(theme.bold(theme.fg(request.error ? "error" : "accent", literal(request.name)))),
            ...(request.subagent ? text(theme.fg("warning", "Requested by a subagent")) : []),
            ...(request.reason ? text(theme.fg("muted", literal(request.reason))) : []),
          ].slice(0, Math.max(1, maxHeight - footer.length - 5));
          const height = Math.max(1, maxHeight - header.length - footer.length - 4);
          let body: string[];
          if (asking) {
            const start = Math.max(0, cursor - inner + 1);
            const before = "*".repeat(cursor - start);
            const after = "*".repeat(Math.min(characters.length - cursor, Math.max(0, inner - before.length - 1)));
            body = [
              `${before}${focused ? CURSOR_MARKER : ""}${renderFakeCursor(cursor < characters.length ? "*" : " ")}${after}`,
            ];
          } else {
            const lines = text(literal(request.value ?? ""));
            scroll = Math.max(0, Math.min(scroll, lines.length - height));
            body = lines.slice(scroll, scroll + height);
          }
          const line = "─".repeat(Math.max(0, width - 2));
          return [edge(`╭${line}╮`), ...[...header, "", ...body, "", ...footer].map(row), edge(`╰${line}╯`)];
        },
        handleInput(data: string) {
          if (asking && (paste !== undefined || data.includes("\x1b[200~"))) {
            if (paste === undefined) {
              paste = "";
              data = data.slice(data.indexOf("\x1b[200~") + 6);
            }
            paste += data;
            const end = paste.indexOf("\x1b[201~");
            if (end !== -1) {
              insert(paste.slice(0, end));
              const remaining = paste.slice(end + 6);
              paste = undefined;
              if (remaining) this.handleInput(remaining);
            }
          } else if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
            close();
          } else if (keybindings.matches(data, "tui.select.confirm") || data === "\n") {
            if (asking) {
              settle(characters.length ? { value: characters.join("") } : { cancelled: true });
            } else {
              close();
            }
          } else if (asking) {
            if (keybindings.matches(data, "tui.editor.deleteCharBackward")) {
              if (cursor > 0) characters.splice(--cursor, 1);
            } else if (keybindings.matches(data, "tui.editor.deleteCharForward")) characters.splice(cursor, 1);
            else if (keybindings.matches(data, "tui.editor.cursorLeft")) cursor = Math.max(0, cursor - 1);
            else if (keybindings.matches(data, "tui.editor.cursorRight"))
              cursor = Math.min(characters.length, cursor + 1);
            else if (keybindings.matches(data, "tui.editor.cursorLineStart")) cursor = 0;
            else if (keybindings.matches(data, "tui.editor.cursorLineEnd")) cursor = characters.length;
            else if (matchesKey(data, "ctrl+u")) {
              characters.splice(0, cursor);
              cursor = 0;
            } else {
              const printable = decodeKittyPrintable(data) ?? data;
              // biome-ignore lint/suspicious/noControlCharactersInRegex: keeps control characters out of the secret.
              if (!/[\x00-\x1f\x7f-\x9f]/.test(printable)) insert(printable);
            }
          } else if (matchesKey(data, "up")) scroll--;
          else if (matchesKey(data, "down")) scroll++;
          tui.requestRender();
        },
        invalidate() {},
        dispose() {
          signal?.removeEventListener("abort", abort);
          characters = [];
          paste = undefined;
          // On /reload, Pi removes the dialog without waiting for an answer.
          settle({ cancelled: true });
        },
      };
      return component;
    },
    { overlay: true, overlayOptions: { width: "80%", maxHeight: "90%", margin: 1 } },
  );
}

// Spawn reports an unusable folder as a missing shell: `spawn /bin/bash ENOENT`.
/** Returns why commands can't run in `folder`, or undefined when they can. */
async function folderProblem(folder: string): Promise<string | undefined> {
  try {
    if (!(await stat(folder)).isDirectory()) return `Folder not found: ${folder}`;
    // A folder without search permission passes stat, then fails spawn with EACCES.
    await access(folder, constants.X_OK);
    return undefined;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return `Folder not found: ${folder}`;
    return `Can't open folder ${folder}: ${code ?? message}`;
  }
}

const NOT_RUN: ShellResult = {
  exitCode: 1,
  stdout: "",
  stderr: "",
  timedOut: false,
  aborted: false,
  truncated: false,
};

/** Describes why a command couldn't start. Leaves out the error's message, which can quote the environment. */
function startFailure(error: NodeJS.ErrnoException): string {
  return `The command couldn't start (${error.code ?? "unknown error"}).`;
}

function runShell(
  command: string,
  cwd: string,
  secrets: Record<string, string>,
  timeoutSeconds: number,
  signal?: AbortSignal,
): Promise<ShellResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ...NOT_RUN, aborted: true });
      return;
    }
    const { shell, args } = getShellConfig();
    const env = { ...process.env, ...secrets };
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(shell, [...args, command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ ...NOT_RUN, stderr: startFailure(error as Error) });
      return;
    }
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let settled = false;

    const finish = (exitCode: number, errText?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: errText ?? Buffer.concat(errChunks).toString("utf8"),
        timedOut,
        aborted,
        truncated,
      });
    };
    // Doesn't wait for "close": a process that left the group survives, and can keep the pipes open.
    const stop = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group has already exited.
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      finish(1);
    };
    const onAbort = () => {
      aborted = true;
      stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutSeconds * 1000);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length > MAX_CAPTURE_BYTES) truncated = true;
      if (outBytes >= MAX_CAPTURE_BYTES) return;
      const take = chunk.subarray(0, MAX_CAPTURE_BYTES - outBytes);
      outChunks.push(take);
      outBytes += take.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes >= MAX_CAPTURE_BYTES) return;
      const take = chunk.subarray(0, MAX_CAPTURE_BYTES - errBytes);
      errChunks.push(take);
      errBytes += take.length;
    });
    child.on("error", (error) => {
      finish(1, startFailure(error));
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

export default function (pi: ExtensionAPI) {
  // Kept after the session ends: a command still finishing needs its output redacted.
  let membership: Membership | undefined;
  // Returns this session's place in its vault, entering on first use: SDK sessions may emit no session_start.
  const session = (ctx: ExtensionContext): Membership => {
    membership ??= enterVault(ctx);
    return membership;
  };

  pi.on("session_start", (_event, ctx) => {
    session(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    session(ctx).leave();
  });

  const textResult = (text: string, isError = false) => ({
    content: [{ type: "text" as const, text }],
    details: {},
    ...(isError ? { isError: true } : {}),
  });

  // Block direct secret decryption in ordinary bash; steer to show_secret or run_with_secrets.
  pi.on("tool_call", (event) => {
    if (!isToolCallEventType("bash", event)) return undefined;
    if (isDecryptCommand(event.input.command)) {
      return {
        block: true,
        reason:
          "Decrypting secrets in bash is blocked. Use load_secrets to store them without seeing them, then run_with_secrets, or show_secret to show them to the user.",
      };
    }
    return undefined;
  });

  // Hide every stored secret, whichever agent stored it, from tool results. The agent sees the content, a script the
  // structured content, and Pi saves the details in the session file.
  pi.on("tool_result", (event, ctx) => {
    try {
      const { vault } = session(ctx);
      // Pi accepts a result without content, whatever its types say. Other content that isn't an array throws here.
      const content =
        event.content === undefined
          ? undefined
          : event.content.map((item) => {
              if (item.type !== "text") return item;
              const text = vault.scrub(item.text);
              return text === item.text ? item : { ...item, text };
            });
      const details = vault.scrub(event.details);
      const structuredContent =
        event.structuredContent === undefined ? undefined : vault.scrub(event.structuredContent);

      const changed =
        content?.some((item, index) => item !== event.content[index]) ||
        details !== event.details ||
        structuredContent !== event.structuredContent;
      return changed ? { content, details, structuredContent } : undefined;
    } catch {
      // Pi uses the original result when a handler throws, or for any field left undefined.
      return {
        ...textResult(WITHHELD, true),
        structuredContent: event.structuredContent === undefined ? undefined : WITHHELD,
      };
    }
  });

  pi.registerTool({
    name: "ask_secret",
    label: "Ask Secret",
    description:
      "Ask the user for a secret privately in a masked dialog. The value stays in memory until the main session ends, shared with its subagents; use run_with_secrets to access it as $NAME.",
    promptSnippet: "Ask the user for a secret in a masked dialog; stored in memory for run_with_secrets",
    promptGuidelines: ["Use ask_secret instead of asking the user to paste passwords, API keys, or tokens in chat."],
    parameters: Type.Object({
      name: Type.String({ description: "Environment variable name, e.g. API_KEY" }),
      reason: Type.String({ description: "Short explanation of what the secret is for" }),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const problem = validateName(params.name);
      if (problem) return textResult(problem, true);
      const { vault, joined } = session(ctx);
      if (!vault.hasTerminal) return textResult(NO_TERMINAL, true);

      const request: Request = { mode: "ask", name: params.name, reason: params.reason, subagent: joined };
      const answer = await vault.withTerminal((ui, stop) => dialog(ui, request, stop), signal);
      if (!answer?.value) return textResult("Cancelled. No secret stored.");
      const stored = vault.store(params.name, answer.value);
      if (stored === "closed") return textResult(MAIN_SESSION_ENDED, true);
      return textResult(
        `${params.name} is available to run_with_secrets as $${params.name}${stored === "replaced" ? ", replacing its earlier value" : ""}. Its value was not returned to the assistant.`,
      );
    },
  });

  pi.registerTool({
    name: "show_secret",
    label: "Show Secret",
    description:
      "Show a stored secret or the output of a secret-producing command privately and copy it to the clipboard. No value is returned to the assistant. A secret it captures is shared with the main session and its subagents.",
    promptSnippet: "Show a stored secret or secret-producing command output privately and copy it to the clipboard",
    promptGuidelines: ["Use show_secret instead of printing decrypted secrets or credentials in bash."],
    parameters: Type.Object({
      name: Type.String({ description: "Environment variable name / label for the secret" }),
      reason: Type.String({ description: "Short explanation of why the user is viewing it" }),
      command: Type.Optional(
        Type.String({
          description: "Shell command that prints the secret. Omit for a secret already stored.",
        }),
      ),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const problem = validateName(params.name);
      if (problem) return textResult(problem, true);
      const { vault, joined } = session(ctx);
      if (!vault.hasTerminal) return textResult(NO_TERMINAL, true);
      const show = (request: Request) =>
        vault.withTerminal((ui, stop) => dialog(ui, { ...request, subagent: joined }, stop), signal);

      let value: string;
      let captured = false;
      if (params.command) {
        const run = await runShell(params.command, ctx.cwd, vault.env(), 120, signal);
        if (run.aborted) return textResult("Cancelled. No secret stored.");
        if (run.timedOut) return textResult("Command timed out; output was withheld.", true);
        if (run.exitCode !== 0) {
          await show({
            mode: "show",
            name: params.name,
            reason: params.reason,
            value: (run.stderr + run.stdout).trimEnd(),
            error: true,
          });
          return textResult("Command failed. Its output was shown privately; no secret was stored.", true);
        }
        value = run.stdout.replace(/\r?\n$/, "");
        captured = true;
      } else {
        const stored = vault.get(params.name);
        if (stored === undefined) {
          return textResult("Secret is not known; supply a command to show it privately.", true);
        }
        value = stored;
      }

      const answer = await show({ mode: "show", name: params.name, reason: params.reason, value });
      if (!answer || answer.cancelled) return textResult("Cancelled. No secret stored.");
      const stored = captured && value ? vault.store(params.name, value) : undefined;
      if (stored === "closed") return textResult(MAIN_SESSION_ENDED, true);
      let status = `${params.name} was shown privately`;
      if (stored === "null-byte") {
        status += " but not stored, because it contains a null byte";
      } else if (stored) {
        status += ` and is available to run_with_secrets as $${params.name}`;
      }
      if (stored === "replaced") status += ", replacing its earlier value";
      status += ". Its value was not returned to the assistant.";
      if (answer.copied === false) status += " Clipboard copy failed.";
      return textResult(status);
    },
  });

  // No dialog: sessions without a terminal can load secrets too.
  pi.registerTool({
    name: "load_secrets",
    label: "Load Secrets",
    description:
      "Run a command that prints secrets (from any CLI secret store, password manager, encrypted file, or .env file) and store them for run_with_secrets without returning them; only their names come back. The main session and its subagents share them. Formats: json (nested keys join with _ in upper case, db.password gives DB_PASSWORD; text values only), dotenv (KEY=VALUE lines), raw (the whole output as one secret named `name`).",
    promptSnippet: "Load secrets from a command into the shared store without seeing them; returns only their names",
    promptGuidelines: [
      "Use load_secrets to read secrets from any CLI secret store, password manager, encrypted file, or .env file, then run_with_secrets with their $NAMEs. Load only the keys needed.",
    ],
    parameters: Type.Object({
      command: Type.String({ description: "Shell command that prints the secrets" }),
      format: StringEnum(["json", "dotenv", "raw"] as const, { description: "How to read the output" }),
      name: Type.Optional(Type.String({ description: "Secret name, for the raw format" })),
      prefix: Type.Optional(Type.String({ description: "Name prefix for json and dotenv: DB gives DB_PASSWORD" })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { vault } = session(ctx);
      const run = await runShell(params.command, ctx.cwd, vault.env(), 120, signal);
      if (run.aborted) return textResult("Cancelled. Nothing stored.");
      const failure = run.timedOut
        ? "The command timed out"
        : run.exitCode !== 0
          ? `The command failed with exit code ${run.exitCode}`
          : run.truncated
            ? "The output was too large"
            : undefined;
      if (failure) {
        // Errors can quote secrets: the user sees them, the assistant doesn't.
        const errors = run.stderr.trim();
        if (errors) vault.notifyError(`load_secrets: ${literal(errors.slice(-500))}`);
        return textResult(`${failure}. Its output was withheld; nothing was stored.`, true);
      }
      const parsed = parseSecrets(run.stdout, params.format as Format, params.name, params.prefix);
      if ("error" in parsed) return textResult(`${parsed.error} Nothing was stored.`, true);

      const loaded: string[] = [];
      const replaced: string[] = [];
      const short: string[] = [];
      const skipped = [...parsed.skipped];
      for (const [name, value] of parsed.entries) {
        if (validateName(name)) skipped.push(`${name} (invalid or reserved name)`);
        else if (loaded.includes(name)) skipped.push(`${name} (duplicate)`);
        else if (!value) skipped.push(`${name} (empty)`);
        else {
          const stored = vault.store(name, value);
          if (stored === "closed") return textResult(MAIN_SESSION_ENDED, true);
          if (stored === "null-byte") {
            skipped.push(`${name} (contains a null byte)`);
            continue;
          }
          if (stored === "replaced") replaced.push(name);
          loaded.push(name);
          if (value.length < MIN_SCRUB_LENGTH) short.push(name);
        }
      }
      const skippedText = skipped.length ? ` Skipped: ${skipped.join(", ")}.` : "";
      if (!loaded.length) return textResult(`Nothing stored.${skippedText}`, true);
      let status = `Loaded ${loaded.map((name) => `$${name}`).join(", ")} for run_with_secrets. Their values were not returned to the assistant.${skippedText}`;
      if (replaced.length) status += ` Replaced earlier values: ${replaced.join(", ")}.`;
      if (short.length)
        status += ` Not redacted from outputs, being shorter than ${MIN_SCRUB_LENGTH} characters: ${short.join(", ")}.`;
      return textResult(status);
    },
  });

  pi.registerTool({
    name: "run_with_secrets",
    label: "Run With Secrets",
    description:
      "Run a shell command with the stored secrets as environment variables and redact their exact values from stdout and stderr; encoded or partial values stay visible. Secrets stored by the main session or its subagents all count. Common decryption commands are blocked here: use load_secrets.",
    promptSnippet: "Run a shell command with stored secrets as env vars and redact them from output",
    promptGuidelines: [
      "Use run_with_secrets for commands that need stored $NAME secrets, from ask_secret or load_secrets.",
    ],
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run" }),
      cwd: Type.Optional(Type.String({ description: "Working directory (defaults to session cwd)" })),
      timeout_seconds: Type.Optional(Type.Integer({ description: "Timeout in seconds (1-120, default 120)" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      // Redaction only knows stored values, so decrypted output would reach the assistant.
      if (isDecryptCommand(params.command)) {
        return textResult(
          "Decrypting in run_with_secrets is blocked: its output would reach the assistant. Use load_secrets, then pass the values as $NAME.",
          true,
        );
      }
      const { vault } = session(ctx);
      const timeout = Math.max(1, Math.min(params.timeout_seconds ?? 120, 120));
      const cwd = params.cwd ?? ctx.cwd;
      const problem = await folderProblem(cwd);
      if (problem) return textResult(problem, true);
      const run = await runShell(params.command, cwd, vault.env(), timeout, signal);
      if (run.aborted) return textResult("Command aborted.", true);
      if (run.timedOut) return textResult("Command timed out; partial output was withheld.", true);
      let output: string;
      try {
        output = vault.scrub(`Exit code: ${run.exitCode}\n${run.stdout}\n${run.stderr}`);
      } catch {
        return textResult(WITHHELD, true);
      }
      return textResult(output.slice(0, MAX_OUTPUT_CHARS), run.exitCode !== 0);
    },
  });
}
