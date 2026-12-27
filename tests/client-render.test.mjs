import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'

/**
 * Structural render smoke test for the detail-page card (src/client.js).
 *
 * The bundle cannot be mounted for real here — it needs the DSH host's
 * ModuleLoader, slots and configForms — so this file stands in a minimal
 * React (createElement/useState/useEffect) plus the host seams the card
 * touches, feeds it a fixture snapshot, and asserts on the rendered tree:
 * switches, capability badges, timestamp shape and dictionary parity.
 *
 * It does not assert pixels. It asserts that the data the backend sends
 * (`models: [{id, image, thinking}]`) is what the rows render, so a backend
 * rename or a dropped badge fails here instead of silently in the UI.
 */

const CLIENT_URL = new URL('../src/client.js', import.meta.url)
// The palette itself, read from the shipped bundle rather than restated here —
// otherwise the test would guard its own copy instead of what ships.
const CSS_TEXT = await readFile(CLIENT_URL, 'utf8')

// ── stub React ──────────────────────────────────────────────────────────────

function flat(children) {
  const out = []
  for (const child of children) {
    if (Array.isArray(child)) out.push(...flat(child))
    else if (child === null || child === undefined || child === false) continue
    else out.push(child)
  }
  return out
}

let hookCells = []
let hookIndex = 0
let pendingEffects = []
let pendingCleanups = []

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: flat(children) }),
  useState: (initial) => {
    const slot = hookIndex++
    if (hookCells[slot] === undefined) hookCells[slot] = initial
    return [
      hookCells[slot],
      (next) => {
        hookCells[slot] = typeof next === 'function' ? next(hookCells[slot]) : next
      },
    ]
  },
  useEffect: (fn) => {
    pendingEffects.push(fn)
    pendingCleanups.push(null)
  },
  // Refs must survive re-renders — that is the whole reason the poll state moved
  // into one. The stub therefore keeps the cell array across renders, exactly as
  // the hook slot does.
  useRef: (initial) => {
    const slot = hookIndex++
    if (hookCells[slot] === undefined) hookCells[slot] = { current: initial }
    return hookCells[slot]
  },
  Component: class {},
}

function expand(node, depth = 0) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((c) => expand(c, depth)).filter((x) => x !== null)
  const props = { ...node.props, children: node.children }
  if (typeof node.type === 'function') {
    if (node.type.prototype && node.type.prototype.render) {
      const instance = new node.type(props)
      instance.props = props
      instance.state = instance.state ?? {}
      return expand(instance.render(), depth + 1)
    }
    return expand(node.type(props), depth + 1)
  }
  return {
    tag: node.type,
    props: node.props,
    children: (node.children ?? []).map((c) => expand(c, depth + 1)).filter((x) => x !== null),
  }
}

function* walk(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') {
    yield { text: String(node) }
    return
  }
  if (Array.isArray(node)) {
    for (const child of node) yield* walk(child)
    return
  }
  yield node
  for (const child of node.children ?? []) yield* walk(child)
}

// ── host stubs ──────────────────────────────────────────────────────────────

const SNAPSHOT = {
  visible: ['space-bunny-free', 'big-pickle', 'muse-spark-1.3-contributor-free'],
  models: [
    { id: 'space-bunny-free', image: true, thinking: 'max' },
    { id: 'big-pickle', image: false, thinking: null },
    { id: 'muse-spark-1.3-contributor-free', image: true, thinking: 'xhigh' },
  ],
  source: 'official',
  updatedAt: 1,
  refreshing: false,
  probedAt: Date.parse('2026-09-29T23:30:17+08:00'),
  probeInconclusive: false,
}

async function renderCard({
  hidden = [],
  locale = 'zh',
  snapshot = SNAPSHOT,
  routes = null,
  value = null,
  onSet = null,
  configForms = true,
  scopeStatus = 'ready',
} = {}) {
  hookCells = []
  const setCalls = []
  let scopeValue = { hiddenModels: hidden, ...(value ?? {}) }
  const scope = {
    getSnapshot: () => ({ status: scopeStatus, value: scopeValue }),
    set: async (key, next) => {
      setCalls.push({ key, value: next })
      if (onSet !== null) return await onSet(key, next)
      if (key === 'openCodeAccountId') scopeValue = { ...scopeValue, openCodeAccountId: next }
      return true
    },
    subscribe: () => () => {},
  }
  const registered = []
  const ctx = {
    get: (key) =>
      key === 'locale' ? { getSnapshot: () => ({ active: locale }), subscribe: () => () => {} } : undefined,
    inject: (deps, fn) => {
      if (deps.includes('configForms') && configForms) fn({ configForms: { get: () => scope } })
    },
    effect: (fn) => {
      try {
        fn()
      } catch {
        /* host-side */
      }
      return () => {}
    },
    slots: {
      inject: (_name, fn) => {
        fn()
      },
      register: (opts, comp) => {
        registered.push([opts, comp])
      },
    },
    locale: { register: () => () => {} },
  }
  // The bundle reads bare `window` and `fetch` like a browser would. The
  // factory's return value is the plugin surface; the harness keeps it.
  const stashWindow = globalThis.window
  const stashFetch = globalThis.fetch
  const stubRequire = (name) => {
    if (name === 'react') return React
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
    throw new Error(`unexpected require ${name}`)
  }
  globalThis.window = {
    __ModuleLoader__: {
      load: (entry) => {
        globalThis.__opfPlugin = entry.factory(stubRequire)
      },
    },
  }
  const calls = []
  globalThis.fetch = async (url, init) => {
    const method = (init && init.method) || 'GET'
    calls.push({ url: String(url), method })
    if (routes !== null) return routes({ url: String(url), method, init })
    return { ok: true, json: async () => snapshot }
  }
  // Timers are captured so polling is deterministic: the test fires them.
  const stashTimeout = globalThis.setTimeout
  const stashClear = globalThis.clearTimeout
  const timers = new Map()
  let timerSeq = 0
  globalThis.setTimeout = (fn) => {
    timerSeq += 1
    timers.set(timerSeq, fn)
    return timerSeq
  }
  globalThis.clearTimeout = (id) => {
    timers.delete(id)
  }
  // The bundle calls the ModuleLoader facade, which the harness answers.
  // `?render=` busts the module cache so each mount gets a fresh bundle.
  try {
    await import(`${CLIENT_URL.href}?render=${locale}-${hidden.join(',')}-${Date.now()}-${Math.random()}`)
    const plugin = globalThis.__opfPlugin
    assert.ok(plugin, 'the bundle must register through the ModuleLoader')
    plugin.apply(ctx)
    assert.equal(registered.length, 1, 'one card seat is registered')
    const [opts, Comp] = registered[0]
    // No `t` is passed on purpose: ModelsCard falls back to the identity
    // lookup, so the tree carries dictionary KEYS. That pins which key each
    // slot uses; the real wording in each language is covered by the parity
    // test below and by reading the dictionaries, not by rendering.
    const root = { type: Comp, props: { ...opts.inject() }, children: [] }
    // Render until the stubbed catalogue fetch settles into state. Flushes
    // use the REAL timer; the stub only captures the card's own polling.
    let tree = null
    for (let pass = 0; pass < 8; pass++) {
      hookIndex = 0
      pendingEffects = []
      pendingCleanups = []
      tree = expand(root)
      const effects = pendingEffects
      pendingEffects = []
      for (let i = 0; i < effects.length; i++) {
        try {
          const cleanup = effects[i]()
          if (typeof cleanup === 'function') pendingCleanups[i] = cleanup
        } catch {
          /* a failing effect must not fail the harness */
        }
      }
      await new Promise((resolve) => stashTimeout(resolve, 0))
      await new Promise((resolve) => stashTimeout(resolve, 0))
    }
    hookIndex = 0
    pendingEffects = []
    tree = expand(root)
    const rerender = () => {
      hookIndex = 0
      pendingEffects = []
      for (const fn of pendingEffects) {
        try {
          fn()
        } catch {
          /* host-side */
        }
      }
      return expand(root)
    }
    const fireTimers = async () => {
      const fns = [...timers.values()]
      timers.clear()
      for (const fn of fns) {
        try {
          fn()
        } catch {
          /* a failing timer must not fail the harness */
        }
      }
      await new Promise((resolve) => stashTimeout(resolve, 0))
      await new Promise((resolve) => stashTimeout(resolve, 0))
    }
    const flush = async () => {
      await new Promise((resolve) => stashTimeout(resolve, 0))
      await new Promise((resolve) => stashTimeout(resolve, 0))
    }
    const api = {
      tree,
      rerender,
      fireTimers,
      flush,
      calls,
      setCalls,
      findButton: (label) => {
        const current = rerender()
        return [...walk(current)].find(
          (n) => n.tag === 'button' && [...walk(n)].some((d) => d.text === label),
        )
      },
      // Stubs stay alive until the test is done driving; only then restore.
      // Unmount, not just teardown: run the effect cleanups the way React
      // does when the component leaves the tree. Without this the harness has no
      // way to reach a useEffect cleanup at all, which is why no test could see
      // the poll timer surviving a close.
      unmount: () => {
        for (const cleanup of pendingCleanups) {
          if (typeof cleanup !== 'function') continue
          try {
            cleanup()
          } catch {
            /* best effort, like React */
          }
        }
        pendingCleanups = []
        // Deliberately NOT clearing the harness timer map here. Doing so would
        // mask the very thing under test: a test that passes whether or not the
        // useEffect cleanup works proves nothing. fireTimers() drains the map,
        // and the component's own cleanup is what must prevent a NEW entry."
      },
      dispose: () => {
        if (stashWindow === undefined) delete globalThis.window
        else globalThis.window = stashWindow
        globalThis.fetch = stashFetch
        globalThis.setTimeout = stashTimeout
        globalThis.clearTimeout = stashClear
        delete globalThis.__opfPlugin
      },
    }
    return api
  } catch (error) {
    if (stashWindow === undefined) delete globalThis.window
    else globalThis.window = stashWindow
    globalThis.fetch = stashFetch
    globalThis.setTimeout = stashTimeout
    globalThis.clearTimeout = stashClear
    delete globalThis.__opfPlugin
    throw error
  }
}

