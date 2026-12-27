/**
 * Read-only usage/quota snapshots for the OpenCode OAuth accounts stored in
 * OpenCode's local database.
 *
 * Tokens are used only as request credentials to OpenCode's own endpoints and
 * never leave this module: neither cache entries nor returned snapshots carry
 * access/refresh values. Network failures are reduced to an allowlisted reason
 * code; upstream bodies/errors are never echoed or logged.
 */
import { isIP } from "node:net";
import {
  isOpenCodeAccountExpired,
  isOpenCodeAccountUsable,
  readOpenCodeAccountRecords,
} from "./opencode-account.js";
import type { OpenCodeAccountRecord } from "./opencode-account.js";
import { estimateSavedUsage, estimateSavedUsageByDay } from "./zen-pricing.js";
import type { PriceBook, SavedEstimate, TokenUsage } from "./zen-pricing.js";

export const OPENCODE_USAGE_RANGE = "30d" as const;
export type OpenCodeUsageRange = typeof OPENCODE_USAGE_RANGE;

export type OpenCodeAccountIssueReason =
  | "expired"
  | "unusable"
  | "unauthorized"
  | "forbidden"
  | "ratelimited"
  | "network"
  | "timeout"
  | "invalid"
  | "model"
  | "http";

/** Result of the live, one-request account check. */
export type OpenCodeAccountCheckStatus = "ok" | "quota" | "error";

export interface OpenCodeAccountQuotaCheck {
  readonly status: OpenCodeAccountCheckStatus;
  readonly reason?: OpenCodeAccountIssueReason;
  readonly httpStatus?: number;
  /** Public egress IP seen by opencode.ai for this check, when available. */
  readonly ip?: string;
  readonly checkedAt: number;
}

/** Raw outcome of one probe request, before the service stamps the time and IP. */
export type OpenCodeAccountCheckOutcome = Omit<OpenCodeAccountQuotaCheck, "checkedAt" | "ip">;

/**
 * Sends one minimal inference request with this account's credential. Injected
 * so this module keeps no transport dependency and tests can supply outcomes.
 */
export type OpenCodeAccountChecker = (
  account: OpenCodeAccountRecord,
) => Promise<OpenCodeAccountCheckOutcome>;

export interface OpenCodeAccountUsage {
  readonly status: "ok" | "unavailable";
  readonly range: OpenCodeUsageRange;
  readonly reason?: OpenCodeAccountIssueReason;
  readonly httpStatus?: number;
  readonly requests?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  /** Estimated value of these tokens at official DeepSeek API (by usage day) or paid Zen list prices. */
  readonly savedUsd?: number;
  /** Tokens of models with no reference price, excluded from savedUsd. */
  readonly unpricedTokens?: number;
}

/** Today's part of the usage export, starting at 00:00 UTC (~03:00 MSK). */
export interface OpenCodeAccountDailyUsage {
  readonly status: "ok" | "unavailable";
  readonly day: string;
  readonly reason?: OpenCodeAccountIssueReason;
  readonly httpStatus?: number;
  readonly requests?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  /** Estimated value of today's tokens at official DeepSeek API (by usage day) or paid Zen list prices. */
  readonly savedUsd?: number;
  /** Today's tokens of models with no reference price. */
  readonly unpricedTokens?: number;
}

export interface OpenCodeBudgetMeter {
  readonly kind: "budget";
  readonly ruleID?: string;
  readonly usedUsd: number;
  readonly limitUsd: number;
  readonly percent: number;
  readonly resetsAt?: number;
}

export interface OpenCodeGoMeter {
  readonly kind: "go";
  readonly window: "rolling" | "weekly" | "monthly";
  readonly percent: number;
  readonly status?: string;
  readonly resetsAt?: number;
}

export type OpenCodeQuotaMeter = OpenCodeBudgetMeter | OpenCodeGoMeter;

export interface OpenCodeAccountQuota {
  readonly status: "meters" | "none" | "unavailable";
  readonly meters: readonly OpenCodeQuotaMeter[];
  readonly reason?: OpenCodeAccountIssueReason;
  readonly httpStatus?: number;
}

