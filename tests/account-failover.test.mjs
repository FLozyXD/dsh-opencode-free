import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { createAccountFailover } from '../src/account-failover.ts'
import {
  freshSessionHeader,
  rotateSessionHeader,
  sessionHeader,
} from '../src/zen-identity.ts'
import { ACCOUNT_FAILOVER } from '../src/zen-request.ts'
import { zenProvider } from '../src/zen-provider.ts'
import { scriptedUpstream, textReply, textOf } from './helpers/replay-upstream.mjs'

const SESSION = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/
const SESSION_HEADERS = [
  'x-client-request-id',
  'x-opencode-session',
  'x-opencode-session-id',
  'x-session-id',
  'x-session-affinity',
]
const URL = 'https://opencode.ai/inference/openai/v1/responses'

const account = (id, access, overrides = {}) => ({ id, access, active: false, ...overrides })
const A = account('a', 'st_account_a', { active: true })
const B = account('b', 'st_account_b')
const C = account('c', 'st_account_c')

const quotaResponse = () =>
  Response.json({ error: { type: 'FreeUsageLimitError' } }, { status: 429 })
const okResponse = () => new Response('ok', { status: 200 })

function requestInit(token, session, extra = {}) {
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    'x-client-request-id': session,
    'x-opencode-session': session,
    'x-opencode-session-id': session,
    'x-session-id': session,
    'x-session-affinity': session,
    traceparent: '00-oldtrace-oldspan-01',
    b3: 'oldtrace-oldspan-1-old',
    'content-type': 'application/json',
  })
  return {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'fixture', input: 'hi', prompt_cache_key: session }),
    ...extra,
  }
}

function scripted(steps) {
  const requests = []
  const fetch = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const record = { url: String(url), headers: new Headers(init.headers), body, init }
    requests.push(record)
    const step = steps.shift()
    if (step === undefined) throw new Error(`script exhausted at request ${requests.length}`)
    return await step(record)
  }
  return { fetch, requests }
}

function setup(options = {}) {
  const {
    accounts = [A, B, C],
    selection: initialSelection = 'a',
    token = 'st_account_a',
    autoSwitchAccount = true,
    useOpenCodeAccount = true,
    checkStatus = {},
    checkKey,
    currentSelection,
    selectedAccount,
    switchAccount,
    rotationCooldownMs = 1000,
    failureCooldownMs = 1000,
  } = options
  let selection = initialSelection
  let currentNow = 10_000
  const checks = []
  const switches = []
  const controller = createAccountFailover({
    readAccounts: () => accounts,
    checkKey: async (apiKey, sessionId) => {
      checks.push({ apiKey, sessionId })
      if (checkKey !== undefined) return await checkKey(apiKey, sessionId)
      return { status: checkStatus[apiKey] ?? 'ok' }
    },
    selectedAccount: () => {
      if (selectedAccount !== undefined) return selectedAccount()
      if (!useOpenCodeAccount) return undefined
      const chosen = selection === '' ? accounts.find((row) => row.active) : accounts.find((row) => row.id === selection)
      return chosen === undefined ? undefined : { id: chosen.id, access: chosen.access }
    },
    currentSelection: currentSelection ?? (() => selection),
    switchAccount: async (accountId, expectedSelection) => {
      switches.push({ accountId, expectedSelection })
      if (switchAccount !== undefined) {
        const result = await switchAccount(accountId, expectedSelection)
        if (result !== true) return false
      } else if (selection !== expectedSelection) {
        return false
      }
      selection = accountId
      return true
    },
    useOpenCodeAccount,
    autoSwitchAccount,
    now: () => currentNow,
    rotationCooldownMs,
    failureCooldownMs,
  })
  const sessionKey = `dsh-${randomUUID()}`
  return {
    controller,
    checks,
    switches,
    sessionKey,
    getSelection: () => selection,
    setSelection: (value) => {
      selection = value
    },
    advance: (ms) => {
      currentNow += ms
    },
    request: (session = sessionHeader(sessionKey), requestToken = token) =>
      requestInit(requestToken, session),
    wrapped: (innerFetch) => controller.wrap(innerFetch, sessionKey),
  }
}

test('helper session ids rotate without reusing the previous bucket', () => {
  const key = `helper-${randomUUID()}`
  const first = sessionHeader(key)
  assert.match(first, SESSION)
  assert.equal(sessionHeader(key), first)
  const fresh = freshSessionHeader()
  assert.match(fresh, SESSION)
  assert.notEqual(fresh, first)
  const rotated = rotateSessionHeader(key)
  assert.match(rotated, SESSION)
  assert.notEqual(rotated, first)
  assert.equal(sessionHeader(key), rotated)
  // A fresh id is not registered under any DSH key we can reach.
  assert.notEqual(sessionHeader(`other-${randomUUID()}`), fresh)
})

