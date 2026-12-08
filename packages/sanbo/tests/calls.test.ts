import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSandbox, type Sandbox, SandboxError } from '../src'

describe('sandbox calls', () => {
  let sandbox: Sandbox
  beforeEach(() => {
    sandbox = createSandbox({ maxWorkers: 2 })
  })
  afterEach(() => sandbox.close())

  it('passes data directly to a typed module and appends a signal to host arguments', async () => {
    const source = `
      type Item = { sku: string; quantity: number }
      export default async (item: Item, host: { price(sku: string): Promise<number> }) =>
        item.quantity * await host.price(item.sku)
    `
    const price = (cents: number) =>
      sandbox.run({
        source,
        input: { sku: 'tea', quantity: 3 },
        host: {
          price: (sku: string, { signal }) => {
            expect(sku).toBe('tea')
            expect(signal).toBeInstanceOf(AbortSignal)
            return cents
          },
        },
      })
    expect(await Promise.all([price(25), price(100)])).toEqual([75, 300])
  })

  it('starts each call with fresh globals, bindings, and module state', async () => {
    const source = `
      let called = 0
      export default (input, host) => [++called, globalThis.seen = (globalThis.seen ?? 0) + 1, input, Object.keys(host),
        typeof process, typeof require, typeof fetch]
    `
    for (let i = 0; i < 3; i++) {
      expect(await sandbox.run({ source })).toEqual([
        1,
        1,
        undefined,
        [],
        'undefined',
        'undefined',
        'undefined',
      ])
    }
  })

  it('copies nested bytes and sliced views through every boundary', async () => {
    const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i)
    const result = await sandbox.run({
      source: `export default async (row, host) => {
        const view = row.bytes.subarray(1, 4)
        view[0] = 42
        const reply = await host.save({ view, raw: view.buffer })
        return { view: reply.view.subarray(1), raw: reply.raw }
      }`,
      input: { bytes: bytes.subarray(10, 15) },
      host: {
        save: (arg: { view: Uint8Array; raw: ArrayBuffer }) => {
          expect(arg.view.buffer.byteLength).toBe(3)
          expect(arg.raw.byteLength).toBe(5)
          return arg
        },
      },
    })
    expect(result).toEqual({
      view: Uint8Array.of(12, 13),
      raw: Uint8Array.of(10, 42, 12, 13, 14).buffer,
    })
    expect(bytes[11]).toBe(11)
    expect(bytes.byteLength).toBe(1000)
  })

  it('preserves scalar and record semantics including special property names', async () => {
    const row = {
      ['__proto__']: -0,
      'a\0b': NaN,
      missing: undefined,
      list: [Infinity, -Infinity],
      text: '\uD800',
    }
    expect(await sandbox.run({ source: 'export default (x) => x', input: row })).toStrictEqual(row)
    expect(
      await sandbox.run({
        source: 'export default (_, h) => h["__proto__"]()',
        host: { ['__proto__']: () => 3 },
      }),
    ).toBe(3)
  })

  it('reports source and entry-point errors and rejects external imports', async () => {
    for (const source of ['export default 42', 'export const answer = 42']) {
      await expect(sandbox.run({ source })).rejects.toMatchObject({ code: 'ENTRY_POINT' })
    }
    for (const source of [
      'enum X { A }; export default () => X.A',
      'import "node:fs"; export default () => 0',
    ]) {
      await expect(sandbox.run({ source })).rejects.toMatchObject({ code: 'SOURCE' })
    }
  })

  it('retains source locations through stripped types and async rejection', async () => {
    const source = `type N = number
export default async function fail(n: N) {
  await Promise.resolve()
  throw new Error("bad input")
}`
    const error = await sandbox.run({ source }).catch((error) => error)
    expect(error).toBeInstanceOf(SandboxError)
    expect(error).toMatchObject({
      code: 'EXECUTION',
      message: 'bad input',
      stack: expect.stringContaining('guest.ts:4:'),
    })
  })

  it('enforces the value contract on results, host arguments, and host returns', async () => {
    for (const [source, path] of [
      ['export default () => ({ row: { value: new Date() } })', 'result.row.value'],
      ['export default () => { const x = []; x.push(x); return x }', 'result[0]'],
      ['export default (_, h) => h.save({ value: 1n })', 'args[0].value'],
      ['export default (_, h) => h.save()', 'host return.value'],
    ]) {
      await expect(
        sandbox.run({ source, host: { save: () => ({ value: new Set() }) } }),
      ).rejects.toMatchObject({
        code: 'SERIALIZATION',
        message: expect.stringContaining(path),
      })
    }
  })

  it('makes bounded host error messages catchable and keeps host stacks private', async () => {
    const result = await sandbox.run({
      source: `export default async (_, h) => { try { await h.fail() } catch(e) { return [e.message, e.stack] } }`,
      host: {
        fail: () => {
          const error = new Error('x'.repeat(2048))
          error.stack = 'private host stack'
          throw error
        },
      },
    })
    expect(result).toEqual(['x'.repeat(1024), expect.not.stringContaining('private host stack')])
  })
})