export interface OpenCodeAccountUsageInfo {
  readonly id: string;
  readonly active: boolean;
  readonly email?: string;
  readonly accountID?: string;
  readonly expires?: number;
  readonly expired: boolean;
  readonly usable: boolean;
  readonly usage: OpenCodeAccountUsage;
  readonly daily: OpenCodeAccountDailyUsage;
  readonly quota: OpenCodeAccountQuota;
  /**
   * Last manual live check, when one has run. Absent until the user presses
   * the check button: the snapshot itself never spends inference quota.
   */
  readonly check?: OpenCodeAccountQuotaCheck;
}

export interface OpenCodeAccountSnapshot {
  readonly accounts: readonly OpenCodeAccountUsageInfo[];
  readonly selectedAccountId: string;
  readonly activeAccountId: string | null;
  readonly effectiveAccountId: string | null;
  readonly useOpenCodeAccount: boolean;
  readonly range: OpenCodeUsageRange;
  readonly fetchedAt: number;
}

export interface OpenCodeSnapshotOptions {
  readonly force?: boolean;
  readonly selectedAccountId?: string;
  readonly useOpenCodeAccount?: boolean;
  readonly apiKeyActive?: boolean;
}

interface FetchResponseLike {
  readonly status: number;
  readonly ok: boolean;
  text(): Promise<string>;
}

type UsageFetch = (
  url: string,
  init: { readonly headers: Record<string, string>; readonly signal?: AbortSignal },
) => Promise<FetchResponseLike>;

export interface OpenCodeAccountUsageDeps {
  readonly fetchImpl?: UsageFetch;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
  readonly readAccounts?: (options?: { readonly force?: boolean }) => readonly OpenCodeAccountRecord[];
  readonly checkAccount?: OpenCodeAccountChecker;
  /** Supplies paid reference prices for the saved-value estimate. */
  readonly priceBook?: PriceBook;
}

type CallResult =
  | { readonly ok: true; readonly status: number; readonly text: string }
  | { readonly ok: false; readonly reason: OpenCodeAccountIssueReason; readonly httpStatus?: number };

interface UsageDataset {
  readonly usage: OpenCodeAccountUsage;
  readonly daily: OpenCodeAccountDailyUsage;
  /** Per-UTC-day, per-model totals behind `usage`, when the export carries a model column. */
  readonly byDay?: ReadonlyMap<string, ReadonlyMap<string, TokenUsage>>;
  /** Per-model totals behind `daily`. */
  readonly dailyByModel?: ReadonlyMap<string, TokenUsage>;
}

interface Dataset extends UsageDataset {
  readonly quota: OpenCodeAccountQuota;
}

interface CacheEntry {
  readonly at: number;
  readonly dataset: Dataset;
}

type SourceResult =
  | { readonly kind: "none" }
  | { readonly kind: "ok"; readonly meters: readonly OpenCodeQuotaMeter[] }
  | { readonly kind: "fail"; readonly reason: OpenCodeAccountIssueReason; readonly httpStatus?: number };

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15 * 1000;
const CHECK_REASONS: ReadonlySet<OpenCodeAccountIssueReason> = new Set([
  "expired",
  "unusable",
  "unauthorized",
  "forbidden",
  "ratelimited",
  "network",
  "timeout",
  "invalid",
  "model",
  "http",
]);
const BASE_ORIGIN = "https://opencode.ai";
const USAGE_URL = `${BASE_ORIGIN}/console/api/v2/usage/export?range=${OPENCODE_USAGE_RANGE}`;
const BUDGETS_URL = `${BASE_ORIGIN}/console/api/policies/current-budgets`;
const GO_USAGE_URL = `${BASE_ORIGIN}/zen/go/v1/usage`;
const GO_WINDOWS = ["rolling", "weekly", "monthly"] as const;
// Same origin as Zen, so the address reflects the egress path to opencode.ai
// rather than a third-party echo service. No credential is sent to it.
const TRACE_URL = `${BASE_ORIGIN}/cdn-cgi/trace`;
const EGRESS_IP_TIMEOUT_MS = 5_000;
const TRACE_MAX_LENGTH = 8_192;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function statusReason(status: number): OpenCodeAccountIssueReason {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 429) return "ratelimited";
  return "http";
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  try {
    if (typeof AbortSignal === "function" && typeof AbortSignal.timeout === "function") {
      return AbortSignal.timeout(ms);
    }
  } catch {
    // No timeout signal available: the request still runs without one.
  }
  return undefined;
}