test('429 on the same account retries once on a fresh session with matching headers and body key', async () => {
  const ctx = setup()
  const firstSession = sessionHeader(ctx.sessionKey)
  const upstream = scripted([() => quotaResponse(), () => okResponse()])
  const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request(firstSession))
  assert.equal(response.status, 200)
  assert.equal(upstream.requests.length, 2)
  assert.equal(upstream.requests[0].headers.get('authorization'), 'Bearer st_account_a')
  const retrySession = upstream.requests[1].headers.get('x-opencode-session')
  assert.match(retrySession, SESSION)
  assert.notEqual(retrySession, firstSession)
  for (const name of SESSION_HEADERS) assert.equal(upstream.requests[1].headers.get(name), retrySession)
  assert.equal(upstream.requests[1].body.prompt_cache_key, retrySession)
  assert.equal(sessionHeader(ctx.sessionKey), retrySession)
  assert.deepEqual(ctx.checks, [])
  assert.deepEqual(ctx.switches, [])
  assert.equal(ctx.getSelection(), 'a')
})

test('when the same account is still 429, the next healthy local account is selected and retried', async () => {
  const ctx = setup({ checkStatus: { st_account_b: 'ok' } })
  const firstSession = sessionHeader(ctx.sessionKey)
  const upstream = scripted([
    () => quotaResponse(),
    () => quotaResponse(),
    () => okResponse(),
  ])
  const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request(firstSession))
  assert.equal(response.status, 200)
  assert.equal(upstream.requests.length, 3)
  const rotatedOnce = upstream.requests[1].headers.get('x-opencode-session')
  const rotatedTwice = upstream.requests[2].headers.get('x-opencode-session')
  assert.notEqual(rotatedTwice, rotatedOnce)
  assert.equal(upstream.requests[0].headers.get('authorization'), 'Bearer st_account_a')
  assert.equal(upstream.requests[1].headers.get('authorization'), 'Bearer st_account_a')
  assert.equal(upstream.requests[2].headers.get('authorization'), 'Bearer st_account_b')
  assert.equal(upstream.requests[2].body.prompt_cache_key, rotatedTwice)
  assert.deepEqual(
    ctx.checks.map((check) => check.apiKey),
    ['st_account_b', 'st_account_c'],
  )
  for (const check of ctx.checks) {
    assert.match(check.sessionId, SESSION)
    assert.notEqual(check.sessionId, rotatedOnce)
    assert.notEqual(check.sessionId, rotatedTwice)
  }
  assert.deepEqual(ctx.switches, [{ accountId: 'b', expectedSelection: 'a' }])
  assert.equal(ctx.getSelection(), 'b')
  assert.equal(sessionHeader(ctx.sessionKey), rotatedTwice)
})

test('no healthy account returns the 429 and short cooldowns stop repeated probing and rotation', async () => {
  const ctx = setup({
    accounts: [A, B],
    checkStatus: { st_account_b: 'quota' },
  })
  const firstSession = sessionHeader(ctx.sessionKey)
  const firstUpstream = scripted([() => quotaResponse(), () => quotaResponse()])
  const first = await ctx.wrapped(firstUpstream.fetch)(URL, ctx.request(firstSession))
  assert.equal(first.status, 429)
  assert.equal(firstUpstream.requests.length, 2, 'one session retry, no retry loop after the failed check')
  assert.equal(ctx.checks.length, 1)
  assert.equal(ctx.switches.length, 0)
  assert.equal(ctx.getSelection(), 'a')
  const afterFirst = sessionHeader(ctx.sessionKey)
  assert.notEqual(afterFirst, firstSession)

  // A host retry inside the cooldown must not mint another bucket or probe
  // the already-rejected candidate again.
  const secondUpstream = scripted([() => quotaResponse()])
  const second = await ctx.wrapped(secondUpstream.fetch)(URL, ctx.request(afterFirst))
  assert.equal(second.status, 429)
  assert.equal(secondUpstream.requests.length, 1)
  assert.equal(secondUpstream.requests[0].headers.get('x-opencode-session'), afterFirst)
  assert.equal(ctx.checks.length, 1)
  assert.equal(ctx.switches.length, 0)

  // Once the cooldown expires a new 429 may rotate the session again.
  ctx.advance(1000)
  const thirdUpstream = scripted([() => quotaResponse(), () => quotaResponse()])
  const third = await ctx.wrapped(thirdUpstream.fetch)(URL, ctx.request(afterFirst))
  assert.equal(third.status, 429)
  assert.equal(thirdUpstream.requests.length, 2)
  assert.notEqual(thirdUpstream.requests[1].headers.get('x-opencode-session'), afterFirst)
  assert.equal(ctx.checks.length, 2, 'the candidate is eligible again after the failure cooldown')
})

