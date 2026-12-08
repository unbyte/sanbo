import { types } from 'node:util'
import { SandboxError } from './error'

/**
 * Data copied between the caller, guest, and host handlers. Records carry their enumerable
 * string-keyed data properties. Byte views carry only their visible range. Shared references
 * can become separate copies. Cycles, accessors, and unsupported values reject the call.
 */
export type SandboxValue =
  | undefined
  | null
  | boolean
  | number
  | string
  | ArrayBuffer
  | Uint8Array
  | SandboxValue[]
  | { [key: string]: SandboxValue }

export const dataProperty = { enumerable: true, writable: true, configurable: true }

export function fieldPath(path: string, key: string) {
  const label = key.length > 80 ? `${key.slice(0, 80)}…` : key
  return /^[$A-Z_a-z][$\w]*$/.test(label) ? `${path}.${label}` : `${path}[${JSON.stringify(label)}]`
}

export function invalidValue(path: string, reason: string): never {
  throw new SandboxError('SERIALIZATION', `${path}: ${reason}`)
}

export class ValueBudget {
  constructor(private remaining: number) {}

  charge(bytes: number, path: string) {
    this.remaining -= bytes
    if (this.remaining < 0) {
      throw new SandboxError('RESOURCE_LIMIT', `${path} exceeds the value size limit`)
    }
  }

  enter(depth: number, path: string) {
    if (depth > 128) throw new SandboxError('RESOURCE_LIMIT', `${path} exceeds 128 nested levels`)
    this.charge(1, path)
  }
}

const viewByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  'byteLength',
)?.get as (this: Uint8Array) => number

const objectConstructorSource = Function.prototype.toString.call(Object)

function isRecordPrototype(prototype: object | null) {
  if (prototype === null || prototype === Object.prototype) return true
  if (types.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null) return false
  const recordConstructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
  return (
    typeof recordConstructor === 'function' &&
    Function.prototype.toString.call(recordConstructor) === objectConstructorSource
  )
}

export function copyValue(input: unknown, limit: number, root: string) {
  const budget = new ValueBudget(limit)
  const ancestors = new Set<object>()
  const buffers: ArrayBuffer[] = []

  function copy(value: unknown, path: string): SandboxValue {
    budget.enter(ancestors.size, path)
    if (value === null || value === undefined || typeof value === 'boolean') return value
    if (typeof value === 'number') {
      budget.charge(8, path)
      return value
    }
    if (typeof value === 'string') {
      budget.charge(Buffer.byteLength(value), path)
      return value
    }
    if (typeof value !== 'object' || types.isProxy(value)) invalidValue(path, 'expected plain data')
    if (types.isArrayBuffer(value) || types.isUint8Array(value)) {
      const isView = types.isUint8Array(value)
      try {
        const bytes = isView ? value : new Uint8Array(value)
        budget.charge(viewByteLength.call(bytes), path)
        const owned = new Uint8Array(bytes)
        buffers.push(owned.buffer)
        return isView ? owned : owned.buffer
      } catch (error) {
        if (error instanceof SandboxError) throw error
        invalidValue(path, 'cannot copy a detached buffer')
      }
    }
    if (ancestors.has(value)) invalidValue(path, 'cyclic reference')
    const array = Array.isArray(value)
    if (!array && !isRecordPrototype(Object.getPrototypeOf(value))) {
      invalidValue(path, 'expected a plain record')
    }

    let result: SandboxValue[] | Record<string, SandboxValue>
    if (array) {
      budget.charge(value.length, path)
      result = new Array(value.length)
    } else {
      result = {}
    }
    ancestors.add(value)
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable) continue
      if (typeof key !== 'string') invalidValue(path, 'symbol keys are unsupported')
      const child = array ? `${path}[${key}]` : fieldPath(path, key)
      if (!('value' in descriptor)) invalidValue(child, 'expected a data property')
      if (array && !isArrayIndex(key)) invalidValue(child, 'expected an array index')
      if (!array) budget.charge(Buffer.byteLength(key), child)
      Object.defineProperty(result, key, { ...dataProperty, value: copy(descriptor.value, child) })
    }
    ancestors.delete(value)
    return result
  }

  return { value: copy(input, root), buffers }
}

export function isArrayIndex(key: string) {
  const index = Number(key) >>> 0
  return index !== 0xffffffff && String(index) === key
}
