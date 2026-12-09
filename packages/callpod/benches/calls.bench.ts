import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, test } from 'vitest'
import { domRoundTrips, domWorkloads } from './dom'
import { loadRuntime, prepare } from './runtimes'
import { workloads } from './workloads'

const names = ['callpod', 'run'] as const
type RuntimeName = (typeof names)[number]
const exec = promisify(execFile)
const probeFile = fileURLToPath(new URL('./probe.ts', import.meta.url))

function probe(kind: 'cold', runtime: RuntimeName): Promise<number>
function probe(kind: 'capacity', runtime: RuntimeName): Promise<Record<string, string>>
async function probe(kind: 'cold' | 'capacity', runtime: RuntimeName) {
  const { stdout } = await exec(process.execPath, ['--import', 'tsx', probeFile, kind, runtime])
  return JSON.parse(stdout)
}

test('cold first call', async ({ bench }) => {
  await bench.compare(
    ...names.map((name) =>
      bench(name, async () => ({
        overriddenDuration: await probe('cold', name),
      })),
    ),
    { time: 0, iterations: 20, warmup: false },
  )
})

describe.each([
  {
    name: 'warm serial calls on one worker',
    cases: await workloads(),
    iterations: 200,
    warmupIterations: 20,
  },
  {
    name: 'audit a 10,002-node DOM tree',
    cases: domWorkloads(),
    iterations: 40,
    warmupIterations: 6,
  },
  {
    name: 'edit and return a 10,002-node DOM tree',
    cases: domRoundTrips(),
    iterations: 40,
    warmupIterations: 6,
  },
])('$name', ({ cases, iterations, warmupIterations }) => {
  test.for(cases)('$name', async (workload, { bench, onTestFinished }) => {
    const task = prepare(workload)
    const original = structuredClone(workload.input)
    const benchmarks = []
    for (const name of names) {
      const create = await loadRuntime(name)
      const runtime = create(1)
      onTestFinished(() => runtime.close())
      const call = () =>
        workload.decodeResult
          ? runtime.call<string>(task).then(workload.decodeResult)
          : runtime.call(task)

      assert.deepStrictEqual(await call(), workload.expected, name)
      assert.deepStrictEqual(workload.input, original, `${name} modified the caller's input`)
      benchmarks.push(
        bench(name, async () => {
          await call()
        }),
      )
    }
    await bench.compare(...benchmarks, { time: 0, iterations, warmupTime: 0, warmupIterations })
  })
})

test('resident memory with four live guests', async () => {
  const rows = []
  for (const name of names) rows.push({ runtime: name, ...(await probe('capacity', name)) })
  console.table(rows)
})
