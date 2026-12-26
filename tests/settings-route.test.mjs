import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const plugin = await import('../src/index.ts')

const SETTINGS_ROUTE = '/dsh-opencode-free/api/settings'
const home = await mkdtemp(join(tmpdir(), 'dsh-opencode-free-settings-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home
const realFetch = globalThis.fetch
globalThis.fetch = async () => new Response('offline', { status: 503 })

after(async () => {
  globalThis.fetch = realFetch
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      return
    } catch (error) {
      if (error?.code !== 'EBUSY' || attempt >= 5) throw error
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
})

function makeSettings(initial = {}) {
  let value = {
    apiKey: 'sk-test-secret',
    hiddenModels: [],
    openCodeAccountId: '',
    ...initial,
  }
  const mutations = []
  return {
    get value() {
      return value
    },
    mutations,
    describe() {
      return [{ ns: 'opencode-free', value: { ...value }, revision: 1 }]
    },
    async mutate(ns, ops) {
      mutations.push({ ns, ops })
      for (const op of ops) {
        if (op.path.length === 1 && Object.prototype.hasOwnProperty.call(value, op.path[0])) {
          value = { ...value, [op.path[0]]: op.value }
        }
      }
    },
  }
}

function makeHost(settings) {
  const routes = new Map()
  const disposers = []
  const collect = (fn) => {
    const disposable = fn()
    if (typeof disposable === 'function') disposers.push(disposable)
  }
  const webCtx = {
    webServer: {
      register: ({ path, handler }) => {
        routes.set(path, handler)
        return () => {
          routes.delete(path)
        }
      },
    },
    effect: collect,
  }
  const ctx = {
    llm: {
      registerAdapter: () => {},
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
    dispose: () => {
      for (const d of disposers) {
        try {
          d()
        } catch {
          /* released elsewhere */
        }
      }
    },
  }
}

function mount(settings) {
  const host = makeHost(settings)
  plugin.apply(host.ctx, {})
  return host
}

function makeRequest({ method = 'GET', headers = {}, body } = {}) {
  const req = { method, headers }
  req[Symbol.asyncIterator] = async function* () {
    if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  }
  return req
}

function callRoute(host, { method = 'GET', headers, body } = {}) {
  const handler = host.routes.get(SETTINGS_ROUTE)
  assert.ok(typeof handler === 'function', 'the settings route must be registered')
  return new Promise((resolve, reject) => {
    const res = {
      status: 0,
      writeHead(code) {
        this.status = code
      },
      end(text) {
        try {
          resolve({ status: this.status, body: JSON.parse(text) })
        } catch (error) {
          reject(error)
        }
      },
    }
    Promise.resolve(handler(makeRequest({ method, headers, body }), res)).catch(reject)
  })
}

const LOCAL = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }

test('GET exposes the two editable fields and never the stored API key', async () => {
  const settings = makeSettings({ hiddenModels: ['big-pickle', ' big-pickle ', ''], openCodeAccountId: 'acct-one' })
  const host = mount(settings)
  try {
    const read = await callRoute(host)
    assert.equal(read.status, 200)
    assert.deepEqual(read.body, {
      available: true,
      hiddenModels: ['big-pickle'],
      openCodeAccountId: 'acct-one',
    })
    assert.ok(!JSON.stringify(read.body).includes('sk-test-secret'), 'the API key must never leak')
  } finally {
    host.dispose()
  }
})

test('POST writes hiddenModels and openCodeAccountId through the local settings service', async () => {
  const settings = makeSettings({ hiddenModels: ['old'], openCodeAccountId: 'acct-one' })
  const host = mount(settings)
  try {
    const hidden = await callRoute(host, {
      method: 'POST',
      headers: LOCAL,
      body: { hiddenModels: ['big-pickle', 'big-pickle', ' space-bunny-free '] },
    })
    assert.equal(hidden.status, 200)
    assert.deepEqual(hidden.body, {
      available: true,
      hiddenModels: ['big-pickle', 'space-bunny-free'],
      openCodeAccountId: 'acct-one',
    })
    assert.equal(settings.mutations.length, 1)
    assert.equal(settings.mutations[0].ns, 'opencode-free')
    assert.deepEqual(settings.mutations[0].ops, [
      { op: 'set', path: ['hiddenModels'], value: ['big-pickle', 'space-bunny-free'] },
    ])

    const account = await callRoute(host, {
      method: 'POST',
      headers: LOCAL,
      body: { openCodeAccountId: ' acct-two ' },
    })
    assert.equal(account.status, 200)
    assert.equal(account.body.openCodeAccountId, 'acct-two')
    assert.deepEqual(settings.mutations[1].ops, [
      { op: 'set', path: ['openCodeAccountId'], value: 'acct-two' },
    ])
    assert.equal(settings.value.apiKey, 'sk-test-secret', 'unrelated settings are untouched')
  } finally {
    host.dispose()
  }
})

test('POST is same-origin fenced and rejects malformed bodies', async () => {
  const settings = makeSettings()
  const host = mount(settings)
  try {
    const rebound = await callRoute(host, {
      method: 'POST',
      headers: { host: 'evil.example:3080', origin: 'http://evil.example:3080' },
      body: { hiddenModels: ['big-pickle'] },
    })
    assert.equal(rebound.status, 403)
    assert.equal(rebound.body.reason, 'cross-origin')
    assert.equal(settings.mutations.length, 0, 'a refused origin must not write')

    for (const body of [{}, { hiddenModels: 'big-pickle' }, { openCodeAccountId: 7 }, [], 'not-an-object']) {
      const bad = await callRoute(host, { method: 'POST', headers: LOCAL, body })
      assert.equal(bad.status, 400, `malformed body ${JSON.stringify(body)} is refused`)
    }
    const missing = await callRoute(host, { method: 'POST', headers: LOCAL, body: '{bad json' })
    assert.equal(missing.status, 400)
    assert.equal(settings.mutations.length, 0)
  } finally {
    host.dispose()
  }
})

test('method guard, missing settings service and disposal are handled cleanly', async () => {
  const settings = makeSettings()
  const host = mount(settings)
  try {
    assert.equal((await callRoute(host, { method: 'PUT', headers: LOCAL })).status, 405)
  } finally {
    host.dispose()
  }
  assert.equal(host.routes.size, 0, 'dispose releases the settings route')

  const bare = mount(undefined)
  try {
    const read = await callRoute(bare)
    assert.deepEqual(read.body, { available: false, hiddenModels: [], openCodeAccountId: '' })
    const write = await callRoute(bare, { method: 'POST', headers: LOCAL, body: { openCodeAccountId: 'acct-one' } })
    assert.equal(write.status, 503)
  } finally {
    bare.dispose()
  }
})