async function callText(
  fetchImpl: UsageFetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<CallResult> {
  try {
    const init: { headers: Record<string, string>; signal?: AbortSignal } = { headers };
    const signal = timeoutSignal(timeoutMs);
    if (signal !== undefined) init.signal = signal;
    const response = await fetchImpl(url, init);
    if (!response.ok) {
      return { ok: false, reason: statusReason(response.status), httpStatus: response.status };
    }
    const text = await response.text();
    return { ok: true, status: response.status, text };
  } catch (error) {
    const name = isRecord(error) && typeof error.name === "string" ? error.name : "";
    return { ok: false, reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" };
  }
}

function parseEgressIp(text: string): string | undefined {
  if (text.length > TRACE_MAX_LENGTH) return undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("ip=")) continue;
    const candidate = line.slice(3).trim();
    return isIP(candidate) === 0 ? undefined : candidate;
  }
  return undefined;
}

/**
 * Best-effort public IP for this check run. Any lookup failure simply omits
 * the address; it must never change the quota verdict.
 */
async function fetchEgressIp(fetchImpl: UsageFetch, timeoutMs: number): Promise<string | undefined> {
  const result = await callText(
    fetchImpl,
    TRACE_URL,
    { accept: "text/plain" },
    Math.min(timeoutMs, EGRESS_IP_TIMEOUT_MS),
  );
  if (!result.ok) return undefined;
  return parseEgressIp(result.text);
}

function parseCsv(text: string): string[][] | undefined {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (field !== "") return undefined;
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (quoted) return undefined;
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell !== "")) rows.push(row);
  }
  return rows;
}

function sumColumn(cells: readonly string[]): number | undefined {
  const value = cells.length === 0 || cells[0].trim() === "" ? 0 : Number(cells[0].trim());
  return Number.isFinite(value) ? value : undefined;
}