function collect(tree) {
  const nodes = [...walk(tree)]
  return {
    texts: nodes.filter((n) => n.text).map((n) => n.text),
    classes: nodes.filter((n) => n.props?.className).flatMap((n) => String(n.props.className).split(' ')),
    tags: nodes.filter((n) => n.tag).map((n) => n.tag),
    inputs: nodes.filter((n) => n.tag === 'input'),
  }
}

test('the card renders rows, switches, badges and toolbar from the snapshot', async () => {
  // The wrapper supplies the real zh translator, so assertions read the
  // resolved wording — which also proves the dictionary keys resolve.
  const mounted = await renderCard({ hidden: ['big-pickle'] })
  try {
    const { texts, classes, tags, inputs } = collect(mounted.tree)
    const has = (cls) => classes.includes(cls)
    // Rows: ids, status words, switches honouring hiddenModels.
    for (const id of ['space-bunny-free', 'big-pickle', 'muse-spark-1.3-contributor-free']) {
      assert.ok(texts.includes(id), `row for ${id} renders`)
    }
    assert.ok(texts.includes('显示') && texts.includes('已隐藏'), 'both status words render')
    assert.ok(has('opf-switch') && has('opf-track') && has('opf-thumb'), 'iOS-style switches render')
    // Shown models lead, each group keeping the catalogue's alphabetical order.
    const ids = ['space-bunny-free', 'big-pickle', 'muse-spark-1.3-contributor-free']
    assert.deepEqual(
      texts.filter((t) => ids.includes(t)),
      ['space-bunny-free', 'muse-spark-1.3-contributor-free', 'big-pickle'],
      'shown models come first, alphabetical within each group',
    )
    assert.deepEqual(
      inputs.map((i) => i.props.checked),
      [true, true, false],
      'switch states follow hiddenModels, in the new row order',
    )
    // Badges: image + top thinking level, display-capitalized, per model.
    assert.ok(has('opf-badge-vision') && has('opf-badge-think'), 'both badge kinds render')
    assert.ok(
      texts.some((t) => t.includes('Max')),
      'space-bunny shows its top level',
    )
    assert.ok(
      texts.some((t) => t.includes('XHigh')),
      'muse-spark shows its top level',
    )
    assert.ok(!texts.some((t) => /(^| )xhigh($| )/.test(t)), 'no raw lowercase level leaks')
    assert.ok(texts.includes('视觉'), 'the vision badge word renders')
    assert.ok(
      texts.some((t) => t.includes('思考')),
      'the thinking badge word renders',
    )
    assert.ok(texts.includes('多模态视觉') && texts.includes('思考推理'), 'the footer legend renders')
    // Toolbar: pill buttons with icons, timestamp with green dot.
    assert.ok(texts.includes('立即刷新') && texts.includes('立即探测'), 'both actions render')
    assert.ok(tags.filter((t) => t === 'svg').length >= 4, 'buttons and badges carry icons')
    assert.ok(
      texts.some((t) => /20\d\d\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2}/.test(t)),
      'timestamp renders as YYYY/M/D H:mm:ss',
    )
    assert.ok(has('opf-dot'), 'the probe timestamp carries the green dot')
    assert.ok(
      has('opf-toolbar') && has('opf-foot') && has('opf-head') && has('opf-body'),
      'card sections render',
    )
  } finally {
    mounted.dispose()
  }
})

test('a probe round paints the capsule, the counter and a badge per row', async () => {
  // The (2) mock's live state, driven end to end: clicking the probe button
  // starts the POST, the captured timers fire the polls, and the rows repaint
  // from each reading until the POST answers.
  let postResolve = null
  const progress = {
    running: true,
    total: 3,
    done: 1,
    current: 'big-pickle',
    results: { 'space-bunny-free': { status: 'ok', ms: 142 } },
    startedAt: 1,
  }
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url, method }) => {
      if (url.endsWith('/api/probe') && method === 'POST') {
        return new Promise((resolve) => {
          postResolve = () => resolve({ ok: true, json: async () => SNAPSHOT })
        })
      }
      if (url.endsWith('/api/probe') && method === 'GET') {
        return { ok: true, json: async () => ({ ...progress, results: { ...progress.results } }) }
      }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    const button = mounted.findButton('立即探测')
    assert.ok(button, 'the probe button renders')
    // Clicking starts the POST (which hangs) and the first poll.
    button.props.onClick()
    await mounted.fireTimers()
    const mid = collect(mounted.rerender())
    const midHas = (cls) => mid.classes.includes(cls)
    assert.ok(midHas('opf-capsule'), 'the progress capsule renders')
    assert.ok(
      mid.texts.some((t) => t.includes('正在探测')),
      'the capsule names the action',
    )
    assert.ok(
      mid.texts.some((t) => t.includes('1/3')),
      'the capsule counts done/total',
    )
    assert.ok(midHas('opf-bar') && midHas('opf-fill'), 'the mini progress bar renders')
    // The finished row reports its latency, the current row spins, the queued
    // row waits.
    assert.ok(
      mid.texts.some((t) => t.includes('142ms')),
      'a finished row shows its latency',
    )
    assert.ok(
      mid.texts.some((t) => t.includes('探测中')),
      'the current row spins',
    )
    assert.ok(
      mid.texts.some((t) => t.includes('等待中')),
      'queued rows wait',
    )
    // Capability badges stay on screen mid-round, so a row keeps its identity while the reader
    // waits.
    const rowLabels = (tree) =>
      [...walk(tree)].filter(
        (n) => n.tag === 'label' && String(n.props?.className).split(' ').includes('opf-row'),
      )
    const rowHasBadge = (row) =>
      [...walk(row)].some((d) =>
        String(d.props?.className ?? '')
          .split(' ')
          .some((c) => c === 'opf-badge-vision' || c === 'opf-badge-think'),
      )
    assert.ok(rowLabels(mounted.rerender()).some(rowHasBadge), 'capability badges stay on screen mid-round')
    assert.ok(midHas('opf-row-probing'), 'the active row highlights')
    assert.ok(midHas('opf-row-waiting'), 'queued rows dim')
    // The probe button shows its loading state and refresh is fenced off.
    const busyBtn = mounted.findButton('探测中…')
    assert.ok(busyBtn, 'the probe button shows its loading state')
    // Let the POST answer: polling stops, and the card keeps the round as a
    // report instead of blinking back to a bare list. The stubbed GET is still
    // `running: true`, so the pill stays live here — the finished-state
    // assertions live in the test below, which is where the reading is frozen.
    postResolve()
    await mounted.fireTimers()
    const end = collect(mounted.rerender())
    assert.ok(
      end.texts.some((t) => t.includes('视觉')),
      'capability badges return',
    )
  } finally {
    mounted.dispose()
  }
})

test('a finished round stays on screen: tally, per-row reasons, and the dead model named', async () => {
  // The reported bug, end to end: the POST answers, the progress is wiped, and
  // a card that says nothing looks like a probe that never ran. The host's own
  // frozen reading is the source of truth here — the card re-reads it after the
  // POST precisely so the report cannot be a half-polled guess.
  let postResolve = null
  const finished = {
    running: false,
    total: 3,
    done: 3,
    current: null,
    results: {
      'space-bunny-free': { status: 'ok', ms: 218 },
      'big-pickle': { status: 'failed', ms: 5000, code: 'timeout', http: 0 },
      'deepseek-v4-flash-free': { status: 'failed', ms: 41, code: 'dead', http: 404 },
    },
    startedAt: 1,
  }
  let live = true
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url, method }) => {
      if (url.endsWith('/api/probe') && method === 'POST') {
        return new Promise((resolve) => {
          postResolve = () =>
            resolve({
              ok: true,
              // The POST hands back a catalogue WITHOUT the dead model: that is
              // the whole reason the report has to survive on its own.
              json: async () => ({
                ...SNAPSHOT,
                visible: ['space-bunny-free', 'big-pickle', 'muse-spark-1.3-contributor-free'],
              }),
            })
        })
      }
      if (url.endsWith('/api/probe') && method === 'GET') {
        return {
          ok: true,
          json: async () =>
            live
              ? { ...finished, running: true, done: 0, current: 'space-bunny-free', results: {} }
              : finished,
        }
      }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    mounted.findButton('立即探测').props.onClick()
    await mounted.fireTimers()
    live = false
    postResolve()
    await mounted.fireTimers()
    const end = collect(mounted.rerender())
    const endHas = (cls) => end.classes.includes(cls)
    // The round is still a fact on screen, with its tally.
    assert.ok(endHas('opf-capsule'), 'the finished round keeps its capsule')
    assert.ok(endHas('opf-capsule-mixed'), 'a round with failures is tinted as one')
    assert.ok(
      end.texts.some((t) => t.includes('探测完成')),
      'the capsule reads as finished',
    )
    assert.ok(
      end.texts.some((t) => t.includes('1')),
      'the tally renders',
    )
    // Per-row: the success keeps its latency, the failure NAMES its reason.
    assert.ok(
      end.texts.some((t) => t.includes('218ms')),
      'the answered row keeps its latency',
    )
    assert.ok(
      end.texts.some((t) => t.includes('探测超时')),
      'the timed-out row says so, not just "failed"',
    )
    // The dead model has no row left to speak for itself, so it is named.
    assert.ok(
      end.texts.some((t) => t.includes('本轮下架')),
      'the removed model is announced',
    )
    assert.ok(
      end.texts.some((t) => t.includes('deepseek-v4-flash-free')),
      'and named by id',
    )
    assert.ok(!end.texts.includes('等待中'), 'a finished round leaves no row waiting')
    // The tooltip carries the full story, not just the word on the badge.
    const failBadges = [...walk(mounted.rerender())].filter((n) =>
      String(n.props?.className ?? '')
        .split(' ')
        .includes('opf-probe-fail'),
    )
    assert.equal(failBadges.length, 1, 'one failed row in this catalogue')
    assert.match(String(failBadges[0].props.title), /探测超时/, 'the badge explains itself on hover')
  } finally {
    mounted.dispose()
  }
})

