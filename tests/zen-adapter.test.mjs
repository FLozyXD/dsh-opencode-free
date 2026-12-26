import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import {
  UNRESOLVED_429_CODE,
  isUnresolved429Failure,
  withoutUnresolved429HostRetry,
} from '../src/zen-adapter.ts'

const finish = (failure) => ({ type: 'finish', reason: { kind: 'error', failure } })
const chunksOf = async (items) => {
  const seen = []
  for await (const item of withoutUnresolved429HostRetry((async function* () { yield* items })())) seen.push(item)
  return seen
}

test('an unresolved 429 reaches DSH with a code its default retry policy does not retry', async () => {
  const failure = {
    code: 'RATE_LIMIT',
    status: 429,
    providerRetryAfterMs: 1,
    requestId: 'req-1',
    message: '上游 HTTP 429（FreeUsageLimitError，原因未判定）',
  }
  const error = finish(failure)
  const [out] = await chunksOf([error])
  assert.equal(out.reason.kind, 'error')
  assert.equal(out.reason.failure.code, UNRESOLVED_429_CODE)
  assert.equal(out.reason.failure.status, 429)
  assert.equal(out.reason.failure.message, failure.message)
  assert.equal(out.reason.failure.providerRetryAfterMs, 1)
  assert.equal(out.reason.failure.requestId, 'req-1')
  assert.equal(error.reason.failure.code, 'RATE_LIMIT', 'the adapter does not mutate the upstream chunk')
  const policy = resolveRetryPolicy(undefined, 'test')
  assert.ok(policy.retryableCodes.includes('RATE_LIMIT'))
  assert.ok(!policy.retryableCodes.includes(UNRESOLVED_429_CODE))
})

test('ordinary rate limits and non-error finishes keep their DSH routing', async () => {
  const limited = { code: 'RATE_LIMIT', status: 429, message: '上游 HTTP 429' }
  const stop = { type: 'finish', reason: { kind: 'stop' } }
  const aborted = { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'FreeUsageLimitError' } } }
  const text = { type: 'text-delta', index: 0, text: 'ok' }
  const output = await chunksOf([finish(limited), stop, aborted, text])
  assert.deepEqual(output, [finish(limited), stop, aborted, text])
})

test('only the unresolved FreeUsageLimitError marker qualifies', () => {
  assert.equal(isUnresolved429Failure({ status: 429, message: 'FreeUsageLimitError' }), true)
  assert.equal(isUnresolved429Failure({ status: 429, message: 'rate_limit_error: slow down' }), false)
  assert.equal(isUnresolved429Failure({ status: 500, message: 'FreeUsageLimitError' }), false)
  assert.equal(isUnresolved429Failure({ status: 429 }), false)
})
