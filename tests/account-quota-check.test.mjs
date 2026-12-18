import assert from 'node:assert/strict'
import test from 'node:test'
import { createOpenCodeAccountService, OPENCODE_USAGE_RANGE } from '../src/opencode-account-usage.ts'

const NOW = Date.UTC(2026, 11, 18, 12)
const FUTURE = NOW + 60 * 60 * 1000

const USAGE_URL = `https://opencode.ai/console/api/v2/usage/export?range=${OPENCODE_USAGE_RANGE}`
const BUDGETS_URL = 'https://opencode.ai/console/api/policies/current-budgets'
const GO_URL = 'https://opencode.ai/zen/go/v1/usage'
const TRACE_URL = 'https://opencode.ai/cdn-cgi/trace'

const OK_CSV =
  'day,user_type,user_id,user_name,provider,model,requests,input_tokens,output_tokens,' +
  'cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents,cost_usd\r\n' +
  '2026-12-18,user,user_a,Name,opencode,model,2,100,50,10,1,2,0,0.001\r\n'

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

function usageFetch(url) {
  const target = String(url)
  if (target === USAGE_URL) return response(200, OK_CSV)
  if (target === BUDGETS_URL) return response(200, '[]')
  if (target === GO_URL) return response(403, '{}')
  throw new Error(`unexpected URL ${target}`)
}

function serviceWith(records, checkAccount, trace = () => response(404, 'not found')) {
  const fetchCalls = []
  const readCalls = []
  const service = createOpenCodeAccountService({
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url: String(url), init })
      if (String(url) === TRACE_URL) return trace(init)
      return usageFetch(url)
    },
    now: () => NOW,
    readAccounts: (readOptions) => {
      readCalls.push(readOptions)
      return records.accounts
    },
    checkAccount,
  })
  return { service, fetchCalls, readCalls, records }
}

test('a freshly loaded snapshot carries no check field and spends no inference quota', async () => {
  const ctx = serviceWith({ accounts: [account()] }, async () => {
    throw new Error('the snapshot must not probe')
  })
  const snapshot = await ctx.service.snapshot()
  assert.equal('check' in snapshot.accounts[0], false)
  assert.equal(ctx.fetchCalls.every((call) => call.url.startsWith('https://opencode.ai/console/') || call.url === GO_URL), true)
})

test('checkQuota probes each usable account once and keeps unusable accounts out of the wire', async () => {
  const calls = []
  const records = {
    accounts: [
      account(),
      account({ id: 'acct-b', active: false, access: 'st_secret_b', email: 'b@example.com' }),
      account({ id: 'acct-expired', active: false, access: 'st_secret_expired', expires: NOW - 1000 }),
    ],
  }
  const ctx = serviceWith(records, async (record) => {
    calls.push(record)
    return record.id === 'acct-a'
      ? { status: 'ok' }
      : { status: 'quota', reason: 'ratelimited', httpStatus: 429 }
  })
  const before = await ctx.service.snapshot()
  assert.equal('check' in before.accounts[0], false)

  const snapshot = await ctx.service.checkQuota()
  assert.deepEqual(calls.map((record) => record.id), ['acct-a', 'acct-b'], 'unusable accounts never reach the checker')
  assert.equal(calls[0].access, 'st_secret_a')
  const byId = Object.fromEntries(snapshot.accounts.map((row) => [row.id, row]))
  assert.deepEqual(byId['acct-a'].check, { status: 'ok', checkedAt: NOW })
  assert.deepEqual(byId['acct-b'].check, {
    status: 'quota',
    reason: 'ratelimited',
    httpStatus: 429,
    checkedAt: NOW,
  })
  assert.deepEqual(byId['acct-expired'].check, { status: 'error', reason: 'expired', checkedAt: NOW })
  assert.ok(!JSON.stringify(snapshot).includes('st_secret'), 'tokens never reach the snapshot')
  assert.equal(ctx.fetchCalls.length, 7, 'one trace lookup plus usage datasets loaded once and served from cache')
  assert.equal(ctx.readCalls.at(-1), undefined, 'checkQuota reads the account rows fresh')

  const again = await ctx.service.snapshot()
  assert.deepEqual(again.accounts[0].check, { status: 'ok', checkedAt: NOW }, 'the last check rides on later reads')
  assert.equal(ctx.fetchCalls.length, 7)
})

