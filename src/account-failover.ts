/**
 * Automatic recovery from free-tier 429 responses.
 *
 * Zen sometimes scopes a 429 to the `ses_` identity of one DSH conversation
 * while the account's other sessions, and the plugin's separate account check,
 * still work. Other times the account itself has no quota and another local
 * OpenCode account does. The controller below handles both, in that order:
 *
 * 1. Retry once on a fresh `ses_` for the same credential. This also handles a
 *    caller/SDK retry that still carries the previous session id by catching
 *    it up to the mapping already rotated for this DSH session.
 * 2. If the same account still answers 429 and `autoSwitchAccount` is enabled,
 *    check the other usable local accounts with one minimal request each, pick
 *    the first healthy one, persist the switch, rotate the session again, and
 *    retry the original request once.
 *
 * Only a local OpenCode account credential found in the local database is
 * eligible. Anonymous `public` shares one egress-IP bucket and existing safety
 * tests require it to be sent once, so neither step touches it; explicit API
 * keys are likewise left alone.
 *
 * There is never a third retry. A session-key cooldown stops a host retry loop
 * from minting several `ses_` identities within a few seconds, and recently
 * failed accounts are skipped until a short cooldown expires. Probe and
 * manual account checks use the unwrapped provider, so they never recurse
 * into this controller. Token values are only placed into retry headers and
 * never logged or returned.
 */
import type { FetchFunction } from "@earendil-works/pi-ai";
import {
  isOpenCodeAccountToken,
  isOpenCodeAccountUsable,
} from "./opencode-account.js";
import type { OpenCodeAccountRecord } from "./opencode-account.js";
import {
  freshSessionHeader,
  rotateSessionHeader,
  sessionHeader,
  sessionIdentity,
} from "./zen-provider.js";
import type { AccountAccessCheck } from "./zen-provider.js";

/** The local account a stream may be switched to. Never logged. */
export interface AccountFailoverSelection {
  readonly id: string;
  readonly access: string;
}

export interface AccountFailoverDeps {
  /** Read fresh OpenCode credential rows when checking candidates. */
  readonly readAccounts: (options?: { readonly force?: boolean }) => readonly OpenCodeAccountRecord[];
  /** One minimal inference request on a disposable session id. */
  readonly checkKey: (apiKey: string, sessionId: string) => Promise<AccountAccessCheck>;
  /** The usable local account currently selected, if any. */
  readonly selectedAccount: () => AccountFailoverSelection | undefined;
  /** Live configured selection: explicit account id or "" for Auto. */
  readonly currentSelection: () => string;
  /** Persist a switch only if the selection is still the expected value. */
  readonly switchAccount: (accountId: string, expectedSelection: string) => Promise<boolean>;
  readonly useOpenCodeAccount: boolean;
  readonly autoSwitchAccount: boolean;
  readonly now?: (() => number) | undefined;
  readonly rotationCooldownMs?: number | undefined;
  readonly failureCooldownMs?: number | undefined;
}

export interface AccountFailoverController {
  /** Wrap one stream's fetch with failover for its DSH session key. */
  wrap(innerFetch: FetchFunction, sessionKey: string): FetchFunction;
}

const DEFAULT_ROTATION_COOLDOWN_MS = 60_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 60_000;
const MAX_TRACKED_SESSIONS = 512;

function bearerToken(headers: Headers): string | undefined {
  const raw = headers.get("authorization");
  if (raw === null) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  const token = match?.[1]?.trim();
  return token === undefined || token === "" ? undefined : token;
}

/**
 * Rebuild the request identity for one retry. Every session header must agree
 * with the new `ses_`, and the Responses API cache key embedded in the body
 * has to follow it as well. `content-length` is left alone because every valid
 * `ses_` has the same length.
 */
