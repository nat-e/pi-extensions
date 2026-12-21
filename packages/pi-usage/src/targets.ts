import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { UsageService } from "./services/service.ts";

/** A Pi provider to report on, with the service that reads its limits. */
export interface UsageTarget {
  service: UsageService;
  /** The provider's ID in Pi, such as "anthropic", "anthropic-2" or "google". */
  piProvider: string;
  /** The service name, followed by the provider when the service has several, as in "Claude · anthropic-2". */
  title: string;
}

/**
 * Returns the providers to show, in the order of `services`.
 *
 * A provider is shown when one of its models calls a service's server and it
 * is signed in with a subscription (OAuth) login. Provider names don't matter,
 * so extra accounts and providers from other packages are found too.
 */
export function findTargets(
  registry: Pick<ModelRegistry, "getAll" | "isUsingOAuth">,
  services: readonly UsageService[],
): UsageTarget[] {
  // Pi lists each provider's models; the first model that matches a service decides.
  const found = new Map<string, UsageService>();
  for (const model of registry.getAll()) {
    if (found.has(model.provider)) continue;
    const service = services.find((candidate) => candidate.matchesBaseUrl(model.baseUrl));
    if (service && registry.isUsingOAuth(model)) found.set(model.provider, service);
  }

  return services.flatMap((service) => {
    const providers = [...found].filter(([, match]) => match === service).map(([provider]) => provider);
    return providers.map((piProvider) => ({
      service,
      piProvider,
      title: providers.length > 1 ? `${service.name} · ${piProvider}` : service.name,
    }));
  });
}
