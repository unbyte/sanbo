import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createSandbox, type Sandbox } from '../src'

let sandbox: Sandbox
beforeEach(() => {
  sandbox = createSandbox({ maxWorkers: 1 })
})
afterEach(() => sandbox.close())

it('preserves error types inside collections from another realm', async () => {
  const input = runInNewContext(
    "new Map([[new SyntaxError('bad key'), new Set([new AggregateError([])])]])",
  )
  const output = await sandbox.run<Map<SyntaxError, Set<AggregateError>>>({
    source: 'export default value => value',
    input,
  })
  const [[key, members]] = output
  expect(key).toBeInstanceOf(SyntaxError)
  expect(key.message).toBe('bad key')
  expect(Object.hasOwn(key, 'cause')).toBe(false)
  const [aggregate] = members
  expect(aggregate).toBeInstanceOf(AggregateError)
  expect(aggregate.errors).toEqual([])
})

it('reports cycles and unsupported values in guest collections and errors', async () => {
  for (const [body, path] of [
    ['const m = new Map(); m.set(m, 1); return m', 'result[0].key'],
    ['const e = new AggregateError([]); e.errors.push(e); return e', 'result.errors[0]'],
    ['return new Error("bad", { cause: new DataView(new ArrayBuffer(8)) })', 'result.cause'],
  ]) {
    await expect(sandbox.run({ source: `export default () => { ${body} }` })).rejects.toMatchObject(
      {
        code: 'SERIALIZATION',
        message: expect.stringContaining(path),
      },
    )
  }
})

it('copies error values, causes and aggregate members through every boundary', async () => {
  const cause = new TypeError('invalid value', { cause: undefined })
  const input = new AggregateError([cause, new Map([['code', 512n]])], 'invalid rows', {
    cause: null,
  })
  input.name = 'ValidationError'
  input.stack = 'private caller stack'
  const result = await sandbox.run<AggregateError>({
    input,
    source: `export default async (error, host) => {
      if (!(error instanceof AggregateError) || !(error.errors[0] instanceof TypeError) ||
          !Object.hasOwn(error.errors[0], 'cause') || error.cause !== null ||
          error.stack?.includes('private caller stack')) throw Error('incorrect input')
      const saved = await host.save(error)
      if (!(saved instanceof RangeError) || saved.message !== 'out of range') throw Error('incorrect host return')
      return new AggregateError([saved, ...error.errors], error.name, { cause: error })
    }`,
    host: {
      save: (error: AggregateError) => {
        expect(error).toBeInstanceOf(AggregateError)
        expect(error.name).toBe('ValidationError')
        expect(error.message).toBe('invalid rows')
        expect(error.errors[0]).toBeInstanceOf(TypeError)
        expect(error.errors[1].get('code')).toBe(512n)
        return new RangeError('out of range')
      },
    },
  })
  expect(result).toBeInstanceOf(AggregateError)
  expect(result.message).toBe('ValidationError')
  expect(result.errors[0]).toBeInstanceOf(RangeError)
  expect(result.errors[1]).toBeInstanceOf(TypeError)
  expect(Object.hasOwn(result.errors[1], 'cause')).toBe(true)
  expect(result.errors[2].get('code')).toBe(512n)
  expect(result.cause).toBeInstanceOf(AggregateError)
  expect((result.cause as AggregateError).errors[0].message).toBe('invalid value')
})

it('passes rich values and nested bytes through every boundary', async () => {
  const wide = -(2n ** 130n + 17n)
  const bytes = Uint8Array.of(0, 7, 8, 0)
  const input = {
    rows: Array.from({ length: 300 }, (_, i) => i),
    map: new Map([[wide, new Set([new Date(0), /茶/giu, bytes.subarray(1, 3)])]]),
  }
  const result = await sandbox.run({
    input,
    source: `export default async ({ rows, map }, host) => {
      const [key] = map.keys()
      const [date, pattern, bytes] = map.get(key)
      if (!pattern.test('茶') || rows.length !== 300) throw Error('bad input')
      bytes[0]++
      date.setTime(123)
      const reply = await host.echo(new Map([[key - 1n, new Set([date, pattern, bytes])]]))
      return [...reply.get(key - 1n), key, new Date(NaN), 2n ** 150n]
    }`,
    host: {
      echo: (map: Map<bigint, Set<unknown>>) => {
        expect(map.get(wide - 1n)).toEqual(new Set([new Date(123), /茶/giu, Uint8Array.of(8, 8)]))
        return map
      },
    },
  })
  const [date, pattern, view, key, invalid, large] = result as [
    Date,
    RegExp,
    Uint8Array,
    bigint,
    Date,
    bigint,
  ]
  expect([
    date.getTime(),
    pattern.source,
    pattern.flags,
    pattern.lastIndex,
    view,
    key,
    invalid.getTime(),
    large,
  ]).toEqual([123, '茶', 'giu', 0, Uint8Array.of(8, 8), wide, NaN, 2n ** 150n])
  expect(bytes).toEqual(Uint8Array.of(0, 7, 8, 0))
})