test('checkQuota attaches one validated egress IP to usable checks and updates it on the next run', async () => {
  let traceIp = '198.51.100.23'
  const records = {
    accounts: [
      account(),
      account({ id: 'acct-b', active: false, access: 'st_secret_b' }),
      account({ id: 'acct-expired', active: false, access: 'st_secret_expired', expires: NOW - 1000 }),
    ],
  }
  const ctx = serviceWith(
    records,
    async () => ({ status: 'ok' }),
    () => response(200, `fl=test\nh=opencode.ai\nip=${traceIp}\nts=1\n`),
  )
  const first = await ctx.service.checkQuota()
  const firstTrace = ctx.fetchCalls.filter((call) => call.url === TRACE_URL)
  assert.equal(firstTrace.length, 1, 'the address is looked up once per run, not once per account')
  assert.equal(new Headers(firstTrace[0].init.headers).get('authorization'), null, 'no credential reaches the trace endpoint')
  const firstById = Object.fromEntries(first.accounts.map((row) => [row.id, row]))
  assert.equal(firstById['acct-a'].check.ip, '198.51.100.23')
  assert.equal(firstById['acct-b'].check.ip, '198.51.100.23')
  assert.equal('ip' in firstById['acct-expired'].check, false, 'a local expired verdict never claims a probed IP')
  assert.equal(JSON.stringify(first).includes('st_secret'), false)

  traceIp = '2001:db8::77'
  const second = await ctx.service.checkQuota()
  assert.equal(ctx.fetchCalls.filter((call) => call.url === TRACE_URL).length, 2)
  const secondById = Object.fromEntries(second.accounts.map((row) => [row.id, row]))
  assert.equal(secondById['acct-a'].check.ip, '2001:db8::77', 'a VPN change is reflected by the next check')
  assert.equal(firstById['acct-a'].check.ip, '198.51.100.23', 'the previous result keeps the IP it was checked with')
})

test('a failed, malformed or oversized trace lookup omits the IP without changing the verdict', async () => {
  const traces = [
    () => response(503, 'unavailable'),
    () => response(200, 'fl=test\nip=not-an-ip\n'),
    () => response(200, `ip=${'1'.repeat(20_000)}\n`),
    () => {
      throw new Error('trace offline')
    },
  ]
  for (const trace of traces) {
    const ctx = serviceWith({ accounts: [account()] }, async () => ({ status: 'quota', reason: 'ratelimited', httpStatus: 429 }), trace)
    const snapshot = await ctx.service.checkQuota()
    assert.deepEqual(snapshot.accounts[0].check, {
      status: 'quota',
      reason: 'ratelimited',
      httpStatus: 429,
      checkedAt: NOW,
    })
  }
})

test('concurrent checkQuota calls share a single run, so a double click costs one request per account', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const calls = []
  const ctx = serviceWith({ accounts: [account()] }, async (record) => {
    calls.push(record.id)
    await gate
    return { status: 'ok' }
  })
  const first = ctx.service.checkQuota()
  const second = ctx.service.checkQuota()
  release()
  const [a, b] = await Promise.all([first, second])
  assert.deepEqual(calls, ['acct-a'])
  assert.deepEqual(a.accounts[0].check, b.accounts[0].check)
})

test('a throwing checker reports a network error and keeps probing the other accounts', async () => {
  const ctx = serviceWith({ accounts: [account(), account({ id: 'acct-b' })] }, async (record) => {
    if (record.id === 'acct-a') throw new Error('socket closed')
    return { status: 'error', reason: 'forbidden', httpStatus: 403 }
  })
  const snapshot = await ctx.service.checkQuota()
  assert.deepEqual(snapshot.accounts[0].check, { status: 'error', reason: 'network', checkedAt: NOW })
  assert.deepEqual(snapshot.accounts[1].check, {
    status: 'error',
    reason: 'forbidden',
    httpStatus: 403,
    checkedAt: NOW,
  })
})

test('checker outcomes are sanitized: unknown status/reason and bad http status are dropped', async () => {
  const ctx = serviceWith({ accounts: [account()] }, async () => ({
    status: 'maybe',
    reason: 'made-up',
    httpStatus: -1,
  }))
  const snapshot = await ctx.service.checkQuota()
  assert.deepEqual(snapshot.accounts[0].check, { status: 'error', checkedAt: NOW })
})

test('a missing checker marks usable accounts as unusable errors without touching the network', async () => {
  const ctx = serviceWith({ accounts: [account()] }, undefined)
  const snapshot = await ctx.service.checkQuota()
  assert.deepEqual(snapshot.accounts[0].check, { status: 'error', reason: 'unusable', checkedAt: NOW })
  assert.equal(ctx.fetchCalls.length, 3)
})

test('a removed account loses its old check when the fresh account rows no longer include it', async () => {
  const records = { accounts: [account()] }
  const ctx = serviceWith(records, async () => ({ status: 'ok' }))
  await ctx.service.checkQuota()
  records.accounts = [account({ id: 'acct-b', active: true })]
  const snapshot = await ctx.service.checkQuota()
  assert.deepEqual(snapshot.accounts.map((row) => row.id), ['acct-b'])
  assert.equal('check' in snapshot.accounts[0], true)
  const only = await ctx.service.snapshot()
  assert.equal('acct-a' in Object.fromEntries(only.accounts.map((row) => [row.id, row])), false)
})
