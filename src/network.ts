import type { SandboxNetworkPolicy } from "eve/sandbox";

/** The outbound side of a boat network policy. */
export type BoatNetworkPolicy =
  | { readonly mode: "open" }
  | { readonly mode: "deny" }
  | { readonly mode: "allow"; readonly allow: readonly string[] };

/** A part of the Eve contract that boat cannot do. The adapter throws it and never weakens the request. */
export class BoatUnsupportedError extends Error {
  override readonly name = "BoatUnsupportedError";
  constructor(feature: string, detail: string) {
    super(`boat cannot enforce ${feature}: ${detail}`);
  }
}

/**
 * Maps an Eve network policy to a boat network policy.
 *
 * | Eve                                  | boat                                   |
 * |--------------------------------------|----------------------------------------|
 * | `"allow-all"`, or `allow` with `"*"` | `open`                                 |
 * | `"deny-all"`, or an empty allow-list | `deny`                                 |
 * | `allow` domains, `subnets.allow`     | `allow` with the domains and the CIDRs |
 *
 * Throws for `subnets.deny` and for rules with `transform`, `forwardURL` or `match`:
 * boat has no deny list and does not change requests.
 */
export function toBoatNetworkPolicy(policy: SandboxNetworkPolicy): BoatNetworkPolicy {
  if (policy === "allow-all") return { mode: "open" };
  if (policy === "deny-all") return { mode: "deny" };
  if (typeof policy !== "object" || policy === null) {
    throw new BoatUnsupportedError("this network policy", `expected "allow-all", "deny-all" or an object, got ${JSON.stringify(policy)}`);
  }

  if (policy.subnets?.deny?.length) {
    throw new BoatUnsupportedError("subnets.deny", "boat has no deny list. Use an allow-list: boat blocks all that is not in it.");
  }
  const domains: string[] = [];
  if (Array.isArray(policy.allow)) {
    domains.push(...(policy.allow as readonly string[]));
  } else {
    for (const [domain, rules] of Object.entries(policy.allow ?? {})) {
      if (rules.length > 0) {
        throw new BoatUnsupportedError(`rules on "${domain}"`, "boat does not inject headers, forward requests or match on a request. Give the sandbox the credential with `env`.");
      }
      domains.push(domain);
    }
  }
  const subnets = policy.subnets?.allow ?? [];
  if (domains.includes("*")) return { mode: "open" };
  const allow = [...new Set([...domains, ...subnets])];
  return allow.length === 0 ? { mode: "deny" } : { mode: "allow", allow };
}