test('explicit API keys, unknown shaped tokens and anonymous requests pass through untouched', async (t) => {
  await t.test('explicit sk- key passes through untouched', async () => {
    const ctx = setup({ token: 'sk_explicit_key' })
    const session = sessionHeader(ctx.sessionKey)
    const upstream = scripted([() => quotaResponse()])
    const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request(session, 'sk_explicit_key'))
    assert.equal(response.status, 429)
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0].headers.get('x-opencode-session'), session)
    assert.equal(sessionHeader(ctx.sessionKey), session)
    assert.deepEqual(ctx.checks, [])
    assert.deepEqual(ctx.switches, [])
  })

  await t.test('an st_ token not present in the local account database is untouched', async () => {
    const ctx = setup()
    const session = sessionHeader(ctx.sessionKey)
    const upstream = scripted([() => quotaResponse()])
    const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request(session, 'st_not_in_local_db'))
    assert.equal(response.status, 429)
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0].headers.get('x-opencode-session'), session)
    assert.equal(sessionHeader(ctx.sessionKey), session)
    assert.deepEqual(ctx.checks, [])
    assert.deepEqual(ctx.switches, [])
  })

  await t.test('anonymous 429 is not retried, so the shared bucket is not spent twice', async () => {
    const ctx = setup()
    const session = sessionHeader(ctx.sessionKey)
    const upstream = scripted([() => quotaResponse()])
    const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request(session, 'public'))
    assert.equal(response.status, 429)
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0].headers.get('authorization'), 'Bearer public')
    assert.equal(upstream.requests[0].headers.get('x-opencode-session'), session)
    assert.equal(sessionHeader(ctx.sessionKey), session)
    assert.deepEqual(ctx.checks, [])
    assert.deepEqual(ctx.switches, [])
  })
})

test('autoSwitchAccount false keeps only session retry; useOpenCodeAccount false disables local-account recovery', async (t) => {
  await t.test('autoSwitchAccount false', async () => {
    const ctx = setup({
      autoSwitchAccount: false,
      accounts: [A, B],
      checkStatus: { st_account_b: 'ok' },
    })
    const session = sessionHeader(ctx.sessionKey)
    const upstream = scripted([() => quotaResponse(), () => quotaResponse()])
    const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request(session))
    assert.equal(response.status, 429)
    assert.equal(upstream.requests.length, 2, 'the same-account session retry still runs')
    assert.equal(upstream.requests[0].headers.get('authorization'), 'Bearer st_account_a')
    assert.equal(upstream.requests[1].headers.get('authorization'), 'Bearer st_account_a')
    assert.notEqual(upstream.requests[1].headers.get('x-opencode-session'), session)
    assert.deepEqual(ctx.checks, [])
    assert.deepEqual(ctx.switches, [])
  })

  await t.test('useOpenCodeAccount false', async () => {
    const ctx = setup({
      useOpenCodeAccount: false,
      accounts: [A, B],
      checkStatus: { st_account_b: 'ok' },
    })
    const session = sessionHeader(ctx.sessionKey)
    const upstream = scripted([() => quotaResponse()])
    const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request(session))
    assert.equal(response.status, 429)
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0].headers.get('x-opencode-session'), session)
    assert.equal(sessionHeader(ctx.sessionKey), session)
    assert.deepEqual(ctx.checks, [])
    assert.deepEqual(ctx.switches, [])
  })
})

