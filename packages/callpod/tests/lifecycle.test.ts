import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, onTestFinished } from 'vitest'
import { createSandbox, type HostContext, SandboxError, type SandboxOptions } from '../src'

function sandboxForTest(options?: SandboxOptions) {
  const sandbox = createSandbox({ maxWorkers: 1, ...options })
  onTestFinished(() => sandbox.close())
  return sandbox
}

it('rejects excess work immediately and drains admitted calls before closing', async () => {
  const sandbox = sandboxForTest()
  const entered = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<number>()
  const first = sandbox.run({
    source: 'export default (_, host) => host.wait()',
    host: {
      wait: () => {
        entered.resolve()
        return reply.promise
      },
    },
  })
  await entered.promise
  await expect(sandbox.run({ source: 'export default () => 1' })).rejects.toMatchObject({
    code: 'CAPACITY',
  })
  const closed = sandbox.close()
  expect(sandbox.close()).toBe(closed)
  await expect(sandbox.run({ source: 'export default () => 1' })).rejects.toMatchObject({
    code: 'CLOSED',
  })
  reply.resolve(7)
  expect(await first).toBe(7)
  await closed
})

it.each([2000, Infinity])(
  'drains queued calls in order with queueTimeoutMs=%s',
  async (queueTimeoutMs) => {
    const sandbox = sandboxForTest({ queueTimeoutMs })
    const release = Promise.withResolvers<void>()
    const order: number[] = []
    const record = async (value: number) => {
      order.push(value)
      if (value === 1) await release.promise
      return value
    }
    const run = (input: { value: number }, signal?: AbortSignal) =>
      sandbox.run({
        source: 'export default input => record(input.value)',
        globals: { record },
        input,
        signal,
      })

    const first = run({ value: 1 })
    const controller = new AbortController()
    const cancelled = run({ value: 2 }, controller.signal)
    const input = { value: 3 }
    const third = run(input)
    input.value = 99
    const fourth = run({ value: 4 })
    const closed = sandbox.close()
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(run(input)).rejects.toMatchObject({ code: 'CLOSED' })
    release.resolve()
    expect(await Promise.all([first, third, fourth])).toEqual([1, 3, 4])
    await closed
    expect(order).toEqual([1, 3, 4])
  },
)

it('rejects an expired wait with CAPACITY and skips its guest when the worker is free', async () => {
  const sandbox = sandboxForTest({ queueTimeoutMs: 25 })
  const release = Promise.withResolvers<number>()
  const first = sandbox.run({
    source: 'export default () => wait()',
    globals: { wait: () => release.promise },
  })
  let calls = 0
  const options = { source: 'export default () => count()', globals: { count: () => ++calls } }
  await expect(sandbox.run(options)).rejects.toMatchObject({ code: 'CAPACITY' })
  release.resolve(7)
  expect(await first).toBe(7)
  expect(await sandbox.run(options)).toBe(1)
})

it('validates queueTimeoutMs as a timer duration or Infinity', () => {
  for (const queueTimeoutMs of [-1, 1.5, NaN, -Infinity, 2 ** 31]) {
    expect(() => sandboxForTest({ queueTimeoutMs })).toThrow(RangeError)
  }
})

it('cancels before dispatch and replaces a running worker after cancellation', async () => {
  const sandbox = sandboxForTest({ cpuTimeoutMs: 5000 })
  const source = 'export default (_, h) => { h.started(); for (;;) {} }'
  const controller = new AbortController()
  const started = Promise.withResolvers<AbortSignal>()
  const host = {
    started: ({ signal }: HostContext) => {
      started.resolve(signal)
      return new Promise(() => {})
    },
  }
  await expect(sandbox.run({ source, host, signal: AbortSignal.abort() })).rejects.toMatchObject({
    code: 'CANCELLED',
  })
  const running = sandbox.run({ source, host, signal: controller.signal })
  const signal = await started.promise
  controller.abort()
  await expect(running).rejects.toMatchObject({ code: 'CANCELLED' })
  expect(signal.aborted).toBe(true)
  const retry = new AbortController()
  const next = sandbox.run({ source: 'export default () => 42', signal: retry.signal })
  retry.abort()
  await expect(next).rejects.toMatchObject({
    code: expect.stringMatching(/^(CAPACITY|CANCELLED)$/),
  })
  await expect
    .poll(async () => {
      try {
        return await sandbox.run({ source: 'export default () => 42' })
      } catch (error) {
        if (error instanceof SandboxError && error.code === 'CAPACITY') return undefined
        throw error
      }
    })
    .toBe(42)
})

it('charges CPU time across guest turns and excludes host waits', async () => {
  const sandbox = sandboxForTest({ cpuTimeoutMs: 50, timeoutMs: 3000 })
  const host = { wait: () => delay(80) }
  expect(
    await sandbox.run({
      source: 'export default async (_, h) => { await h.wait(); return 1 }',
      host,
    }),
  ).toBe(1)
  await expect(
    sandbox.run({
      source: `export default async (_, h) => {
    for (let i = 0; i < 4; i++) {
      const end = Date.now() + 20
      while (Date.now() < end) {}
      await h.wait()
    }
  }`,
      host,
    }),
  ).rejects.toMatchObject({ code: 'CPU_TIMEOUT' })
})

