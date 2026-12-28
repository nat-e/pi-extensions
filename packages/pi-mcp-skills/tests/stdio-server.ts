// A local MCP server for tests: `node stdio-server.ts <log file>`. Adds a line to the log file for each start and end.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { FakeMcp, type Message, makeSkill } from "./fake-server.ts";

const [logPath] = process.argv.slice(2);
function log(event: string): void {
  appendFileSync(logPath, `${event}\n`);
}
log(`start ${process.env.FAKE_SETTING ?? ""}`);

const mcp = new FakeMcp([makeSkill("local", { body: "Local instructions." })]);
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line) as Message;
  const reply = mcp.answer(message);
  if (message.id !== undefined && reply) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply })}\n`);
  }
});
lines.on("close", () => {
  log("end");
});
