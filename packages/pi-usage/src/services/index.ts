import { CHATGPT } from "./chatgpt.ts";
import { CLAUDE } from "./claude.ts";
import { GOOGLE } from "./google.ts";
import type { UsageService } from "./service.ts";

/** The services /usage supports, in the order it shows them. */
export const SERVICES: readonly UsageService[] = [CLAUDE, CHATGPT, GOOGLE];