test('candidate checks use distinct disposable sessions and the user picking another account during a probe wins', async (t) => {
  await t.test('distinct check sessions', async () => {
    const ctx = setup({
      accounts: [A, B, C],
      checkStatus: { st_account_b: 'quota', st_account_c: 'quota' },
    })
    const upstream = scripted([() => quotaResponse(), () => quotaResponse()])
    const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request())
    assert.equal(response.status, 429)
    assert.deepEqual(
      ctx.checks.map((check) => check.apiKey).sort(),
      ['st_account_b', 'st_account_c'],
    )
    const sessions = ctx.checks.map((check) => check.sessionId)
    for (const session of sessions) assert.match(session, SESSION)
    assert.equal(new Set(sessions).size, 2)
    assert.equal(ctx.checks.some((check) => check.sessionId === sessionHeader(ctx.sessionKey)), false)
    assert.equal(ctx.switches.length, 0)
  })

  await t.test('selection changed during probe', async () => {
    let started
    let release
    const checkStarted = new Promise((resolve) => {
      started = resolve
    })
    const checkGate = new Promise((resolve) => {
      release = resolve
    })
    const ctx = setup({
      accounts: [A, B],
      checkKey: async (apiKey) => {
        assert.equal(apiKey, 'st_account_b')
        started()
        await checkGate
        return { status: 'ok' }
      },
    })
    const upstream = scripted([
      () => quotaResponse(),
      () => quotaResponse(),
      () => okResponse(),
    ])
    const pending = ctx.wrapped(upstream.fetch)(URL, ctx.request())
    await checkStarted
    ctx.setSelection('b')
    release()
    const response = await pending
    assert.equal(response.status, 200)
    assert.equal(upstream.requests.length, 3)
    assert.equal(upstream.requests[2].headers.get('authorization'), 'Bearer st_account_b')
    assert.deepEqual(ctx.switches, [], 'the concurrent selection change is honored, not overwritten')
    assert.equal(ctx.getSelection(), 'b')
  })
})

test('Auto selection switches explicitly to the healthy account', async (t) => {
  await t.test('Auto selection', async () => {
    const ctx = setup({
      accounts: [A, B],
      selection: '',
      checkStatus: { st_account_b: 'ok' },
    })
    const upstream = scripted([() => quotaResponse(), () => quotaResponse(), () => okResponse()])
    const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request())
    assert.equal(response.status, 200)
    assert.deepEqual(ctx.switches, [{ accountId: 'b', expectedSelection: '' }])
    assert.equal(ctx.getSelection(), 'b')
  })

})

test('a transport error during the retry returns the original 429 instead of throwing', async () => {
  const ctx = setup()
  const session = sessionHeader(ctx.sessionKey)
  const upstream = scripted([
    () => quotaResponse(),
    () => {
      throw new Error('network down')
    },
  ])
  const response = await ctx.wrapped(upstream.fetch)(URL, ctx.request(session))
  assert.equal(response.status, 429)
  assert.equal(upstream.requests.length, 2)
})

test('the provider hook applies rotation and account failover inside the real compat fetch chain', async () => {
  const accounts = [A, B]
  let selection = 'a'
  const controller = createAccountFailover({
    readAccounts: () => accounts,
    checkKey: async (apiKey) => ({ status: apiKey === 'st_account_b' ? 'ok' : 'quota' }),
    selectedAccount: () => {
      const chosen = accounts.find((row) => row.id === selection)
      return chosen === undefined ? undefined : { id: chosen.id, access: chosen.access }
    },
    currentSelection: () => selection,
    switchAccount: async (accountId, expectedSelection) => {
      if (selection !== expectedSelection) return false
      selection = accountId
      return true
    },
    useOpenCodeAccount: true,
    autoSwitchAccount: true,
  })
  const sessionKey = `hook-${randomUUID()}`
  const provider = zenProvider(() => sessionKey)
  const model = provider.getModels().find((candidate) => candidate.api === 'openai-completions')
  assert.ok(model, 'a completions fixture model is available')
  const upstream = scriptedUpstream([
    () => quotaResponse(),
    () => quotaResponse(),
    textReply[model.api]('FAILOVER-OK'),
  ])
  const result = await provider
    .streamSimple(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      {
        apiKey: 'st_account_a',
        maxRetries: 0,
        fetch: upstream.fetch,
        sessionId: sessionKey,
        [ACCOUNT_FAILOVER]: (inner) => controller.wrap(inner, sessionKey),
      },
    )
    .result()
  assert.equal(result.stopReason, 'stop')
  assert.equal(textOf(result), 'FAILOVER-OK')
  assert.equal(upstream.requests.length, 3)
  assert.deepEqual(
    upstream.requests.map((request) => request.headers.get('authorization')),
    ['Bearer st_account_a', 'Bearer st_account_a', 'Bearer st_account_b'],
  )
  const sessions = upstream.requests.map((request) => request.headers.get('x-opencode-session'))
  for (const session of sessions) assert.match(session, SESSION)
  assert.equal(new Set(sessions).size, 3, 'both the session retry and the account switch use fresh ids')
  for (const request of upstream.requests) {
    assert.equal(request.headers.get('x-opencode-session-id'), request.headers.get('x-opencode-session'))
    if (Object.prototype.hasOwnProperty.call(request.body, 'prompt_cache_key')) {
      assert.equal(request.body.prompt_cache_key, request.headers.get('x-opencode-session'))
    }
  }
  assert.equal(selection, 'b')
  assert.equal(sessionHeader(sessionKey), sessions[2])
})
