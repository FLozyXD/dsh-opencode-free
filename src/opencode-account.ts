/**
 * Read the active OpenCode account credential from the local OpenCode
 * database. This is read-only: the plugin never writes OpenCode's database.
 *
 * The database is shared with the OpenCode app, so all failures are treated as
 * "no account available" and the caller falls back to the anonymous tier.
 * Credential values are never logged.
 */
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

export const OPENCODE_ACCOUNT_TOKEN_PREFIX = "st_";
const CACHE_MS = 15_000;

export interface OpenCodeAccountCredential {
  readonly access: string;
  readonly refresh?: string | undefined;
  readonly expires?: number | undefined;
  readonly server?: unknown;
  readonly accountID?: unknown;
  readonly email?: unknown;
  readonly orgID?: unknown;
}

let cache: {
  readonly path: string;
  readonly at: number;
  readonly value: OpenCodeAccountCredential | undefined;
} = { path: "", at: 0, value: undefined };

export function isOpenCodeAccountToken(key: unknown): key is string {
  return typeof key === "string" && key.trim().startsWith(OPENCODE_ACCOUNT_TOKEN_PREFIX);
}

export function openCodeDatabasePath(): string {
  const override = process.env.OPENCODE_DB_PATH?.trim();
  if (override) return override;
  const home = process.env.USERPROFILE?.trim() || homedir();
  return join(home, ".local", "share", "opencode", "opencode.db");
}

function readCredential(path: string): OpenCodeAccountCredential | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const row = db
      .prepare(
        "select value from credential where integration_id = 'opencode' and active = 1 order by time_updated desc limit 1",
      )
      .get() as { value?: unknown } | undefined;
    if (!row || typeof row.value !== "string") return undefined;
    const value = JSON.parse(row.value) as {
      type?: unknown;
      access?: unknown;
      refresh?: unknown;
      expires?: unknown;
      metadata?: { server?: unknown; accountID?: unknown; email?: unknown; orgID?: unknown } | undefined;
    } | null;
    if (!value || value.type !== "oauth" || typeof value.access !== "string" || !value.access) return undefined;
    return {
      access: value.access,
      refresh: typeof value.refresh === "string" ? value.refresh : undefined,
      expires: typeof value.expires === "number" ? value.expires : undefined,
      server: value.metadata?.server,
      accountID: value.metadata?.accountID,
      email: value.metadata?.email,
      orgID: value.metadata?.orgID,
    };
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Best effort only.
    }
  }
}

/** Active OpenCode account credential, or undefined when unavailable. */
export function readOpenCodeAccount(options: { force?: boolean | undefined } = {}): OpenCodeAccountCredential | undefined {
  const now = Date.now();
  const path = openCodeDatabasePath();
  if (!options.force && cache.path === path && cache.at !== 0 && now - cache.at < CACHE_MS) {
    return cache.value;
  }
  const value = readCredential(path);
  cache = { path, at: now, value };
  return value;
}

/**
 * Access token for the active OpenCode account. Expired credentials are
 * ignored so the caller can fall back to the anonymous free tier instead of
 * sending a dead bearer token.
 */
export function openCodeAccountAccessToken(): string | undefined {
  const account = readOpenCodeAccount();
  if (!account || !isOpenCodeAccountToken(account.access)) return undefined;
  if (typeof account.expires === "number" && account.expires <= Date.now() + 30_000) return undefined;
  return account.access;
}

export function clearOpenCodeAccountCache(): void {
  cache = { path: "", at: 0, value: undefined };
}
