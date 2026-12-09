import { afterEach, beforeEach, expect, it } from 'vitest'
import { createSandbox, type Sandbox } from '../src'

let sandbox: Sandbox
beforeEach(() => {
  sandbox = createSandbox({ maxWorkers: 1 })
})
afterEach(() => sandbox.close())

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
