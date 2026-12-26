import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { getCurrentSystemPrompt, normalizeContext } from '@earendil-works/pi-ai'
import { resolveImageRequestBudget } from '@deepseek-ai/dsh-llm-pi-ai/src/image-policy.ts'
import { cachePath, writeCacheAtomic } from '../src/catalog-cache.ts'
import { Config, apply, freeModels } from '../src/index.ts'
import {
  OPENCODE_ACCOUNT_TOKEN_PREFIX,
  clearOpenCodeAccountCache,
  isOpenCodeAccountToken,
  listOpenCodeAccounts,
  openCodeAccountAccessToken,
  openCodeDatabasePath,
  readOpenCodeAccount,
  readOpenCodeAccountRecords,
} from '../src/opencode-account.ts'
import {
  PROVIDER_ID,
  ZEN_API_KEY_ENV,
  sessionHeader,
} from '../src/zen-identity.ts'
import { applyAnonymousToolGate } from '../src/zen-admission.ts'
import { swapCompactionPrompt } from '../src/zen-compaction.ts'
import { probeModel } from '../src/zen-probe.ts'
import { zenProvider } from '../src/zen-provider.ts'
import { scriptedUpstream, textOf, textReply } from './helpers/replay-upstream.mjs'

const ACCOUNT_PHRASE =
  'You are an AI agent running in OpenCode, a coding agent harness. Help the user accomplish your goals using the tools you have available.'

const future = () => Date.now() + 60 * 60 * 1000

function oauthValue(access, { expires = future(), extra = {} } = {}) {
  return JSON.stringify({
    type: 'oauth',
    access,
    refresh: 'rt_fixture_refresh',
    expires,
    metadata: {
      server: 'https://api.opencode.ai',
      accountID: 'acct_fixture',
      email: 'fixture@example.com',
      orgID: 'org_fixture',
    },
    ...extra,
  })
}

function createCredentialDb(path, rows) {
  const db = new DatabaseSync(path)
  try {
    db.exec(
      'create table credential (' +
        'id integer primary key autoincrement, ' +
        'integration_id text not null, ' +
        'active integer not null, ' +
        'time_updated integer not null, ' +
        'value text not null)',
    )
    const insert = db.prepare(
      'insert into credential (integration_id, active, time_updated, value) values (?, ?, ?, ?)',
    )
    for (const row of rows) {
      insert.run(row.integration_id ?? 'opencode', row.active ?? 1, row.time_updated ?? 1, row.value)
    }
  } finally {
    db.close()
  }
}

function insertCredential(path, row) {
  const db = new DatabaseSync(path)
  try {
    db.prepare(
      'insert into credential (integration_id, active, time_updated, value) values (?, ?, ?, ?)',
    ).run(row.integration_id ?? 'opencode', row.active ?? 1, row.time_updated ?? 1, row.value)
  } finally {
    db.close()
  }
}

function savedEnv(t, names) {
  const saved = new Map()
  for (const name of names) {
    saved.set(name, Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : undefined)
  }
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    clearOpenCodeAccountCache()
  })
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

function refused() {
  return Response.json({ error: { type: 'diagnostic_stop' } }, { status: 403 })
}

function systemText(body) {
  return (body.messages ?? [])
    .filter((message) => message.role === 'system' || message.role === 'developer')
    .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
    .join('\n')
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1
}

test('account credential reader is read-only, chooses the newest active account, and honors override and cache', async (t) => {
  savedEnv(t, ['OPENCODE_DB_PATH', 'USERPROFILE'])
  const dir = await tempDir(t, 'opf-account-reader-')
  const dbPath = join(dir, 'opencode.db')
  createCredentialDb(dbPath, [
    { active: 1, time_updated: 10, value: oauthValue('st_older') },
    { integration_id: 'other', active: 1, time_updated: 50, value: oauthValue('st_other_integration') },
    { active: 0, time_updated: 60, value: oauthValue('st_inactive') },
    { active: 1, time_updated: 20, value: oauthValue('st_newest') },
    { active: 1, time_updated: 5, value: JSON.stringify({ type: 'api', key: 'sk_fixture' }) },
  ])
  process.env.OPENCODE_DB_PATH = dbPath
  clearOpenCodeAccountCache()

  assert.equal(OPENCODE_ACCOUNT_TOKEN_PREFIX, 'st_')
  assert.equal(isOpenCodeAccountToken('st_account'), true)
  assert.equal(isOpenCodeAccountToken('  st_account  '), true)
  assert.equal(isOpenCodeAccountToken('sk_key'), false)
  assert.equal(isOpenCodeAccountToken('public'), false)
  assert.equal(isOpenCodeAccountToken(''), false)
  assert.equal(isOpenCodeAccountToken(null), false)
  assert.equal(isOpenCodeAccountToken(42), false)

  assert.equal(openCodeDatabasePath(), dbPath)
  const credential = readOpenCodeAccount()
  assert.equal(credential.access, 'st_newest')
  assert.equal(credential.refresh, 'rt_fixture_refresh')
  assert.equal(typeof credential.expires, 'number')
  assert.equal(credential.accountID, 'acct_fixture')
  assert.equal(credential.email, 'fixture@example.com')
  assert.equal(credential.orgID, 'org_fixture')
  assert.equal(openCodeAccountAccessToken(), 'st_newest')

  // Cached reads keep the earlier credential until forced or cleared.
  insertCredential(dbPath, { active: 1, time_updated: 30, value: oauthValue('st_cached_next') })
  assert.equal(readOpenCodeAccount().access, 'st_newest')
  assert.equal(readOpenCodeAccount({ force: true }).access, 'st_cached_next')
  assert.equal(openCodeAccountAccessToken(), 'st_cached_next')

  // A different database path bypasses the previous path's cache.
  const secondPath = join(dir, 'second.db')
  createCredentialDb(secondPath, [{ active: 1, time_updated: 1, value: oauthValue('st_second_db') }])
  process.env.OPENCODE_DB_PATH = secondPath
  assert.equal(readOpenCodeAccount().access, 'st_second_db')

  // The credential file is never modified by reading it.
  const before = await readFile(secondPath)
  clearOpenCodeAccountCache()
  readOpenCodeAccount()
  openCodeAccountAccessToken()
  assert.deepEqual(await readFile(secondPath), before)

  delete process.env.OPENCODE_DB_PATH
  process.env.USERPROFILE = dir
  assert.equal(openCodeDatabasePath(), join(dir, '.local', 'share', 'opencode', 'opencode.db'))
})