test('a refused round accuses no model: grey rows, one banner, separate count', async () => {
  // The reported bug. A round that ran into a gated window learned nothing
  // about any model, and for a while the card painted exactly that ignorance
  // red on every row — so a model that works in DSH wore a failure badge. The
  // refusal is a fact about the round, and it renders as one banner plus grey
  // "unmeasured" rows, never as red verdicts.
  const refused = {
    running: false,
    total: 3,
    done: 3,
    current: null,
    results: {
      'space-bunny-free': { status: 'ok', ms: 218 },
      'big-pickle': { status: 'failed', ms: 12, code: 'anon-gated', http: 403 },
      'muse-spark-1.3-contributor-free': { status: 'failed', ms: 9, code: 'unresolved-429', http: 429 },
    },
    startedAt: 1759146617000,
  }
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url, method }) => {
      if (url.endsWith('/api/probe') && method === 'GET') return { ok: true, json: async () => refused }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    await mounted.fireTimers()
    const end = collect(mounted.rerender())
    const endHas = (cls) => end.classes.includes(cls)
    // The banner says what happened and, crucially, what it does NOT mean.
    assert.ok(
      end.texts.some((t) => t.includes('本轮没能测到')),
      'the round-level refusal is announced',
    )
    assert.ok(
      end.texts.some((t) => t.includes('不是该模型的结论')),
      'and disowned as a verdict',
    )
    // And WHEN, so a retained refusal cannot read as a current fact.
    assert.ok(
      end.texts.some((t) => /20\d\d\/\d{1,2}\/\d{1,2}/.test(t)),
      'the banner names the round time',
    )
    // The refused rows are grey "unmeasured", never red.
    assert.ok(
      end.texts.some((t) => t.includes('未测到')),
      'refused rows read as unmeasured',
    )
    const failBadges = [...walk(mounted.rerender())].filter((n) =>
      String(n.props?.className ?? '')
        .split(' ')
        .includes('opf-probe-fail'),
    )
    assert.equal(failBadges.length, 0, 'no row wears red for a refusal')
    // The answered row still shows its latency; the tally keeps the categories apart.
    assert.ok(
      end.texts.some((t) => t.includes('218ms')),
      'the answered row is unaffected',
    )
    assert.ok(endHas('opf-capsule'), 'the capsule still reports the round')
  } finally {
    mounted.dispose()
  }
})

test('a re-confirmed death is not announced as a removal that just happened', async () => {
  // A model judged dead hours earlier has already left the list. When a round re-asks it and
  // upstream says the same thing, nothing was just removed, so it must not be filed under
  // "本轮下架". The backend says which kind of dead it is; the card must keep the two apart.
  const round = {
    running: false,
    total: 2,
    done: 2,
    current: null,
    results: {
      'space-bunny-free': { status: 'ok', ms: 1196 },
      // Re-asked, re-confirmed: already dead before the round, so `removed:false`.
      'deepseek-v4-flash-free': { status: 'failed', ms: 682, code: 'dead', http: 400, removed: false },
      // Freshly removed: it was visible when the round started.
      'big-pickle': { status: 'failed', ms: 41, code: 'not-listed', http: 0, removed: true },
    },
    startedAt: 1759146617000,
  }
  const mounted = await renderCard({
    hidden: [],
    snapshot: { ...SNAPSHOT, visible: ['space-bunny-free'] },
    routes: ({ url }) => {
      if (url.endsWith('/api/probe')) return { ok: true, json: async () => round }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    await mounted.fireTimers()
    const end = collect(mounted.rerender())
    const summary = end.texts.filter((t) => t.includes('下架') || t.includes('复核'))
    // The fresh removal is still announced — that one is real.
    assert.ok(
      end.texts.some((t) => t.includes('本轮下架：big-pickle')),
      'a real removal is still announced, by id',
    )
    // The re-confirmation is reported as exactly that, and never as a removal.
    // The two receipts share one line, so this checks the id is not filed
    // under 本轮下架 rather than that the words are absent from the line.
    assert.ok(
      summary.some((t) => t.includes('复核仍不可用：deepseek-v4-flash-free')),
      'the re-confirmation is labelled and named by id',
    )
    assert.ok(
      !summary.some((t) => t.includes('下架：deepseek-v4-flash-free')),
      'never filed under 本轮下架, which removed nothing',
    )
    // The capsule keeps the two counts apart too.
    assert.ok(
      end.texts.some((t) => /本轮下架\s*1/.test(t)),
      'the capsule counts one removal, not two',
    )
  } finally {
    mounted.dispose()
  }
})

test("a refused round names the upstream, never the reader's network", async () => {
  // The 03:31:17 round recorded eleven HTTP statuses and zero transport
  // failures: nothing reached the network layer. The banner called it "当时的
  // 网络状况", which sent the reader to debug a proxy/VPN/DNS path that was
  // never broken — and the repo's own protocol notes forbid reading a
  // FreeTierError body as a verdict about the IP. Same for the per-row advice:
  // "匿名额度被闸" claims the cause the evidence does not support.
  const refused = {
    running: false,
    total: 2,
    done: 2,
    current: null,
    results: {
      'space-bunny-free': { status: 'ok', ms: 1196 },
      'big-pickle': { status: 'failed', ms: 347, code: 'anon-gated', http: 403 },
    },
    startedAt: 1759146617000,
  }
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url }) => {
      if (url.endsWith('/api/probe')) return { ok: true, json: async () => refused }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    await mounted.fireTimers()
    const end = collect(mounted.rerender())
    const banner = end.texts.filter((t) => t.includes('本轮没能测到'))
    assert.equal(banner.length, 1, 'the refusal is announced once')
    assert.match(banner[0], /上游/, 'the banner blames the upstream answer')
    assert.doesNotMatch(banner[0], /网络状况/, "not the reader's network, which never failed")
    // The per-row tooltip must not claim the anonymous bucket was gated either:
    // a FreeTierError body is one upstream response to several conditions, and
    // a key is not guaranteed to lift it.
    const failBadges = [...walk(mounted.rerender())].filter((n) =>
      String(n.props?.className ?? '')
        .split(' ')
        .includes('opf-probe-fail'),
    )
    assert.equal(failBadges.length, 0, 'a refusal is never a red row')
    assert.ok(
      !end.texts.some((t) => t.includes('匿名额度被闸')),
      'the row advice does not assert the bucket was gated',
    )
  } finally {
    mounted.dispose()
  }
})

test('the untrusted-round note promises only what the code enforces', async () => {
  // The round-level note claims only what `runProbeRound` (src/catalog-round.ts) enforces: an
  // inconclusive outcome writes no verdict, so THOSE models keep their visibility, while a
  // `dead` earned by sweeping both channels is still recorded in the very same round.
  const untrusted = { ...SNAPSHOT, probeInconclusive: true }
  const mounted = await renderCard({
    hidden: [],
    // `routes` answers every fetch, so the untrusted snapshot has to come from
    // here — the `snapshot` option is only the fallback when no route is given.
    routes: () => ({ ok: true, json: async () => untrusted }),
  })
  try {
    await mounted.fireTimers()
    const end = collect(mounted.rerender())
    const note = end.texts.find((t) => t.includes('没能测到'))
    assert.ok(note !== undefined, 'the untrusted round is announced')
    assert.match(note, /这些模型的显示保持不变/, 'it names the models whose visibility is kept')
    assert.doesNotMatch(note, /结论不可信/, 'and stops claiming the whole round concluded nothing')
  } finally {
    mounted.dispose()
  }
})

test('a refusal names which upstream condition answered, not just "refused"', async () => {
  // `anon-gated` deliberately folds three upstream conditions into one code,
  // because none of them is a verdict about the model. But the reader's next
  // move differs for each: an exhausted tier, a request that failed to carry a
  // session id, and a route that only answers the OpenCode client. Three rounds
  // of diagnosis stalled on this being unanswerable, so the round now carries
  // the marker and the card shows it.
  const round = {
    running: false,
    total: 2,
    done: 2,
    current: null,
    results: {
      'space-bunny-free': { status: 'ok', ms: 1209 },
      'big-pickle': { status: 'failed', ms: 354, code: 'anon-gated', http: 403, marker: 'FreeTierError' },
    },
    startedAt: 1759146617000,
  }
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url }) => {
      if (url.endsWith('/api/probe')) return { ok: true, json: async () => round }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    await mounted.fireTimers()
    const end = collect(mounted.rerender())
    const banner = end.texts.find((t) => t.includes('本轮没能测到'))
    assert.ok(banner !== undefined, 'the refusal is announced')
    assert.match(banner, /FreeTierError/, 'the banner names the condition that answered')
    // Still hedged: knowing the marker is not a verdict about the model.
    assert.match(banner, /不是该模型的结论/, 'and still disowned as a verdict on the model')
    // A result with no marker (an older backend) must not invent one.
    assert.ok(
      !end.texts.some((t) => t.includes('MissingSessionID')),
      'a refusal without a marker does not borrow another one',
    )
  } finally {
    mounted.dispose()
  }
})

test('a live round is followed: the pill counts down and rows report progress', async () => {
  // The live view never worked. The poll timer outlives the render that created
  // it, and that render captured `probing` as it was BEFORE the click — still
  // false — so the chain returned after one tick and the pill froze while the
  // round ran on. What the reader saw was no process at all, only the final
  // report the POST reads back. Driven here across several poll ticks.
  //
  // The catalogue POST is left pending, as it is in the host: the round blocks
  // it, which is the whole time window the live view has to live in.
  const first = {
    running: true,
    total: 3,
    done: 1,
    current: 'big-pickle',
    results: { 'space-bunny-free': { status: 'ok', ms: 218 } },
    startedAt: 1759146617000,
  }
  const second = {
    running: true,
    total: 3,
    done: 2,
    current: 'muse-spark-1.3-contributor-free',
    results: {
      'space-bunny-free': { status: 'ok', ms: 218 },
      'big-pickle': { status: 'ok', ms: 402 },
    },
    startedAt: 1759146617000,
  }
  // Flipped by the test, not by a read count: how many reads happen before an
  // assertion is a property of the harness, not of the behaviour under test.
  let advance = false
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url, method }) => {
      if (url.endsWith('/api/probe') && method === 'POST') return new Promise(() => {})
      if (url.endsWith('/api/probe') && method === 'GET') {
        return { ok: true, json: async () => (advance ? second : first) }
      }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    mounted.findButton('立即探测').props.onClick()
    await mounted.fireTimers()
    const opening = collect(mounted.rerender())
    assert.ok(
      opening.texts.some((t) => t.includes('正在探测')),
      'the pill says a round is running',
    )
    assert.ok(opening.classes.includes('opf-bar'), 'with a bar to fill')
    assert.ok(
      opening.texts.some((t) => t.includes('1/3')),
      'and a count for this round',
    )
    assert.ok(
      opening.texts.some((t) => t.includes('218ms')),
      'the answered row keeps its latency',
    )
    assert.ok(
      opening.texts.some((t) => t.includes('探测中')),
      'the model being asked says so',
    )
    assert.ok(
      opening.texts.some((t) => t.includes('等待中')),
      'and the ones not asked yet are queued',
    )
    // Capability badges stay put for the whole round, so a row keeps its identity.
    assert.ok(
      opening.texts.some((t) => t.includes('视觉')),
      'the vision badge survives the round',
    )
    assert.ok(
      opening.texts.some((t) => t.includes('Max')),
      'and so does the thinking level',
    )

    // The chain must survive past the first tick — that is the whole defect:
    // the round moves on, and the pill must move with it.
    advance = true
    await mounted.fireTimers()
    const later = collect(mounted.rerender())
    assert.ok(
      later.texts.some((t) => t.includes('402ms')),
      'a later poll is still applied',
    )
    assert.ok(
      later.texts.some((t) => t.includes('2/3')),
      'and the count advanced',
    )
    assert.ok(
      later.texts.some((t) => t.includes('探测中')),
      'still following the round',
    )
  } finally {
    mounted.dispose()
  }
})

