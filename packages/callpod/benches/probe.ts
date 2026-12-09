import assert from 'node:assert/strict'
import { loadRuntime, prepare } from './runtimes.ts'

const [kind, name] = process.argv.slice(2)
const create = await loadRuntime(name)

async function cold() {
  const task = prepare({ entry: () => 42 })
  const start = performance.now()
  const runtime = create(1)
  try {
    const result = await runtime.call(task)
    const elapsed = performance.now() - start
    assert.equal(result, 42)
    return elapsed
  } finally {
    await runtime.close()
  }
}

async function capacity() {
  const workers = 4
  const bytes = new Uint8Array(256 * 1024)
  const atCapacity = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let waiting = 0
  const task = prepare({
    input: bytes,
    host: {
      hold: () => {
        if (++waiting === workers) atCapacity.resolve()
        return release.promise
      },
    },
    entry: async (bytes: Uint8Array, host: { hold(): Promise<void> }) => {
      await host.hold()
      return bytes.byteLength
    },
  })
  const before = process.memoryUsage.rss()
  const runtime = create(workers)
  try {
    const done = Promise.all(Array.from({ length: workers }, () => runtime.call(task)))
    await Promise.race([atCapacity.promise, done])
    assert.equal(waiting, workers)
    const resident = process.memoryUsage.rss()
    release.resolve()
    assert.deepStrictEqual(await done, Array(workers).fill(bytes.length))
    return {
      'baseline RSS MiB': (before / 1024 ** 2).toFixed(1),
      'at capacity RSS MiB': (resident / 1024 ** 2).toFixed(1),
      'RSS increase MiB': ((resident - before) / 1024 ** 2).toFixed(1),
    }
  } finally {
    release.resolve()
    await runtime.close()
  }
}

if (kind === 'cold') console.log(JSON.stringify(await cold()))
else if (kind === 'capacity') console.log(JSON.stringify(await capacity()))
else throw new Error(`Unknown probe: ${kind}`)
