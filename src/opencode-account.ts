/**
 * Read OpenCode account credentials from the local OpenCode database.
 * This is read-only: the plugin never writes OpenCode's database. The
 * database is shared with the OpenCode app, so all failures are treated as
 * "no account available" and callers fall back to the anonymous tier.
 * Credential values are never logged.
 */
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

export const OPENCODE_ACCOUNT_TOKEN_PREFIX = "st_";
const CACHE_MS = 15_000;
const EXPIRY_SKEW_MS = 30_000;

export interface OpenCodeAccountCredential {
  readonly access: string;
  readonly refresh?: string | undefined;
  readonly expires?: number | undefined;
  readonly server?: string | undefined;
  readonly accountID?: string | undefined;
  readonly email?: string | undefined;
  readonly orgID?: string | undefined;
}

export interface OpenCodeAccountRecord extends OpenCodeAccountCredential {
  readonly id: string;
  readonly active: boolean;
}

/** Sanitized account row safe to return to the browser (never a token). */
export interface OpenCodeAccountInfo {
  readonly id: string;
  readonly active: boolean;
  readonly email?: string | undefined;
  readonly accountID?: string | undefined;
  readonly expires?: number | undefined;
  readonly expired: boolean;
  readonly usable: boolean;
}

let cache: {
  readonly path: string;
  readonly at: number;
  readonly records: readonly OpenCodeAccountRecord[];
} = { path: "", at: 0, records: [] };

export function isOpenCodeAccountToken(key: unknown): key is string {
  return typeof key === "string" && key.trim().startsWith(OPENCODE_ACCOUNT_TOKEN_PREFIX);
}

export function isOpenCodeAccountExpired(expires: number | undefined, now = Date.now()): boolean {
  return typeof expires === "number" && expires <= now + EXPIRY_SKEW_MS;
}

export function isOpenCodeAccountUsable(account: OpenCodeAccountCredential, now = Date.now()): boolean {
  return isOpenCodeAccountToken(account.access) && !isOpenCodeAccountExpired(account.expires, now);
}

export function openCodeDatabasePath(): string {
  const override = process.env.OPENCODE_DB_PATH?.trim();
  if (override) return override;
  const home = process.env.USERPROFILE?.trim() || homedir();
  return join(home, ".local", "share", "opencode", "opencode.db");
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function recordField(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

function parseCredential(text: string): OpenCodeAccountCredential | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") return undefined;
    const type = recordField(parsed, "type");
    const access = recordField(parsed, "access");
    if (type !== "oauth" || typeof access !== "string" || access === "") return undefined;
    const refresh = recordField(parsed, "refresh");
    const expires = recordField(parsed, "expires");
    const metadata = recordField(parsed, "metadata");
    return {
      access,
      refresh: typeof refresh === "string" && refresh !== "" ? refresh : undefined,
      expires: typeof expires === "number" && Number.isFinite(expires) ? expires : undefined,
      server: optionalString(recordField(metadata, "server")),
      accountID: optionalString(recordField(metadata, "accountID")),
      email: optionalString(recordField(metadata, "email")),
      orgID: optionalString(recordField(metadata, "orgID")),
    };
  } catch {
    return undefined;
  }
}

function readRecords(path: string): readonly OpenCodeAccountRecord[] {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    // No `label` column here: older fixtures and databases may not have it,
    // and the email from credential metadata identifies the account already.
    const rows = db
      .prepare(
        "select id, active, value from credential where integration_id = 'opencode' order by active desc, time_updated desc",
      )
      .all() as unknown as ReadonlyArray<{ id?: unknown; active?: unknown; value?: unknown }>;
    const records: OpenCodeAccountRecord[] = [];
    for (const row of rows) {
      const id =
        typeof row.id === "string"
          ? row.id
          : typeof row.id === "number" && Number.isFinite(row.id)
            ? String(row.id)
            : "";
      if (id === "" || typeof row.value !== "string") continue;
      const credential = parseCredential(row.value);
      if (!credential) continue;
      records.push({
        ...credential,
        id,
        active: row.active === 1 || row.active === true,
      });
    }
    return records;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Best effort only.
    }
  }
}

/** All local OpenCode OAuth credential rows, newest active first. */
export function readOpenCodeAccountRecords(
  options: { force?: boolean | undefined } = {},
): readonly OpenCodeAccountRecord[] {
  const now = Date.now();
  const path = openCodeDatabasePath();
  if (!options.force && cache.path === path && cache.at !== 0 && now - cache.at < CACHE_MS) {
    return cache.records;
  }
  const records = readRecords(path);
  cache = { path, at: now, records };
  return records;
}

/** Active OpenCode account credential, or undefined when unavailable. */
export function readOpenCodeAccount(
  options: { force?: boolean | undefined } = {},
): OpenCodeAccountCredential | undefined {
  const active = readOpenCodeAccountRecords(options).find((record) => record.active);
  if (!active) return undefined;
  return {
    access: active.access,
    refresh: active.refresh,
    expires: active.expires,
    server: active.server,
    accountID: active.accountID,
    email: active.email,
    orgID: active.orgID,
  };
}

/** Sanitized account list for the panel: no token or refresh value leaves the host. */
export function listOpenCodeAccounts(
  options: { force?: boolean | undefined } = {},
): readonly OpenCodeAccountInfo[] {
  const now = Date.now();
  return readOpenCodeAccountRecords(options).map((record) => {
    const expired = isOpenCodeAccountExpired(record.expires, now);
    return {
      id: record.id,
      active: record.active,
      ...(record.email === undefined ? {} : { email: record.email }),
      ...(record.accountID === undefined ? {} : { accountID: record.accountID }),
      ...(record.expires === undefined ? {} : { expires: record.expires }),
      expired,
      usable: isOpenCodeAccountUsable(record, now),
    };
  });
}

/**
 * Access token for the selected OpenCode account, or the active one when no
 * id is given. Expired or unusable credentials are ignored so the caller can
 * fall back to the anonymous free tier instead of sending a dead bearer token.
 * An explicit selection never falls back to a different local account.
 */
export function openCodeAccountAccessToken(accountId?: string): string | undefined {
  const selected = typeof accountId === "string" ? accountId.trim() : "";
  const records = readOpenCodeAccountRecords();
  const account = selected === "" ? records.find((record) => record.active) : records.find((record) => record.id === selected);
  if (!account || !isOpenCodeAccountUsable(account)) return undefined;
  return account.access;
}

export function clearOpenCodeAccountCache(): void {
  cache = { path: "", at: 0, records: [] };
}
