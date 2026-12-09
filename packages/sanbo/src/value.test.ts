import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { copyInput, copyValue } from './value'

it('hands a large JSON tree to the worker in one owned buffer', () => {
  const input = Array.from({ length: 10_000 }, (_, id) => ({ id, text: '茶🍵' }))
  const { json, value, buffers } = copyInput(input, 1024 * 1024)
  expect(value).toBeUndefined()
  expect(buffers).toHaveLength(1)
  const received = structuredClone(json, { transfer: buffers })
  expect(json?.byteLength).toBe(0)
  expect(JSON.parse(new TextDecoder().decode(received))).toStrictEqual(input)
})

describe('copyValue', () => {
  it('transfers exactly the visible bytes and leaves the caller’s allocation attached', () => {
    const backing = new Uint8Array(1024 * 1024)
    const bytes = backing.subarray(100, 103)
    bytes.set([4, 5, 6])
    const copy = copyValue({ bytes, raw: bytes.slice().buffer }, 32, 'input')
    const result = structuredClone(copy.value, { transfer: copy.buffers })
    expect(result).toEqual({ bytes: Uint8Array.of(4, 5, 6), raw: bytes.slice().buffer })
    expect(copy.buffers.map((buffer) => buffer.byteLength)).toEqual([0, 0])
    expect(backing.byteLength).toBe(1024 * 1024)
  })

  it('preserves data keys, holes and numbers through structured clone', () => {
    const child = { ['__proto__']: undefined, n: Number.NaN }
    const value = [child, child, -0, Infinity]
    value.length = 6
    const { value: result } = copyValue(value, 256, 'input')
    expect(structuredClone(result)).toStrictEqual(value)
  })

  it('reports the path without calling accessors', () => {
    const input = {
      rows: [
        {
          get total() {
            throw new Error('accessed')
          },
        },
      ],
    }
    expect(() => copyValue(input, 256, 'input')).toThrow(
      /input.rows\[0\].total: expected a data property/,
    )
  })

  it('accepts plain records from another realm and rejects class instances there', () => {
    const input = runInNewContext('({ data: new Uint8Array([7]) })')
    expect(copyValue(input, 32, 'input').value).toStrictEqual({ data: Uint8Array.of(7) })
    expect(() => copyValue(runInNewContext('new (class Row {})'), 32, 'input')).toThrow(
      /plain record/,
    )
  })

  it('locates cycles and unsupported nested values', () => {
    const input: unknown[] = []
    input.push(input)
    expect(() => copyValue(input, 32, 'input')).toThrow(/input\[0\]: cyclic/)
    expect(() => copyValue({ data: new WeakMap() }, 32, 'input')).toThrow(/input.data: expected/)
  })

  it('charges rich values and locates cycles and invalid collection entries', () => {
    const circular = new Map<string, unknown>()
    circular.set('self', circular)
    expect(() => copyValue(circular, 512, 'input')).toThrow('input[0].value: cyclic reference')
    expect(() => copyValue(new Set([new Int16Array(2)]), 512, 'input')).toThrow(/input\[0\]/)
    expect(() => copyValue(new Map([[new DataView(new ArrayBuffer(2)), 1]]), 512, 'input')).toThrow(
      'input[0].key: expected',
    )
    for (const value of [1n << 512n, new Date(), /abcdef/gi, new Map([[1, 1]]), new Set([123])]) {
      expect(() => copyValue(value, 8, 'input')).toThrow(
        expect.objectContaining({ code: 'RESOURCE_LIMIT' }),
      )
    }
  })

  it('checks error causes and aggregate members without invoking accessors', () => {
    const cyclic = new Error('cycle')
    cyclic.cause = cyclic
    expect(() => copyValue(cyclic, 512, 'input')).toThrow('input.cause: cyclic reference')
    const accessor = Object.defineProperty(new Error(), 'message', {
      get() {
        throw new Error('read the accessor')
      },
    })
    expect(() => copyValue(new AggregateError([accessor]), 512, 'input')).toThrow(
      'input.errors[0].message: expected a data property',
    )
  })

  it('bounds aggregate payload size, including sparse array slots', () => {
    for (const value of [[new Uint8Array(64), new Uint8Array(64)], new Array(1024)]) {
      expect(() => copyValue(value, 128, 'input')).toThrow(
        expect.objectContaining({ code: 'RESOURCE_LIMIT' }),
      )
    }
  })
})
