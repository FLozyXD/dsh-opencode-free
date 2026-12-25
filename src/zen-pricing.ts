/**
 * Reference prices for "what would these tokens have cost if they were paid?"
 *
 * The OpenCode account usage export reports the amount actually billed, which
 * is $0 on the free tier. To make the saved value visible, this module reads
 * prices published by Zen's own model list (the same list the catalogue
 * already treats as the source of truth). DeepSeek models use the official
 * DeepSeek API prices embedded below; other free models use their paid Zen
 * counterpart when one exists.
 *
 * Prices are public data. No account credential is sent to fetch them.
 */
import { zenListRequest } from "./zen-provider.js";

/** Price in USD per one million tokens. */
export interface TokenPrice {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cacheReadPerMillion: number;
  readonly cacheWrite5mPerMillion: number;
  readonly cacheWrite1hPerMillion: number;
}

/**
 * Official DeepSeek API USD prices per million tokens, peak rates.
 *
 * Source: https://api-docs.deepseek.com/quick_start/pricing (read 2026-12-20).
 * DeepSeek bills only cache-hit input, cache-miss input and output. It has no
 * separate cache-write rate, so written prompt tokens use the cache-miss input
 * rate. Peak rates are used because the usage export has day granularity only,
 * so the cheaper off-peak rate cannot be selected reliably. Peak rates keep the
 * estimate from understating the saving.
 */
const DEEPSEEK_OFFICIAL_PRICES: ReadonlyMap<string, TokenPrice> = new Map([
  [
    "deepseek-flash",
    {
      inputPerMillion: 0.3,
      outputPerMillion: 1.2,
      cacheReadPerMillion: 0.006,
      cacheWrite5mPerMillion: 0.3,
      cacheWrite1hPerMillion: 0.3,
    },
  ],
  [
    "deepseek-v4-pro",
    {
      inputPerMillion: 1.32,
      outputPerMillion: 3.96,
      cacheReadPerMillion: 0.044,
      cacheWrite5mPerMillion: 1.32,
      cacheWrite1hPerMillion: 1.32,
    },
  ],
]);

const EMPTY_PRICES: ReadonlyMap<string, TokenPrice> = new Map();

/** Tokens counted per model; cache writes are kept apart for their tiers. */
export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWrite5mTokens: number;
  readonly cacheWrite1hTokens: number;
}

export interface ReferencePrice {
  readonly price: TokenPrice;
  /** The published model id whose price was used. */
  readonly basis: string;
}

export interface SavedEstimate {
  readonly savedUsd: number;
  readonly unpricedTokens: number;
}

export interface PriceBook {
  /**
   * Published paid prices by model id. Resolves null when no pricing answer
   * has ever been obtained; built-in DeepSeek official prices are still
   * applied, and callers omit the estimate only when nothing could be priced.
   */
  prices(): Promise<ReadonlyMap<string, TokenPrice> | null>;
}

interface PriceFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export type PriceFetch = (
  url: string,
  init: { readonly headers: Record<string, string>; readonly signal?: AbortSignal },
) => Promise<PriceFetchResponse>;

export interface CreatePriceBookOptions {
  readonly fetchImpl?: PriceFetch;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
  readonly request?: () => { url: string; headers: Record<string, string> };
}

const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_FAILURE_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function optionalPrice(value: unknown): { ok: true; value: number } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: 0 };
  const parsed = nonNegative(value);
  return parsed === undefined ? { ok: false } : { ok: true, value: parsed };
}

function durationMinutes(key: string): number | undefined {
  const match = /^(\d+)\s*(m|h|d)$/i.exec(key.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return undefined;
  const unit = match[2].toLowerCase();
  if (unit === "m") return amount;
  if (unit === "h") return amount * 60;
  return amount * 24 * 60;
}

function writePrices(
  value: unknown,
): { ok: true; short: number; long: number } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, short: 0, long: 0 };
  if (typeof value === "number") {
    const parsed = nonNegative(value);
    return parsed === undefined ? { ok: false } : { ok: true, short: parsed, long: parsed };
  }
  if (!isRecord(value)) return { ok: false };
  const tiers: { minutes: number; price: number }[] = [];
  for (const [key, raw] of Object.entries(value)) {
    const price = nonNegative(raw);
    if (price === undefined) return { ok: false };
    const minutes = durationMinutes(key);
    if (minutes !== undefined) tiers.push({ minutes, price });
  }
  if (tiers.length === 0) return { ok: true, short: 0, long: 0 };
  tiers.sort((a, b) => a.minutes - b.minutes);
  return { ok: true, short: tiers[0]!.price, long: tiers[tiers.length - 1]!.price };
}

