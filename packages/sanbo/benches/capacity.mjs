import { createSandbox } from '../lib/index.mjs'

const workers = 4
const bytes = new Uint8Array(256 * 1024)
const before = process.memoryUsage.rss()
const sandbox = createSandbox({ maxWorkers: workers })
const atCapacity = Promise.withResolvers()
const release = Promise.withResolvers()
let waiting = 0

try {
  const calls = Array.from({ length: workers }, () =>
    sandbox.run({
      source:
        'export default async (bytes, host) => { await host.hold(); return bytes.byteLength }',
      input: bytes,
      host: {
        hold: () => {
          if (++waiting === workers) atCapacity.resolve()
          return release.promise
        },
      },
    }),
  )
  const done = Promise.all(calls)
  await Promise.race([atCapacity.promise, done])
  const resident = process.memoryUsage.rss()
  console.table([
    {
      workers,
      'guest input KiB each': bytes.byteLength / 1024,
      'baseline RSS MiB': (before / 1024 ** 2).toFixed(1),
      'at capacity RSS MiB': (resident / 1024 ** 2).toFixed(1),
      'RSS increase MiB': ((resident - before) / 1024 ** 2).toFixed(1),
    },
  ])
  release.resolve()
  await done
} finally {
  release.resolve()
  await sandbox.close()
}