test('missing, malformed, expired, inactive, and non-OAuth credentials fall back to undefined', async (t) => {
  savedEnv(t, ['OPENCODE_DB_PATH'])
  const dir = await tempDir(t, 'opf-account-fallback-')
  const dbPath = join(dir, 'opencode.db')
  process.env.OPENCODE_DB_PATH = join(dir, 'missing.db')
  clearOpenCodeAccountCache()
  assert.equal(readOpenCodeAccount(), undefined)
  assert.equal(openCodeAccountAccessToken(), undefined)

  const malformed = join(dir, 'malformed.db')
  createCredentialDb(malformed, [{ active: 1, value: 'not json' }])
  process.env.OPENCODE_DB_PATH = malformed
  clearOpenCodeAccountCache()
  assert.equal(readOpenCodeAccount(), undefined)

  const wrongType = join(dir, 'wrong-type.db')
  createCredentialDb(wrongType, [
    { active: 1, value: JSON.stringify({ type: 'api', access: 'st_ignored' }) },
  ])
  process.env.OPENCODE_DB_PATH = wrongType
  clearOpenCodeAccountCache()
  assert.equal(readOpenCodeAccount(), undefined)

  const inactive = join(dir, 'inactive.db')
  createCredentialDb(inactive, [{ active: 0, value: oauthValue('st_inactive') }])
  process.env.OPENCODE_DB_PATH = inactive
  clearOpenCodeAccountCache()
  assert.equal(readOpenCodeAccount(), undefined)
  assert.equal(openCodeAccountAccessToken(), undefined)

  createCredentialDb(dbPath, [
    { active: 1, time_updated: 1, value: oauthValue('st_expired', { expires: Date.now() - 1 }) },
  ])
  process.env.OPENCODE_DB_PATH = dbPath
  clearOpenCodeAccountCache()
  assert.equal(readOpenCodeAccount().access, 'st_expired')
  assert.equal(openCodeAccountAccessToken(), undefined, 'expired tokens are not sent as bearer credentials')

  const noPrefix = join(dir, 'wrong-prefix.db')
  createCredentialDb(noPrefix, [{ active: 1, value: oauthValue('sk_not_an_account_token') }])
  process.env.OPENCODE_DB_PATH = noPrefix
  clearOpenCodeAccountCache()
  assert.equal(readOpenCodeAccount().access, 'sk_not_an_account_token')
  assert.equal(openCodeAccountAccessToken(), undefined)
})

test('account tokens get the anonymous request shape plus the OpenCode system phrase; API keys do not', async () => {
  const user = { role: 'user', content: 'hi', timestamp: 1 }
  const base = (apiKey) => ({
    messages: [
      { role: 'system', content: 'Be brief.', timestamp: 1 },
      user,
    ],
  })

  const account = applyAnonymousToolGate(base('st_ACCOUNT_token'), 'st_ACCOUNT_token')
  const accountPrompt = getCurrentSystemPrompt(account.context.messages)
  assert.ok(accountPrompt.includes(ACCOUNT_PHRASE), 'account requests carry the OpenCode phrase')
  assert.equal(countOccurrences(accountPrompt, ACCOUNT_PHRASE), 1)
  assert.match(accountPrompt, /<env>[\s\S]*Working directory:[\s\S]*<\/env>/)
  assert.match(accountPrompt, /Be brief\./)
  const accountTools = (account.context.messages)
    .flatMap((message) => Array.isArray(message.toolsAdded) ? message.toolsAdded : [])
    .map((tool) => tool.name)
  assert.deepEqual(accountTools, ['read', 'shell'])
  assert.equal(account.unavailable.length, 2)

  const repeated = applyAnonymousToolGate(account.context, 'st_ACCOUNT_token')
  const repeatedPrompt = getCurrentSystemPrompt(repeated.context.messages)
  assert.equal(countOccurrences(repeatedPrompt, ACCOUNT_PHRASE), 1, 'phrase is not duplicated')
  const repeatedTools = (repeated.context.messages)
    .flatMap((message) => Array.isArray(message.toolsAdded) ? message.toolsAdded : [])
    .map((tool) => tool.name)
  assert.deepEqual(repeatedTools, ['read', 'shell'], 'existing admission tools are not duplicated')

  const anon = applyAnonymousToolGate(base('public'), 'public')
  const anonPrompt = getCurrentSystemPrompt(anon.context.messages)
  assert.match(anonPrompt, /<env>[\s\S]*Working directory:[\s\S]*<\/env>/)
  assert.ok(!anonPrompt.includes(ACCOUNT_PHRASE), 'anonymous requests do not require the account phrase')
  assert.deepEqual(
    anon.context.messages.flatMap((message) => Array.isArray(message.toolsAdded) ? message.toolsAdded : []).map((tool) => tool.name),
    ['read', 'shell'],
  )

  const keyedContext = base('sk_fixture_key')
  const keyed = applyAnonymousToolGate(keyedContext, 'sk_fixture_key')
  assert.equal(keyed.context, keyedContext, 'non-account API keys are not reshaped')
  assert.ok(!getCurrentSystemPrompt(keyed.context.messages).includes(ACCOUNT_PHRASE))

  // A transcript with no system message gets both env and phrase in one system message.
  const noSystem = applyAnonymousToolGate({ messages: [user] }, 'st_ACCOUNT_token')
  const noSystemMessages = noSystem.context.messages.filter((message) => message.role === 'system')
  assert.equal(noSystemMessages.length, 1)
  const noSystemPrompt = getCurrentSystemPrompt(noSystem.context.messages)
  assert.ok(noSystemPrompt.includes(ACCOUNT_PHRASE))
  assert.equal(countOccurrences(noSystemPrompt, ACCOUNT_PHRASE), 1)
  assert.match(noSystemPrompt, /<env>[\s\S]*Working directory:[\s\S]*<\/env>/)

  // Structured system content gets a text part without losing the original part.
  const structured = applyAnonymousToolGate(
    {
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Structured prompt' }], timestamp: 1 },
        user,
      ],
    },
    'st_ACCOUNT_token',
  )
  const structuredText = JSON.stringify(structured.context.messages)
  assert.ok(structuredText.includes(ACCOUNT_PHRASE))
  assert.ok(structuredText.includes('Structured prompt'))
})

