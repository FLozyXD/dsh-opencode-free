import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createPriceBook,
  estimateSavedUsage,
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

test('DeepSeek free models use official DeepSeek API peak prices', () => {
  const prices = new Map()
  const flash = referencePriceFor('deepseek-v4.1-flash-free', prices)
  assert.equal(flash?.basis, 'deepseek-flash')
  assert.equal(flash?.price.inputPerMillion, 0.3)
  assert.equal(flash?.price.outputPerMillion, 1.2)
  assert.equal(flash?.price.cacheReadPerMillion, 0.006)
  assert.equal(flash?.price.cacheWrite5mPerMillion, 0.3)
  assert.equal(flash?.price.cacheWrite1hPerMillion, 0.3)

  const legacy = referencePriceFor('deepseek-v4-flash-free', prices)
  assert.equal(legacy?.basis, 'deepseek-flash')

  const pro = referencePriceFor('deepseek-v4-pro-free', prices)
  assert.equal(pro?.basis, 'deepseek-v4-pro')
  assert.equal(pro?.price.inputPerMillion, 1.32)
  assert.equal(pro?.price.outputPerMillion, 3.96)
  assert.equal(pro?.price.cacheReadPerMillion, 0.044)
  assert.equal(pro?.price.cacheWrite5mPerMillion, 1.32)
  assert.equal(pro?.price.cacheWrite1hPerMillion, 1.32)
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
  )
  assert.equal(estimate.savedUsd, 1.002)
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
  )
  assert.ok(estimate)
  assert.equal(estimate.savedUsd, 1.506)
  assert.equal(estimate.unpricedTokens, 1_000)
  assert.equal(estimateSavedUsage(new Map([['big-pickle', unpriced]]), null), null)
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
