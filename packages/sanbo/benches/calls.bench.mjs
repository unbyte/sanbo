import { stat } from 'node:fs/promises'
import { test } from 'vitest'
import { createSandbox } from '../lib/index.mjs'

const scalar = { source: 'export default (n: number) => n * 2', input: 21 }
const identity = 'export default (value) => value'

function latency({ name, latency }) {
  const samples = latency.samples
  return {
    workload: name,
    calls: samples.length,
    'median ms': latency.p50.toFixed(3),
    'p95 ms': samples[Math.ceil(0.95 * samples.length) - 1].toFixed(3),
  }
}

test('cold startup', async ({ bench }) => {
  const result = await bench('create sandbox and finish first call', async () => {
    const start = performance.now()
    const sandbox = createSandbox({ maxWorkers: 1 })
    try {
      await sandbox.run(scalar)
      return { overriddenDuration: performance.now() - start }
    } finally {
      await sandbox.close()
    }
  }).run({ time: 0, iterations: 20, warmup: false })
  console.table([latency(result)])
})

test('warm calls on one worker', async ({ bench }) => {
  const sandbox = createSandbox({ maxWorkers: 1 })
  const bytes = new Uint8Array(256 * 1024)
  const view = new Uint8Array(4 * 1024 * 1024).subarray(128, 192)
  const file = new URL('../package.json', import.meta.url)
  const cases = [
    ['scalar', scalar],
    ['small record', { source: identity, input: { sku: 'tea', price: 125, quantity: 3 } }],
    ['nested 256 KiB', { source: identity, input: { item: { name: 'tea', bytes } } }],
    ['64 B slice of 4 MiB', { source: identity, input: view }],
    [
      'host file stat',
      {
        source: 'export default (_, host) => host.size()',
        host: { size: async () => (await stat(file)).size },
      },
    ],
  ]
  try {
    const rows = []
    for (const [name, options] of cases) {
      await sandbox.run(options)
      const result = await bench(name, async () => {
        await sandbox.run(options)
      }).run({ time: 500, iterations: 100, warmupTime: 100, warmupIterations: 10 })
      rows.push(latency(result))
    }
    console.table(rows)
  } finally {
    await sandbox.close()
  }
})
