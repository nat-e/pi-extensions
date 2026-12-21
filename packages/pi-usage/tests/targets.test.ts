import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { SERVICES } from "../src/services/index.ts";
import { findTargets } from "../src/targets.ts";

/** Returns a registry with these models whose providers in `oauth` use a subscription login. */
function fakeRegistry(models: Array<{ provider: string; baseUrl: string }>, oauth: string[]) {
  return {
    // The code under test reads only `provider` and `baseUrl`.
    getAll: () => models as Array<Model<Api>>,
    isUsingOAuth: (model: Model<Api>) => oauth.includes(model.provider),
  };
}

function summarize(registry: ReturnType<typeof fakeRegistry>): string[][] {
  return findTargets(registry, SERVICES).map((target) => [target.title, target.piProvider, target.service.name]);
}

describe("findTargets", () => {
  it("matches providers by base URL, in service order", () => {
    const registry = fakeRegistry(
      [
        { provider: "google", baseUrl: "https://cloudcode-pa.googleapis.com" },
        { provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api" },
        { provider: "my-claude", baseUrl: "https://api.anthropic.com" },
      ],
      ["google", "openai-codex", "my-claude"],
    );
    assert.deepEqual(summarize(registry), [
      ["Claude", "my-claude", "Claude"],
      ["ChatGPT", "openai-codex", "ChatGPT"],
      ["Google", "google", "Google"],
    ]);
  });

  it("skips API-key and signed-out providers, and unknown servers", () => {
    const registry = fakeRegistry(
      [
        { provider: "anthropic", baseUrl: "https://api.anthropic.com" },
        { provider: "openai", baseUrl: "https://api.openai.com/v1" },
        { provider: "google-ai-ultra", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
        { provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api" },
      ],
      ["openai", "google-ai-ultra"],
    );
    assert.deepEqual(summarize(registry), []);
  });

  it("names the provider when a service has several", () => {
    const registry = fakeRegistry(
      [
        { provider: "anthropic", baseUrl: "https://api.anthropic.com" },
        { provider: "anthropic", baseUrl: "https://api.anthropic.com" },
        { provider: "anthropic-2", baseUrl: "https://api.anthropic.com" },
        { provider: "google", baseUrl: "https://cloudcode-pa.googleapis.com" },
      ],
      ["anthropic", "anthropic-2", "google"],
    );
    assert.deepEqual(summarize(registry), [
      ["Claude · anthropic", "anthropic", "Claude"],
      ["Claude · anthropic-2", "anthropic-2", "Claude"],
      ["Google", "google", "Google"],
    ]);
  });

  it("finds a provider by any of its models", () => {
    const registry = fakeRegistry(
      [
        { provider: "mixed", baseUrl: "https://example.com/v1" },
        { provider: "mixed", baseUrl: "https://daily-cloudcode-pa.googleapis.com" },
      ],
      ["mixed"],
    );
    assert.deepEqual(summarize(registry), [["Google", "mixed", "Google"]]);
  });
});