test('compaction prompt swapping applies to account tokens but not ordinary API keys', () => {
  const piPrompt = 'You are a context summarization assistant. Summarize.'
  for (const apiKey of ['public', 'st_ACCOUNT_token']) {
    const legacy = swapCompactionPrompt({ systemPrompt: piPrompt, messages: [] }, apiKey)
    assert.ok(legacy.systemPrompt.includes('context summarization agent'), apiKey)
    const transcript = normalizeContext({ systemPrompt: piPrompt, messages: [{ role: 'user', content: 'summarize', timestamp: 1 }] })
    const swapped = swapCompactionPrompt(transcript, apiKey)
    assert.match(getCurrentSystemPrompt(swapped.messages), /context summarization agent/, apiKey)
  }
  const keyed = { systemPrompt: piPrompt, messages: [] }
  assert.equal(swapCompactionPrompt(keyed, 'sk_fixture_key'), keyed)
})

test('provider streaming and probing send the account bearer with shaped tools, environment, and phrase', async () => {
  const provider = zenProvider()
  const model = provider.getModels().find((candidate) => candidate.api === 'openai-completions')
  assert.ok(model)
  const context = {
    systemPrompt: 'Be brief.',
    messages: [{ role: 'user', content: 'hi', timestamp: 1 }],
  }
  let body
  let headers
  await provider
    .streamSimple(model, context, {
      apiKey: 'st_ACCOUNT_stream_token',
      maxRetries: 0,
      fetch: async (_url, init) => {
        body = JSON.parse(init.body)
        headers = new Headers(init.headers)
        return refused()
      },
    })
    .result()
  assert.equal(headers.get('authorization'), 'Bearer st_ACCOUNT_stream_token')
  assert.deepEqual(body.tools.map((tool) => tool.function.name), ['read', 'shell'])
  const prompt = systemText(body)
  assert.ok(prompt.includes('Be brief.'))
  assert.equal(countOccurrences(prompt, ACCOUNT_PHRASE), 1)
  assert.equal(countOccurrences(prompt, 'Working directory:'), 1)

  let keyedBody
  await provider
    .streamSimple(model, context, {
      apiKey: 'sk_fixture_key',
      maxRetries: 0,
      fetch: async (_url, init) => {
        keyedBody = JSON.parse(init.body)
        return refused()
      },
    })
    .result()
  const keyedPrompt = systemText(keyedBody)
  assert.ok(!keyedPrompt.includes(ACCOUNT_PHRASE))
  assert.equal(countOccurrences(keyedPrompt, 'Working directory:'), 0)
  assert.equal(keyedBody.tools, undefined, 'ordinary API keys keep the caller tool set')
  assert.ok(!JSON.stringify(keyedBody.messages).includes('admission'))

  const probed = []
  await probeModel(model, {
    provider,
    apiKey: 'st_ACCOUNT_probe_token',
    maxTokens: 16,
    fetchImpl: async (_url, init) => {
      probed.push({ body: JSON.parse(init.body), headers: new Headers(init.headers) })
      return refused()
    },
  })
  assert.ok(probed.length > 0, 'the probe reached the transport')
  assert.equal(probed[0].headers.get('authorization'), 'Bearer st_ACCOUNT_probe_token')
  assert.deepEqual(probed[0].body.tools.map((tool) => tool.function.name), ['read', 'shell'])
  const probePrompt = systemText(probed[0].body)
  assert.equal(countOccurrences(probePrompt, ACCOUNT_PHRASE), 1)
  assert.equal(countOccurrences(probePrompt, 'Working directory:'), 1)
})

