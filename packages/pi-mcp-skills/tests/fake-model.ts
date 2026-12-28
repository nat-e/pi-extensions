import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { parseSkillBlock } from "@earendil-works/pi-coding-agent";

interface Message {
  role: string;
  content: string | Array<{ type: string; text?: string }> | null;
}

/**
 * A model that opens a skill like a real one would: it reads the SKILL.md that its prompt lists, unless the user's
 * message has the skill already, then a supporting file, and then answers with all it has seen.
 */
export class FakeModel {
  private readonly skill: string;
  private readonly supportingFile: string;
  private readonly server: Server;

  constructor(skill: string, supportingFile: string) {
    this.skill = skill;
    this.supportingFile = supportingFile;
    this.server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const { messages } = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Message[] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: unknown, finish: string | null) => {
        const choices = [{ index: 0, delta, finish_reason: finish }];
        response.write(
          `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", model: "fake", choices })}\n\n`,
        );
      };
      const next = this.next(messages);
      if ("path" in next) {
        const call = { name: "read", arguments: JSON.stringify({ path: next.path }) };
        send(
          {
            role: "assistant",
            tool_calls: [{ index: 0, id: `call-${messages.length}`, type: "function", function: call }],
          },
          null,
        );
        send({}, "tool_calls");
      } else {
        send({ role: "assistant", content: next.text }, null);
        send({}, "stop");
      }
      response.end("data: [DONE]\n\n");
    });
  }

  /** Starts it, and returns the content of a `models.json` for it. */
  async start(): Promise<unknown> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", resolve);
    });
    this.server.unref();
    const baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return { providers: { fake: { baseUrl, api: "openai-completions", apiKey: "none", models: [{ id: "fake" }] } } };
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  private next(messages: Message[]): { path: string } | { text: string } {
    const texts = messages.map(({ role, content }) => ({
      role,
      text: typeof content === "string" ? content : (content ?? []).map(({ text = "" }) => text).join(""),
    }));
    const prompt = texts.find(({ role }) => role === "system" || role === "developer")?.text ?? "";
    const user = texts.find(({ role }) => role === "user")?.text ?? "";
    const results = texts.filter(({ role }) => role === "tool");
    const inCommand = parseSkillBlock(user)?.location;
    const listed = new RegExp(`<name>${this.skill}</name>[\\s\\S]*?<location>([^<]+)</location>`).exec(prompt)?.[1];
    const skillFile = inCommand ?? listed;

    if (!skillFile) return { text: `No skill. ${user}` };
    if (!inCommand && results.length === 0) return { path: skillFile };
    if (results.length < (inCommand ? 1 : 2)) return { path: join(dirname(skillFile), this.supportingFile) };
    return { text: [user, ...results.map(({ text }) => text)].join("\n") };
  }
}
