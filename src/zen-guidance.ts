/** Rewrites a failed stream's error message into guidance the user can act on. */
import { type CallRestoration, restoreAdmissionCalls } from "./zen-admission.js";
import {
  ZEN_ACCOUNT_UNRESOLVED_429_GUIDANCE,
  ZEN_FAILURE_GUIDANCE,
  ZEN_KEY_UNRESOLVED_429_GUIDANCE,
  ZEN_TRANSPORT_GUIDANCE,
  type ZenFailureKind,
  classifyZenFailure,
} from "./zen-failures.js";
import type { RequestMaxTokens, TransportRecorder } from "./zen-fetch.js";
import { ANONYMOUS_KEY } from "./zen-identity.js";
import { isOpenCodeAccountToken } from "./opencode-account.js";

/**
 * pi-ai resolves an HTTP failure as `{ stopReason: "error", errorMessage }` with a message like
 * "OpenAI API error (403): {full body}", so status and body are both recoverable.
 */
const TRANSPORT_ERROR_PATTERN = /(?:\((\d{3})\):|^(\d{3}):? )([\s\S]*)$/;

/**
 * Append the recorded socket reason to a failure no HTTP rule placed. Appended, never
 * substituted: DSH derives the failure class from the original wording.
 */
function appendTransportDetail<T extends Record<string, unknown>>(
  record: T,
  message: string,
  recorder?: TransportRecorder,
): T {
  const detail = recorder?.detail();
  if (detail === undefined || message.includes(detail)) return record;
  return { ...record, errorMessage: `${message}｜${ZEN_TRANSPORT_GUIDANCE}（${detail}）` } as T;
}

/**
 * Wording that both overflow detectors accept (pi-ai's and DSH's `EXCEEDS_MODEL_CONTEXT`). It
 * holds no three-digit number, which DSH would read as a status.
 */
export const CONTEXT_OVERFLOW_CLAUSE = "input exceeds the context window of this model";

