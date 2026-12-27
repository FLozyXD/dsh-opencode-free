import assert from 'node:assert/strict'
import test from 'node:test'
import { createOpenCodeAccountService, OPENCODE_USAGE_RANGE } from '../src/opencode-account-usage.ts'

const NOW = Date.UTC(2026, 11, 18, 12)
const FUTURE = NOW + 60 * 60 * 1000

const USAGE_URL = `https://opencode.ai/console/api/v2/usage/export?range=${OPENCODE_USAGE_RANGE}`
const BUDGETS_URL = 'https://opencode.ai/console/api/policies/current-budgets'
const GO_URL = 'https://opencode.ai/zen/go/v1/usage'

function account(overrides = {}) {
  return {
    id: 'acct-a',
    active: true,
    access: 'st_secret_a',
    refresh: 'rt_refresh_a',
    expires: FUTURE,
    email: 'a@example.com',
    accountID: 'user_a',
    orgID: 'org_a',
    ...overrides,
  }
}

function response(status, text) {
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}

function csvResponse(rows) {
  const header =
    'day,user_type,user_id,user_name,provider,model,requests,input_tokens,output_tokens,' +
    'cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents,cost_usd'
  return response(200, '\uFEFF' + header + '\r\n' + rows.join('\r\n') + '\r\n')
}

function mockFetch(handlers) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: { ...init.headers } })
    const handler = url === USAGE_URL ? handlers.usage : url === BUDGETS_URL ? handlers.budgets : url === GO_URL ? handlers.go : undefined
    if (handler === undefined) throw new Error(`unexpected URL ${url}`)
    const value = typeof handler === 'function' ? handler(url, init) : handler
    if (value instanceof Error) throw value
    return value
  }
  return { calls, fetchImpl }
}

function serviceWith(accounts, handlers, options = {}) {
  const mock = mockFetch(handlers)
  let records = accounts
  const readCalls = []
  const service = createOpenCodeAccountService({
    fetchImpl: mock.fetchImpl,
    now: options.now ?? (() => NOW),
    ttlMs: options.ttlMs,
    timeoutMs: options.timeoutMs,
    ...(options.priceBook === undefined ? {} : { priceBook: options.priceBook }),
    readAccounts: (readOptions) => {
      readCalls.push(readOptions)
      return records
    },
  })
  return {
    service,
    calls: mock.calls,
    readCalls,
    setAccounts(next) {
      records = next
    },
  }
}

const OK_USAGE = csvResponse([
  '2026-12-18,user,user_a,"Doe, A",opencode,big-pickle,2,100,50,200,10,20,0,0.012345',
  '2026-12-17,user,user_a,"A ""quoted"" name",opencode,big-pickle,3,300,150,400,30,40,0,0.001',
])

test('usage export is aggregated and quota without budgets or Go meters reports none', async () => {
  const a = account()
  const ctx = serviceWith(
    [a],
    { usage: OK_USAGE, budgets: response(200, '[]'), go: response(403, '{"error":{"metadata":{"reason":"none"}}}') },
  )
  const snapshot = await ctx.service.snapshot({
    selectedAccountId: '',
    useOpenCodeAccount: true,
    apiKeyActive: false,
  })

  assert.deepEqual(snapshot, {
    accounts: [
      {
        id: 'acct-a',
        active: true,
        email: 'a@example.com',
        accountID: 'user_a',
        expires: FUTURE,
        expired: false,
        usable: true,
        usage: {
          status: 'ok',
          range: '30d',
          requests: 5,
          inputTokens: 400,
          outputTokens: 200,
          cacheReadTokens: 600,
          cacheWriteTokens: 100,
          totalTokens: 1300,
          costUsd: 0.013345,
        },
        daily: {
          status: 'ok',
          day: '2026-12-18',
          requests: 2,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 200,
          cacheWriteTokens: 30,
          totalTokens: 380,
          costUsd: 0.012345,
        },
        quota: { status: 'none', meters: [] },
      },
    ],
    selectedAccountId: '',
    activeAccountId: 'acct-a',
    effectiveAccountId: 'acct-a',
    useOpenCodeAccount: true,
    range: '30d',
    fetchedAt: NOW,
  })
  assert.equal(ctx.calls.length, 3)
  const byUrl = new Map(ctx.calls.map((call) => [call.url, call.headers]))
  assert.equal(byUrl.get(USAGE_URL).authorization, 'Bearer st_secret_a')
  assert.equal(byUrl.get(USAGE_URL).accept, 'text/csv')
  assert.equal(byUrl.get(BUDGETS_URL).authorization, 'Bearer st_secret_a')
  assert.equal(byUrl.get(BUDGETS_URL)['x-org-id'], 'org_a')
  assert.equal(byUrl.get(GO_URL).authorization, 'Bearer st_secret_a')
  assert.equal(byUrl.get(GO_URL)['x-opencode-org-id'], 'org_a')
  assert.ok(ctx.calls.every((call) => !call.url.includes('st_secret_a')))
  const serialized = JSON.stringify(snapshot)
  assert.ok(!serialized.includes('st_secret_a'))
  assert.ok(!serialized.includes('rt_refresh_a'))
  assert.ok(!('access' in snapshot.accounts[0]))
  assert.ok(!('refresh' in snapshot.accounts[0]))
})

