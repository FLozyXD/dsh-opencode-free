import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ACCOUNT_CHECK_MAX_TOKENS,
  checkAccountAccess,
  probeModel,
} from '../src/zen-probe.ts'
import { zenProvider } from '../src/zen-provider.ts'

const okSse = [
  'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}}',
  'data: [DONE]',
  '',
].join('\n\n')

const emptySse = [
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  'data: [DONE]',
  '',
].join('\n\n')

function sse(text) {
  return new Response(text, { headers: { 'Content-Type': 'text/event-stream' } })
}

function provider() {
  return zenProvider(
    () => 'quota-check-session',
    () => undefined,
  )
}

function checkModel(p) {
  return p.getModels().find((model) => model.api === 'openai-completions')
}

test('checkAccountAccess sends exactly one tiny request (16 output tokens) for a healthy account', async () => {
  const p = provider()
  const model = checkModel(p)
  const calls = []
  const outcome = await checkAccountAccess(model, {
    provider: p,
    apiKey: 'st_account_fixture',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body), headers: { ...init.headers } })
      return sse(okSse)
    },
  })
  assert.deepEqual(outcome, { status: 'ok' })
  assert.equal(calls.length, 1, 'no channel fallback: one request per check')
  assert.equal(calls[0].body.max_tokens, ACCOUNT_CHECK_MAX_TOKENS)
  assert.equal(ACCOUNT_CHECK_MAX_TOKENS, 16)
})

test('checkAccountAccess treats an admitted but empty 2xx as ok (reasoning may spend the ceiling)', async () => {
  const p = provider()
  const outcome = await checkAccountAccess(checkModel(p), {
    provider: p,
    apiKey: 'st_account_fixture',
    fetchImpl: async () => sse(emptySse),
  })
  assert.deepEqual(outcome, { status: 'ok' })
})

test('checkAccountAccess reports a quota refusal from an unresolved 429', async () => {
  const p = provider()
  let calls = 0
  const outcome = await checkAccountAccess(checkModel(p), {
    provider: p,
    apiKey: 'st_account_fixture',
    fetchImpl: async () => {
      calls += 1
      return new Response('{"error":{"type":"FreeUsageLimitError","message":"usage limit exceeded"}}', {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })
  assert.deepEqual(outcome, { status: 'quota', reason: 'ratelimited', httpStatus: 429 })
  assert.equal(calls, 1, 'a quota refusal is caller-scoped and must not be retried')
})

test('checkAccountAccess keeps credential and gate refusals separate from quota', async () => {
  const p = provider()
  const model = checkModel(p)
  const run = (status, body) =>
    checkAccountAccess(model, {
      provider: p,
      apiKey: 'st_account_fixture',
      fetchImpl: async () => new Response(body, { status }),
    })

  assert.deepEqual(await run(401, '{"error":{"message":"invalid x-api-key"}}'), {
    status: 'error',
    reason: 'unauthorized',
    httpStatus: 401,
  })
  assert.deepEqual(
    await run(403, '{"type":"error","error":{"type":"FreeTierError","message":"only be used from within OpenCode"}}'),
    { status: 'error', reason: 'forbidden', httpStatus: 403 },
  )
  assert.deepEqual(await run(500, 'internal error'), { status: 'error', reason: 'http', httpStatus: 500 })
})

test('checkAccountAccess reports a model-routing refusal as a model error, not as a quota verdict', async () => {
  const p = provider()
  const outcome = await checkAccountAccess(checkModel(p), {
    provider: p,
    apiKey: 'st_account_fixture',
    fetchImpl: async () => new Response('{"error":{"message":"model not found"}}', { status: 404 }),
  })
  assert.deepEqual(outcome, { status: 'error', reason: 'model', httpStatus: 404 })
})

test('checkAccountAccess maps a timeout and a transport failure to their own reasons', async () => {
  const timeoutProvider = {
    streamSimple: () => {
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    },
  }
  const transportProvider = {
    streamSimple: () => {
      throw new Error('socket closed')
    },
  }
  const model = checkModel(provider())
  assert.deepEqual(
    await checkAccountAccess(model, { provider: timeoutProvider, apiKey: 'st_account_fixture', timeoutMs: 10 }),
    { status: 'error', reason: 'timeout' },
  )
  assert.deepEqual(
    await checkAccountAccess(model, { provider: transportProvider, apiKey: 'st_account_fixture', timeoutMs: 10 }),
    { status: 'error', reason: 'network' },
  )
})

test('the check stays independent of the catalogue probe and never uses its larger budget', async () => {
  const p = provider()
  const model = checkModel(p)
  const probeCalls = []
  // The probe still asks for its own pinned ceiling; the check must not have
  // changed probeModel's contract while adding the smaller one.
  const probeFetch = async (_url, init) => {
    probeCalls.push(JSON.parse(init.body))
    return new Response('{"error":{"message":"model not found"}}', { status: 404 })
  }
  await probeModel(model, { provider: p, apiKey: 'st_account_fixture', fetchImpl: probeFetch })
  assert.ok(probeCalls.length >= 1)
  assert.equal(probeCalls[0].max_tokens, 1024)
})
