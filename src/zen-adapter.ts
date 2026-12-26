/**
 * DSH adapter boundary for Zen failures. DSH 0.3.0-rc.5 retries provider failures
 * through its own policy, keyed by the failure code on a finish chunk. Its generic
 * pi-ai mapping labels every HTTP 429 `RATE_LIMIT`, which the default policy retries
 * up to five times. A `FreeUsageLimitError` cannot be fixed by that retry and spends
 * the shared anonymous bucket (or repeats local-account failover work), so give only
 * that unresolved failure its own non-retryable code while keeping the real status,
 * guidance and ordinary rate-limit retries intact.
 */
import type { GenerateOptions, PreparedAdapterCall, StreamChunk } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { UNRESOLVED_429_PATTERN } from "./zen-failures.js";

/** Provider-specific failure code the default DSH retry policy does not list. */
export const UNRESOLVED_429_CODE = "UNRESOLVED_429";

/** Whether a terminal DSH failure is an unresolved Zen 429 (not an ordinary rate limit). */
export function isUnresolved429Failure(failure: { readonly status?: unknown; readonly message?: unknown }): boolean {
  return (
    failure.status === 429 &&
    typeof failure.message === "string" &&
    UNRESOLVED_429_PATTERN.test(failure.message)
  );
}

/** Rewrite only the retry-routing code; status, message, request id and delay stay intact. */
function markUnresolved429Chunk(chunk: StreamChunk): StreamChunk {
  if (chunk.type !== "finish" || chunk.reason.kind !== "error") return chunk;
  const failure = chunk.reason.failure;
  if (!isUnresolved429Failure(failure)) return chunk;
  return {
    ...chunk,
    reason: {
      ...chunk.reason,
      failure: { ...failure, code: UNRESOLVED_429_CODE },
    },
  };
}

/** Pass a model-call stream through, marking unresolved 429s as non-retryable for DSH. */
export function withoutUnresolved429HostRetry(
  chunks: AsyncIterable<StreamChunk>,
): AsyncIterable<StreamChunk> {
  return (async function* () {
    for await (const chunk of chunks) yield markUnresolved429Chunk(chunk);
  })();
}

/**
 * PiAiAdapter used by the DSH plugin. Both direct `stream()` and streams returned
 * by `prepareCall()` are wrapped because DSH dispatches through the prepared call.
 */
export class ZenPiAiAdapter extends PiAiAdapter {
  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return withoutUnresolved429HostRetry(super.stream(options));
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    const prepared = await super.prepareCall(provider, model, signal);
    return {
      ...prepared,
      stream: (options) => withoutUnresolved429HostRetry(prepared.stream(options)),
    };
  }
}