test('zero-cost DeepSeek usage uses official API prices; paid rows and unpriced models are kept out', async () => {
  const prices = new Map([
    [
      'deepseek-v4.1-flash',
      {
        inputPerMillion: 0.12,
        outputPerMillion: 0.48,
        cacheReadPerMillion: 0.0024,
        cacheWrite5mPerMillion: 0.06,
        cacheWrite1hPerMillion: 0.12,
      },
    ],
  ])
  const usage = csvResponse([
    '2026-12-18,user,user_a,"Doe, A",opencode,deepseek-v4.1-flash-free,1,2000000,1000000,1000000,100000,200000,0,0',
    '2026-12-17,user,user_a,"Doe, A",opencode,deepseek-v4.1-flash-free,1,1000000,500000,500000,0,0,0,0',
    '2026-12-18,user,user_a,"Doe, A",opencode,deepseek-v4.1-flash,1,1000000,1000000,0,0,0,150000000,1.5',
    '2026-12-18,user,user_a,"Doe, A",opencode,big-pickle,1,5,7,11,0,0,0,0',
  ])
  const ctx = serviceWith(
    [account()],
    { usage, budgets: response(200, '[]'), go: response(403, '') },
    { priceBook: { prices: async () => prices } },
  )
  const snapshot = await ctx.service.snapshot()
  const entry = snapshot.accounts[0]
  assert.deepEqual(entry.usage, {
    status: 'ok',
    range: '30d',
    requests: 4,
    inputTokens: 4_000_005,
    outputTokens: 2_500_007,
    cacheReadTokens: 1_500_011,
    cacheWriteTokens: 300_000,
    totalTokens: 8_300_023,
    costUsd: 1.5,
    savedUsd: 1.807688,
    unpricedTokens: 23,
  })
  assert.deepEqual(entry.daily, {
    status: 'ok',
    day: '2026-12-18',
    requests: 3,
    inputTokens: 3_000_005,
    outputTokens: 2_000_007,
    cacheReadTokens: 1_000_011,
    cacheWriteTokens: 300_000,
    totalTokens: 6_300_023,
    costUsd: 1.5,
    savedUsd: 1.2245,
    unpricedTokens: 23,
  })
})