const GENERIC_INVALID_REQUEST = /\[invalid_request_error\] invalid request[\s"'.}\]\\]*$/i;

/**
 * Zen answers a request over the context window with the same generic `invalid request` as any
 * malformed one, so neither detector recognises it and compaction never runs. Name the overflow
 * only when the request shows it: pi-ai lowers `max_tokens` to what fits the window, so a sent
 * value below the requested one means the input was already near the limit.
 */
export function appendContextOverflowClause(message: string, tokens: RequestMaxTokens = {}): string {
  const { requested, emitted } = tokens;
  if (!GENERIC_INVALID_REQUEST.test(message)) return message;
  if (requested === undefined || emitted === undefined || !(emitted < requested)) return message;
  return `${message}｜${CONTEXT_OVERFLOW_CLAUSE}`;
}

/** An error no HTTP rule placed: add what the transport and the request tell us. */
function appendUnclassifiedDetail<T extends Record<string, unknown>>(
  record: T,
  message: string,
  recorder?: TransportRecorder,
): T {
  const withDetail = appendTransportDetail(record, message, recorder);
  const current = (withDetail as { errorMessage?: unknown }).errorMessage;
  if (typeof current !== "string") return withDetail;
  const next = appendContextOverflowClause(current, recorder?.maxTokens());
  return next === current ? withDetail : { ...withDetail, errorMessage: next };
}

/**
 * Pick guidance for the credential that actually sent the failed request. An OAuth account and
 * a Zen key do not share the anonymous IP bucket, so anonymous-tier advice answers the wrong
 * question for them.
 */
function unresolved429Guidance(key: unknown): string {
  const text = typeof key === "string" ? key.trim() : "";
  if (isOpenCodeAccountToken(text)) return ZEN_ACCOUNT_UNRESOLVED_429_GUIDANCE;
  if (text !== "" && text !== ANONYMOUS_KEY) return ZEN_KEY_UNRESOLVED_429_GUIDANCE;
  return ZEN_FAILURE_GUIDANCE["unresolved-429"];
}

/**
 * DSH classifies a failure by its message. Do not fabricate "usage limit reached" for an
 * unresolved 429: upstream sends FreeUsageLimitError for an exhausted bucket, a short rate limit,
 * and an admission refusal, and that wording makes DSH report QUOTA when the quota may be intact.
 */
function guidanceMessage(kind: Exclude<ZenFailureKind, "unknown">, status: string | undefined, key?: unknown): string {
  const detail =
    kind === "unresolved-429"
      ? `上游 HTTP ${status}（FreeUsageLimitError，原因未判定）`
      : `上游 HTTP ${status}`;
  const guidance = kind === "unresolved-429" ? unresolved429Guidance(key) : ZEN_FAILURE_GUIDANCE[kind];
  return `${guidance}（${detail}）`;
}

export function mapTransportErrorToGuidance<T>(result: T, recorder?: TransportRecorder, key?: unknown): T {
  if (!result || typeof result !== "object") return result;
  const rec = result as Record<string, unknown>;
  if (rec.stopReason !== "error" || typeof rec.errorMessage !== "string") return result;
  const m = TRANSPORT_ERROR_PATTERN.exec(rec.errorMessage);
  if (!m) return appendUnclassifiedDetail(rec, rec.errorMessage, recorder) as T;
  const kind = classifyZenFailure(Number(m[1] ?? m[2]), m[3] ?? "");
  if (kind === "unknown") return appendUnclassifiedDetail(rec, rec.errorMessage, recorder) as T;
  return { ...rec, errorMessage: guidanceMessage(kind, m[1] ?? m[2], key) } as T;
}

function mapEventErrorToGuidance<T>(event: T, recorder?: TransportRecorder, key?: unknown): T {
  if (!event || typeof event !== "object") return event;
  const rec = event as Record<string, unknown>;
  if (rec.type !== "error") return event;
  const inner = rec.error as Record<string, unknown> | undefined;
  if (!inner || typeof inner !== "object" || typeof inner.errorMessage !== "string") return event;
  const m = TRANSPORT_ERROR_PATTERN.exec(inner.errorMessage);
  if (!m) {
    return { ...rec, error: appendUnclassifiedDetail(inner, inner.errorMessage, recorder) } as T;
  }
  const kind = classifyZenFailure(Number(m[1] ?? m[2]), m[3] ?? "");
  if (kind === "unknown") {
    return { ...rec, error: appendUnclassifiedDetail(inner, inner.errorMessage, recorder) } as T;
  }
  return { ...rec, error: { ...inner, errorMessage: guidanceMessage(kind, m[1] ?? m[2], key) } } as T;
}

export function withGuidance<T extends object>(
  stream: T,
  restoration?: CallRestoration,
  recorder?: TransportRecorder,
  key?: unknown,
): T {
  return new Proxy(stream, {
    get(target, prop, _receiver) {
      if (prop === "result") {
        const inner = (target as { result: () => Promise<unknown> }).result;
        return async () => {
          const result = await inner.call(target);
          if (restoration) restoreAdmissionCalls(result, restoration);
          return mapTransportErrorToGuidance(result, recorder, key);
        };
      }
      if (prop === Symbol.asyncIterator) {
        // Not every stream shape is async-iterable: `ProbeStreamer` declares only `result()`.
        const iter = (target as Record<symbol, unknown>)[Symbol.asyncIterator];
        if (typeof iter !== "function") return Reflect.get(target, prop, target);
        const inner = (iter as () => AsyncIterableIterator<unknown>).bind(target);
        return async function* () {
          const pending: unknown[] = [];
          const incomplete = new Set<number>();
          const unavailable = restoration?.unavailable ?? [];
          for await (const event of inner()) {
            if (restoration) restoreAdmissionCalls(event, restoration);
            const frame = event as { type?: string; contentIndex?: number; partial?: { content?: { name?: string }[] } };
            if (frame.type?.startsWith("toolcall_") && typeof frame.contentIndex === "number") {
              const name = frame.partial?.content?.[frame.contentIndex]?.name ?? "";
              if (frame.type === "toolcall_end") incomplete.delete(frame.contentIndex);
              else if (unavailable.some(tool => tool.startsWith(name))) incomplete.add(frame.contentIndex);
            }
            // Hold incomplete tool names until a real tool can be told from an unavailable
            // declaration. Event order is preserved.
            if (incomplete.size > 0 || pending.length > 0) {
              pending.push(event);
              if (incomplete.size > 0) continue;
              for (const held of pending) yield mapEventErrorToGuidance(held, recorder, key);
              pending.length = 0;
              continue;
            }
            yield mapEventErrorToGuidance(event, recorder, key);
          }
          if (pending.length > 0) throw new Error("Unresolved unavailable admission tool name; no host execution is permitted.");
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