function makeHost(settings) {
  const registered = []
  const routes = new Map()
  const disposers = []
  const collect = (fn) => {
    const disposer = fn()
    if (typeof disposer === 'function') disposers.push(disposer)
  }
  const webCtx = {
    webServer: {
      register: ({ path, handler }) => {
        routes.set(path, handler)
        return () => routes.delete(path)
      },
    },
    effect: collect,
  }
  const ctx = {
    llm: {
      registerAdapter: (providers, adapter) => registered.push([providers, adapter]),
    },
    get: (key) => (key === 'settings' ? settings : undefined),
    inject: (requires, applyChild) => {
      if (requires.includes('webServer')) applyChild(webCtx)
    },
    effect: collect,
  }
  return {
    ctx,
    routes,
    registered,
    dispose() {
      while (disposers.length > 0) {
        try {
          disposers.pop()()
        } catch {
          // Test cleanup should try every disposer.
        }
      }
    },
  }
}

async function mount(t, { dbPath, config, catalogModels, settings }) {
  const home = await tempDir(t, 'opf-account-home-')
  const previousHome = process.env.DSH_HOME
  const previousFetch = globalThis.fetch
  const previousTls = process.env.DSH_OPENCODE_FREE_TLS_CIPHERS
  if (catalogModels !== undefined) {
    await writeCacheAtomic(cachePath({ DSH_HOME: home }), {
      fetchedAt: Date.now(),
      models: catalogModels,
    })
  }
  process.env.DSH_HOME = home
  process.env.OPENCODE_DB_PATH = dbPath
  process.env.DSH_OPENCODE_FREE_TLS_CIPHERS = 'default'
  globalThis.fetch = async () => new Response('offline', { status: 503 })
  clearOpenCodeAccountCache()
  const host = makeHost(settings)
  apply(host.ctx, config)
  assert.deepEqual(host.registered[0][0], [PROVIDER_ID])
  t.after(() => {
    host.dispose()
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousTls === undefined) delete process.env.DSH_OPENCODE_FREE_TLS_CIPHERS
    else process.env.DSH_OPENCODE_FREE_TLS_CIPHERS = previousTls
    clearOpenCodeAccountCache()
  })
  return {
    host,
    adapter: host.registered[0][1],
    profile: host.registered[0][1].config.profiles().get(PROVIDER_ID),
  }
}

test('Config defaults account use on and preserves an explicit opt-out', () => {
  assert.equal(Config({}).useOpenCodeAccount, true)
  assert.equal(Config({ apiKey: 'fixture-key' }).useOpenCodeAccount, true)
  assert.equal(Config({ useOpenCodeAccount: false }).useOpenCodeAccount, false)
  assert.equal(Config({}).autoSwitchAccount, true)
  assert.equal(Config({ autoSwitchAccount: false }).autoSwitchAccount, false)
})

test('apply resolves credentials in config, env, active account, public order and respects opt-out', async (t) => {
  savedEnv(t, [ZEN_API_KEY_ENV])
  delete process.env[ZEN_API_KEY_ENV]
  const dir = await tempDir(t, 'opf-account-apply-')
  const dbPath = join(dir, 'opencode.db')
  createCredentialDb(dbPath, [
    { active: 1, time_updated: 1, value: oauthValue('st_ACCOUNT_apply_token') },
  ])

  const fromAccount = await mount(t, { dbPath, config: {} })
  const resolve = () => fromAccount.adapter.config.resolveApiKey(PROVIDER_ID, fromAccount.profile)
  assert.equal(await resolve(), 'st_ACCOUNT_apply_token')
  assert.equal(await fromAccount.adapter.config.resolveApiKey('other-provider', fromAccount.profile), undefined)

  process.env[ZEN_API_KEY_ENV] = 'env_fixture_key'
  assert.equal(await resolve(), 'env_fixture_key')

  const fromConfig = await mount(t, { dbPath, config: { apiKey: '  config_fixture_key  ' } })
  assert.equal(
    await fromConfig.adapter.config.resolveApiKey(PROVIDER_ID, fromConfig.profile),
    'config_fixture_key',
  )

  const optedOut = await mount(t, { dbPath, config: { useOpenCodeAccount: false } })
  assert.equal(await optedOut.adapter.config.resolveApiKey(PROVIDER_ID, optedOut.profile), 'env_fixture_key')

  delete process.env[ZEN_API_KEY_ENV]
  const optedOutAnonymous = await mount(t, { dbPath, config: { useOpenCodeAccount: false } })
  assert.equal(await optedOutAnonymous.adapter.config.resolveApiKey(PROVIDER_ID, optedOutAnonymous.profile), 'public')

  const missing = await mount(t, { dbPath: join(dir, 'missing.db'), config: {} })
  assert.equal(await missing.adapter.config.resolveApiKey(PROVIDER_ID, missing.profile), 'public')

  const expiredPath = join(dir, 'expired.db')
  createCredentialDb(expiredPath, [
    { active: 1, value: oauthValue('st_expired_apply', { expires: Date.now() - 1000 }) },
  ])
  const expired = await mount(t, { dbPath: expiredPath, config: {} })
  assert.equal(await expired.adapter.config.resolveApiKey(PROVIDER_ID, expired.profile), 'public')
})

test('apply profile carries the complete image-budget fields DSH expects for attachments', async (t) => {
  const dir = await tempDir(t, 'opf-account-profile-')
  const mounted = await mount(t, { dbPath: join(dir, 'missing.db'), config: {} })
  const profile = mounted.profile
  assert.equal(profile.provider, PROVIDER_ID)
  assert.equal(profile.maxRequestImageBytes, 20 * 1024 * 1024)
  assert.equal(profile.maxRequestImages, 50)
  assert.equal(profile.imageOffloadCountQuantum, 10)
  assert.equal(profile.requestImageBudgetCount, 20)
  assert.equal(profile.requestImagePixelBudget, 2048 * 2048)
  assert.equal(profile.maxImageBytes, 1024 * 1024)
  assert.equal('requestImageMaxBytes' in profile, false)

  const budget = resolveImageRequestBudget({ inputLimits: {} }, profile)
  assert.equal(budget.maxPixels, 2048 * 2048)
  assert.equal(budget.maxImageBytes, 786432)
})