function rewriteInit(init: RequestInit, token: string, session: string): RequestInit {
  const originalHeaders = new Headers(init.headers);
  const headers = new Headers(originalHeaders);
  headers.set("Authorization", `Bearer ${token}`);
  for (const [name, value] of Object.entries(sessionIdentity(session))) {
    headers.set(name, value);
  }
  const previousSession = originalHeaders.get("x-opencode-session");
  let body = init.body;
  if (typeof body === "string" && previousSession !== null) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as { readonly prompt_cache_key?: unknown }).prompt_cache_key === previousSession
      ) {
        body = JSON.stringify({ ...(parsed as Record<string, unknown>), prompt_cache_key: session });
      }
    } catch {
      // A non-JSON body still gets the corrected identity headers.
    }
  }
  return { ...init, headers, body };
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best effort only; the response is already being abandoned.
  }
}

/**
 * Create one failover controller. State is per plugin instance so a reload
 * starts clean, while all streams in this process share the same selection.
 */
export function createAccountFailover(deps: AccountFailoverDeps): AccountFailoverController {
  const now = deps.now ?? Date.now;
  const rotationCooldownMs = deps.rotationCooldownMs ?? DEFAULT_ROTATION_COOLDOWN_MS;
  const failureCooldownMs = deps.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS;
  const rotatedAt = new Map<string, number>();
  const failedAccounts = new Map<string, Map<string, number>>();

  function prune(at: number): void {
    for (const [key, rotated] of rotatedAt) {
      if (at - rotated >= rotationCooldownMs) rotatedAt.delete(key);
    }
    for (const [key, failures] of failedAccounts) {
      for (const [accountId, until] of failures) {
        if (until <= at) failures.delete(accountId);
      }
      if (failures.size === 0) failedAccounts.delete(key);
    }
    if (rotatedAt.size > MAX_TRACKED_SESSIONS) {
      const oldest = [...rotatedAt.entries()].sort((left, right) => left[1] - right[1]);
      for (const [key] of oldest.slice(0, rotatedAt.size - MAX_TRACKED_SESSIONS)) rotatedAt.delete(key);
    }
    if (failedAccounts.size > MAX_TRACKED_SESSIONS) {
      const excess = failedAccounts.size - MAX_TRACKED_SESSIONS;
      let removed = 0;
      for (const key of failedAccounts.keys()) {
        failedAccounts.delete(key);
        if (++removed >= excess) break;
      }
    }
  }

  function markFailed(sessionKey: string, accountId: string | undefined, at: number): void {
    if (accountId === undefined) return;
    const failures = failedAccounts.get(sessionKey) ?? new Map<string, number>();
    failures.set(accountId, at + failureCooldownMs);
    failedAccounts.set(sessionKey, failures);
  }

  function clearFailed(sessionKey: string, accountId: string | undefined): void {
    if (accountId === undefined) return;
    failedAccounts.get(sessionKey)?.delete(accountId);
  }

  function isRecentlyFailed(sessionKey: string, accountId: string, at: number): boolean {
    return (failedAccounts.get(sessionKey)?.get(accountId) ?? 0) > at;
  }

  function rotateOnce(sessionKey: string, at: number, force: boolean): string | undefined {
    const previous = rotatedAt.get(sessionKey);
    if (!force && previous !== undefined && at - previous < rotationCooldownMs) return undefined;
    rotatedAt.set(sessionKey, at);
    return rotateSessionHeader(sessionKey);
  }

  async function checkCandidates(
    sessionKey: string,
    failedToken: string,
    failedAccountId: string | undefined,
    records: readonly OpenCodeAccountRecord[],
    at: number,
  ): Promise<AccountFailoverSelection | undefined> {
    const candidates = records.filter(
      (record) =>
        record.id !== failedAccountId &&
        record.access !== failedToken &&
        isOpenCodeAccountUsable(record, at) &&
        !isRecentlyFailed(sessionKey, record.id, at),
    );
    if (candidates.length === 0) return undefined;
    const results = await Promise.all(
      candidates.map(async (record) => {
        try {
          const check = await deps.checkKey(record.access, freshSessionHeader());
          return { record, ok: check.status === "ok" };
        } catch {
          return { record, ok: false };
        }
      }),
    );
    let chosen: OpenCodeAccountRecord | undefined;
    for (const result of results) {
      if (result.ok) {
        if (chosen === undefined) chosen = result.record;
      } else {
        markFailed(sessionKey, result.record.id, at);
      }
    }
    return chosen === undefined ? undefined : { id: chosen.id, access: chosen.access };
  }

  function wrap(innerFetch: FetchFunction, sessionKey: string): FetchFunction {
    const wrapped = async (url: unknown, rawInit?: unknown): Promise<Response> => {
      const requestInit = rawInit as RequestInit | undefined;
      const inner = innerFetch as unknown as (input: unknown, init?: RequestInit) => Promise<Response>;
      const first = await inner(url, requestInit);
      if (first.status !== 429) return first;
      if (
        requestInit === undefined ||
        typeof requestInit.body !== "string" ||
        requestInit.signal?.aborted === true
      ) {
        return first;
      }
      const originalHeaders = new Headers(requestInit.headers);
      const failedToken = bearerToken(originalHeaders);
      const previousSession = originalHeaders.get("x-opencode-session");
      if (
        !deps.useOpenCodeAccount ||
        failedToken === undefined ||
        !isOpenCodeAccountToken(failedToken) ||
        previousSession === null
      ) {
        return first;
      }
      const at = now();
      prune(at);
      let records: readonly OpenCodeAccountRecord[];
      try {
        records = deps.readAccounts({ force: true });
      } catch {
        return first;
      }
      const failedAccount = records.find((record) => record.access === failedToken);
      if (failedAccount === undefined) return first;
      let latest = first;
      const retry = async (token: string, session: string): Promise<Response | undefined> => {
        try {
          return await inner(url, rewriteInit(requestInit, token, session));
        } catch (error) {
          if (requestInit.signal?.aborted === true) throw error;
          return undefined;
        }
      };

      // Step 1: one retry on a fresh (or already rotated) `ses_` for this same
      // credential. A request still carrying the previous id while the session
      // map already moved simply catches up; it does not mint another bucket.
      const mappedSession = sessionHeader(sessionKey);
      const retrySession =
        mappedSession !== previousSession ? mappedSession : rotateOnce(sessionKey, at, false);
      if (retrySession !== undefined) {
        const next = await retry(failedToken, retrySession);
        if (next === undefined) return latest;
        if (next.status !== 429) {
          await discard(latest);
          return next;
        }
        await discard(latest);
        latest = next;
      }

      // Step 2: check and switch to another usable local account when enabled.
      if (!deps.autoSwitchAccount) return latest;
      markFailed(sessionKey, failedAccount?.id, at);

      const selectionAtStart = deps.currentSelection();
      const selectedAtStart = deps.selectedAccount();
      let target: AccountFailoverSelection | undefined;
      let needsSwitch = false;
      if (
        selectedAtStart !== undefined &&
        selectedAtStart.access !== failedToken
      ) {
        // The user (or another stream) already selected another usable account
        // while this request was in flight; honor that rather than switching.
        target = selectedAtStart;
      } else {
        target = await checkCandidates(
          sessionKey,
          failedToken,
          failedAccount?.id,
          records,
          at,
        );
        needsSwitch = target !== undefined;
      }

      if (target !== undefined && needsSwitch) {
        if (deps.currentSelection() !== selectionAtStart) {
          const changed = deps.selectedAccount();
          target =
            changed !== undefined && changed.access !== failedToken ? changed : undefined;
        } else {
          let switched = false;
          try {
            switched = await deps.switchAccount(target.id, selectionAtStart);
          } catch {
            switched = false;
          }
          if (!switched) {
            const changed = deps.selectedAccount();
            target =
              changed !== undefined && changed.access !== failedToken ? changed : undefined;
          }
        }
      }

      if (target === undefined) return latest;

      // A new account gets its own fresh session identity. The forced rotation
      // is intentional even if the cooldown has not elapsed: the old session
      // was tied to the account that just failed.
      const switchedSession = rotateOnce(sessionKey, at, true);
      if (switchedSession === undefined) return latest;
      const switched = await retry(target.access, switchedSession);
      if (switched === undefined) return latest;
      if (switched.status === 429) {
        markFailed(sessionKey, target.id, at);
      } else {
        clearFailed(sessionKey, target.id);
      }
      await discard(latest);
      latest = switched;
      return latest;
    };
    return wrapped as FetchFunction;
  }

  return { wrap };
}
