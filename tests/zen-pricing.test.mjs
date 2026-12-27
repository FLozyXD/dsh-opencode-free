import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createPriceBook,
  estimateSavedUsage,
  estimateSavedUsageByDay,
  parseZenPriceList,
  referencePriceFor,
} from '../src/zen-pricing.ts'

const PRICE_LIST = {
  data: [
    {
      id: 'deepseek-v4.1-flash',
      type: 'chat',
      cost: {
        text: {
          input: { price: 0.12, cache: { read: 0.0024, write: { '30m': 0.06, '12h': 0.12 } } },
          output: { price: 0.48 },
        },
      },
    },
    {
      id: 'deepseek-v4.1-flash-free',
      type: 'chat',
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    },
    {
      id: 'mimo-v2.6-flash-free',
      type: 'chat',
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    },
    {
      id: 'mimo-v2.6-flash',
      type: 'chat',
      cost: { text: { input: { price: 0.1, cache: { read: 0.01 } }, output: { price: 0.2 } } },
    },
    {
      id: 'unreadable-price',
      type: 'chat',
      cost: { text: { input: { price: 'bad' }, output: { price: 0.1 } } },
    },
    {
      id: 'embedding-model',
      type: 'embedding',
      cost: { text: { input: { price: 1 }, output: { price: 1 } } },
    },
  ],
}

function near(actual, expected, message) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) < 1e-9,
    `${message}: expected ${expected}, got ${actual}`,
  )
}

function weekdayAverage(offPeak, peak, peakHours = 7) {
  return (offPeak * (24 - peakHours) + peak * peakHours) / 24
}

test('Zen prices are kept for paid models and free models resolve to their paid twin', () => {
  const prices = parseZenPriceList(PRICE_LIST)
  assert.ok(prices)
  assert.deepEqual([...prices.keys()], ['deepseek-v4.1-flash', 'mimo-v2.6-flash'])
  assert.equal(prices.get('deepseek-v4.1-flash').inputPerMillion, 0.12)
  assert.equal(prices.get('deepseek-v4.1-flash').outputPerMillion, 0.48)
  assert.equal(prices.get('deepseek-v4.1-flash').cacheReadPerMillion, 0.0024)
  assert.equal(prices.get('deepseek-v4.1-flash').cacheWrite5mPerMillion, 0.06)
  assert.equal(prices.get('deepseek-v4.1-flash').cacheWrite1hPerMillion, 0.12)

  const mimo = referencePriceFor('mimo-v2.6-flash-free', prices)
  assert.equal(mimo?.basis, 'mimo-v2.6-flash')
  assert.equal(mimo?.price.inputPerMillion, 0.1)
  assert.equal(mimo?.price.outputPerMillion, 0.2)
  assert.equal(referencePriceFor('big-pickle', prices), undefined)
  assert.equal(parseZenPriceList({ data: 'not-an-array' }), null)
  assert.equal(parseZenPriceList({ data: [{ id: 'x', type: 'embedding' }] }), null)
})

test('DeepSeek free models use the official flat V4 prices before peak pricing', () => {
  const prices = new Map()
  const flash = referencePriceFor('deepseek-v4-flash-free', prices, '2026-07-01')
  assert.equal(flash?.basis, 'deepseek-v4-flash')
  near(flash?.price.inputPerMillion, 0.14)
  near(flash?.price.outputPerMillion, 0.28)
  near(flash?.price.cacheReadPerMillion, 0.028)
  near(flash?.price.cacheWrite5mPerMillion, 0.14)
  near(flash?.price.cacheWrite1hPerMillion, 0.14)

  const pro = referencePriceFor('deepseek-v4-pro-free', prices, '2026-07-01')
  assert.equal(pro?.basis, 'deepseek-v4-pro')
  near(pro?.price.inputPerMillion, 1.74)
  near(pro?.price.outputPerMillion, 3.48)
  near(pro?.price.cacheReadPerMillion, 0.145)
  near(pro?.price.cacheWrite5mPerMillion, 1.74)
  near(pro?.price.cacheWrite1hPerMillion, 1.74)

  assert.equal(
    referencePriceFor('deepseek-v4.1-flash-free', prices, '2026-07-01'),
    undefined,
    'the V4.1 Flash id has no price before its effective date',
  )
  assert.equal(
    referencePriceFor('deepseek-v4-flash-free', prices, '2026-04-23'),
    undefined,
    'no price is invented before the V4 price table took effect',
  )
})