function unavailableUsage(reason: OpenCodeAccountIssueReason, httpStatus?: number): OpenCodeAccountUsage {
  return {
    status: "unavailable",
    range: OPENCODE_USAGE_RANGE,
    reason,
    ...(httpStatus === undefined ? {} : { httpStatus }),
  };
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function unavailableDaily(
  reason: OpenCodeAccountIssueReason,
  now: number,
  httpStatus?: number,
): OpenCodeAccountDailyUsage {
  return {
    status: "unavailable",
    day: utcDay(now),
    reason,
    ...(httpStatus === undefined ? {} : { httpStatus }),
  };
}

function invalidUsageDataset(now: number): UsageDataset {
  return { usage: unavailableUsage("invalid"), daily: unavailableDaily("invalid", now) };
}

function validDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

function addModelTokens(
  map: Map<string, TokenUsage>,
  model: string,
  values: Pick<
    TokenUsage,
    "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWrite5mTokens" | "cacheWrite1hTokens"
  >,
): void {
  const previous = map.get(model);
  map.set(model, {
    inputTokens: (previous?.inputTokens ?? 0) + values.inputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + values.outputTokens,
    cacheReadTokens: (previous?.cacheReadTokens ?? 0) + values.cacheReadTokens,
    cacheWrite5mTokens: (previous?.cacheWrite5mTokens ?? 0) + values.cacheWrite5mTokens,
    cacheWrite1hTokens: (previous?.cacheWrite1hTokens ?? 0) + values.cacheWrite1hTokens,
  });
}

function parseUsageCsv(text: string, now: number): UsageDataset {
  const rows = parseCsv(text);
  if (rows === undefined || rows.length === 0) return invalidUsageDataset(now);
  const header = rows[0].map((cell) => cell.trim().toLowerCase());
  const columns = [
    "requests",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_5m_tokens",
    "cache_write_1h_tokens",
    "cost_usd",
  ] as const;
  const index = new Map<string, number>();
  for (let i = 0; i < header.length; i++) index.set(header[i], i);
  const dayCol = index.get("day");
  if (dayCol === undefined) return invalidUsageDataset(now);
  const at: Record<(typeof columns)[number], number> = {
    requests: -1,
    input_tokens: -1,
    output_tokens: -1,
    cache_read_tokens: -1,
    cache_write_5m_tokens: -1,
    cache_write_1h_tokens: -1,
    cost_usd: -1,
  };
  for (const name of columns) {
    const found = index.get(name);
    if (found === undefined) return invalidUsageDataset(now);
    at[name] = found;
  }
  const modelCol = index.get("model");
  const byDay = modelCol === undefined ? undefined : new Map<string, Map<string, TokenUsage>>();
  const dailyByModel = modelCol === undefined ? undefined : new Map<string, TokenUsage>();
  const today = utcDay(now);
  let requests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWrite5m = 0;
  let cacheWrite1h = 0;
  let costUsd = 0;
  let dailyRequests = 0;
  let dailyInput = 0;
  let dailyOutput = 0;
  let dailyRead = 0;
  let daily5m = 0;
  let daily1h = 0;
  let dailyCost = 0;
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const dayCell = (cells[dayCol] ?? "").trim();
    let rowDay: string;
    if (/^\d{4}-\d{2}-\d{2}/.test(dayCell)) {
      rowDay = dayCell.slice(0, 10);
    } else {
      const parsed = Date.parse(dayCell);
      if (!Number.isFinite(parsed)) return invalidUsageDataset(now);
      rowDay = utcDay(parsed);
    }
    if (!validDay(rowDay)) return invalidUsageDataset(now);
    const pick = (name: (typeof columns)[number]): number | undefined => {
      const col = at[name];
      return col < 0 || col >= cells.length ? undefined : sumColumn([cells[col]]);
    };
    const values = {
      requests: pick("requests"),
      inputTokens: pick("input_tokens"),
      outputTokens: pick("output_tokens"),
      cacheReadTokens: pick("cache_read_tokens"),
      cacheWrite5m: pick("cache_write_5m_tokens"),
      cacheWrite1h: pick("cache_write_1h_tokens"),
      costUsd: pick("cost_usd"),
    };
    if (
      values.requests === undefined ||
      values.inputTokens === undefined ||
      values.outputTokens === undefined ||
      values.cacheReadTokens === undefined ||
      values.cacheWrite5m === undefined ||
      values.cacheWrite1h === undefined ||
      values.costUsd === undefined
    ) {
      return invalidUsageDataset(now);
    }
    requests += values.requests;
    inputTokens += values.inputTokens;
    outputTokens += values.outputTokens;
    cacheReadTokens += values.cacheReadTokens;
    cacheWrite5m += values.cacheWrite5m;
    cacheWrite1h += values.cacheWrite1h;
    costUsd += values.costUsd;
    // Only zero-cost rows count as saved. A paid row's tokens were actually
    // billed, so pricing them at their own list price is not a saving.
    if (values.costUsd <= 0 && byDay !== undefined && modelCol !== undefined) {
      const model = (cells[modelCol] ?? "").trim();
      const tokens = {
        inputTokens: values.inputTokens,
        outputTokens: values.outputTokens,
        cacheReadTokens: values.cacheReadTokens,
        cacheWrite5mTokens: values.cacheWrite5m,
        cacheWrite1hTokens: values.cacheWrite1h,
      };
      let dayModels = byDay.get(rowDay);
      if (dayModels === undefined) {
        dayModels = new Map<string, TokenUsage>();
        byDay.set(rowDay, dayModels);
      }
      addModelTokens(dayModels, model, tokens);
      if (rowDay === today && dailyByModel !== undefined) {
        addModelTokens(dailyByModel, model, tokens);
      }
    }
    if (rowDay === today) {
      dailyRequests += values.requests;
      dailyInput += values.inputTokens;
      dailyOutput += values.outputTokens;
      dailyRead += values.cacheReadTokens;
      daily5m += values.cacheWrite5m;
      daily1h += values.cacheWrite1h;
      dailyCost += values.costUsd;
    }
  }
  const cacheWriteTokens = cacheWrite5m + cacheWrite1h;
  const dailyCacheWrite = daily5m + daily1h;
  return {
    usage: {
      status: "ok",
      range: OPENCODE_USAGE_RANGE,
      requests: Math.round(requests),
      inputTokens: Math.round(inputTokens),
      outputTokens: Math.round(outputTokens),
      cacheReadTokens: Math.round(cacheReadTokens),
      cacheWriteTokens: Math.round(cacheWriteTokens),
      totalTokens: Math.round(inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens),
      costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
    },
    daily: {
      status: "ok",
      day: today,
      requests: Math.round(dailyRequests),
      inputTokens: Math.round(dailyInput),
      outputTokens: Math.round(dailyOutput),
      cacheReadTokens: Math.round(dailyRead),
      cacheWriteTokens: Math.round(dailyCacheWrite),
      totalTokens: Math.round(dailyInput + dailyOutput + dailyRead + dailyCacheWrite),
      costUsd: Math.round(dailyCost * 1_000_000) / 1_000_000,
    },
    ...(byDay === undefined ? {} : { byDay }),
    ...(dailyByModel === undefined ? {} : { dailyByModel }),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function fetchUsage(
  fetchImpl: UsageFetch,
  account: OpenCodeAccountRecord,
  now: number,
  timeoutMs: number,
): Promise<UsageDataset> {
  return callText(
    fetchImpl,
    USAGE_URL,
    { accept: "text/csv", authorization: `Bearer ${account.access}` },
    timeoutMs,
  ).then((result) => {
    if (!result.ok) {
      return {
        usage: unavailableUsage(result.reason, result.httpStatus),
        daily: unavailableDaily(result.reason, now, result.httpStatus),
      };
    }
    return parseUsageCsv(result.text, now);
  });
}

function fetchBudgets(
  fetchImpl: UsageFetch,
  account: OpenCodeAccountRecord,
  orgID: string,
  timeoutMs: number,
): Promise<SourceResult> {
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${account.access}`,
    "x-org-id": orgID,
  };
  return callText(fetchImpl, BUDGETS_URL, headers, timeoutMs).then((result): SourceResult => {
    if (!result.ok) {
      if (result.httpStatus === 403) return { kind: "none" };
      return {
        kind: "fail",
        reason: result.reason,
        ...(result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus }),
      };
    }
    const parsed = parseJson(result.text);
    if (!Array.isArray(parsed)) return { kind: "fail", reason: "invalid" };
    const meters: OpenCodeBudgetMeter[] = [];
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      const limit = item.limitDollars;
      const spent = item.spentDollars;
      if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) {
        return { kind: "fail", reason: "invalid" };
      }
      if (typeof spent !== "number" || !Number.isFinite(spent) || spent < 0) {
        return { kind: "fail", reason: "invalid" };
      }
      const ruleID = typeof item.ruleID === "string" && item.ruleID !== "" ? item.ruleID : undefined;
      const resetsAt = typeof item.resetsAt === "number" && Number.isFinite(item.resetsAt) && item.resetsAt > 0
        ? item.resetsAt
        : undefined;
      const percent = limit > 0 ? Math.round((spent / limit) * 10_000) / 100 : 0;
      meters.push({
        kind: "budget",
        ...(ruleID === undefined ? {} : { ruleID }),
        usedUsd: spent,
        limitUsd: limit,
        percent,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      });
    }
    return { kind: "ok", meters };
  });
}

function fetchGo(
  fetchImpl: UsageFetch,
  account: OpenCodeAccountRecord,
  orgID: string,
  timeoutMs: number,
): Promise<SourceResult> {
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${account.access}`,
    "x-opencode-org-id": orgID,
  };
  return callText(fetchImpl, GO_USAGE_URL, headers, timeoutMs).then((result): SourceResult => {
    if (!result.ok) {
      if (result.httpStatus === 403) return { kind: "none" };
      return {
        kind: "fail",
        reason: result.reason,
        ...(result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus }),
      };
    }
    const parsed = parseJson(result.text);
    if (!isRecord(parsed) || !isRecord(parsed.usage)) return { kind: "fail", reason: "invalid" };
    const usage = parsed.usage;
    const meters: OpenCodeGoMeter[] = [];
    for (const window of GO_WINDOWS) {
      const raw = usage[window];
      if (raw === undefined) continue;
      if (!isRecord(raw)) return { kind: "fail", reason: "invalid" };
      const percent = raw.percent;
      if (typeof percent !== "number" || !Number.isFinite(percent)) return { kind: "fail", reason: "invalid" };
      const status = typeof raw.status === "string" && raw.status !== "" ? raw.status : undefined;
      const resetsRaw = typeof raw.resetsAt === "string" ? Date.parse(raw.resetsAt) : Number.NaN;
      const resetsAt = Number.isFinite(resetsRaw) && resetsRaw > 0 ? resetsRaw : undefined;
      meters.push({
        kind: "go",
        window,
        percent: Math.max(0, Math.min(100, Math.round(percent * 100) / 100)),
        ...(status === undefined ? {} : { status }),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      });
    }
    return { kind: "ok", meters };
  });
}