test('DeepSeek usage export is priced by UTC day across official price revisions', async () => {
  const usage = csvResponse([
    // 2026-09-09 (Wed): V4 Flash under peak/off-peak pricing, before the V4.1 cut.
    '2026-09-09,user,user_a,"Doe, A",opencode,deepseek-v4-flash-free,1,1000000,0,0,0,0,0,0',
    // 2026-09-10 (Thu): legacy name straddles the 04:00 UTC V4.1 cutover.
    '2026-09-10,user,user_a,"Doe, A",opencode,deepseek-v4-flash-free,1,1000000,0,0,0,0,0,0',
    // V4.1 Flash only has 20 priced hours on its first day.
    '2026-09-10,user,user_a,"Doe, A",opencode,deepseek-v4.1-flash-free,1,1000000,0,0,0,0,0,0',
    // The V4.1 id had no effective price before 2026-09-10 04:00 UTC.
    '2026-09-09,user,user_a,"Doe, A",opencode,deepseek-v4.1-flash-free,1,100,0,0,0,0,0,0',
    '2026-12-18,user,user_a,"Doe, A",opencode,deepseek-v4.1-flash-free,1,1000000,0,0,0,0,0,0',
    '2026-12-19,user,user_a,"Doe, A",opencode,deepseek-v4.1-flash-free,1,1000000,0,0,0,0,0,0',
    // Paid row is excluded from savings.
    '2026-12-18,user,user_a,"Doe, A",opencode,deepseek-v4.1-flash,1,1000000,0,0,0,0,50000000,0.5',
  ])
  const ctx = serviceWith(
    [account()],
    { usage, budgets: response(200, '[]'), go: response(403, '') },
    { priceBook: { prices: async () => null } },
  )
  const snapshot = await ctx.service.snapshot()
  const entry = snapshot.accounts[0]
  assert.equal(entry.usage.savedUsd, 1.022083)
  assert.equal(entry.usage.unpricedTokens, 100)
  assert.equal(entry.daily.savedUsd, 0.19375)
  assert.equal(entry.daily.unpricedTokens, 0)
})

test('DeepSeek usage keeps its official estimate when the Zen price list is unavailable', async () => {
  const usage = csvResponse([
    '2026-12-18,user,user_a,"Doe, A",opencode,deepseek-v4.1-flash-free,1,1000000,1000000,1000000,0,0,0,0',
    '2026-12-18,user,user_a,"Doe, A",opencode,big-pickle,1,10,20,30,40,50,0,0',
  ])
  const ctx = serviceWith(
    [account()],
    { usage, budgets: response(200, '[]'), go: response(403, '') },
    { priceBook: { prices: async () => null } },
  )
  const snapshot = await ctx.service.snapshot()
  const entry = snapshot.accounts[0]
  assert.equal(entry.usage.savedUsd, 0.972625)
  assert.equal(entry.usage.unpricedTokens, 150)
  assert.equal(entry.daily.savedUsd, 0.972625)
  assert.equal(entry.daily.unpricedTokens, 150)
})

test('usage omits the estimate when no pricing answer is available', async () => {
  const ctx = serviceWith(
    [account()],
    { usage: OK_USAGE, budgets: response(200, '[]'), go: response(403, '') },
    { priceBook: { prices: async () => null } },
  )
  const snapshot = await ctx.service.snapshot()
  assert.ok(!('savedUsd' in snapshot.accounts[0].usage))
  assert.ok(!('unpricedTokens' in snapshot.accounts[0].usage))
  assert.ok(!('savedUsd' in snapshot.accounts[0].daily))
})

test('budget and Go meters are parsed, rounded, clamped and reset timestamps normalized', async () => {
  const a = account()
  const resetIso = '2026-12-19T00:00:00.000Z'
  const ctx = serviceWith(
    [a],
    {
      usage: OK_USAGE,
      budgets: response(
        200,
        JSON.stringify([
          { ruleID: 'rule-1', limitDollars: 20, spentDollars: 5, resetsAt: 1_800_000_100_000 },
          { limitDollars: 0, spentDollars: 0 },
        ]),
      ),
      go: response(
        200,
        JSON.stringify({
          usage: {
            rolling: { status: 'ok', percent: 12.345, resetsAt: resetIso },
            weekly: { status: 'rate-limited', percent: 140 },
          },
        }),
      ),
    },
  )
  const snapshot = await ctx.service.snapshot()
  const quota = snapshot.accounts[0].quota
  assert.equal(quota.status, 'meters')
  assert.deepEqual(quota.meters, [
    { kind: 'budget', ruleID: 'rule-1', usedUsd: 5, limitUsd: 20, percent: 25, resetsAt: 1_800_000_100_000 },
    { kind: 'budget', usedUsd: 0, limitUsd: 0, percent: 0 },
    { kind: 'go', window: 'rolling', percent: 12.35, status: 'ok', resetsAt: Date.parse(resetIso) },
    { kind: 'go', window: 'weekly', percent: 100, status: 'rate-limited' },
  ])
})