function priceOf(record: Record<string, unknown>): TokenPrice | undefined {
  if (record.type !== "chat") return undefined;
  const cost = record.cost;
  if (!isRecord(cost)) return undefined;
  const text = cost.text;
  if (!isRecord(text)) return undefined;
  const input = text.input;
  const output = text.output;
  if (!isRecord(input) || !isRecord(output)) return undefined;
  const inputPrice = nonNegative(input.price);
  const outputPrice = nonNegative(output.price);
  if (inputPrice === undefined || outputPrice === undefined) return undefined;
  const inputCache = isRecord(input.cache) ? input.cache : undefined;
  const outputCache = isRecord(output.cache) ? output.cache : undefined;
  const read = optionalPrice(inputCache?.read ?? outputCache?.read);
  if (!read.ok) return undefined;
  const write = writePrices(inputCache?.write ?? outputCache?.write);
  if (!write.ok) return undefined;
  return {
    inputPerMillion: inputPrice,
    outputPerMillion: outputPrice,
    cacheReadPerMillion: read.value,
    cacheWrite5mPerMillion: write.short,
    cacheWrite1hPerMillion: write.long,
  };
}

function isFreePrice(price: TokenPrice): boolean {
  return (
    price.inputPerMillion === 0 &&
    price.outputPerMillion === 0 &&
    price.cacheReadPerMillion === 0 &&
    price.cacheWrite5mPerMillion === 0 &&
    price.cacheWrite1hPerMillion === 0
  );
}

/**
 * Published paid chat prices from Zen's model list. Free entries themselves
 * are omitted: they carry a zero price, and the useful reference is their paid
 * counterpart, resolved by {@link referencePriceFor}.
 */
export function parseZenPriceList(body: unknown): Map<string, TokenPrice> | null {
  if (!isRecord(body) || !Array.isArray(body.data)) return null;
  const prices = new Map<string, TokenPrice>();
  let readableChats = 0;
  for (const raw of body.data) {
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id === "") continue;
    if (raw.type !== "chat") continue;
    const price = priceOf(raw);
    if (price === undefined) continue;
    readableChats += 1;
    if (!isFreePrice(price)) prices.set(raw.id, price);
  }
  return readableChats === 0 ? null : prices;
}

function officialDeepSeekPriceFor(model: string): ReferencePrice | undefined {
  const base = model.endsWith("-free") ? model.slice(0, -"-free".length) : model;
  let official: string | undefined;
  if (
    base === "deepseek-flash" ||
    base.startsWith("deepseek-v4-flash") ||
    base.startsWith("deepseek-v4.1-flash")
  ) {
    official = "deepseek-flash";
  } else if (base === "deepseek-v4-pro" || base.startsWith("deepseek-v4-pro-")) {
    official = "deepseek-v4-pro";
  }
  if (official === undefined) return undefined;
  const price = DEEPSEEK_OFFICIAL_PRICES.get(official);
  return price === undefined ? undefined : { price, basis: official };
}

/**
 * Resolve the reference price for a usage-export model id. DeepSeek ids (and
 * their `-free` forms) use the official DeepSeek API price; other paid ids use
 * their own published Zen price, and a `-free` id falls back to the same id
 * without the suffix when that paid model is published.
 */