test('switched-on models are pinned to the top, each group still alphabetical', async () => {
  // Someone reading this panel is looking for "what can I use", so what they
  // can use leads. The order WITHIN each group is the catalogue's — the card
  // partitions, it does not re-sort, so there is one owner for the order.
  const shown = ['apple-free', 'mango-free', 'zebra-free']
  const off = ['banana-free', 'cherry-free']
  const ids = [...shown, ...off]
  const mounted = await renderCard({
    hidden: ['banana-free', 'cherry-free'],
    snapshot: {
      ...SNAPSHOT,
      visible: ids,
      models: ids.map((id) => ({ id, image: false, thinking: null })),
    },
  })
  try {
    const { texts } = collect(mounted.rerender())
    assert.deepEqual(
      texts.filter((t) => ids.includes(t)),
      [...shown, ...off],
      'the on-switch group leads, the off-switch group follows, both alphabetical',
    )
  } finally {
    mounted.dispose()
  }
})

test('a model outside the round wears no probe badge at all', async () => {
  // A round only asks about the models the user has switched ON. Calling every untouched row
  // "waiting" would promise a round that never reaches it. Only the server knows the round's
  // scope, so it sends it.
  const live = {
    running: true,
    total: 1,
    done: 0,
    current: 'big-pickle',
    // Only one of the two models is in this round.
    targets: ['big-pickle'],
    results: {},
    startedAt: 1759146617000,
  }
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url, method }) => {
      if (url.endsWith('/api/probe') && method === 'POST') return new Promise(() => {})
      if (url.endsWith('/api/probe') && method === 'GET') return { ok: true, json: async () => live }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    mounted.findButton('立即探测').props.onClick()
    await mounted.fireTimers()
    const mid = collect(mounted.rerender())
    // The covered model is in flight and says so.
    assert.ok(
      mid.texts.some((t) => t.includes('探测中')),
      'the covered row spins',
    )
    // The uncovered one says nothing at all — no badge, and not dimmed either.
    const rows = [...walk(mounted.rerender())].filter(
      (n) => n.tag === 'label' && String(n.props?.className).split(' ').includes('opf-row'),
    )
    const byId = (needle) => rows.find((r) => [...walk(r)].some((d) => d.text === needle))
    const coveredRow = byId('big-pickle')
    const skippedRow = byId('space-bunny-free')
    assert.ok(coveredRow, 'the covered row renders')
    assert.ok(skippedRow, 'the skipped row still renders')
    const hasProbeBadge = (row) =>
      [...walk(row)].some((d) =>
        String(d.props?.className ?? '')
          .split(' ')
          .some((c) => c.startsWith('opf-probe')),
      )
    assert.ok(hasProbeBadge(coveredRow), 'the covered row wears a probe badge')
    assert.ok(!hasProbeBadge(skippedRow), 'the skipped row wears none')
    assert.ok(
      !String(skippedRow.props?.className).includes('opf-row-waiting'),
      'and is not dimmed as if queued',
    )
  } finally {
    mounted.dispose()
  }
})

test('zh and en dictionaries carry the same key set', async () => {
  const src = await readFile(CLIENT_URL, 'utf8')
  const grab = (tag) => {
    const start = src.indexOf(`var ${tag} = {`)
    const end = src.indexOf('\n\t\t};', start)
    const body = src.slice(start, end)
    return [...body.matchAll(/"([a-zA-Z.]+)":/g)].map((m) => m[1]).sort()
  }
  const zh = grab('zh')
  const en = grab('en')
  assert.ok(zh.length > 0 && en.length > 0, 'both dictionaries exist')
  assert.deepEqual(zh, en, 'a key in one language but not the other renders half-translated')
})

// ── the list's own diagnostics ─────────────────────────────────────────────
//
// Zen's list can publish a conversational model whose price this plugin cannot
// read. Such an entry is excluded — never assumed free — and the panel reports
// the COUNT as a fact. A count and not a name: nothing about an unreadable entry
// can be vouched for, so it must never become a row.

const noteText = (mounted) => collect(mounted.tree).texts.join(' ')

test('a zero unclassified count renders no note at all', async () => {
  const mounted = await renderCard({ snapshot: { ...SNAPSHOT, unclassified: 0 } })
  try {
    const text = noteText(mounted)
    assert.equal(text.includes('无法读取'), false, 'nothing to report, nothing to say')
  } finally {
    mounted.dispose()
  }
})

test('a host that predates the report degrades to no note', async () => {
  const legacy = { ...SNAPSHOT }
  delete legacy.unclassified
  const mounted = await renderCard({ snapshot: legacy })
  try {
    const { texts } = collect(mounted.tree)
    assert.equal(
      texts.some((t) => t.includes('无法读取')),
      false,
      'an absent field is not a count to complain about',
    )
    assert.equal(texts.length > 0, true, 'and the card still renders its rows')
  } finally {
    mounted.dispose()
  }
})

test('an unreadable value is no count: only a positive number renders', async () => {
  for (const unclassified of ['3', -1, Number.NaN, null]) {
    const mounted = await renderCard({ snapshot: { ...SNAPSHOT, unclassified } })
    try {
      assert.equal(noteText(mounted).includes('无法读取'), false, `unclassified ${String(unclassified)}`)
    } finally {
      mounted.dispose()
    }
  }
})

test('unclassified entries are counted in a note, and never become a row', async () => {
  const mounted = await renderCard({ snapshot: { ...SNAPSHOT, unclassified: 2 } })
  try {
    const { texts } = collect(mounted.tree)
    const note = texts.find((t) => t.includes('无法读取'))
    assert.ok(note !== undefined, 'the note explains why the list may be short')
    assert.ok(note.includes('2'), 'and says how many entries are affected')
    assert.ok(note.includes('不会当作免费'), 'and that they are not assumed free')
    // The decisive half: an entry with no readable price must not be selectable.
    const offered = ['space-bunny-free', 'big-pickle', 'muse-spark-1.3-contributor-free']
    assert.equal(texts.filter((t) => offered.includes(t)).length, 3, 'the offered set is unchanged')
    // Split-and-includes, matching this file's convention (see the class
    // assertions above): a round in progress adds `opf-row-probing`, and a
    // strict equality would under-count exactly when an extra row is likeliest.
    const rowNodes = [...walk(mounted.tree)].filter((n) =>
      String(n.props?.className ?? '')
        .split(' ')
        .includes('opf-row'),
    )
    assert.equal(rowNodes.length, 3, 'three rows, not five')
  } finally {
    mounted.dispose()
  }
})

test('the unclassified note is localised like every other string on the card', async () => {
  const mounted = await renderCard({ locale: 'en', snapshot: { ...SNAPSHOT, unclassified: 4 } })
  try {
    const { texts } = collect(mounted.tree)
    const note = texts.find((t) => t.includes('could not read'))
    assert.ok(note !== undefined, 'an English host gets the English note')
    assert.ok(note.includes('4'))
    assert.equal(
      texts.some((t) => t.includes('无法读取')),
      false,
    )
  } finally {
    mounted.dispose()
  }
})

test('a catalogue that has never held a list says so instead of claiming there are no models', async () => {
  const cold = { ...SNAPSHOT, visible: [], models: [], source: 'none', updatedAt: 0, unclassified: 0 }
  const zh = await renderCard({ snapshot: cold })
  try {
    const { texts } = collect(zh.tree)
    assert.ok(texts.some((t) => t.includes('尚未从 Zen 取得模型清单')), 'the not-yet-fetched state')
    assert.equal(
      texts.some((t) => t.includes('当前没有可显示的模型')),
      false,
      'and not the "empty list" state, which is a different fact',
    )
  } finally {
    zh.dispose()
  }
  const en = await renderCard({ locale: 'en', snapshot: cold })
  try {
    assert.ok(
      collect(en.tree).texts.some((t) => t.includes('has not been fetched from Zen yet')),
      'localised',
    )
  } finally {
    en.dispose()
  }
})

test('a fetched list that names no free model reads as empty, not as unfetched', async () => {
  const none = { ...SNAPSHOT, visible: [], models: [], source: 'official' }
  const mounted = await renderCard({ snapshot: none })
  try {
    const text = noteText(mounted)
    assert.equal(text.includes('尚未从 Zen 取得模型清单'), false)
    assert.equal(text.includes('当前没有可显示的模型'), true, 'it is the empty state')
  } finally {
    mounted.dispose()
  }
})