function metadataFor(suffix) {
  return {
    metadata: {
      server: 'https://opencode.ai/console',
      accountID: `acct_${suffix}`,
      email: `${suffix}@example.com`,
      orgID: `org_${suffix}`,
    },
  }
}

test('account records and sanitized listing expose every local account in stable order', async (t) => {
  savedEnv(t, ['OPENCODE_DB_PATH'])
  const dir = await tempDir(t, 'opf-account-list-')
  const dbPath = join(dir, 'opencode.db')
  const activeExpires = Date.now() + 3_600_000
  const expiredExpires = Date.now() - 5_000
  createCredentialDb(dbPath, [
    { active: 0, time_updated: 10, value: oauthValue('st_old_inactive', { expires: activeExpires, extra: metadataFor('old') }) },
    { active: 0, time_updated: 50, value: oauthValue('st_expired_inactive', { expires: expiredExpires, extra: metadataFor('expired') }) },
    { active: 1, time_updated: 20, value: oauthValue('st_active_older', { expires: activeExpires, extra: metadataFor('active_older') }) },
    { active: 1, time_updated: 30, value: oauthValue('st_active_newer', { expires: activeExpires, extra: metadataFor('active_newer') }) },
  ])
  process.env.OPENCODE_DB_PATH = dbPath
  clearOpenCodeAccountCache()

  const records = readOpenCodeAccountRecords()
  assert.deepEqual(records.map((record) => record.id), ['4', '3', '2', '1'])
  assert.deepEqual(
    records.map((record) => [record.id, record.active, record.email, record.accountID]),
    [
      ['4', true, 'active_newer@example.com', 'acct_active_newer'],
      ['3', true, 'active_older@example.com', 'acct_active_older'],
      ['2', false, 'expired@example.com', 'acct_expired'],
      ['1', false, 'old@example.com', 'acct_old'],
    ],
  )
  assert.equal(records[0].access, 'st_active_newer')
  assert.equal(records[0].refresh, 'rt_fixture_refresh')
  assert.equal(records[0].orgID, 'org_active_newer')
  assert.equal(readOpenCodeAccount().access, 'st_active_newer')

  const info = listOpenCodeAccounts()
  assert.deepEqual(info.map((row) => row.id), ['4', '3', '2', '1'])
  assert.deepEqual(info[0], {
    id: '4',
    active: true,
    email: 'active_newer@example.com',
    accountID: 'acct_active_newer',
    expires: activeExpires,
    expired: false,
    usable: true,
  })
  assert.equal(info[1].usable, true)
  assert.equal(info[2].expired, true)
  assert.equal(info[2].usable, false)
  for (const row of info) {
    assert.equal('access' in row, false)
    assert.equal('refresh' in row, false)
    assert.ok(!JSON.stringify(row).includes('st_'))
  }

  assert.equal(openCodeAccountAccessToken(), 'st_active_newer')
  assert.equal(openCodeAccountAccessToken('   '), 'st_active_newer')
  assert.equal(openCodeAccountAccessToken('1'), 'st_old_inactive')
  assert.equal(openCodeAccountAccessToken('2'), undefined, 'expired explicit selection is unusable')
  assert.equal(openCodeAccountAccessToken('missing'), undefined, 'missing explicit selection never falls back')
  clearOpenCodeAccountCache()
})

test('openCodeAccountId selects a local account live and falls back to public when unusable', async (t) => {
  savedEnv(t, ['OPENCODE_DB_PATH', ZEN_API_KEY_ENV])
  delete process.env[ZEN_API_KEY_ENV]
  const dir = await tempDir(t, 'opf-account-select-')
  const dbPath = join(dir, 'opencode.db')
  createCredentialDb(dbPath, [
    { active: 0, time_updated: 3, value: oauthValue('st_account_one', { extra: metadataFor('one') }) },
    { active: 1, time_updated: 2, value: oauthValue('st_account_two', { extra: metadataFor('two') }) },
    { active: 0, time_updated: 1, value: oauthValue('st_account_expired', { expires: Date.now() - 1000 }) },
  ])

  let selected = '1'
  const mounted = await mount(t, { dbPath, config: { openCodeAccountId: { get: () => selected } } })
  const resolve = () => mounted.adapter.config.resolveApiKey(PROVIDER_ID, mounted.profile)
  assert.equal(await resolve(), 'st_account_one')
  selected = '2'
  assert.equal(await resolve(), 'st_account_two')
  selected = 'missing'
  assert.equal(await resolve(), 'public')
  selected = '3'
  assert.equal(await resolve(), 'public')
  selected = ''
  assert.equal(await resolve(), 'st_account_two')
  selected = '   '
  assert.equal(await resolve(), 'st_account_two')
  selected = '1'
  process.env[ZEN_API_KEY_ENV] = 'env_fixture_key'
  assert.equal(await resolve(), 'env_fixture_key')
  delete process.env[ZEN_API_KEY_ENV]

  const keyed = await mount(t, { dbPath, config: { apiKey: 'config_fixture_key', openCodeAccountId: '1' } })
  assert.equal(await keyed.adapter.config.resolveApiKey(PROVIDER_ID, keyed.profile), 'config_fixture_key')
})

test('Config parses openCodeAccountId with an empty default', () => {
  assert.equal(Config({}).openCodeAccountId.get(), '')
  assert.equal(Config({ openCodeAccountId: 'cred_1' }).openCodeAccountId.get(), 'cred_1')
})