function combineQuota(sources: readonly SourceResult[]): OpenCodeAccountQuota {
  const meters: OpenCodeQuotaMeter[] = [];
  let failure: { reason: OpenCodeAccountIssueReason; httpStatus?: number } | undefined;
  for (const source of sources) {
    if (source.kind === "ok") meters.push(...source.meters);
    else if (source.kind === "fail" && failure === undefined) {
      failure = {
        reason: source.reason,
        ...(source.httpStatus === undefined ? {} : { httpStatus: source.httpStatus }),
      };
    }
  }
  if (meters.length > 0) return { status: "meters", meters };
  if (failure !== undefined) {
    return {
      status: "unavailable",
      meters: [],
      reason: failure.reason,
      ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
    };
  }
  return { status: "none", meters: [] };
}

function fetchQuota(
  fetchImpl: UsageFetch,
  account: OpenCodeAccountRecord,
  timeoutMs: number,
): Promise<OpenCodeAccountQuota> {
  const orgID = account.orgID?.trim() ?? "";
  if (orgID === "") {
    return Promise.resolve({ status: "unavailable", meters: [], reason: "unusable" });
  }
  return Promise.all([
    fetchBudgets(fetchImpl, account, orgID, timeoutMs),
    fetchGo(fetchImpl, account, orgID, timeoutMs),
  ]).then(combineQuota);
}

