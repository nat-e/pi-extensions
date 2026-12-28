import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Replaces `~` at the start of a path with the home directory. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  const isInHome = path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"));
  return isInHome ? join(homedir(), path.slice(2)) : path;
}

/** What a path is to a file system that ignores case and Unicode composition. */
export function fileSystemKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/** Returns the absolute path that Pi's file tools would open, with links resolved. */
export function resolveToolPath(path: string, cwd: string): string {
  let plain = path.replace(/^@/, "");
  if (process.platform === "win32") {
    // How Bash writes `C:\`
    plain = plain.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?=\/|$)/i, "$1:");
  }
  if (plain.startsWith("file://")) {
    try {
      plain = fileURLToPath(plain);
    } catch {
      // The tool refuses it too.
    }
  }
  return resolveLinks(resolve(cwd, expandHome(plain.replace(UNICODE_SPACES, " "))));
}

/** Resolves the links in an absolute path, as far as it exists. */
export function resolveLinks(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(resolveLinks(parent), basename(path));
  }
}
