import { chatgpt } from "./chatgpt.ts";
import { claude } from "./claude.ts";
import { google } from "./google.ts";
import type { UsageService } from "./service.ts";

/** The services /usage supports, in the order it shows them. */
export const SERVICES: readonly UsageService[] = [claude, chatgpt, google];
