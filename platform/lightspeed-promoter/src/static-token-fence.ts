// idp#8302, #8986: the static ingress token is the one credential that is not a Solomon grant. It
// stays admitted ("dual_audit", every use logged) until SOLOMON-WEB-ROUNDTRIP-PROOF-V1 prints green on
// main and the estate's own callers hold grants; then STATIC_INGRESS_FENCE_MODE=grant_only refuses it.
export type StaticFenceMode = "dual_audit" | "grant_only";

/** Anything but the exact string "grant_only" is dual_audit: a typo must never close a door that
 *  callers still need, and never open one either (grant_only is the only stricter value). */
export function staticFenceMode(env: { STATIC_INGRESS_FENCE_MODE?: string }): StaticFenceMode {
  return env.STATIC_INGRESS_FENCE_MODE === "grant_only" ? "grant_only" : "dual_audit";
}

export type StaticTokenVerdict =
  | { kind: "GATEWAY_GRANT"; reason: string }
  | { kind: "STATIC_ALLOWED_AUDIT"; reason: string }
  | { kind: "REFUSED"; reason: string };

/**
 * `staticTokenMatches` is the caller's constant-time comparison against the configured token (see
 * constantTimeBearerMatch); this function never compares secrets itself.
 */
export function evaluateStaticTokenFallback(input: {
  bearerToken: string;
  fenceMode: StaticFenceMode;
  staticTokenMatches: boolean;
}): StaticTokenVerdict {
  const token = input.bearerToken.trim();
  if (!token) return { kind: "REFUSED", reason: "ERR_EMPTY_BEARER_TOKEN" };
  if (token.startsWith("mtg1_")) return { kind: "GATEWAY_GRANT", reason: "EVALUATE_VIA_SOLOMON_INTROSPECT" };
  if (input.fenceMode === "grant_only") return { kind: "REFUSED", reason: "ERR_STATIC_INGRESS_TOKEN_FENCED_USE_MTG1_GRANT" };
  if (input.staticTokenMatches) return { kind: "STATIC_ALLOWED_AUDIT", reason: "WARN_LEGACY_STATIC_TOKEN_USED_BEFORE_FENCE" };
  return { kind: "REFUSED", reason: "ERR_UNRECOGNIZED_CREDENTIAL" };
}