test('the manual round closes on the poll, not on the POST that started it', async () => {
  // The POST answers as soon as the round is accepted, so the poll chain has to notice that the
  // round ENDED and release the busy button. The trap is the first poll: the host reports
  // `running: false` until the round has actually started, and a client that reads that as
  // "finished" ends the round it just asked for. Phases are set by the test rather than
  // counted: how many reads land before an assertion is a property of the harness, not of the
  // behaviour.
  const preRound = {
    running: false,
    total: 0,
    done: 0,
    current: null,
    results: {},
    targets: null,
    startedAt: 0,
  }
  const live = {
    running: true,
    total: 3,
    done: 1,
    current: 'big-pickle',
    results: { 'space-bunny-free': { status: 'ok', ms: 218 } },
    startedAt: 1759146617000,
  }
  const done = {
    running: false,
    total: 3,
    done: 3,
    current: null,
    results: {
      'space-bunny-free': { status: 'ok', ms: 218 },
      'big-pickle': { status: 'ok', ms: 402 },
      'muse-spark-1.3-contributor-free': { status: 'failed', ms: 15003, code: 'timeout', http: 0 },
    },
    startedAt: 1759146617000,
  }
  let phase = 'preRound'
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url, method }) => {
      if (url.endsWith('/api/probe') && method === 'POST') {
        return { ok: true, status: 202, json: async () => SNAPSHOT }
      }
      if (url.endsWith('/api/probe') && method === 'GET') {
        return { ok: true, json: async () => (phase === 'live' ? live : phase === 'done' ? done : preRound) }
      }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    mounted.findButton('立即探测').props.onClick()
    await mounted.fireTimers()
    assert.ok(
      collect(mounted.rerender()).texts.some((t) => t.includes('探测中')),
      'a pre-round reading is not a finished round: the button stays busy',
    )

    phase = 'live'
    await mounted.fireTimers()
    assert.ok(
      collect(mounted.rerender()).texts.some((t) => t.includes('1/3')),
      'the live round is followed',
    )

    phase = 'done'
    await mounted.fireTimers()
    const settled = collect(mounted.rerender())
    assert.ok(
      settled.texts.some((t) => t.includes('探测完成')),
      'and the finished report is shown',
    )
    assert.equal(
      [...walk(mounted.rerender())].some(
        (n) => n.tag === 'button' && [...walk(n)].some((d) => d.text === '立即探测'),
      ),
      true,
      'the button is released when the poll sees the round end, not when the POST returns',
    )
  } finally {
    mounted.dispose()
  }
})

test('every palette colour meets WCAG AA against the card', async () => {
  // Every text colour must reach WCAG 2.1's 4.5:1 contrast, including the probe outcome badges
  // and the "these models could not be measured" banner.
  const css = String(CSS_TEXT)
  const rules = [...css.matchAll(/\.(opf-[a-z-]+)\{[^}]*color:(#[0-9A-Fa-f]{6})/g)]
  assert.ok(rules.length > 20, `the palette is actually being read (${rules.length} rules)`)

  const luminance = (hex) => {
    const c = [0, 2, 4]
      .map((i) => parseInt(hex.substr(i, 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  const ratio = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
    return (hi + 0.05) / (lo + 0.05)
  }

  const offenders = []
  for (const [, selector, colour] of rules) {
    const r = ratio(colour.slice(1), 'FFFFFF')
    if (r < 4.5) offenders.push(`${selector} ${colour} = ${r.toFixed(2)}:1`)
  }
  assert.deepEqual(
    offenders,
    [],
    `every text colour must reach AA 4.5:1 on the white card: ${offenders.join(', ')}`,
  )

  // The switch input is 0x0 and fully transparent, so the browser's own focus
  // ring disappears with it — the visible indicator has to be re-declared or a
  // keyboard user gets no focus feedback at all.
  assert.match(css, /:focus-visible\+/, 'the switch re-declares a focus indicator')
  assert.match(css, /:focus-within/, 'and the active row is marked too')
})

test('unmounting mid-round stops the poll chain', async () => {
  // The poll timer must survive re-renders in refs: the `useEffect([])` cleanup captures the
  // FIRST render's variables, so a plain `var` leaves the real timer polling `GET /api/probe`
  // after unmount. React 18 discards the late setState without a warning, so only a card
  // unmounted while `running: true` shows it.
  const live = {
    running: true,
    total: 2,
    done: 0,
    current: 'big-pickle',
    results: {},
    startedAt: 1759146617000,
  }
  let probeGets = 0
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url, method }) => {
      if (url.endsWith('/api/probe') && method === 'POST') return new Promise(() => {})
      if (url.endsWith('/api/probe') && method === 'GET') {
        probeGets += 1
        return { ok: true, json: async () => live }
      }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })

  mounted.findButton('立即探测').props.onClick()
  await mounted.fireTimers()
  assert.ok(probeGets > 0, 'the chain is running while the card is mounted')

  // The card goes away mid-round. unmount() runs the useEffect cleanups (dispose() only
  // restores the global stubs, and calling it while the chain is live would hand the chain the
  // REAL setTimeout back).
  mounted.unmount()
  const atUnmount = probeGets
  await mounted.fireTimers()
  await mounted.fireTimers()

  assert.equal(probeGets, atUnmount, 'no further polls after unmount — the timer was really cleared')
  mounted.dispose()
})

test('a watched automatic round re-reads the catalogue when it ends', async () => {
  // The card reloads after any finished round, not only one a click awaited, or an automatic
  // round would leave a stale "last probed" time on screen. The card is mounted while the round
  // is ALREADY running, which is how a page opened during the daily round meets it. The
  // catalogue answers differently before and after the round ends, so what the card SHOWS is
  // the evidence; counting requests would only measure this harness's own mount loop.
  const live = {
    running: true,
    total: 3,
    done: 1,
    current: 'big-pickle',
    results: { 'big-pickle': { status: 'ok', ms: 90 } },
    startedAt: 1759146617000,
  }
  const done = {
    running: false,
    total: 3,
    done: 3,
    current: null,
    results: {
      'big-pickle': { status: 'ok', ms: 90 },
      'space-bunny-free': { status: 'failed', ms: 15003, code: 'timeout', http: 0 },
      'muse-spark-1.3-contributor-free': { status: 'ok', ms: 210 },
    },
    startedAt: 1759146617000,
  }
  // Never probed, so there is no time to show, and nothing was measured. This is
  // what the reader was looking at instead of the round they had just watched.
  const STALE = { ...SNAPSHOT, probedAt: 0, probeInconclusive: false }
  const FRESH = { ...SNAPSHOT, probeInconclusive: true }
  let phase = 'live'
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url, method }) => {
      if (url.endsWith('/api/probe') && method === 'GET') {
        return { ok: true, json: async () => (phase === 'done' ? done : live) }
      }
      return { ok: true, json: async () => (phase === 'done' ? FRESH : STALE) }
    },
  })
  try {
    await mounted.fireTimers()
    const before = collect(mounted.rerender()).texts
    assert.ok(
      before.some((t) => t.includes('1/3')),
      'the automatic round is followed',
    )
    assert.equal(
      before.some((t) => t.includes('本轮有模型没能测到')),
      false,
      'and nothing has been measured yet',
    )
    assert.equal(
      before.some((t) => t.includes('1970')),
      false,
      'a catalogue that has never been probed shows no 1970 stamp at all',
    )

    phase = 'done'
    await mounted.fireTimers()
    await mounted.fireTimers()
    const after = collect(mounted.rerender()).texts
    assert.ok(
      after.some((t) => t.includes('探测完成')),
      'the finished report is shown',
    )
    assert.ok(
      after.some((t) => t.includes('本轮有模型没能测到')),
      'and the card re-read the catalogue: the inconclusive notice is the round that just ran',
    )
  } finally {
    mounted.dispose()
  }
})

test('the probe timestamp needs a real time, not the epoch', async () => {
  // `0` is what a catalogue that has never been probed reports, and rendering it
  // as a date put a 1970 stamp on the card. Pinned here
  // because the stamp is the only place the value reaches the reader.
  const mounted = await renderCard({ hidden: [], snapshot: { ...SNAPSHOT, probedAt: 0 } })
  try {
    await mounted.fireTimers()
    const texts = collect(mounted.rerender()).texts
    assert.equal(
      texts.some((t) => t.includes('1970')),
      false,
      'never probed shows no stamp',
    )
    assert.equal(
      texts.some((t) => t.includes('上次探测')),
      false,
      'and no "last probed" line at all',
    )
  } finally {
    mounted.dispose()
  }
})

