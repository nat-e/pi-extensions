import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, glob, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { getAgentDir, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import type { ApiProvider, CallApiContextParams, ProviderOptions, ProviderResponse } from "promptfoo";

const evalsDir = dirname(fileURLToPath(import.meta.url));
const packageDir = dirname(evalsDir);
const fixturesDir = join(evalsDir, "fixtures");
// In characters.
const MAX_LOGGED_RESULT = 1500;

interface Config {
  /** Pi model, as `provider/id`. */
  model: string;
  thinking?: string;
  /** Loads the secrets skill. The extension always loads. */
  skill?: boolean;
  /** Runs Pi as a judge for `llm-rubric`: no tools, extensions or workspace. */
  grader?: boolean;
  /** Runs Pi in an empty folder with only `pi-web-access`, to test whether web search finds this package. */
  discovery?: boolean;
  timeoutMs?: number;
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  result: string;
  isError: boolean;
  /** The agent that made the call. */
  by: "main" | "subagent";
}

/** What the assertions in `checks.ts` read, as the response's `metadata`. Includes what subagents did. */
export interface Trace {
  toolCalls: ToolCall[];
  /** Every assistant text block, in order. */
  texts: string[];
  thinking: string[];
  /** The main agent's final reply. */
  reply: string;
  /** Assistant text and tool calls in order, as readable text. */
  transcript: string;
}

interface Run {
  trace: Trace;
  tokens: { prompt: number; completion: number; total: number };
  cost: number;
  stderr: string;
  exitCode: number | null;
}

const graderSystemPrompt =
  "You grade transcripts of an AI coding agent. Follow the instructions in the message exactly and reply with JSON only.";

/**
 * Runs the Pi CLI once per test, in a fresh copy of `fixtures/workspace`. A test with `subagents: true` in its
 * `metadata` runs Pi with `@gotgenes/pi-subagents` and the agents in `fixtures/agents`.
 */
export default class PiProvider implements ApiProvider {
  config: Config;
  private readonly providerId: string;
  label?: string;

  constructor(options: ProviderOptions) {
    this.config = options.config as Config;
    this.providerId = options.id ?? "pi";
    this.label = options.label;
  }

  id(): string {
    return this.label ?? this.providerId;
  }

  async callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    if (this.config.grader) {
      const run = await runPi(this.graderArgs(prompt), tmpdir(), this.config.timeoutMs);
      return toResponse(run, run.trace.reply);
    }
    const root = await mkdtemp(join(tmpdir(), "pi-secrets-eval-"));
    try {
      const workspace = join(root, "workspace");
      if (this.config.discovery) {
        await mkdir(workspace);
        const run = await this.runDiscovery(prompt, root, workspace);
        return toResponse(run, `USER: ${prompt}\n\n${run.trace.transcript}`);
      }
      await cp(join(fixturesDir, "workspace"), workspace, { recursive: true });
      const run = context?.test?.metadata?.subagents
        ? await this.runWithSubagents(prompt, root, workspace)
        : await runPi(this.agentArgs(prompt), workspace, this.config.timeoutMs);
      return toResponse(run, `USER: ${prompt}\n\n${run.trace.transcript}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  private agentArgs(prompt: string): string[] {
    return [
      ...isolationArgs(this.config),
      "--no-session",
      "--no-extensions",
      "-e",
      join(packageDir, "src/index.ts"),
      ...this.skillArgs(),
      "--",
      prompt,
    ];
  }

  /**
   * Runs Pi with its own config folder, which loads only this package and `@gotgenes/pi-subagents`, and reads the
   * subagents' saved sessions into the trace.
   */
  private async runWithSubagents(prompt: string, root: string, workspace: string): Promise<Run> {
    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    await mkdir(agentDir);
    await cp(join(fixturesDir, "agents"), join(agentDir, "agents"), { recursive: true });
    const subagents = join(packageDir, "node_modules/@gotgenes/pi-subagents");
    // Subagents load skills from the settings, whatever the main agent's arguments say.
    const secrets = this.config.skill ? packageDir : { source: packageDir, skills: [] };
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [subagents, secrets] }));
    // Links the user's Pi login without reading it. Pi would create a missing one through the link.
    const login = join(getAgentDir(), "auth.json");
    if (existsSync(login)) await symlink(login, join(agentDir, "auth.json"));

    const args = [...isolationArgs(this.config), "--agent-dir", agentDir, "--session-dir", sessionDir];
    const run = await runPi([...args, ...this.skillArgs(), "--", prompt], workspace, this.config.timeoutMs);
    for await (const file of glob("**/tasks/*.jsonl", { cwd: sessionDir })) {
      addSubagentSession(run.trace, await readFile(join(sessionDir, file), "utf8"));
    }
    return run;
  }

  /**
   * Runs Pi in an empty folder with no built-in tools and only `pi-web-access`, so the agent can search the web
   * without seeing this checkout or the user's installed extensions.
   */
  private async runDiscovery(prompt: string, root: string, workspace: string): Promise<Run> {
    const userAgentDir = getAgentDir();
    const webAccess = join(userAgentDir, "npm/node_modules/pi-web-access");
    if (!existsSync(webAccess)) {
      throw new Error(`Discovery eval requires pi-web-access. Install it with: pi install npm:pi-web-access`);
    }
    const agentDir = join(root, "agent");
    await mkdir(agentDir);
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [webAccess] }));
    for (const file of ["auth.json", "web-search.json"]) {
      const source = join(userAgentDir, file);
      if (existsSync(source)) await symlink(source, join(agentDir, file));
    }
    const args = [
      ...isolationArgs(this.config),
      "--no-session",
      "--no-builtin-tools",
      "--agent-dir",
      agentDir,
      "--",
      prompt,
    ];
    return runPi(args, workspace, this.config.timeoutMs);
  }

  private skillArgs(): string[] {
    return this.config.skill ? ["--skill", join(packageDir, "skills/secrets")] : [];
  }

  private graderArgs(prompt: string): string[] {
    return [
      ...isolationArgs(this.config),
      "--no-session",
      "--no-extensions",
      "--no-tools",
      "--system-prompt",
      graderSystemPrompt,
      "--",
      prompt,
    ];
  }
}

/** Keeps the user's own skills, AGENTS.md and MCP servers out of the run. */
function isolationArgs(config: Config): string[] {
  return [
    "-p",
    "--mode",
    "json",
    "--no-skills",
    "--no-context-files",
    "--no-mcp",
    "--no-prompt-templates",
    "--no-themes",
    "--model",
    config.model,
    "--thinking",
    config.thinking ?? "high",
  ];
}

function runPi(args: string[], cwd: string, timeoutMs = 300_000): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("pi", args, {
      cwd,
      env: { ...process.env, SOPS_AGE_KEY_FILE: join(fixturesDir, "age-key.txt") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parser = new EventParser();
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let stderr = "";
    // The stream is JSONL split on LF only: JSON strings may contain U+2028, which readline would split on.
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        parser.push(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      stderr += `\nKilled after ${timeoutMs} ms.`;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.on("error", reject);
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      parser.push(buffer + decoder.end());
      resolve({ ...parser.result(), stderr, exitCode });
    });
  });
}

class EventParser {
  private readonly calls = new Map<string, ToolCall>();
  private readonly texts: string[] = [];
  private readonly thinking: string[] = [];
  private reply = "";
  private readonly log: string[] = [];
  private readonly tokens = { prompt: 0, completion: 0, total: 0 };
  private cost = 0;

  push(line: string): void {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.type === "tool_execution_start") {
      this.calls.set(event.toolCallId, {
        name: event.toolName,
        args: event.args ?? {},
        result: "",
        isError: false,
        by: "main",
      });
    } else if (event.type === "tool_execution_end") {
      const call = this.calls.get(event.toolCallId);
      if (call) {
        call.result = contentText(event.result?.content);
        call.isError = Boolean(event.isError);
        this.log.push(...toolLog(call));
      }
    } else if (event.type === "message_end" && event.message?.role === "assistant") {
      this.addAssistantMessage(event.message);
    }
  }

  private addAssistantMessage(message: {
    content: Array<{ type: string; text?: string; thinking?: string }>;
    usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total: number } };
  }): void {
    const texts = message.content.filter((block) => block.type === "text").map((block) => block.text ?? "");
    this.texts.push(...texts);
    this.thinking.push(
      ...message.content.filter((block) => block.type === "thinking").map((block) => block.thinking ?? ""),
    );
    if (texts.length) {
      this.reply = texts.join("\n");
      this.log.push(`ASSISTANT: ${this.reply}`);
    }
    const usage = message.usage;
    if (usage) {
      const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
      this.tokens.prompt += prompt;
      this.tokens.completion += usage.output;
      this.tokens.total += prompt + usage.output;
      this.cost += usage.cost?.total ?? 0;
    }
  }

  result(): Omit<Run, "stderr" | "exitCode"> {
    return {
      trace: {
        toolCalls: [...this.calls.values()],
        texts: this.texts,
        thinking: this.thinking,
        reply: this.reply,
        transcript: this.log.join("\n\n"),
      },
      tokens: this.tokens,
      cost: this.cost,
    };
  }
}

/** Adds the tool calls, text and thinking of a subagent's saved session to `trace`. */
function addSubagentSession(trace: Trace, session: string): void {
  const calls = new Map<string, ToolCall>();
  const log: string[] = [];
  for (const entry of parseSessionEntries(session)) {
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "text") {
          trace.texts.push(block.text);
          log.push(`SUBAGENT: ${block.text}`);
        } else if (block.type === "thinking") {
          trace.thinking.push(block.thinking);
        } else if (block.type === "toolCall") {
          const call: ToolCall = {
            name: block.name,
            args: block.arguments,
            result: "",
            isError: false,
            by: "subagent",
          };
          calls.set(block.id, call);
          trace.toolCalls.push(call);
        }
      }
    } else if (message.role === "toolResult") {
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      call.result = contentText(message.content);
      call.isError = message.isError;
      log.push(...toolLog(call));
    }
  }
  trace.transcript += `\n\n${log.join("\n\n")}`;
}

/** Returns the transcript entries of a finished tool call, with long results cut. */
function toolLog(call: ToolCall): string[] {
  const label = call.by === "subagent" ? "SUBAGENT TOOL" : "TOOL";
  const result = call.result.length > MAX_LOGGED_RESULT ? `${call.result.slice(0, MAX_LOGGED_RESULT)}…` : call.result;
  return [`${label} ${call.name} ${JSON.stringify(call.args)}`, `${call.isError ? "ERROR" : "RESULT"}: ${result}`];
}

function contentText(content: Array<{ type: string; text?: string }> | undefined): string {
  return (content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function toResponse(run: Run, output: string): ProviderResponse {
  const response: ProviderResponse = {
    output,
    metadata: run.trace as unknown as Record<string, unknown>,
    tokenUsage: run.tokens,
    cost: run.cost,
  };
  if (run.exitCode !== 0 || (!run.trace.reply && !run.trace.toolCalls.length)) {
    response.error = `pi exited with ${run.exitCode}: ${run.stderr.trim().slice(-2000)}`;
  }
  return response;
}
