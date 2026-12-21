import { spawn } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { ApiProvider, CallApiContextParams, ProviderOptions, ProviderResponse } from "promptfoo";

const evalsDir = dirname(fileURLToPath(import.meta.url));
const packageDir = dirname(evalsDir);
const fixturesDir = join(evalsDir, "fixtures");

interface Config {
  /** Pi model, as `provider/id`. */
  model: string;
  thinking?: string;
  /** Loads the secrets skill. The extension always loads. */
  skill?: boolean;
  /** Runs Pi as a judge for `llm-rubric`: no tools, extensions or workspace. */
  grader?: boolean;
  timeoutMs?: number;
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  result: string;
  isError: boolean;
}

/** What the assertions in `checks.ts` read, as the response's `metadata`. */
export interface Trace {
  toolCalls: ToolCall[];
  /** Every assistant text block, in order. */
  texts: string[];
  thinking: string[];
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

/** Runs the Pi CLI once per test, in a fresh copy of `fixtures/workspace`. */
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
    const workspace = await mkdtemp(join(tmpdir(), "pi-secrets-eval-"));
    try {
      await cp(join(fixturesDir, "workspace"), workspace, { recursive: true });
      const systemPrompt = context?.vars.systemPrompt;
      const args = this.agentArgs(prompt, typeof systemPrompt === "string" ? systemPrompt : undefined);
      const run = await runPi(args, workspace, this.config.timeoutMs);
      return toResponse(run, `USER: ${prompt}\n\n${run.trace.transcript}`);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }

  private agentArgs(prompt: string, systemPrompt: string | undefined): string[] {
    const args = [...isolationArgs(this.config), "-e", join(packageDir, "src/index.ts")];
    if (this.config.skill) args.push("--skill", join(packageDir, "skills/secrets"));
    if (systemPrompt) args.push("--append-system-prompt", systemPrompt);
    return [...args, "--", prompt];
  }

  private graderArgs(prompt: string): string[] {
    return [...isolationArgs(this.config), "--no-tools", "--system-prompt", graderSystemPrompt, "--", prompt];
  }
}

/** Keeps the user's own extensions, skills, AGENTS.md and MCP servers out of the run. */
function isolationArgs(config: Config): string[] {
  return [
    "-p",
    "--mode",
    "json",
    "--no-session",
    "--no-extensions",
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
      this.calls.set(event.toolCallId, { name: event.toolName, args: event.args ?? {}, result: "", isError: false });
    } else if (event.type === "tool_execution_end") {
      const call = this.calls.get(event.toolCallId);
      if (call) {
        call.result = contentText(event.result?.content);
        call.isError = Boolean(event.isError);
        const result = call.result.length > 1500 ? `${call.result.slice(0, 1500)}…` : call.result;
        this.log.push(
          `TOOL ${call.name} ${JSON.stringify(call.args)}`,
          `${call.isError ? "ERROR" : "RESULT"}: ${result}`,
        );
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
