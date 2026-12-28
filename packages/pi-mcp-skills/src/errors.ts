import { McpAuthRequiredError, McpError, McpHttpError, McpTimeoutError } from "@earendil-works/pi-mcp";

/** A failure whose message is safe to show: it quotes no credentials and no text from a server. */
export class SkillError extends Error {
  override readonly name: string = "SkillError";
}

/** A difference between what a server sent and what it listed. The listing may be out of date. */
export class MismatchError extends SkillError {
  override readonly name = "MismatchError";
}

/**
 * Describes any failure in words that are safe to show. Messages of other errors can hold what a server sent, or a
 * header, so only their kind is told.
 */
export function describeError(error: unknown): string {
  if (error instanceof SkillError) return error.message;
  if (error instanceof McpTimeoutError) return "the server took too long to answer";
  if (error instanceof McpAuthRequiredError) return "the server didn't accept the credentials";
  if (error instanceof McpHttpError) return `the server answered with HTTP status ${error.status}`;
  if (error instanceof McpError) return `the server answered with error ${error.code}`;
  return "the connection to the server failed";
}