function datasetFor(
  fetchImpl: UsageFetch,
  account: OpenCodeAccountRecord,
  now: number,
  timeoutMs: number,
  priceBook: PriceBook | undefined,
): Promise<Dataset> {
  const usable = isOpenCodeAccountUsable(account, now);
  if (!usable) {
    const reason: OpenCodeAccountIssueReason = isOpenCodeAccountExpired(account.expires, now) ? "expired" : "unusable";
    return Promise.resolve({
      usage: unavailableUsage(reason),
      daily: unavailableDaily(reason, now),
      quota: { status: "unavailable", meters: [], reason },
    });
  }
  return Promise.all([
    fetchUsage(fetchImpl, account, now, timeoutMs),
    fetchQuota(fetchImpl, account, timeoutMs),
    priceBook === undefined ? Promise.resolve(null) : priceBook.prices().catch(() => null),
  ]).then(([usage, quota, prices]) => {
    if (priceBook === undefined) return { ...usage, quota };
    const stamp = (
      entry: OpenCodeAccountUsage | OpenCodeAccountDailyUsage,
      estimate: SavedEstimate | null,
    ): OpenCodeAccountUsage | OpenCodeAccountDailyUsage => {
      if (entry.status !== "ok" || estimate === null) return entry;
      return { ...entry, savedUsd: estimate.savedUsd, unpricedTokens: estimate.unpricedTokens };
    };
    const usageEstimate =
      usage.byDay === undefined ? null : estimateSavedUsageByDay(usage.byDay, prices);
    const dailyEstimate =
      usage.dailyByModel === undefined
        ? null
        : estimateSavedUsage(usage.dailyByModel, prices, usage.daily.day);
    return {
      ...usage,
      usage: stamp(usage.usage, usageEstimate) as OpenCodeAccountUsage,
      daily: stamp(usage.daily, dailyEstimate) as OpenCodeAccountDailyUsage,
      quota,
    };
  });
}