it('enforces the wall deadline during I/O and gives the next call a fresh deadline on the replacement worker', async () => {
  const sandbox = sandboxForTest({ timeoutMs: 650, queueTimeoutMs: Infinity })
  const started = Promise.withResolvers<AbortSignal>()
  const reply = Promise.withResolvers<number>()
  const running = sandbox.run({
    source: 'export default (_, h) => h.read()',
    host: {
      read: ({ signal }: HostContext) => {
        started.resolve(signal)
        return reply.promise
      },
    },
  })
  const next = sandbox.run({ source: 'export default () => 42' })
  const signal = await started.promise
  const closed = sandbox.close()
  await expect(running).rejects.toMatchObject({ code: 'TIMEOUT' })
  expect(signal.aborted).toBe(true)
  expect(await next).toBe(42)
  await closed
  reply.resolve(17)
})

it('terminates a guest that cannot settle a promise', async () => {
  const sandbox = sandboxForTest({ timeoutMs: 250 })
  await expect(
    sandbox.run({ source: 'export default () => new Promise(() => {})' }),
  ).rejects.toMatchObject({ code: 'TIMEOUT' })
})

it('discards detached host work when the entry returns or throws', async () => {
  const sandbox = sandboxForTest()
  for (const finish of ['return 7', 'throw new Error("finished")']) {
    const stopped = Promise.withResolvers<void>()
    await expect(
      sandbox.run({
        source: `export default async (_, h) => { h.hold(); await h.ready(); ${finish} }`,
        host: {
          hold: ({ signal }: HostContext) => {
            signal.addEventListener('abort', () => stopped.resolve())
            return new Promise(() => {})
          },
          ready: () => true,
        },
      }),
    ).rejects.toMatchObject({ code: 'HOST_CALL_LIFECYCLE' })
    await stopped.promise
  }
})

it('bounds concurrent and total host requests independently', async () => {
  const sandbox = sandboxForTest({ maxHostCalls: 3, maxPendingHostCalls: 2 })
  const host = { read: () => 1 }
  expect(
    await sandbox.run({
      source: 'export default (_, h) => Promise.all([h.read(), h.read()])',
      host,
    }),
  ).toEqual([1, 1])
  for (const source of [
    'export default (_, h) => Promise.all([h.read(), h.read(), h.read()])',
    'export default async (_, h) => { for(let i=0;i<4;i++) await h.read() }',
  ]) {
    await expect(sandbox.run({ source, host })).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' })
  }
})

it('bounds source, guest heap and stack, and aggregate value sizes', async () => {
  const sandbox = sandboxForTest({
    maxSourceBytes: 256,
    memoryLimitBytes: 2 * 1024 * 1024,
    maxStackBytes: 64 * 1024,
    maxValueBytes: 128,
  })
  for (const source of [
    ' '.repeat(257),
    'export default () => new Uint8Array(4 * 1024 * 1024)',
    'export default function f() { return 1 + f() }',
    'export default () => ({ a: new Uint8Array(64), b: new Uint8Array(64) })',
    'export default () => new Map([[1, new Set([1n << 1024n])]])',
    'export default () => new AggregateError([new Error("x".repeat(128))])',
    'export default (_, h) => h.read("x".repeat(200))',
    'export default (_, h) => h.read()',
  ]) {
    await expect(
      sandbox.run({ source, host: { read: () => new ArrayBuffer(1024) } }),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' })
  }
  expect(await sandbox.run({ source: 'export default () => 1' })).toBe(1)
})

it('applies the value budget to all globals and shares the call budget with host methods', async () => {
  const sandbox = sandboxForTest({ maxValueBytes: 64, maxHostCalls: 1 })
  const source = 'export default () => 42'
  await expect(
    sandbox.run({ source, globals: { a: new Uint8Array(32), b: new Uint8Array(32) } }),
  ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' })
  await expect(
    sandbox.run({
      source: 'export default async (_, host) => { await first(); return host.second() }',
      globals: { first: () => 1 },
      host: { second: () => 2 },
    }),
  ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' })
})

it('rejects an input the guest cannot allocate before calling the entry point', async () => {
  const sandbox = sandboxForTest({ memoryLimitBytes: 1024 * 1024 })
  const input = { bytes: new Uint8Array(2 * 1024 * 1024) }
  await expect(sandbox.run({ source: 'export default () => 7', input })).rejects.toMatchObject({
    code: 'RESOURCE_LIMIT',
  })
  const rows = Array.from({ length: 10_000 }, (_, id) => ({ id, title: '茶 🍵' }))
  await expect(
    sandbox.run({ source: 'export default () => 7', input: rows }),
  ).rejects.toMatchObject({
    code: 'RESOURCE_LIMIT',
  })
})

it('charges large inputs by value size even when their JSON needs more bytes', async () => {
  const input = Array.from({ length: 512 }, () => '\0')
  const sandbox = sandboxForTest({ maxValueBytes: 1537 })
  const source = 'export default items => items.length'
  expect(await sandbox.run({ source, input })).toBe(512)
  input.push('\0')
  await expect(sandbox.run({ source, input })).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' })
})