export function referencePriceFor(
  model: string,
  prices: ReadonlyMap<string, TokenPrice>,
): ReferencePrice | undefined {
  const official = officialDeepSeekPriceFor(model);
  if (official !== undefined) return official;
  const exact = prices.get(model);
  if (exact !== undefined) return { price: exact, basis: model };
  if (model.endsWith("-free")) {
    const base = model.slice(0, -"-free".length);
    const paid = prices.get(base);
    if (paid !== undefined) return { price: paid, basis: base };
  }
  return undefined;
}

/** Price one model's token usage at the given per-million rates. */
export function costOf(tokens: TokenUsage, price: TokenPrice): number {
  return (
    tokens.inputTokens * price.inputPerMillion +
    tokens.outputTokens * price.outputPerMillion +
    tokens.cacheReadTokens * price.cacheReadPerMillion +
    tokens.cacheWrite5mTokens * price.cacheWrite5mPerMillion +
    tokens.cacheWrite1hTokens * price.cacheWrite1hPerMillion
  ) / 1_000_000;
}

/**
 * Total the estimated value of every priced model and count the tokens that
 * could not be priced, so the panel can say what the estimate leaves out.
 * When `prices` is null (the Zen list is unavailable), only models with an
 * embedded official price are estimated; the result is null when none of the
 * models could be priced, so callers omit the estimate instead of showing $0.
 */
export function estimateSavedUsage(
  byModel: ReadonlyMap<string, TokenUsage>,
  prices: ReadonlyMap<string, TokenPrice> | null,
): SavedEstimate | null {
  let savedUsd = 0;
  let unpricedTokens = 0;
  let pricedModels = 0;
  const zenPrices = prices ?? EMPTY_PRICES;
  for (const [model, tokens] of byModel) {
    const reference = referencePriceFor(model, zenPrices);
    if (reference === undefined) {
      unpricedTokens +=
        tokens.inputTokens +
        tokens.outputTokens +
        tokens.cacheReadTokens +
        tokens.cacheWrite5mTokens +
        tokens.cacheWrite1hTokens;
      continue;
    }
    pricedModels += 1;
    savedUsd += costOf(tokens, reference.price);
  }
  if (prices === null && pricedModels === 0) return null;
  return {
    savedUsd: Math.round(savedUsd * 1_000_000) / 1_000_000,
    unpricedTokens: Math.round(unpricedTokens),
  };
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

/**
 * Lazily fetched, in-memory price book. A stale last-good answer is kept when
 * a later refresh fails, so a transient outage never turns existing estimates
 * into blanks.
 */
export function createPriceBook(options: CreatePriceBookOptions = {}): PriceBook {
  const fetchImpl: PriceFetch =
    options.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<PriceFetchResponse>);
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const request = options.request ?? zenListRequest;
  let cached: { at: number; prices: ReadonlyMap<string, TokenPrice> } | null = null;
  let failedAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<ReadonlyMap<string, TokenPrice> | null> | null = null;

  async function load(): Promise<ReadonlyMap<string, TokenPrice> | null> {
    try {
      const req = request();
      const init: { headers: Record<string, string>; signal?: AbortSignal } = { headers: req.headers };
      const signal = timeoutSignal(timeoutMs);
      if (signal !== undefined) init.signal = signal;
      const response = await fetchImpl(req.url, init);
      if (!response.ok) return null;
      const text = await response.text();
      if (text.length > MAX_BODY_BYTES) return null;
      let body: unknown;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        return null;
      }
      return parseZenPriceList(body);
    } catch {
      return null;
    }
  }

  return {
    prices() {
      const at = now();
      if (cached !== null && at - cached.at < ttlMs) return Promise.resolve(cached.prices);
      if (inflight !== null) return inflight;
      if (at - failedAt < DEFAULT_FAILURE_TTL_MS) return Promise.resolve(cached?.prices ?? null);
      const pending = load()
        .then((prices) => {
          if (prices === null) {
            failedAt = now();
            return cached?.prices ?? null;
          }
          cached = { at: now(), prices };
          return prices;
        })
        .catch(() => {
          failedAt = now();
          return cached?.prices ?? null;
        });
      inflight = pending;
      void pending
        .finally(() => {
          if (inflight === pending) inflight = null;
        })
        .catch(() => undefined);
      return pending;
    },
  };
}
