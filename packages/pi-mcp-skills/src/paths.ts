import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Among them the narrow space that macOS puts before AM and PM in the names of screenshots.
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Replaces `~` at the start of a path with the home directory. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  const isInHome = path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"));
  return isInHome ? join(homedir(), path.slice(2)) : path;
}

/**
 * Returns a form that is the same for all spellings of a path that may open the same file: file systems can ignore case
 * and Unicode composition, and Pi's file tools also try plain spaces and apostrophes for special ones, or the reverse.
 */
export function pathKey(path: string): string {
  return path.normalize("NFC").replace(UNICODE_SPACES, " ").replaceAll("\u2019", "'").toLowerCase();
}

/** Returns the absolute path that a path given to one of Pi's file tools stands for. */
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
  return resolve(cwd, expandHome(plain));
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
