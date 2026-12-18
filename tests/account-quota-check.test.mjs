import assert from 'node:assert/strict'
import test from 'node:test'
import { createOpenCodeAccountService, OPENCODE_USAGE_RANGE } from '../src/opencode-account-usage.ts'

const NOW = Date.UTC(2026, 11, 18, 12)
const FUTURE = NOW + 60 * 60 * 1000

const USAGE_URL = `https://opencode.ai/console/api/v2/usage/export?range=${OPENCODE_USAGE_RANGE}`
const BUDGETS_URL = 'https://opencode.ai/console/api/policies/current-budgets'
const GO_URL = 'https://opencode.ai/zen/go/v1/usage'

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

function serviceWith(records, checkAccount) {
  const fetchCalls = []
  const readCalls = []
  const service = createOpenCodeAccountService({
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url: String(url), init })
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
  assert.equal(ctx.fetchCalls.length, 6, 'usage datasets are loaded once and then served from cache')
  assert.equal(ctx.readCalls.at(-1), undefined, 'checkQuota reads the account rows fresh')

  const again = await ctx.service.snapshot()
  assert.deepEqual(again.accounts[0].check, { status: 'ok', checkedAt: NOW }, 'the last check rides on later reads')
  assert.equal(ctx.fetchCalls.length, 6)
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