test('a slow catalogue gate does not end the poll before the requested round starts', async () => {
  // The backend publishes `running: true` only after the Zen catalogue gate
  // answers, and that gate costs one cheap GET. A round slower than the poll
  // interval therefore hands the card the PREVIOUS round's report — which reads
  // as complete. `awaiting` existed to cover exactly this and did so on the
  // first read, but the poll chain consumed it on the next one: the button came
  // back, the panel settled, and the round that really did start was never seen
  //. Every round carries a `startedAt`, so the stamp on
  // screen when the button was pressed is what tells the two apart.
  const OLD = 1759146617000
  const previous = {
    running: false,
    total: 2,
    done: 2,
    current: null,
    results: {
      'big-pickle': { status: 'ok', ms: 90 },
      'space-bunny-free': { status: 'failed', ms: 15003, code: 'timeout', http: 0 },
    },
    targets: null,
    startedAt: OLD,
  }
  const live = {
    running: true,
    total: 3,
    done: 1,
    current: 'muse-spark-1.3-contributor-free',
    results: { 'muse-spark-1.3-contributor-free': { status: 'ok', ms: 140 } },
    startedAt: OLD + 5000,
  }
  const done = {
    running: false,
    total: 3,
    done: 3,
    current: null,
    results: {
      'big-pickle': { status: 'ok', ms: 90 },
      'space-bunny-free': { status: 'failed', ms: 15003, code: 'timeout', http: 0 },
      'muse-spark-1.3-contributor-free': { status: 'ok', ms: 140 },
    },
    targets: null,
    startedAt: OLD + 5000,
  }
  let phase = 'previous'
  let polls = 0
  const mounted = await renderCard({
    hidden: [],
    routes: ({ url, method }) => {
      if (url.endsWith('/api/probe') && method === 'POST') {
        return { ok: true, status: 202, json: async () => SNAPSHOT }
      }
      if (url.endsWith('/api/probe') && method === 'GET') {
        polls += 1
        if (phase === 'previous') return { ok: true, json: async () => previous }
        if (phase === 'live') return { ok: true, json: async () => live }
        return { ok: true, json: async () => done }
      }
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    // The card finishes its first read first, as a reader's would: the previous
    // round is ON SCREEN when the button is pressed, which is the state the
    // stamp is captured from.
    await mounted.fireTimers()
    mounted.findButton('立即探测').props.onClick()
    await mounted.fireTimers()
    // The gate has not answered, so every read is still the previous round.
    await mounted.fireTimers()
    await mounted.fireTimers()
    assert.ok(polls >= 2, 'the chain kept polling through the stale readings')
    // The harm was the panel settling and the button coming back while the
    // round the reader asked for had not even started. It stays busy.
    assert.ok(
      collect(mounted.rerender()).texts.some((t) => t.includes('探测中')),
      'and the button stays busy: the requested round has not reported yet',
    )
    const pollsBeforeLive = polls
    assert.ok(polls > 2, 'the chain is still asking, not just idle-but-busy')

    phase = 'live'
    await mounted.fireTimers()
    assert.ok(
      collect(mounted.rerender()).texts.some((t) => t.includes('1/3')),
      'the round that really started is followed',
    )

    phase = 'done'
    await mounted.fireTimers()
    await mounted.fireTimers()
    const settled = collect(mounted.rerender()).texts
    assert.ok(
      settled.some((t) => t.includes('探测完成')),
      'and its report is shown',
    )
    assert.ok(
      [...walk(mounted.rerender())].some(
        (n) => n.tag === 'button' && [...walk(n)].some((d) => d.text === '立即探测'),
      ),
      'the button is released when THAT round ends, not when the stale one did',
    )
  } finally {
    mounted.dispose()
  }
})

// ── local account picker, usage and quota ───────────────────────────────────

const ACCOUNT_SNAPSHOT = {
  selectedAccountId: 'acct-one',
  activeAccountId: 'acct-two',
  effectiveAccountId: 'acct-one',
  useOpenCodeAccount: true,
  range: '30d',
  fetchedAt: 1760000000000,
  accounts: [
    {
      id: 'acct-one',
      active: false,
      email: 'one@example.com',
      accountID: 'acct_one_user',
      expires: 1800000000000,
      expired: false,
      usable: true,
      usage: {
        status: 'ok',
        range: '30d',
        requests: 1234,
        inputTokens: 1200,
        outputTokens: 800,
        cacheReadTokens: 2500,
        cacheWriteTokens: 100,
        totalTokens: 4600,
        costUsd: 9.99,
        savedUsd: 1.2345,
        unpricedTokens: 123,
      },
      daily: {
        status: 'ok',
        day: '2026-12-18',
        requests: 12,
        inputTokens: 80,
        outputTokens: 40,
        cacheReadTokens: 300,
        cacheWriteTokens: 5,
        totalTokens: 425,
        costUsd: 9.99,
        savedUsd: 0.42,
        unpricedTokens: 0,
      },
      quota: {
        status: 'meters',
        meters: [
          {
            kind: 'budget',
            ruleID: 'ruleA',
            usedUsd: 2.5,
            limitUsd: 10,
            percent: 25,
            resetsAt: Date.UTC(2026, 11, 31, 12, 0, 0),
          },
          {
            kind: 'go',
            window: 'weekly',
            percent: 12.35,
            status: 'rate-limited',
            resetsAt: Date.UTC(2026, 11, 20, 0, 0, 0),
          },
        ],
      },
    },
    {
      id: 'acct-two',
      active: true,
      email: 'two@example.com',
      accountID: 'acct_two_user',
      expires: 1800000000000,
      expired: false,
      usable: true,
      usage: {
        status: 'ok',
        range: '30d',
        requests: 5,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 15,
        cacheWriteTokens: 0,
        totalTokens: 30,
        costUsd: 0.77,
        savedUsd: 0.5,
        unpricedTokens: 7,
      },
      daily: {
        status: 'ok',
        day: '2026-12-18',
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        costUsd: 0.11,
        savedUsd: 0.13,
        unpricedTokens: 3,
      },
      quota: { status: 'none', meters: [] },
    },
    {
      id: 'acct-expired',
      active: false,
      email: 'old@example.com',
      accountID: 'acct_old_user',
      expires: 1,
      expired: true,
      usable: false,
      usage: { status: 'unavailable', range: '30d', reason: 'expired' },
      daily: { status: 'unavailable', day: '2026-12-18', reason: 'expired' },
      quota: { status: 'unavailable', meters: [], reason: 'expired' },
    },
    {
      id: 'acct-bad',
      active: false,
      email: 'bad@example.com',
      expired: false,
      usable: false,
      usage: { status: 'unavailable', range: '30d', reason: 'unauthorized', httpStatus: 401 },
      daily: { status: 'unavailable', day: '2026-12-18', reason: 'network', httpStatus: 503 },
      quota: { status: 'unavailable', meters: [], reason: 'network', httpStatus: 503 },
    },
  ],
}

function accountRoute(payload) {
  return ({ url }) => {
    if (url.endsWith('/api/accounts')) return { ok: true, json: async () => payload }
    return { ok: true, json: async () => SNAPSHOT }
  }
}

function accountCards(mounted) {
  return [...walk(mounted.rerender())]
    .filter((n) => String(n.props?.className ?? '').split(' ').includes('opf-account'))
    .map((node) => {
      const entries = [...walk(node)]
      return {
        classes: String(node.props?.className ?? '').split(' '),
        radio: entries.find((e) => e.tag === 'input' && e.props?.type === 'radio'),
        text: entries
          .filter((e) => e.text)
          .map((e) => e.text)
          .join(' '),
      }
    })
}

function summaryCard(mounted) {
  const node = [...walk(mounted.rerender())].find((n) =>
    String(n.props?.className ?? '').split(' ').includes('opf-account-summary'),
  )
  if (!node) return null
  const entries = [...walk(node)]
  return {
    node,
    texts: entries.filter((e) => e.text).map((e) => e.text),
    classes: entries
      .filter((e) => e.props?.className)
      .flatMap((e) => String(e.props.className).split(' ')),
  }
}

test('the account section lists local accounts with selection, usage and quota meters', async () => {
  const mounted = await renderCard({
    value: { openCodeAccountId: 'acct-one' },
    routes: accountRoute(ACCOUNT_SNAPSHOT),
  })
  try {
    const { texts, classes } = collect(mounted.rerender())
    const has = (cls) => classes.includes(cls)
    assert.ok(has('opf-accounts') && has('opf-account-list'), 'the account section renders')
    assert.ok(
      has('opf-account-selected') && has('opf-usage') && has('opf-quota') && has('opf-quota-row'),
      'selection, usage and quota blocks render',
    )
    assert.ok(texts.includes('OpenCode 账号'), 'section title resolves from zh')
    assert.ok(texts.includes('one@example.com') && texts.includes('two@example.com'))
    assert.ok(texts.includes('acct-one · acct_one_user'), 'id line names the credential')
    assert.ok(texts.includes('当前生效: one@example.com · acct-one'), 'effective account line')

    const cards = accountCards(mounted)
    assert.equal(cards.length, 5, 'auto row plus four local accounts')
    const auto = cards.find((c) => c.text.includes('跟随 OpenCode 激活账号'))
    const one = cards.find((c) => c.text.includes('one@example.com'))
    const two = cards.find((c) => c.text.includes('two@example.com'))
    const expired = cards.find((c) => c.text.includes('old@example.com'))
    const bad = cards.find((c) => c.text.includes('bad@example.com'))
    assert.ok(auto && one && two && expired && bad, 'every account row renders')
    assert.equal(cards.filter((c) => c.classes.includes('opf-account-selected')).length, 1)
    assert.equal(auto.radio.props.checked, false)
    assert.equal(one.radio.props.checked, true, 'the configured selection is checked')
    assert.equal(two.radio.props.checked, false)
    assert.ok(one.text.includes('已选') && two.text.includes('激活'), 'selection and active badges')
    assert.ok(!one.text.includes('激活'), 'only the OpenCode-active row wears the active badge')
    assert.ok(expired.text.includes('已过期'), 'expired credentials are labelled')
    assert.ok(bad.text.includes('不可用'), 'unusable credentials are labelled')

    for (const stat of ['4,600', '1,200', '800', '2,500', '100', '1,234', '$1.23', '$0.5', '$0.55', '$1.73']) {
      assert.ok(texts.includes(stat), `usage stat ${stat} renders`)
    }
    assert.ok(
      texts.includes('近 30 天用量') && texts.includes('总令牌') && texts.includes('已节省（估算）'),
      'the actual cost label is replaced by estimated savings',
    )
    assert.ok(
      texts.includes(
        'DeepSeek 模型按用量日适用的 DeepSeek API 官方价格估算（UTC 日导出按当日峰谷时段均价计算）；其余按同款 Zen 付费价估算；无参考价格的令牌不计入。',
      ),
      'the estimate explains the DeepSeek official and Zen reference prices',
    )
    assert.ok(!texts.includes('费用'), 'the billed-cost label is not rendered')
    assert.ok(!texts.includes('$9.99') && !texts.includes('$0.77') && !texts.includes('$0.11'), 'billed costs are not shown')
    const summary = summaryCard(mounted)
    assert.ok(summary, 'cross-account totals card renders')
    assert.ok(summary.texts.includes('所有账号合计'), 'the totals card is titled')
    assert.ok(
      summary.texts.includes('近 30 天用量') && summary.texts.includes('今日用量（自约 03:00 MSK 起）'),
      'the totals card mirrors both per-account usage blocks',
    )
    for (const stat of ['4,630', '1,210', '805', '2,515', '100', '1,239', '$1.73', '425', '80', '40', '300', '5', '12', '$0.55']) {
      assert.ok(summary.texts.includes(stat), `summary stat ${stat} renders`)
    }
    assert.ok(
      summary.classes.includes('opf-usage') && summary.classes.includes('opf-usage-daily') && summary.classes.includes('opf-usage-grid'),
      'the totals card uses the per-account usage layout',
    )
    assert.ok(
      ![...walk(summary.node)].some((n) => n.tag === 'input'),
      'the totals card has no account-selection radio',
    )
    assert.ok(
      texts.includes('未计入估算（无参考价格）的令牌：123'),
      'per-account unpriced tokens are called out',
    )
    assert.ok(
      summary.texts.includes('未计入估算（无参考价格）的令牌：130'),
      'the totals card sums unpriced tokens for the last 30 days',
    )
    assert.ok(
      summary.texts.includes('未计入估算（无参考价格）的令牌：3'),
      'the totals card sums unpriced tokens for today',
    )
    assert.ok(
      summary.texts.includes('DeepSeek 模型按用量日适用的 DeepSeek API 官方价格估算（UTC 日导出按当日峰谷时段均价计算）；其余按同款 Zen 付费价估算；无参考价格的令牌不计入。'),
      'the estimate hint stays in the totals card',
    )
    assert.ok(
      texts.includes('今日用量（自约 03:00 MSK 起）'),
      'daily usage starts at the UTC day boundary (about 03:00 MSK)',
    )
    for (const stat of ['425', '80', '40', '300', '5', '12', '$0.42', '$0.13', '$0.55']) {
      assert.ok(texts.includes(stat), `daily usage stat ${stat} renders`)
    }
    assert.ok(texts.includes('今日用量不可用 · 凭据已过期'), 'unavailable daily usage names the reason')
    assert.ok(
      texts.includes('今日用量不可用 · 网络错误 · HTTP 503'),
      'unavailable daily usage keeps the sanitized HTTP status',
    )
    assert.ok(texts.includes('预算 ruleA') && texts.includes('25%'), 'budget meter label and percent')
    assert.ok(texts.some((t) => t.includes('$2.5 / $10')), 'budget spent/limit detail')
    assert.ok(texts.includes('每周') && texts.includes('12.4%'), 'Go meter label and percent')
    assert.ok(texts.some((t) => t.includes('已限流')), 'rate-limited Go status')
    assert.ok(
      texts.some((t) => t.includes('重置')),
      'reset timestamps render for meters that carry them',
    )
    assert.ok(texts.includes('免费层：上游未提供额度接口数据。'), 'free-tier quota reports no API data')
    assert.ok(
      texts.includes('用量数据不可用 · 未授权 · HTTP 401'),
      'unavailable usage names the sanitized reason',
    )
    assert.ok(
      texts.includes('额度数据不可用 · 网络错误 · HTTP 503'),
      'unavailable quota names the sanitized reason',
    )
    assert.ok(mounted.findButton('刷新用量'), 'the usage refresh control renders')
    assert.ok(
      !texts.some((t) => t.includes('st_') || t.includes('rt_')),
      'no credential material is rendered',
    )
  } finally {
    mounted.dispose()
  }
})

test('the totals card reports unavailable usage without fabricating zero stats', async () => {
  const snapshot = {
    ...ACCOUNT_SNAPSHOT,
    accounts: ACCOUNT_SNAPSHOT.accounts.filter((account) => account.usage.status !== 'ok'),
  }
  const mounted = await renderCard({ routes: accountRoute(snapshot) })
  try {
    const summary = summaryCard(mounted)
    assert.ok(summary, 'the totals card still renders')
    assert.ok(summary.texts.includes('用量数据不可用'), '30-day unavailability is reported')
    assert.ok(summary.texts.includes('今日用量不可用'), 'daily unavailability is reported')
    assert.ok(!summary.classes.includes('opf-usage-grid'), 'no zero-valued stats are invented')
  } finally {
    mounted.dispose()
  }
})

test('account selection writes openCodeAccountId through configForms; auto writes an empty id', async () => {
  const snapshot = { ...ACCOUNT_SNAPSHOT, selectedAccountId: '', effectiveAccountId: 'acct-two' }
  const mounted = await renderCard({ value: {}, routes: accountRoute(snapshot) })
  try {
    let cards = accountCards(mounted)
    let auto = cards.find((c) => c.text.includes('跟随 OpenCode 激活账号'))
    let one = cards.find((c) => c.text.includes('one@example.com'))
    assert.equal(auto.radio.props.checked, true, 'empty selection follows the active account')
    assert.equal(one.radio.props.checked, false)

    one.radio.props.onChange()
    await mounted.flush()
    await mounted.flush()
    assert.deepEqual(mounted.setCalls, [{ key: 'openCodeAccountId', value: 'acct-one' }])
    cards = accountCards(mounted)
    auto = cards.find((c) => c.text.includes('跟随 OpenCode 激活账号'))
    one = cards.find((c) => c.text.includes('one@example.com'))
    assert.equal(one.radio.props.checked, true, 'the chosen account becomes selected')
    assert.equal(auto.radio.props.checked, false)

    auto.radio.props.onChange()
    await mounted.flush()
    await mounted.flush()
    assert.deepEqual(mounted.setCalls.at(-1), { key: 'openCodeAccountId', value: '' })
    cards = accountCards(mounted)
    auto = cards.find((c) => c.text.includes('跟随 OpenCode 激活账号'))
    assert.equal(auto.radio.props.checked, true, 'auto restores the empty selection')
  } finally {
    mounted.dispose()
  }
})

test('a refused or rejected account selection write reports an error and keeps the selection', async () => {
  const handlers = [
    async () => false,
    async () => {
      throw new Error('write rejected')
    },
  ]
  for (const onSet of handlers) {
    const mounted = await renderCard({
      value: { openCodeAccountId: 'acct-one' },
      routes: accountRoute(ACCOUNT_SNAPSHOT),
      onSet,
    })
    try {
      const one = accountCards(mounted).find((c) => c.text.includes('one@example.com'))
      one.radio.props.onChange()
      await mounted.flush()
      await mounted.flush()
      const { texts } = collect(mounted.rerender())
      assert.ok(texts.includes('切换账号失败'), 'the write failure is reported')
      assert.ok(texts.includes('当前生效: one@example.com · acct-one'), 'effective account is unchanged')
      const oneAfter = accountCards(mounted).find((c) => c.text.includes('one@example.com'))
      assert.equal(oneAfter.radio.props.checked, true, 'the previous selection stays checked')
    } finally {
      mounted.dispose()
    }
  }
})

test('refreshing usage POSTs to the accounts route and adopts new data or keeps the old snapshot on failure', async () => {
  let phase = 'ok'
  let posts = 0
  const refreshed = {
    ...ACCOUNT_SNAPSHOT,
    accounts: ACCOUNT_SNAPSHOT.accounts.map((account) =>
      account.id === 'acct-one'
        ? {
            ...account,
            usage: {
              ...account.usage,
              totalTokens: 9876,
              requests: 4321,
              costUsd: 4.4444,
              savedUsd: 9.8765,
            },
          }
        : account,
    ),
  }
  const routes = ({ url, method }) => {
    if (url.endsWith('/api/accounts')) {
      if (method === 'POST') {
        posts += 1
        if (phase === 'fail') return { ok: false, status: 503, json: async () => null }
        return { ok: true, json: async () => refreshed }
      }
      return { ok: true, json: async () => ACCOUNT_SNAPSHOT }
    }
    return { ok: true, json: async () => SNAPSHOT }
  }
  const mounted = await renderCard({
    value: { openCodeAccountId: 'acct-one' },
    routes,
  })
  try {
    let view = collect(mounted.rerender())
    assert.ok(view.texts.includes('4,600') && view.texts.includes('1,234'))
    assert.ok(!view.texts.includes('9,876'))

    mounted.findButton('刷新用量').props.onClick()
    await mounted.flush()
    view = collect(mounted.rerender())
    assert.equal(posts, 1)
    assert.ok(
      mounted.calls.some((c) => c.url.endsWith('/api/accounts') && c.method === 'POST'),
      'refresh posts to the same accounts route',
    )
    assert.ok(view.texts.includes('9,876') && view.texts.includes('4,321') && view.texts.includes('$9.88'))
    assert.ok(view.texts.includes('$10.38'), 'the cross-account summary updates after a refresh')
    assert.ok(!view.texts.includes('$4.44'), 'the refreshed billed cost is not shown')
    assert.ok(!view.texts.includes('4,600'), 'the older totals are replaced')

    phase = 'fail'
    mounted.findButton('刷新用量').props.onClick()
    await mounted.flush()
    view = collect(mounted.rerender())
    assert.equal(posts, 2)
    assert.ok(view.texts.includes('9,876'), 'a failed refresh keeps the previous snapshot')
    assert.ok(view.texts.includes('刷新账号用量失败，保留上次结果。'))
  } finally {
    mounted.dispose()
  }
})

const CHECKED_SNAPSHOT = {
  ...ACCOUNT_SNAPSHOT,
  accounts: ACCOUNT_SNAPSHOT.accounts.map((account) => {
    if (account.id === 'acct-one') {
      return { ...account, check: { status: 'ok', ip: '198.51.100.23', checkedAt: 1760000100000 } }
    }
    if (account.id === 'acct-two') {
      return {
        ...account,
        check: {
          status: 'quota',
          reason: 'ratelimited',
          httpStatus: 429,
          ip: '2001:db8::77',
          checkedAt: 1760000100000,
        },
      }
    }
    if (account.id === 'acct-expired') {
      return { ...account, check: { status: 'error', reason: 'expired', checkedAt: 1760000100000 } }
    }
    return {
      ...account,
      check: {
        status: 'error',
        reason: 'network',
        httpStatus: 503,
        ip: '1.2.3.999',
        checkedAt: 1760000100000,
      },
    }
  }),
}

test('the check button POSTs one live check and renders per-account verdicts', async () => {
  let phase = 'ok'
  let posts = 0
  const routes = ({ url, method }) => {
    if (url.endsWith('/api/account-check') && method === 'POST') {
      posts += 1
      if (phase === 'fail') return { ok: false, status: 503, json: async () => null }
      return { ok: true, json: async () => CHECKED_SNAPSHOT }
    }
    if (url.endsWith('/api/accounts')) return { ok: true, json: async () => ACCOUNT_SNAPSHOT }
    return { ok: true, json: async () => SNAPSHOT }
  }
  const mounted = await renderCard({
    value: { openCodeAccountId: 'acct-one' },
    routes,
  })
  try {
    let view = collect(mounted.rerender())
    assert.ok(!view.texts.includes('额度正常'), 'no live verdict before the user asks for one')
    const button = mounted.findButton('检查额度')
    assert.ok(button, 'the quota check button is rendered in the account header')
    assert.equal(button.props.disabled, false)

    button.props.onClick()
    await mounted.flush()
    view = collect(mounted.rerender())
    assert.equal(posts, 1)
    assert.ok(
      mounted.calls.some((call) => call.url.endsWith('/api/account-check') && call.method === 'POST'),
      'the button POSTs to the account-check route',
    )
    assert.ok(view.texts.includes('额度正常'), 'a healthy account is labelled')
    assert.ok(view.texts.includes('额度用尽'), 'a quota refusal is labelled')
    assert.ok(view.texts.includes('检查失败'), 'other failures are labelled')
    assert.ok(
      view.classes.includes('opf-probe-ok') && view.classes.includes('opf-probe-fail') && view.classes.includes('opf-probe-wait'),
      'ok, quota and error verdicts each get their own pill class',
    )
    const cards = accountCards(mounted)
    const one = cards.find((card) => card.text.includes('one@example.com'))
    const two = cards.find((card) => card.text.includes('two@example.com'))
    const bad = cards.find((card) => card.text.includes('bad@example.com'))
    assert.ok(
      one.text.includes('额度正常') && one.text.includes('IP 198.51.100.23') && one.text.includes('检查于'),
      'an IPv4 address is shown with the healthy check',
    )
    assert.ok(
      two.text.includes('额度用尽') && two.text.includes('被限流 · HTTP 429') && two.text.includes('IP 2001:db8::77'),
      'the exhausted quota carries the IP it was checked from, including IPv6',
    )
    assert.ok(bad.text.includes('检查失败') && bad.text.includes('网络错误 · HTTP 503'))
    assert.ok(!bad.text.includes('1.2.3.999'), 'a malformed IP from a payload is dropped, not rendered')

    phase = 'fail'
    mounted.findButton('检查额度').props.onClick()
    await mounted.flush()
    view = collect(mounted.rerender())
    assert.equal(posts, 2)
    assert.ok(view.texts.includes('检查额度失败，保留上次结果。'))
    assert.ok(view.texts.includes('额度正常') && view.texts.includes('额度用尽'), 'previous verdicts survive a failed check')
  } finally {
    mounted.dispose()
  }
})

test('a missing configured account shows the anonymous fallback note', async () => {
  const snapshot = { ...ACCOUNT_SNAPSHOT, selectedAccountId: '', effectiveAccountId: null }
  const mounted = await renderCard({
    value: { openCodeAccountId: 'acct-missing' },
    routes: accountRoute(snapshot),
  })
  try {
    const { texts } = collect(mounted.rerender())
    assert.ok(
      texts.includes('所选账号不在本地数据库中，已回退为匿名（public）。'),
      'a stale configured selection is called out',
    )
    assert.ok(
      texts.includes('当前生效: 未使用本地账号（使用 key 或匿名 public）'),
      'no local account is reported as effective',
    )
    const cards = accountCards(mounted)
    assert.equal(
      cards.filter((c) => c.radio.props.checked).length,
      0,
      'a missing id selects neither an account nor auto',
    )
  } finally {
    mounted.dispose()
  }
})

test('account loading, failure, empty and malformed states degrade without taking the card down', async () => {
  const loading = await renderCard({
    routes: ({ url }) => {
      if (url.endsWith('/api/accounts')) return new Promise(() => {})
      return { ok: true, json: async () => SNAPSHOT }
    },
  })
  try {
    const { texts } = collect(loading.rerender())
    assert.ok(texts.includes('正在读取本地账号与用量…'))
    assert.ok(texts.includes('space-bunny-free'), 'models still render while accounts load')
    assert.equal(loading.findButton('刷新用量').props.disabled, true, 'refresh waits for the first load')
  } finally {
    loading.dispose()
  }

  for (const route of [
    () => ({ ok: false, status: 503, json: async () => null }),
    () => ({ ok: true, json: async () => ({ accounts: 'not-an-array' }) }),
  ]) {
    const failed = await renderCard({
      routes: ({ url }) => (url.endsWith('/api/accounts') ? route() : { ok: true, json: async () => SNAPSHOT }),
    })
    try {
      const { texts } = collect(failed.rerender())
      assert.ok(texts.includes('读取账号信息失败，宿主暂时没有回应。'))
      assert.ok(texts.includes('space-bunny-free'), 'the model list is unaffected')
    } finally {
      failed.dispose()
    }
  }

  const empty = await renderCard({
    routes: accountRoute({
      selectedAccountId: '',
      activeAccountId: null,
      effectiveAccountId: null,
      useOpenCodeAccount: true,
      range: '30d',
      fetchedAt: 1,
      accounts: [],
    }),
  })
  try {
    const { texts } = collect(empty.rerender())
    assert.ok(texts.includes('本地 OpenCode 数据库中没有 OAuth 账号。'))
    assert.ok(texts.includes('space-bunny-free'))
  } finally {
    empty.dispose()
  }
})

test('account labels follow the English locale', async () => {
  const mounted = await renderCard({
    locale: 'en',
    value: { openCodeAccountId: 'acct-one' },
    routes: accountRoute(CHECKED_SNAPSHOT),
  })
  try {
    const { texts } = collect(mounted.rerender())
    assert.ok(texts.includes('OpenCode account'))
    assert.ok(texts.includes('Check quota'))
    assert.ok(texts.includes('Quota OK'))
    assert.ok(texts.some((text) => text.includes('Quota exhausted')))
    assert.ok(texts.includes('Check failed'))
    assert.ok(texts.some((text) => text.includes('Rate limited · HTTP 429')))
    assert.ok(texts.some((text) => text.includes('IP 198.51.100.23')))
    assert.ok(texts.includes('Total tokens'))
    assert.ok(texts.includes('Saved (est.)'))
    assert.ok(texts.includes('All accounts (total)'))
    assert.ok(
      texts.includes('Usage, last 30 days') && texts.includes("Today's usage (from ~03:00 MSK)"),
      'the totals card keeps the per-account English labels',
    )
    assert.ok(
      texts.includes(
        'DeepSeek models use official DeepSeek API prices effective for each usage day (peak and off-peak hours averaged over the UTC-day export); other models use the paid Zen list price for the same model. Tokens without a reference price are excluded.',
      ),
    )
    assert.ok(texts.includes('Tokens excluded from the estimate (no reference price): 123'))
    assert.ok(
      texts.includes('Tokens excluded from the estimate (no reference price): 130'),
      'the totals card sums unpriced tokens in English',
    )
    assert.ok(texts.includes('Free tier: the upstream exposes no quota API data.'))
    assert.ok(texts.includes('In use: one@example.com · acct-one'))
    assert.ok(!texts.includes('OpenCode 账号'), 'no Chinese account copy leaks into en')
    assert.ok(!texts.includes('总令牌'))
  } finally {
    mounted.dispose()
  }
})

test('an unavailable settings scope (relay address grant) still renders models and accounts read-only', async () => {
  const mounted = await renderCard({
    configForms: false,
    routes: accountRoute(ACCOUNT_SNAPSHOT),
  })
  try {
    const { texts, inputs } = collect(mounted.rerender())
    assert.ok(texts.includes('space-bunny-free'), 'the model list renders without configForms')
    assert.ok(texts.includes('one@example.com'), 'the account list renders without configForms')
    assert.ok(
      texts.some((text) => text.includes('当前连接无法写入插件设置')),
      'the read-only notice explains why writes are unavailable',
    )
    const switches = inputs.filter((input) => input.props.type === 'checkbox')
    assert.ok(switches.length > 0, 'model switches are present')
    assert.ok(switches.every((input) => input.props.disabled === true), 'model switches are disabled')
    const radios = inputs.filter((input) => input.props.type === 'radio')
    assert.ok(radios.length > 0, 'account radios are present')
    assert.ok(radios.every((input) => input.props.disabled === true), 'account radios are disabled')
  } finally {
    mounted.dispose()
  }
})

test('without configForms, switches and account selection write through the plugin settings route', async () => {
  let settings = {
    available: true,
    hiddenModels: ['big-pickle'],
    openCodeAccountId: 'acct-one',
  }
  const posts = []
  const routes = ({ url, method, init }) => {
    if (url.endsWith('/api/settings')) {
      if (method === 'POST') {
        const body = JSON.parse(init.body)
        posts.push(body)
        settings = { ...settings, ...body }
      }
      return { ok: true, json: async () => settings }
    }
    if (url.endsWith('/api/accounts')) return { ok: true, json: async () => ACCOUNT_SNAPSHOT }
    return { ok: true, json: async () => SNAPSHOT }
  }
  const rows = (tree) =>
    [...walk(tree)].filter(
      (n) => n.tag === 'label' && String(n.props?.className).split(' ').includes('opf-row'),
    )
  const rowFor = (tree, id) =>
    rows(tree).find((row) => [...walk(row)].some((node) => node.text === id))
  const accountPick = (tree, email) =>
    [...walk(tree)].find(
      (n) =>
        n.tag === 'label' &&
        String(n.props?.className).split(' ').includes('opf-account-pick') &&
        [...walk(n)].some((node) => node.text === email),
    )
  const mounted = await renderCard({ configForms: false, routes })
  try {
    const first = mounted.rerender()
    const firstTexts = collect(first).texts
    assert.ok(firstTexts.includes('space-bunny-free'), 'the model list renders without configForms')
    assert.ok(
      !firstTexts.some((text) => text.includes('当前连接无法写入插件设置')),
      'the read-only notice is gone once the plugin settings route answers',
    )
    const firstInputs = collect(first).inputs
    assert.ok(
      firstInputs.filter((input) => input.props.type === 'checkbox').every((input) => input.props.disabled !== true),
      'model switches are live through the settings route',
    )
    assert.ok(
      firstInputs.filter((input) => input.props.type === 'radio').every((input) => input.props.disabled !== true),
      'account radios are live through the settings route',
    )
    assert.equal(
      [...walk(rowFor(first, 'big-pickle'))].find((n) => n.tag === 'input').props.checked,
      false,
      'the fallback snapshot hides big-pickle',
    )

    const toggle = [...walk(rowFor(first, 'space-bunny-free'))].find((n) => n.tag === 'input')
    toggle.props.onChange()
    await mounted.fireTimers()
    assert.ok(
      posts.some((body) => Array.isArray(body.hiddenModels) && body.hiddenModels.includes('space-bunny-free')),
      'toggling a model posts hiddenModels to /api/settings',
    )
    assert.equal(
      [...walk(rowFor(mounted.rerender(), 'space-bunny-free'))].find((n) => n.tag === 'input').props.checked,
      false,
      'the switch reflects the accepted write',
    )

    const pick = accountPick(mounted.rerender(), 'two@example.com')
    assert.ok(pick, 'the second account renders')
    const pickInput = [...walk(pick)].find((n) => n.tag === 'input')
    pickInput.props.onChange()
    await mounted.fireTimers()
    assert.ok(
      posts.some((body) => body.openCodeAccountId === 'acct-two'),
      'choosing an account posts openCodeAccountId to /api/settings',
    )
    assert.ok(
      collect(mounted.rerender()).inputs.filter((input) => input.props.type === 'radio').some((input) => input.props.checked),
      'the chosen account is reflected in the radios',
    )
  } finally {
    mounted.dispose()
  }
})