function summaryOf(
  account: OpenCodeAccountRecord,
  now: number,
): Omit<OpenCodeAccountUsageInfo, "usage" | "daily" | "quota"> {
  return {
    id: account.id,
    active: account.active,
    ...(account.email === undefined ? {} : { email: account.email }),
    ...(account.accountID === undefined ? {} : { accountID: account.accountID }),
    ...(account.expires === undefined ? {} : { expires: account.expires }),
    expired: isOpenCodeAccountExpired(account.expires, now),
    usable: isOpenCodeAccountUsable(account, now),
  };
}

export interface OpenCodeAccountService {
  snapshot(options?: OpenCodeSnapshotOptions): Promise<OpenCodeAccountSnapshot>;
  /**
   * Run one minimal inference request per local account and return the
   * snapshot with the results attached. Concurrent clicks share one run so a
   * double click cannot spend the accounts' quota twice.
   */
  checkQuota(options?: OpenCodeSnapshotOptions): Promise<OpenCodeAccountSnapshot>;
}

export function createOpenCodeAccountService(deps: OpenCodeAccountUsageDeps = {}): OpenCodeAccountService {
  const fetchImpl: UsageFetch =
    deps.fetchImpl ??
    ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<FetchResponseLike>);
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const readAccounts =
    deps.readAccounts ?? ((options?: { force?: boolean }) => readOpenCodeAccountRecords(options));
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<Dataset>>();
  const checks = new Map<string, OpenCodeAccountQuotaCheck>();
  let checkInflight: Promise<OpenCodeAccountSnapshot> | null = null;

  function load(account: OpenCodeAccountRecord, at: number, force: boolean): Promise<Dataset> {
    if (!force) {
      const cached = cache.get(account.id);
      if (cached !== undefined && at - cached.at < ttlMs) return Promise.resolve(cached.dataset);
      const running = inflight.get(account.id);
      if (running !== undefined) return running;
    }
    const pending = datasetFor(fetchImpl, account, at, timeoutMs, deps.priceBook).then((dataset) => {
      cache.set(account.id, { at, dataset });
      return dataset;
    });
    inflight.set(account.id, pending);
    void pending
      .finally(() => {
        if (inflight.get(account.id) === pending) inflight.delete(account.id);
      })
      .catch(() => undefined);
    return pending;
  }

  function sanitizeCheck(outcome: OpenCodeAccountCheckOutcome): OpenCodeAccountCheckOutcome {
    const status: OpenCodeAccountCheckStatus =
      outcome.status === "ok" || outcome.status === "quota" ? outcome.status : "error";
    const reason =
      status !== "ok" &&
      typeof outcome.reason === "string" &&
      CHECK_REASONS.has(outcome.reason)
        ? outcome.reason
        : undefined;
    const httpStatus =
      typeof outcome.httpStatus === "number" &&
      Number.isFinite(outcome.httpStatus) &&
      outcome.httpStatus > 0
        ? Math.floor(outcome.httpStatus)
        : undefined;
    return {
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(httpStatus === undefined ? {} : { httpStatus }),
    };
  }

  async function snapshotImpl(options: OpenCodeSnapshotOptions = {}): Promise<OpenCodeAccountSnapshot> {
    const force = options.force === true;
    const at = now();
    const records = readAccounts(force ? { force: true } : undefined);
    const present = new Set(records.map((record) => record.id));
    for (const id of cache.keys()) {
      if (!present.has(id)) cache.delete(id);
    }
    for (const id of checks.keys()) {
      if (!present.has(id)) checks.delete(id);
    }
    const datasets = await Promise.all(records.map((record) => load(record, at, force)));
    const accounts: OpenCodeAccountUsageInfo[] = records.map((record, index) => {
      const check = checks.get(record.id);
      return {
        ...summaryOf(record, at),
        usage: (datasets[index] as Dataset).usage,
        daily: (datasets[index] as Dataset).daily,
        quota: (datasets[index] as Dataset).quota,
        ...(check === undefined ? {} : { check }),
      };
    });
    const selectedAccountId = typeof options.selectedAccountId === "string" ? options.selectedAccountId.trim() : "";
    const activeRecord = records.find((record) => record.active);
    const activeAccountId = activeRecord === undefined ? null : activeRecord.id;
    const useOpenCodeAccount = options.useOpenCodeAccount !== false;
    let effectiveAccountId: string | null = null;
    if (useOpenCodeAccount && options.apiKeyActive !== true) {
      const candidate = selectedAccountId === ""
        ? activeRecord
        : records.find((record) => record.id === selectedAccountId);
      if (candidate !== undefined && isOpenCodeAccountUsable(candidate, at)) effectiveAccountId = candidate.id;
    }
    return {
      accounts,
      selectedAccountId,
      activeAccountId,
      effectiveAccountId,
      useOpenCodeAccount,
      range: OPENCODE_USAGE_RANGE,
      fetchedAt: at,
    };
  }

  async function checkOne(
    record: OpenCodeAccountRecord,
    egressIp: Promise<string | undefined>,
  ): Promise<OpenCodeAccountQuotaCheck> {
    const at = now();
    let outcome: OpenCodeAccountCheckOutcome;
    let ip: string | undefined;
    if (!isOpenCodeAccountUsable(record, at)) {
      outcome = {
        status: "error",
        reason: isOpenCodeAccountExpired(record.expires, at) ? "expired" : "unusable",
      };
    } else if (deps.checkAccount === undefined) {
      outcome = { status: "error", reason: "unusable" };
    } else {
      const checker = deps.checkAccount;
      const probe: Promise<OpenCodeAccountCheckOutcome> = Promise.resolve()
        .then(() => checker(record))
        .then((result) => sanitizeCheck(result))
        .catch((): OpenCodeAccountCheckOutcome => ({ status: "error", reason: "network" }));
      const [checked, address] = await Promise.all([probe, egressIp]);
      outcome = checked;
      ip = address;
    }
    return {
      ...outcome,
      ...(ip === undefined ? {} : { ip }),
      checkedAt: now(),
    };
  }

  return {
    snapshot: snapshotImpl,
    checkQuota(options: OpenCodeSnapshotOptions = {}): Promise<OpenCodeAccountSnapshot> {
      if (checkInflight !== null) return checkInflight;
      const pending = (async () => {
        // Fresh credential rows: a check is the user's explicit "ask upstream
        // now", so a sign-in that landed in OpenCode seconds ago must count.
        const records = readAccounts({ force: true });
        const present = new Set(records.map((record) => record.id));
        for (const id of checks.keys()) {
          if (!present.has(id)) checks.delete(id);
        }
        const egressIp: Promise<string | undefined> =
          deps.checkAccount !== undefined &&
          records.some((record) => isOpenCodeAccountUsable(record, now()))
            ? fetchEgressIp(fetchImpl, timeoutMs)
            : Promise.resolve(undefined);
        // Parallel: one request per account, each bounded by the probe's own
        // timeout, so N accounts do not multiply the wait. The lookup is shared
        // by the run: every account checked now sees the same egress address.
        const results = await Promise.all(records.map(async (record): Promise<[string, OpenCodeAccountQuotaCheck]> => {
          const check = await checkOne(record, egressIp);
          return [record.id, check];
        }));
        for (const [id, check] of results) {
          checks.set(id, check);
        }
        // snapshotImpl prunes ids that disappeared while the checks ran.
        return snapshotImpl(options);
      })();
      checkInflight = pending;
      void pending
        .finally(() => {
          if (checkInflight === pending) checkInflight = null;
        })
        .catch(() => undefined);
      return pending;
    },
  };
}