test('HTTP, network, timeout and invalid payloads reduce to allowlisted reasons without leaking tokens or bodies', async () => {
  const a = account()

  const unauthorized = serviceWith(
    [a],
    {
      usage: response(401, 'st_secret_a unauthorized body'),
      budgets: response(429, 'rt_refresh_a rate limited body'),
      go: response(403, 'forbidden body'),
    },
  )
  const snap1 = await unauthorized.service.snapshot()
  assert.deepEqual(snap1.accounts[0].usage, {
    status: 'unavailable',
    range: '30d',
    reason: 'unauthorized',
    httpStatus: 401,
  })
  assert.deepEqual(snap1.accounts[0].daily, {
    status: 'unavailable',
    day: '2026-12-18',
    reason: 'unauthorized',
    httpStatus: 401,
  })
  assert.deepEqual(snap1.accounts[0].quota, {
    status: 'unavailable',
    meters: [],
    reason: 'ratelimited',
    httpStatus: 429,
  })
  const json1 = JSON.stringify(snap1)
  assert.ok(!json1.includes('st_secret_a'))
  assert.ok(!json1.includes('rt_refresh_a'))
  assert.ok(!json1.includes('unauthorized body'))
  assert.ok(!json1.includes('rate limited body'))

  const timeoutError = Object.assign(new Error('socket timeout st_secret_a'), { name: 'TimeoutError' })
  const failing = serviceWith(
    [a],
    {
      usage: timeoutError,
      budgets: new Error('network st_secret_a'),
      go: response(200, 'not json'),
    },
  )
  const snap2 = await failing.service.snapshot()
  assert.deepEqual(snap2.accounts[0].usage, {
    status: 'unavailable',
    range: '30d',
    reason: 'timeout',
  })
  assert.deepEqual(snap2.accounts[0].daily, {
    status: 'unavailable',
    day: '2026-12-18',
    reason: 'timeout',
  })
  assert.deepEqual(snap2.accounts[0].quota, {
    status: 'unavailable',
    meters: [],
    reason: 'network',
  })
  assert.ok(!JSON.stringify(snap2).includes('st_secret_a'))

  const invalid = serviceWith(
    [a],
    {
      usage: response(200, 'wrong,headers\n1,2'),
      budgets: response(200, '{"not":"an array"}'),
      go: response(403, 'forbidden'),
    },
  )
  const snap3 = await invalid.service.snapshot()
  assert.equal(snap3.accounts[0].usage.reason, 'invalid')
  assert.equal(snap3.accounts[0].daily.reason, 'invalid')
  assert.equal(snap3.accounts[0].daily.day, '2026-12-18')
  assert.deepEqual(snap3.accounts[0].quota, { status: 'unavailable', meters: [], reason: 'invalid' })

  const httpError = serviceWith(
    [a],
    {
      usage: response(500, 'st_secret_a'),
      budgets: response(200, '[{"limitDollars":"bad"}]'),
      go: response(200, '{"usage":{"rolling":{"percent":"bad"}}}'),
    },
  )
  const snap4 = await httpError.service.snapshot()
  assert.deepEqual(snap4.accounts[0].usage, { status: 'unavailable', range: '30d', reason: 'http', httpStatus: 500 })
  assert.deepEqual(snap4.accounts[0].daily, {
    status: 'unavailable',
    day: '2026-12-18',
    reason: 'http',
    httpStatus: 500,
  })
  assert.equal(snap4.accounts[0].quota.reason, 'invalid')
})