test('DeepSeek peak and off-peak hours are averaged per UTC day', () => {
  const prices = new Map()
  const weekday = '2026-12-18' // Friday
  const weekend = '2026-12-19' // Saturday
  const holiday = '2026-10-01' // Chinese National Day, Thursday
  const newYear = '2027-01-01' // Chinese public holiday, Friday

  const flash = referencePriceFor('deepseek-v4.1-flash-free', prices, weekday)
  assert.equal(flash?.basis, 'deepseek-flash')
  near(flash?.price.inputPerMillion, weekdayAverage(0.15, 0.3), 'weekday input')
  near(flash?.price.outputPerMillion, weekdayAverage(0.6, 1.2), 'weekday output')
  near(flash?.price.cacheReadPerMillion, weekdayAverage(0.003, 0.006), 'weekday cache hit')
  near(flash?.price.cacheWrite5mPerMillion, weekdayAverage(0.15, 0.3), 'weekday cache write 5m')
  near(flash?.price.cacheWrite1hPerMillion, weekdayAverage(0.15, 0.3), 'weekday cache write 1h')

  for (const day of [weekend, holiday, newYear]) {
    const offPeak = referencePriceFor('deepseek-v4.1-flash-free', prices, day)
    assert.equal(offPeak?.basis, 'deepseek-flash')
    near(offPeak?.price.inputPerMillion, 0.15, `${day} off-peak input`)
    near(offPeak?.price.outputPerMillion, 0.6, `${day} off-peak output`)
    near(offPeak?.price.cacheReadPerMillion, 0.003, `${day} off-peak cache hit`)
    near(offPeak?.price.cacheWrite5mPerMillion, 0.15, `${day} off-peak cache write 5m`)
    near(offPeak?.price.cacheWrite1hPerMillion, 0.15, `${day} off-peak cache write 1h`)
  }

  const pro = referencePriceFor('deepseek-v4-pro-free', prices, weekend)
  assert.equal(pro?.basis, 'deepseek-v4-pro')
  near(pro?.price.inputPerMillion, 0.66)
  near(pro?.price.outputPerMillion, 1.98)
  near(pro?.price.cacheReadPerMillion, 0.022)

  const alias = referencePriceFor('deepseek-flash-free', prices, weekday)
  assert.equal(alias?.basis, 'deepseek-flash')
  near(alias?.price.inputPerMillion, weekdayAverage(0.15, 0.3), 'alias input')
})

test('DeepSeek price revisions apply by UTC day, including the V4.1 cutover', () => {
  const prices = new Map()
  const v4PeakDay = '2026-08-17' // Monday after the 2026-08-16 16:00 UTC change
  const cutoverDay = '2026-09-10' // V4.1 Flash prices from 04:00 UTC

  const flashPeak = referencePriceFor('deepseek-v4-flash-free', prices, v4PeakDay)
  assert.equal(flashPeak?.basis, 'deepseek-v4-flash')
  near(flashPeak?.price.inputPerMillion, weekdayAverage(0.22, 0.44), 'V4 Flash peak-day input')
  near(flashPeak?.price.outputPerMillion, weekdayAverage(0.66, 1.32), 'V4 Flash peak-day output')
  near(flashPeak?.price.cacheReadPerMillion, weekdayAverage(0.007, 0.014), 'V4 Flash peak-day cache hit')

  const proPeak = referencePriceFor('deepseek-v4-pro-free', prices, v4PeakDay)
  assert.equal(proPeak?.basis, 'deepseek-v4-pro')
  near(proPeak?.price.inputPerMillion, weekdayAverage(0.66, 1.32), 'V4 Pro peak-day input')
  near(proPeak?.price.outputPerMillion, weekdayAverage(1.98, 3.96), 'V4 Pro peak-day output')
  near(proPeak?.price.cacheReadPerMillion, weekdayAverage(0.022, 0.044), 'V4 Pro peak-day cache hit')

  assert.equal(
    referencePriceFor('deepseek-v4.1-flash-free', prices, '2026-09-09'),
    undefined,
    'V4.1 Flash is unpriced the day before its cutover',
  )
  assert.equal(
    referencePriceFor('deepseek-v4-flash-free', prices, '2026-09-09')?.basis,
    'deepseek-v4-flash',
    'the legacy name keeps the V4 Flash price before the cutover',
  )

  // 2026-09-10 is a Thursday: hours 00-03 keep the old V4 Flash price, then
  // hours 04-23 use the new V4.1 Flash price. The legacy alias keeps all 24
  // hour slots; the V4.1 id only has prices for the 20 hours after 04:00 UTC.
  const legacyCutover = referencePriceFor('deepseek-v4-flash-free', prices, cutoverDay)
  assert.equal(legacyCutover?.basis, 'deepseek-flash')
  near(legacyCutover?.price.inputPerMillion, (0.22 + 0.44 * 3 + 0.15 * 16 + 0.3 * 4) / 24, 'legacy cutover input')
  near(legacyCutover?.price.outputPerMillion, (0.66 + 1.32 * 3 + 0.6 * 16 + 1.2 * 4) / 24, 'legacy cutover output')
  near(legacyCutover?.price.cacheReadPerMillion, (0.007 + 0.014 * 3 + 0.003 * 16 + 0.006 * 4) / 24, 'legacy cutover cache hit')

  const v41Cutover = referencePriceFor('deepseek-v4.1-flash-free', prices, cutoverDay)
  assert.equal(v41Cutover?.basis, 'deepseek-flash')
  near(v41Cutover?.price.inputPerMillion, (0.15 * 16 + 0.3 * 4) / 20, 'V4.1 cutover input')
  near(v41Cutover?.price.outputPerMillion, (0.6 * 16 + 1.2 * 4) / 20, 'V4.1 cutover output')
  near(v41Cutover?.price.cacheReadPerMillion, (0.003 * 16 + 0.006 * 4) / 20, 'V4.1 cutover cache hit')

  const legacyAfter = referencePriceFor('deepseek-v4-flash-free', prices, '2026-12-18')
  assert.equal(legacyAfter?.basis, 'deepseek-flash', 'the legacy name routes to V4.1 Flash after the cutover')
})

