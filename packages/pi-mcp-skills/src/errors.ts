import { McpAuthRequiredError, McpError, McpHttpError, McpTimeoutError } from "@earendil-works/pi-mcp";

/** A failure whose message is safe to show: it quotes no credentials and no text from a server. */
export class SkillError extends Error {}

/** The server wants credentials that Pi doesn't have, or no longer has. */
export class SignInError extends SkillError {}

/** What a server sent isn't what it listed. Its listing may be out of date. */
export class MismatchError extends SkillError {}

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