test('missing orgID, expired and unusable accounts skip quota or all network calls', async () => {
  const noOrg = account({ orgID: undefined })
  const missingOrg = serviceWith([noOrg], { usage: OK_USAGE, budgets: response(200, '[]'), go: response(403, '') })
  const snap1 = await missingOrg.service.snapshot()
  assert.equal(snap1.accounts[0].usage.status, 'ok')
  assert.deepEqual(snap1.accounts[0].quota, { status: 'unavailable', meters: [], reason: 'unusable' })
  assert.equal(missingOrg.calls.length, 1)
  assert.equal(missingOrg.calls[0].url, USAGE_URL)

  const expired = account({ expires: NOW - 1 })
  const expiredCtx = serviceWith([expired], { usage: OK_USAGE, budgets: response(200, '[]'), go: response(403, '') })
  const snap2 = await expiredCtx.service.snapshot()
  assert.equal(snap2.accounts[0].expired, true)
  assert.equal(snap2.accounts[0].usable, false)
  assert.deepEqual(snap2.accounts[0].usage, { status: 'unavailable', range: '30d', reason: 'expired' })
  assert.deepEqual(snap2.accounts[0].daily, {
    status: 'unavailable',
    day: '2026-12-18',
    reason: 'expired',
  })
  assert.deepEqual(snap2.accounts[0].quota, { status: 'unavailable', meters: [], reason: 'expired' })
  assert.equal(expiredCtx.calls.length, 0)

  const unusable = account({ access: 'sk_not_an_account_token' })
  const unusableCtx = serviceWith([unusable], { usage: OK_USAGE, budgets: response(200, '[]'), go: response(403, '') })
  const snap3 = await unusableCtx.service.snapshot()
  assert.equal(snap3.accounts[0].usable, false)
  assert.equal(snap3.accounts[0].usage.reason, 'unusable')
  assert.equal(snap3.accounts[0].daily.reason, 'unusable')
  assert.equal(snap3.accounts[0].daily.day, '2026-12-18')
  assert.equal(snap3.accounts[0].quota.reason, 'unusable')
  assert.equal(unusableCtx.calls.length, 0)
})

test('cache honours TTL, force refreshes, prunes removed accounts and dedupes in-flight loads', async () => {
  const a = account()
  const b = account({ id: 'acct-b', active: true, access: 'st_b', refresh: 'rt_b', email: 'b@example.com' })
  let now = NOW
  const handlers = { usage: OK_USAGE, budgets: response(200, '[]'), go: response(403, '') }
  const ctx = serviceWith([a], handlers, { now: () => now, ttlMs: 1000 })

  await ctx.service.snapshot()
  assert.equal(ctx.calls.length, 3)
  await ctx.service.snapshot()
  assert.equal(ctx.calls.length, 3, 'within TTL no refetch')
  now += 1000
  await ctx.service.snapshot()
  assert.equal(ctx.calls.length, 6, 'expired TTL refetches')
  await ctx.service.snapshot({ force: true })
  assert.equal(ctx.calls.length, 9, 'force bypasses cache')
  assert.deepEqual(ctx.readCalls.at(-1), { force: true })

  ctx.setAccounts([b])
  await ctx.service.snapshot()
  assert.equal(ctx.calls.length, 12)
  ctx.setAccounts([a])
  await ctx.service.snapshot()
  assert.equal(ctx.calls.length, 15, 'pruned account is fetched again even within TTL')

  // Deduplicate concurrent non-forced snapshots.
  const pending = []
  let reads = 0
  const dedupe = createOpenCodeAccountService({
    now: () => NOW,
    readAccounts: () => [a],
    fetchImpl: (url) => {
      reads += 1
      return new Promise((resolve) => {
        pending.push({ url, resolve })
      })
    },
  })
  const p1 = dedupe.snapshot()
  const p2 = dedupe.snapshot()
  assert.equal(reads, 3, 'only one request per endpoint while in flight')
  for (const entry of pending.splice(0)) {
    if (entry.url === USAGE_URL) entry.resolve(OK_USAGE)
    else if (entry.url === BUDGETS_URL) entry.resolve(response(200, '[]'))
    else entry.resolve(response(403, ''))
  }
  const [s1, s2] = await Promise.all([p1, p2])
  assert.equal(reads, 3)
  assert.deepEqual(s1, s2)
})