test('saved estimate sums priced models and counts tokens with no paid reference', () => {
  const prices = parseZenPriceList(PRICE_LIST)
  const estimate = estimateSavedUsage(
    new Map([
      [
        'deepseek-v4.1-flash-free',
        {
          inputTokens: 1_000_000,
          outputTokens: 500_000,
          cacheReadTokens: 2_000_000,
          cacheWrite5mTokens: 100_000,
          cacheWrite1hTokens: 200_000,
        },
      ],
      [
        'big-pickle',
        {
          inputTokens: 1_000,
          outputTokens: 2_000,
          cacheReadTokens: 3_000,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
        },
      ],
    ]),
    prices,
    '2026-12-18',
  )
  assert.equal(estimate.savedUsd, 0.647125)
  assert.equal(estimate.unpricedTokens, 6_000)
})

test('official DeepSeek prices work when the Zen list is unavailable, and nothing is invented otherwise', () => {
  const deepseek = {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
  }
  const unpriced = {
    inputTokens: 1_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
  }
  const estimate = estimateSavedUsage(
    new Map([
      ['deepseek-v4.1-flash-free', deepseek],
      ['big-pickle', unpriced],
    ]),
    null,
    '2026-12-18',
  )
  assert.ok(estimate)
  assert.equal(estimate.savedUsd, 0.972625)
  assert.equal(estimate.unpricedTokens, 1_000)
  assert.equal(estimateSavedUsage(new Map([['big-pickle', unpriced]]), null, '2026-12-18'), null)
})

test('saved estimate prices each UTC day with that day\'s DeepSeek schedule', () => {
  const tokens = (inputTokens) => ({
    inputTokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
  })
  const byDay = new Map([
    ['2026-09-09', new Map([
      ['deepseek-v4-flash-free', tokens(1_000_000)],
      ['deepseek-v4.1-flash-free', tokens(50)],
    ])],
    ['2026-09-10', new Map([
      ['deepseek-v4-flash-free', tokens(1_000_000)],
    ])],
    ['2026-12-18', new Map([
      ['deepseek-v4.1-flash-free', tokens(1_000_000)],
      ['big-pickle', tokens(100)],
    ])],
  ])
  const estimate = estimateSavedUsageByDay(byDay, null)
  assert.ok(estimate)
  assert.equal(
    estimate.savedUsd,
    0.692083,
    'day-specific total applies the flat, old V4, V4.1 and per-day prices',
  )
  assert.equal(estimate.unpricedTokens, 150, 'pre-effective V4.1 tokens and unknown models stay unpriced')
  assert.equal(estimateSavedUsageByDay(new Map([['2026-12-18', new Map([['big-pickle', tokens(10)]])]]), null), null)
})

test('the price book caches a successful fetch and keeps its last good prices on failure', async () => {
  let now = 10_000
  let calls = 0
  let fail = true
  const book = createPriceBook({
    now: () => now,
    ttlMs: 1_000,
    request: () => ({ url: 'https://opencode.ai/inference/openai/v1/models', headers: { accept: 'application/json' } }),
    fetchImpl: async (url) => {
      calls += 1
      assert.equal(url, 'https://opencode.ai/inference/openai/v1/models')
      if (fail) return { ok: false, status: 503, text: async () => '' }
      return { ok: true, status: 200, text: async () => JSON.stringify(PRICE_LIST) }
    },
  })

  assert.equal(await book.prices(), null, 'nothing is invented before a fetch succeeds')
  assert.equal(calls, 1)
  assert.equal(await book.prices(), null, 'a failure waits for the failure window')
  assert.equal(calls, 1)

  now += 60_001
  fail = false
  const first = await book.prices()
  assert.equal(calls, 2, 'a failure is retried after the failure window')
  assert.equal(first.get('deepseek-v4.1-flash').inputPerMillion, 0.12)

  now += 999
  const reused = await book.prices()
  assert.equal(calls, 2, 'within the TTL the cached prices are reused')
  assert.equal(reused.get('deepseek-v4.1-flash').inputPerMillion, 0.12)

  fail = true
  now += 1_001
  const stale = await book.prices()
  assert.equal(calls, 3, 'an expired cache refreshes')
  assert.equal(stale.get('deepseek-v4.1-flash').inputPerMillion, 0.12, 'stale prices survive a failed refresh')
})
