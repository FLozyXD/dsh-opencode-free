/** The stream options every Zen request is sent with. */
import type { FetchFunction, StreamOptions } from "@earendil-works/pi-ai";
import {
  type TransportRecorder,
  withEncryptedContentFallback,
  withoutUnresolved429Retry,
} from "./zen-fetch.js";
import {
  OPENCODE_CLIENT,
  OPENCODE_PROJECT,
  OPENCODE_USER_AGENT,
  type SessionGetter,
  ZEN_IDENTITY_HEADERS,
  ZEN_SESSION_PATTERN,
  effectiveApiKey,
  sessionHeader,
  sessionIdentity,
} from "./zen-identity.js";

/**
 * Installed by the host plugin on the main provider path only. It wraps the fetch used by one
 * stream, after the encrypted-content fallback is folded in, so it may retry with a fresh session
 * or account. Probes and account checks use the unwrapped provider.
 */
export const ACCOUNT_FAILOVER: unique symbol = Symbol("dsh-opencode-free.accountFailover");
export type AccountFailoverHook = (inner: FetchFunction) => FetchFunction;

export function compatRequestOptions<T extends StreamOptions>(
  options: T,
  getSessionId: SessionGetter,
  fallbackSession: string,
  recorder?: TransportRecorder,
): T {
  const headers = Object.fromEntries(
    Object.entries(options?.headers ?? {}).filter(
      ([name]) =>
        !ZEN_IDENTITY_HEADERS.some((owned) => owned.toLowerCase() === name.toLowerCase()),
    ),
  );
  const requestedSession = options?.sessionId ?? getSessionId() ?? fallbackSession;
  // Account checks pass a disposable final-form id: honor it as-is so it is not entered into
  // SESSION_IDS as if it were a DSH session.
  const opencodeSession =
    typeof requestedSession === "string" && ZEN_SESSION_PATTERN.test(requestedSession)
      ? requestedSession
      : sessionHeader(String(requestedSession));
  // Authorization is rebuilt from the effective key, so a stale incoming header cannot mismatch
  // it.
  const apiKey = effectiveApiKey((options as { apiKey?: unknown } | undefined)?.apiKey);
  const incomingPayload = (options as { onPayload?: unknown } | undefined)?.onPayload;
  const encryptedFetch = withEncryptedContentFallback(options?.fetch as FetchFunction | undefined, recorder);
  const failoverHook = (options as { readonly [ACCOUNT_FAILOVER]?: AccountFailoverHook } | undefined)?.[
    ACCOUNT_FAILOVER
  ];
  const fetchWithFailover = typeof failoverHook === "function" ? failoverHook(encryptedFetch) : encryptedFetch;
  return {
    ...options,
    apiKey,
    // Compaction forces cacheRetention "none", for which pi-ai drops its session headers, and
    // Zen answers 403 without them. Setting the id here keeps them.
    sessionId: opencodeSession,
    timeoutMs: options?.timeoutMs ?? 180_000,
    maxRetries: options?.maxRetries ?? 2,
    fetch: withoutUnresolved429Retry(fetchWithFailover) as T["fetch"],
    // pi-ai renders the "off" level as effort "none" or "off", values OpenCode never sends.
    // Strip them to no reasoning object, which is what OpenCode's "Default" sends. A caller's
    // onPayload runs first, so its edits are checked too.
    onPayload: (async (payload: unknown, model: never) => {
      let next = payload as Record<string, unknown>;
      if (typeof incomingPayload === "function") {
        const out = await (incomingPayload as (p: never, m: never) => unknown)(payload as never, model);
        if (out !== undefined) next = out as Record<string, unknown>;
      }
      const reasoning = next?.reasoning;
      if (reasoning !== null && typeof reasoning === "object") {
        const effort = (reasoning as { effort?: unknown }).effort;
        if (effort === "none" || effort === "off") {
          const { reasoning: _dropped, ...rest } = next;
          recorder?.notePayload(rest);
          return rest;
        }
      }
      recorder?.notePayload(next);
      return next === payload ? undefined : next;
    }) as T["onPayload"],
    headers: {
      ...headers,
      Authorization: `Bearer ${apiKey}`,
      ...sessionIdentity(opencodeSession),
      "x-opencode-client": OPENCODE_CLIENT,
      "x-opencode-project": OPENCODE_PROJECT,
      "User-Agent": OPENCODE_USER_AGENT,
    },
  };
}
