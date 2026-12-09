import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'vitest'
import { domRoundTrips, domWorkloads } from './dom.mjs'
import { loadRuntime, prepare } from './runtimes.mjs'
import { workloads } from './workloads.mjs'

const names = ['sanbo', 'run']
const exec = promisify(execFile)
const probeFile = fileURLToPath(new URL('./probe.mjs', import.meta.url))

async function probe(kind, runtime) {
  const { stdout } = await exec(process.execPath, [probeFile, kind, runtime])
  return JSON.parse(stdout)
}

function summarize(samples) {
  const sorted = samples.toSorted((a, b) => a - b)
  const middle = (sorted.length - 1) / 2
  return {
    median: (sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2,
    p95: sorted[Math.ceil(0.95 * sorted.length) - 1],
  }
}

function report(workload, samples) {
  const sanbo = summarize(samples.sanbo)
  const run = summarize(samples.run)
  return {
    workload,
    'sanbo median ms': sanbo.median.toFixed(3),
    'sanbo p95 ms': sanbo.p95.toFixed(3),
    'run median ms': run.median.toFixed(3),
    'run p95 ms': run.p95.toFixed(3),
    'run / sanbo median': (run.median / sanbo.median).toFixed(2),
  }
}

test('cold first call', async ({ bench }) => {
  const results = {}
  for (const name of names) {
    const result = await bench(`cold ${name}`, async () => ({
      overriddenDuration: await probe('cold', name),
    })).run({ time: 0, iterations: 20, warmup: false })
    results[name] = result.latency.samples
  }
  console.table([report('create runtime and return 42', results)])
})

async function measureWarm(bench, cases, iterations, warmupIterations) {
  const runtimes = {}
  try {
    for (const name of names) {
      const create = await loadRuntime(name)
      runtimes[name] = create(1)
    }
    const rows = []
    for (const [index, workload] of cases.entries()) {
      const task = prepare(workload)
      const original = structuredClone(workload.input)
      const call = (name) => {
        const result = runtimes[name].call(task)
        return workload.decodeResult ? result.then(workload.decodeResult) : result
      }
      for (const name of names) {
        assert.deepStrictEqual(await call(name), workload.expected, `${name}: ${workload.name}`)
        assert.deepStrictEqual(workload.input, original, `${name} modified the caller's input`)
      }

      const results = { sanbo: [], run: [] }
      const first = index % 2 ? names.toReversed() : names
      for (const [round, order] of [first, first.toReversed()].entries()) {
        for (const name of order) {
          const result = await bench(`${name}: ${workload.name} (round ${round + 1})`, async () => {
            await call(name)
          }).run({ time: 0, iterations, warmupTime: 0, warmupIterations })
          results[name].push(...result.latency.samples)
        }
      }
      rows.push(report(workload.name, results))
    }
    console.table(rows)
  } finally {
    for (const runtime of Object.values(runtimes)) await runtime.close()
  }
}

test('warm serial calls on one worker', async ({ bench }) => {
  await measureWarm(bench, await workloads(), 100, 10)
})

test('audit a 10,002-node DOM tree', async ({ bench }) => {
  await measureWarm(bench, domWorkloads(), 20, 3)
})

test('edit and return a 10,002-node DOM tree', async ({ bench }) => {
  await measureWarm(bench, domRoundTrips(), 20, 3)
})

test('resident memory with four live guests', async () => {
  const rows = []
  for (const name of names) rows.push({ runtime: name, ...(await probe('capacity', name)) })
  console.table(rows)
})