test('a main-path 429 rotates the session, switches to the healthy local account, and persists the selection', async (t) => {
  savedEnv(t, ['OPENCODE_DB_PATH', ZEN_API_KEY_ENV])
  delete process.env[ZEN_API_KEY_ENV]
  const dir = await tempDir(t, 'opf-account-failover-')
  const dbPath = join(dir, 'opencode.db')
  createCredentialDb(dbPath, [
    { active: 0, time_updated: 2, value: oauthValue('st_account_one', { extra: metadataFor('one') }) },
    { active: 1, time_updated: 1, value: oauthValue('st_account_two', { extra: metadataFor('two') }) },
  ])
  const free = (id) => ({
    id,
    type: 'chat',
    cost: { text: { input: { price: 0 }, output: { price: 0 } } },
  })
  const settingsValue = { apiKey: 'sk_fixture_secret', hiddenModels: [], openCodeAccountId: '1' }
  const mutations = []
  const settings = {
    describe: () => [{ ns: 'opencode-free', value: { ...settingsValue } }],
    mutate: async (ns, ops) => {
      mutations.push({ ns, ops })
      for (const op of ops) {
        if (op.path.length === 1 && Object.prototype.hasOwnProperty.call(settingsValue, op.path[0])) {
          settingsValue[op.path[0]] = op.value
        }
      }
    },
  }
  const mounted = await mount(t, {
    dbPath,
    config: { openCodeAccountId: { get: () => settingsValue.openCodeAccountId } },
    catalogModels: [free('deepseek-v4-flash-free')],
    settings,
  })
  for (let attempt = 0; attempt < 200 && freeModels().length === 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const model = mounted.profile.piProvider
    .getModels()
    .find((candidate) => candidate.api === 'openai-completions' || candidate.api === 'openai-responses')
  assert.ok(model, 'the seeded catalogue must offer a streamable model')

  const checkRequests = []
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/inference/openai/v1/') && typeof init.body === 'string') {
      checkRequests.push({
        headers: new Headers(init.headers),
        body: JSON.parse(init.body),
      })
      return textReply[model.api]('CHECK-OK')
    }
    return new Response('offline', { status: 503 })
  }
  const sessionKey = `dsh-${randomUUID()}`
  const initialSession = sessionHeader(sessionKey)
  const upstream = scriptedUpstream([
    () => Response.json({ error: { type: 'FreeUsageLimitError' } }, { status: 429 }),
    () => Response.json({ error: { type: 'FreeUsageLimitError' } }, { status: 429 }),
    textReply[model.api]('FAILOVER-OK'),
  ])
  const result = await mounted.profile.piProvider
    .streamSimple(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      {
        apiKey: 'st_account_one',
        maxRetries: 0,
        fetch: upstream.fetch,
        sessionId: sessionKey,
      },
    )
    .result()
  assert.equal(result.stopReason, 'stop')
  assert.equal(textOf(result), 'FAILOVER-OK')
  assert.equal(upstream.requests.length, 3)
  assert.deepEqual(
    upstream.requests.map((request) => request.headers.get('authorization')),
    ['Bearer st_account_one', 'Bearer st_account_one', 'Bearer st_account_two'],
  )
  const sessions = upstream.requests.map((request) => request.headers.get('x-opencode-session'))
  for (const session of sessions) assert.match(session, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.equal(sessions[0], initialSession)
  assert.equal(new Set(sessions).size, 3)

  const accountChecks = checkRequests.filter((request) => request.body.max_tokens === 16)
  assert.equal(accountChecks.length, 1, 'only the other usable account is checked')
  assert.equal(accountChecks[0].headers.get('authorization'), 'Bearer st_account_two')
  assert.match(accountChecks[0].headers.get('x-opencode-session'), /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.ok(!sessions.includes(accountChecks[0].headers.get('x-opencode-session')))
  if (accountChecks[0].body.prompt_cache_key !== undefined) {
    assert.equal(
      accountChecks[0].body.prompt_cache_key,
      accountChecks[0].headers.get('x-opencode-session'),
    )
  }

  assert.equal(mutations.length, 1)
  assert.equal(mutations[0].ns, 'opencode-free')
  assert.deepEqual(mutations[0].ops, [
    { op: 'set', path: ['openCodeAccountId'], value: '2' },
  ])
  assert.equal(settingsValue.openCodeAccountId, '2')
  assert.equal(
    await mounted.adapter.config.resolveApiKey(PROVIDER_ID, mounted.profile),
    'st_account_two',
  )
  const accountsRoute = await callRoute(mounted.host, '/dsh-opencode-free/api/accounts', 'GET')
  assert.equal(accountsRoute.status, 200)
  assert.equal(accountsRoute.body.selectedAccountId, '2')
})

function plainResponse(status, text) {
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}

function callRoute(
  host,
  path,
  method = 'GET',
  headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
) {
  const handler = host.routes.get(path)
  assert.ok(typeof handler === 'function', `route ${path} must be registered`)
  return new Promise((resolve, reject) => {
    const res = {
      status: 0,
      writeHead(code) {
        this.status = code
      },
      end(body) {
        try {
          resolve({ status: this.status, body: JSON.parse(body) })
        } catch (error) {
          reject(error)
        }
      },
    }
    handler({ method, headers }, res)
  })
}

test('account snapshot route is fenced, refreshed on POST, returns no tokens, and cleans up', async (t) => {
  savedEnv(t, ['OPENCODE_DB_PATH', ZEN_API_KEY_ENV])
  delete process.env[ZEN_API_KEY_ENV]
  const dir = await tempDir(t, 'opf-account-route-')
  const dbPath = join(dir, 'opencode.db')
  createCredentialDb(dbPath, [
    { active: 0, time_updated: 1, value: oauthValue('st_account_one', { extra: metadataFor('one') }) },
    { active: 1, time_updated: 2, value: oauthValue('st_account_two', { extra: metadataFor('two') }) },
  ])
  let selected = '1'
  const mounted = await mount(t, { dbPath, config: { openCodeAccountId: { get: () => selected } } })
  const urls = []
  const auth = []
  const usageCsv =
    'day,user_type,user_id,user_name,provider,model,requests,input_tokens,output_tokens,' +
    'cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents,cost_usd\r\n' +
    '2026-12-18,user,id,Name,opencode,model,4,100,50,10,1,2,0,0.0025\r\n'
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    urls.push(target)
    if (init.headers?.authorization) auth.push({ url: target, authorization: init.headers.authorization })
    if (target.includes('/usage/export')) return plainResponse(200, usageCsv)
    if (target.endsWith('/current-budgets')) return plainResponse(200, '[]')
    if (target.endsWith('/zen/go/v1/usage')) return plainResponse(403, '{}')
    if (target.endsWith('/inference/openai/v1/models')) {
      return plainResponse(
        200,
        JSON.stringify({
          data: [
            {
              id: 'model',
              type: 'chat',
              cost: { text: { input: { price: 0.1 }, output: { price: 0.2 } } },
            },
          ],
        }),
      )
    }
    return plainResponse(500, '')
  }

  const path = '/dsh-opencode-free/api/accounts'
  const first = await callRoute(mounted.host, path, 'GET')
  assert.equal(first.status, 200)
  assert.equal(first.body.selectedAccountId, '1')
  assert.equal(first.body.effectiveAccountId, '1')
  assert.equal(first.body.activeAccountId, '2')
  assert.equal(first.body.range, '30d')
  assert.equal(first.body.accounts.length, 2)
  const row = first.body.accounts.find((account) => account.id === '1')
  assert.equal(row.email, 'one@example.com')
  assert.equal(row.active, false)
  assert.equal(row.usable, true)
  assert.equal(row.expired, false)
  assert.equal(row.usage.status, 'ok')
  assert.equal(row.usage.requests, 4)
  assert.equal(row.usage.totalTokens, 163)
  assert.equal(row.usage.costUsd, 0.0025)
  assert.equal(row.usage.savedUsd, 0, 'paid rows are not counted as saved')
  assert.equal(row.usage.unpricedTokens, 0)
  assert.deepEqual(row.quota, { status: 'none', meters: [] })
  assert.equal(urls.length, 7, 'both local accounts and the public price list are fetched')
  const usageAuth = () => auth.filter((call) => call.url.includes('/usage/export')).map((call) => call.authorization)
  assert.deepEqual(usageAuth().slice().sort(), ['Bearer st_account_one', 'Bearer st_account_two'])
  assert.ok(!JSON.stringify(first.body).includes('st_account'))
  assert.ok(!JSON.stringify(first.body).includes('rt_fixture'))

  selected = '2'
  const second = await callRoute(mounted.host, path, 'GET')
  assert.equal(second.status, 200)
  assert.equal(second.body.selectedAccountId, '2')
  assert.equal(second.body.effectiveAccountId, '2')
  assert.equal(urls.length, 7, 'within TTL the snapshot and prices are served from cache')

  const posted = await callRoute(mounted.host, path, 'POST')
  assert.equal(posted.status, 200)
  assert.equal(urls.length, 13, 'POST forces an account refresh without refetching prices')
  assert.deepEqual(usageAuth().slice().sort(), [
    'Bearer st_account_one',
    'Bearer st_account_one',
    'Bearer st_account_two',
    'Bearer st_account_two',
  ])

  const cross = await callRoute(mounted.host, path, 'POST', {
    host: '127.0.0.1:3080',
    origin: 'http://evil.example',
  })
  assert.equal(cross.status, 403)
  assert.equal(cross.body.reason, 'cross-origin')
  assert.equal(urls.length, 13)

  const rebound = await callRoute(mounted.host, path, 'POST', {
    host: 'evil.example:3080',
    origin: 'http://evil.example:3080',
  })
  assert.equal(rebound.status, 403)
  assert.equal(rebound.body.reason, 'cross-origin')

  const rejected = await callRoute(mounted.host, path, 'PUT')
  assert.equal(rejected.status, 405)

  assert.equal(mounted.host.routes.has(path), true)
  mounted.host.dispose()
  assert.equal(mounted.host.routes.has(path), false)
})

