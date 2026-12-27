/**
 * Reference prices for "what would these tokens have cost if they were paid?"
 *
 * The OpenCode account usage export reports the amount actually billed, which
 * is $0 on the free tier. To make the saved value visible, this module reads
 * prices published by Zen's own model list (the same list the catalogue
 * already treats as the source of truth). DeepSeek models use the official
 * DeepSeek API price schedule embedded below, effective by usage time; other
 * free models use their paid Zen counterpart when one exists.
 *
 * Prices are public data. No account credential is sent to fetch them.
 */
import { zenListRequest } from "./zen-identity.js";

/** Price in USD per one million tokens. */
export interface TokenPrice {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cacheReadPerMillion: number;
  readonly cacheWrite5mPerMillion: number;
  readonly cacheWrite1hPerMillion: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const V4_PREVIEW_AT = Date.UTC(2026, 3, 24, 0, 0, 0);
const V4_PRICING_AT = Date.UTC(2026, 7, 16, 16, 0, 0);
const V41_FLASH_PRICING_AT = Date.UTC(2026, 8, 10, 4, 0, 0);

type DeepSeekOfficialModel = "deepseek-v4-flash" | "deepseek-flash" | "deepseek-v4-pro";

interface DeepSeekRate {
  readonly cacheHit: number;
  readonly cacheMiss: number;
  readonly output: number;
}

interface DeepSeekPricePeriod {
  readonly from: number;
  readonly until?: number;
  /** Peak-hour rate; for a flat period this equals the off-peak rate. */
  readonly peak: DeepSeekRate;
  readonly offPeak: DeepSeekRate;
}

/*
 * Official DeepSeek API USD prices per million tokens, by effective UTC time.
 *
 * Sources (read 2026-12-28):
 * - https://api-docs.deepseek.com/quick_start/pricing
 * - https://api-docs.deepseek.com/news/news260424/ (V4 launch, 2026-04-24)
 * - https://api-docs.deepseek.com/news/news260813/ (peak/off-peak from 2026-08-16 16:00 UTC)
 * - https://api-docs.deepseek.com/news/news260910/ (V4.1 Flash from 2026-09-10 04:00 UTC)
 *
 * DeepSeek bills only cache-hit input, cache-miss input and output. It has no
 * separate cache-write rate, so written prompt tokens use the cache-miss input
 * rate. The usage export is per UTC day, so each day is priced at the average
 * of its hourly rates: on weekdays 7 of 24 hours are peak and the rest
 * off-peak; weekends and Chinese public holidays are off-peak all day.
 */
const FLAT_V4_FLASH: DeepSeekRate = { cacheHit: 0.028, cacheMiss: 0.14, output: 0.28 };
const FLAT_V4_PRO: DeepSeekRate = { cacheHit: 0.145, cacheMiss: 1.74, output: 3.48 };
const PEAK_V4_FLASH: DeepSeekRate = { cacheHit: 0.014, cacheMiss: 0.44, output: 1.32 };
const OFF_PEAK_V4_FLASH: DeepSeekRate = { cacheHit: 0.007, cacheMiss: 0.22, output: 0.66 };
const PEAK_V4_PRO: DeepSeekRate = { cacheHit: 0.044, cacheMiss: 1.32, output: 3.96 };
const OFF_PEAK_V4_PRO: DeepSeekRate = { cacheHit: 0.022, cacheMiss: 0.66, output: 1.98 };
const PEAK_V41_FLASH: DeepSeekRate = { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 };
const OFF_PEAK_V41_FLASH: DeepSeekRate = { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 };

const DEEPSEEK_PRICE_PERIODS: Readonly<Record<DeepSeekOfficialModel, readonly DeepSeekPricePeriod[]>> = {
  "deepseek-v4-flash": [
    { from: V4_PREVIEW_AT, until: V4_PRICING_AT, peak: FLAT_V4_FLASH, offPeak: FLAT_V4_FLASH },
    { from: V4_PRICING_AT, until: V41_FLASH_PRICING_AT, peak: PEAK_V4_FLASH, offPeak: OFF_PEAK_V4_FLASH },
  ],
  "deepseek-v4-pro": [
    { from: V4_PREVIEW_AT, until: V4_PRICING_AT, peak: FLAT_V4_PRO, offPeak: FLAT_V4_PRO },
    { from: V4_PRICING_AT, peak: PEAK_V4_PRO, offPeak: OFF_PEAK_V4_PRO },
  ],
  "deepseek-flash": [
    { from: V41_FLASH_PRICING_AT, peak: PEAK_V41_FLASH, offPeak: OFF_PEAK_V41_FLASH },
  ],
};

function utcDayOf(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

const CHINA_PUBLIC_HOLIDAYS: ReadonlySet<string> = (() => {
  const dates: readonly (readonly [number, number])[] = [
    [Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 3)],
    [Date.UTC(2026, 1, 15), Date.UTC(2026, 1, 23)],
    [Date.UTC(2026, 3, 4), Date.UTC(2026, 3, 6)],
    [Date.UTC(2026, 4, 1), Date.UTC(2026, 4, 5)],
    [Date.UTC(2026, 5, 19), Date.UTC(2026, 5, 21)],
    [Date.UTC(2026, 8, 25), Date.UTC(2026, 8, 27)],
    [Date.UTC(2026, 9, 1), Date.UTC(2026, 9, 7)],
    [Date.UTC(2027, 0, 1), Date.UTC(2027, 0, 3)],
    [Date.UTC(2027, 1, 5), Date.UTC(2027, 1, 13)],
    [Date.UTC(2027, 3, 3), Date.UTC(2027, 3, 5)],
    [Date.UTC(2027, 4, 1), Date.UTC(2027, 4, 5)],
    [Date.UTC(2027, 5, 9), Date.UTC(2027, 5, 9)],
    [Date.UTC(2027, 8, 15), Date.UTC(2027, 8, 15)],
    [Date.UTC(2027, 9, 1), Date.UTC(2027, 9, 7)],
  ];
  const days = new Set<string>();
  for (const [from, to] of dates) {
    for (let at = from; at <= to; at += DAY_MS) days.add(utcDayOf(at));
  }
  return days;
})();

function isPeakHour(at: number): boolean {
  const date = new Date(at);
  const weekday = date.getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  if (CHINA_PUBLIC_HOLIDAYS.has(utcDayOf(at))) return false;
  const hour = date.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

function deepSeekModelBase(model: string): string {
  return model.endsWith("-free") ? model.slice(0, -"-free".length) : model;
}

function deepSeekOfficialModelAt(model: string, at: number): DeepSeekOfficialModel | undefined {
  const base = deepSeekModelBase(model);
  if (base === "deepseek-v4-pro" || base.startsWith("deepseek-v4-pro-")) return "deepseek-v4-pro";
  if (base === "deepseek-flash" || base.startsWith("deepseek-v4.1-flash")) return "deepseek-flash";
  if (base === "deepseek-v4-flash" || base.startsWith("deepseek-v4-flash-")) {
    // The legacy V4 Flash names route to V4.1 Flash from the 2026-09-10 cutover.
    return at < V41_FLASH_PRICING_AT ? "deepseek-v4-flash" : "deepseek-flash";
  }
  return undefined;
}

function isDeepSeekOfficialModel(model: string): boolean {
  return deepSeekOfficialModelAt(model, V41_FLASH_PRICING_AT) !== undefined;
}

function deepSeekPeriodFor(model: DeepSeekOfficialModel, at: number): DeepSeekPricePeriod | undefined {
  for (const period of DEEPSEEK_PRICE_PERIODS[model]) {
    if (at >= period.from && (period.until === undefined || at < period.until)) return period;
  }
  return undefined;
}

function timeOf(at: number | string | Date | undefined): number {
  if (at === undefined) return Date.now();
  if (typeof at === "number") return at;
  if (at instanceof Date) return at.getTime();
  const text = /^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T00:00:00.000Z` : at;
  return Date.parse(text);
}

/**
 * Official DeepSeek price for one UTC day, averaged over the day's hourly
 * peak/off-peak rates. A day that straddles a price revision is averaged hour
 * by hour; unpriced hours (before a model's effective date) are skipped.
 */
function officialDeepSeekPriceFor(model: string, at: number): ReferencePrice | undefined {
  if (!Number.isFinite(at)) return undefined;
  const dayStart = Math.floor(at / DAY_MS) * DAY_MS;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite5m = 0;
  let cacheWrite1h = 0;
  let pricedHours = 0;
  let basis: DeepSeekOfficialModel | undefined;
  for (let hour = 0; hour < 24; hour++) {
    const moment = dayStart + hour * HOUR_MS;
    const official = deepSeekOfficialModelAt(model, moment);
    if (official === undefined) continue;
    const period = deepSeekPeriodFor(official, moment);
    if (period === undefined) continue;
    const rate = isPeakHour(moment) ? period.peak : period.offPeak;
    input += rate.cacheMiss;
    output += rate.output;
    cacheRead += rate.cacheHit;
    cacheWrite5m += rate.cacheMiss;
    cacheWrite1h += rate.cacheMiss;
    pricedHours += 1;
    basis = official;
  }
  if (pricedHours === 0 || basis === undefined) return undefined;
  return {
    price: {
      inputPerMillion: input / pricedHours,
      outputPerMillion: output / pricedHours,
      cacheReadPerMillion: cacheRead / pricedHours,
      cacheWrite5mPerMillion: cacheWrite5m / pricedHours,
      cacheWrite1hPerMillion: cacheWrite1h / pricedHours,
    },
    basis,
  };
}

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

/**
 * Resolve the reference price for a usage-export model id. DeepSeek ids (and
 * their `-free` forms) use the official DeepSeek API price effective for the
 * UTC day containing `at`; other paid ids use their own published Zen price,
 * and a `-free` id falls back to the same id without the suffix when that paid
 * model is published.
 */
export function referencePriceFor(
  model: string,
  prices: ReadonlyMap<string, TokenPrice>,
  at?: number | string | Date,
): ReferencePrice | undefined {
  if (isDeepSeekOfficialModel(model)) return officialDeepSeekPriceFor(model, timeOf(at));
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

function rawEstimate(
  byModel: ReadonlyMap<string, TokenUsage>,
  zenPrices: ReadonlyMap<string, TokenPrice>,
  at: number,
): { savedUsd: number; unpricedTokens: number; pricedModels: number } {
  let savedUsd = 0;
  let unpricedTokens = 0;
  let pricedModels = 0;
  for (const [model, tokens] of byModel) {
    const reference = referencePriceFor(model, zenPrices, at);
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
  return { savedUsd, unpricedTokens, pricedModels };
}

function finishEstimate(
  raw: { savedUsd: number; unpricedTokens: number; pricedModels: number },
  prices: ReadonlyMap<string, TokenPrice> | null,
): SavedEstimate | null {
  if (prices === null && raw.pricedModels === 0) return null;
  return {
    savedUsd: Math.round(raw.savedUsd * 1_000_000) / 1_000_000,
    unpricedTokens: Math.round(raw.unpricedTokens),
  };
}

/**
 * Total the estimated value of every priced model and count the tokens that
 * could not be priced, so the panel can say what the estimate leaves out.
 * `at` selects the UTC day whose DeepSeek prices apply (default: now). When
 * `prices` is null (the Zen list is unavailable), only DeepSeek models are
 * estimated; the result is null when none of the models could be priced, so
 * callers omit the estimate instead of showing $0.
 */
export function estimateSavedUsage(
  byModel: ReadonlyMap<string, TokenUsage>,
  prices: ReadonlyMap<string, TokenPrice> | null,
  at?: number | string | Date,
): SavedEstimate | null {
  const raw = rawEstimate(byModel, prices ?? EMPTY_PRICES, timeOf(at));
  return finishEstimate(raw, prices);
}

/**
 * Price usage split by UTC day, applying each day's official DeepSeek prices
 * and keeping unpriced tokens from every day in one total.
 */
export function estimateSavedUsageByDay(
  byDay: ReadonlyMap<string, ReadonlyMap<string, TokenUsage>>,
  prices: ReadonlyMap<string, TokenPrice> | null,
): SavedEstimate | null {
  const zenPrices = prices ?? EMPTY_PRICES;
  let savedUsd = 0;
  let unpricedTokens = 0;
  let pricedModels = 0;
  for (const [day, byModel] of byDay) {
    const raw = rawEstimate(byModel, zenPrices, timeOf(day));
    savedUsd += raw.savedUsd;
    unpricedTokens += raw.unpricedTokens;
    pricedModels += raw.pricedModels;
  }
  return finishEstimate({ savedUsd, unpricedTokens, pricedModels }, prices);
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