test('effectiveAccountId follows explicit selection with no fallback and respects key priority switches', async () => {
  const a = account()
  const b = account({ id: 'acct-b', active: false, access: 'st_secret_b', refresh: 'rt_b', email: 'b@example.com' })
  const handlers = { usage: OK_USAGE, budgets: response(200, '[]'), go: response(403, '') }
  const ctx = serviceWith([a, b], handlers)

  const selected = await ctx.service.snapshot({ selectedAccountId: ' acct-b ' })
  assert.equal(selected.selectedAccountId, 'acct-b')
  assert.equal(selected.activeAccountId, 'acct-a')
  assert.equal(selected.effectiveAccountId, 'acct-b')

  const missing = await ctx.service.snapshot({ selectedAccountId: 'missing' })
  assert.equal(missing.effectiveAccountId, null, 'missing explicit selection never falls back to the active account')

  const auto = await ctx.service.snapshot({ selectedAccountId: '   ' })
  assert.equal(auto.effectiveAccountId, 'acct-a')

  const keyed = await ctx.service.snapshot({ selectedAccountId: 'acct-b', apiKeyActive: true })
  assert.equal(keyed.effectiveAccountId, null)

  const optedOut = await ctx.service.snapshot({ selectedAccountId: 'acct-b', useOpenCodeAccount: false })
  assert.equal(optedOut.effectiveAccountId, null)
  assert.equal(optedOut.useOpenCodeAccount, false)

  const expiredCtx = serviceWith([a, { ...b, expires: NOW - 1 }], handlers)
  const expiredSelected = await expiredCtx.service.snapshot({ selectedAccountId: 'acct-b' })
  assert.equal(expiredSelected.effectiveAccountId, null)
  const expiredActive = await serviceWith([{ ...a, expires: NOW - 1 }, b], handlers).service.snapshot()
  assert.equal(expiredActive.effectiveAccountId, null)
})

test('today usage sums only rows for the current UTC day from the same export', async () => {
  const a = account()
  const usage = csvResponse([
    '2026-12-18,user,user_a,a,opencode,big-pickle,2,100,50,200,10,20,0,0.004',
    '2026-12-18,user,user_a,a,opencode,muse,1,10,5,20,1,2,0,0.001',
    '2026-12-17,user,user_a,a,opencode,big-pickle,9,900,450,800,90,100,0,0.01',
  ])
  const ctx = serviceWith([a], { usage, budgets: response(200, '[]'), go: response(403, '') })
  const snapshot = await ctx.service.snapshot()
  assert.deepEqual(snapshot.accounts[0].daily, {
    status: 'ok',
    day: '2026-12-18',
    requests: 3,
    inputTokens: 110,
    outputTokens: 55,
    cacheReadTokens: 220,
    cacheWriteTokens: 33,
    totalTokens: 418,
    costUsd: 0.005,
  })
  assert.deepEqual(snapshot.accounts[0].usage, {
    status: 'ok',
    range: '30d',
    requests: 12,
    inputTokens: 1010,
    outputTokens: 505,
    cacheReadTokens: 1020,
    cacheWriteTokens: 223,
    totalTokens: 2758,
    costUsd: 0.015,
  })
})

test('today usage is zero when the export has no rows for the current UTC day', async () => {
  const a = account()
  const usage = csvResponse([
    '2026-12-17,user,user_a,a,opencode,big-pickle,4,40,20,80,4,8,0,0.002',
  ])
  const ctx = serviceWith([a], { usage, budgets: response(200, '[]'), go: response(403, '') })
  const snapshot = await ctx.service.snapshot()
  assert.deepEqual(snapshot.accounts[0].daily, {
    status: 'ok',
    day: '2026-12-18',
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  })
  assert.equal(snapshot.accounts[0].usage.requests, 4)
})

test('usage and today usage both refuse a missing or invalid day column or value', async () => {
  const a = account()
  const handlers = { budgets: response(200, '[]'), go: response(403, '') }
  const missingDay = serviceWith(
    [a],
    {
      ...handlers,
      usage: response(
        200,
        'requests,input_tokens,output_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_usd\r\n1,2,3,4,5,6,0.1',
      ),
    },
  )
  const snap1 = await missingDay.service.snapshot()
  assert.equal(snap1.accounts[0].usage.status, 'unavailable')
  assert.equal(snap1.accounts[0].usage.reason, 'invalid')
  assert.deepEqual(snap1.accounts[0].daily, {
    status: 'unavailable',
    day: '2026-12-18',
    reason: 'invalid',
  })

  for (const badDay of ['2026-02-31', 'not-a-date']) {
    const bad = serviceWith(
      [a],
      {
        ...handlers,
        usage: csvResponse([`${badDay},user,user_a,a,opencode,big-pickle,1,1,1,1,1,1,0,0.1`]),
      },
    )
    const snapshot = await bad.service.snapshot()
    assert.equal(snapshot.accounts[0].usage.reason, 'invalid', badDay)
    assert.equal(snapshot.accounts[0].daily.reason, 'invalid', badDay)
  }
})