test('account check route spends one request per usable account, never echoes tokens, and is POST-only', async (t) => {
  savedEnv(t, ['OPENCODE_DB_PATH', ZEN_API_KEY_ENV])
  delete process.env[ZEN_API_KEY_ENV]
  const dir = await tempDir(t, 'opf-account-check-route-')
  const dbPath = join(dir, 'opencode.db')
  createCredentialDb(dbPath, [
    { active: 1, time_updated: 1, value: oauthValue('st_account_check_one') },
    { active: 0, time_updated: 2, value: oauthValue('st_account_check_expired', { expires: Date.now() - 1000 }) },
  ])
  const mounted = await mount(t, { dbPath, config: {} })
  const inference = []
  const traceCalls = []
  const usageCsv =
    'day,user_type,user_id,user_name,provider,model,requests,input_tokens,output_tokens,' +
    'cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents,cost_usd\r\n' +
    '2026-12-18,user,id,Name,opencode,model,4,100,50,10,1,2,0,0.0025\r\n'
  const okSse = [
    'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    'data: [DONE]',
    '',
  ].join('\n\n')
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    const headers = init.headers ?? {}
    if (target === 'https://opencode.ai/cdn-cgi/trace') {
      traceCalls.push(new Headers(headers))
      return plainResponse(200, 'fl=test\nh=opencode.ai\nip=198.51.100.23\nts=1\n')
    }
    if (target.includes('/inference/openai/v1/')) {
      inference.push({
        url: target,
        authorization: new Headers(headers).get('authorization') ?? '',
        body: JSON.parse(init.body),
      })
      return new Response(okSse, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (target.includes('/usage/export')) return plainResponse(200, usageCsv)
    if (target.endsWith('/current-budgets')) return plainResponse(200, '[]')
    if (target.endsWith('/zen/go/v1/usage')) return plainResponse(403, '{}')
    return plainResponse(500, '')
  }

  const path = '/dsh-opencode-free/api/account-check'
  const checked = await callRoute(mounted.host, path, 'POST')
  assert.equal(checked.status, 200)
  assert.equal(inference.length, 1, 'the expired account never reaches the wire')
  assert.equal(inference[0].body.max_tokens, 16)
  assert.match(inference[0].authorization, /st_account_check_one/)
  assert.ok(!JSON.stringify(checked.body).includes('st_account_check'), 'tokens never reach the response')
  assert.ok(!JSON.stringify(checked.body).includes('rt_fixture'))
  const byId = Object.fromEntries(checked.body.accounts.map((row) => [row.id, row]))
  assert.equal(byId['1'].check.status, 'ok')
  assert.equal(byId['1'].check.ip, '198.51.100.23', 'the successful check carries the public IP it used')
  assert.equal(byId['2'].check.status, 'error')
  assert.equal(byId['2'].check.reason, 'expired')
  assert.equal('ip' in byId['2'].check, false, 'a local expired verdict did not probe from an IP')
  assert.equal(byId['2'].usable, false)
  assert.equal(traceCalls.length, 1)
  assert.equal(traceCalls[0].get('authorization'), null, 'the trace request carries no account token')

  const wrongMethod = await callRoute(mounted.host, path, 'GET')
  assert.equal(wrongMethod.status, 405)
  assert.equal(inference.length, 1, 'a wrong method spends nothing')

  // DSH Desktop serves its window from dsh-app://app and forwards plugin
  // requests through Electron's main process. That forwarder strips Origin,
  // leaving at most the shell Referer, so this is the shape the host actually
  // sees for the panel's button.
  const desktopReferer = await callRoute(mounted.host, path, 'POST', {
    host: '127.0.0.1:3080',
    referer: 'dsh-app://app/',
  })
  assert.equal(desktopReferer.status, 200, 'a Desktop-forwarded POST with the shell Referer is allowed')
  assert.equal(inference.length, 2)

  const desktopStripped = await callRoute(mounted.host, path, 'POST', {
    host: '127.0.0.1:3080',
  })
  assert.equal(desktopStripped.status, 200, 'a Desktop-forwarded POST with no origin pair is allowed')
  assert.equal(inference.length, 3)

  const cross = await callRoute(mounted.host, path, 'POST', {
    host: '127.0.0.1:3080',
    origin: 'http://evil.example',
  })
  assert.equal(cross.status, 403)
  assert.equal(cross.body.reason, 'cross-origin')
  assert.equal(inference.length, 3)

  assert.equal(mounted.host.routes.has(path), true)
  mounted.host.dispose()
  assert.equal(mounted.host.routes.has(path), false)
})

test('account check probes a visible model when the first effective model is hidden', async (t) => {
  savedEnv(t, ['OPENCODE_DB_PATH', ZEN_API_KEY_ENV])
  delete process.env[ZEN_API_KEY_ENV]
  const dir = await tempDir(t, 'opf-account-check-model-')
  const dbPath = join(dir, 'opencode.db')
  createCredentialDb(dbPath, [
    { active: 1, time_updated: 1, value: oauthValue('st_account_check_visible') },
  ])
  const free = (id) => ({
    id,
    type: 'chat',
    cost: { text: { input: { price: 0 }, output: { price: 0 } } },
  })
  const mounted = await mount(t, {
    dbPath,
    config: { hiddenModels: ['big-pickle'] },
    catalogModels: [free('big-pickle'), free('deepseek-v4-flash-free')],
  })
  for (let attempt = 0; attempt < 200 && freeModels().length === 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(freeModels()[0]?.id, 'big-pickle', 'fixture ordering would pick the hidden model first')

  const inference = []
  const okSse = [
    'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    'data: [DONE]',
    '',
  ].join('\n\n')
  const usageCsv =
    'day,user_type,user_id,user_name,provider,model,requests,input_tokens,output_tokens,' +
    'cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents,cost_usd\r\n' +
    '2026-12-18,user,id,Name,opencode,model,4,100,50,10,1,2,0,0.0025\r\n'
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    if (target.includes('/inference/openai/v1/')) {
      inference.push({ url: target, body: JSON.parse(init.body) })
      return new Response(okSse, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (target.includes('/usage/export')) return plainResponse(200, usageCsv)
    if (target.endsWith('/current-budgets')) return plainResponse(200, '[]')
    if (target.endsWith('/zen/go/v1/usage')) return plainResponse(403, '{}')
    return plainResponse(500, '')
  }

  const checked = await callRoute(mounted.host, '/dsh-opencode-free/api/account-check', 'POST')
  assert.equal(checked.status, 200)
  assert.equal(inference.length, 1)
  assert.equal(inference[0].body.model, 'deepseek-v4-flash-free')
})
