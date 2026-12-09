import { types } from 'node:util'
import { invalidValue, SandboxError } from './error'
import { copyHostError, type ErrorDetails } from './error-value'

/**
 * Data copied between the caller, guest, and host handlers. Records carry their enumerable
 * string-keyed data properties. Byte views carry only their visible range. Shared references
 * can become separate copies. Maps and sets retain insertion order. Regular expressions
 * carry their pattern and flags and start at index zero. Error values carry their name,
 * message, optional cause, and AggregateError members. Stacks stay in their originating realm.
 * Cycles and unsupported values reject the call. Accessors on transferred fields are never invoked.
 */
export type SandboxValue =
  | undefined
  | null
  | boolean
  | number
  | bigint
  | string
  | Date
  | RegExp
  | Error
  | Map<SandboxValue, SandboxValue>
  | Set<SandboxValue>
  | ArrayBuffer
  | Uint8Array
  | SandboxValue[]
  | { [key: string]: SandboxValue }

export const dataProperty = { enumerable: true, writable: true, configurable: true }

export function fieldPath(path: string, key: string) {
  const label = key.length > 80 ? `${key.slice(0, 80)}…` : key
  return /^[$A-Z_a-z][$\w]*$/.test(label) ? `${path}.${label}` : `${path}[${JSON.stringify(label)}]`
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
const regexpSource = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')?.get as (
  this: RegExp,
) => string

function isRecordPrototype(prototype: object | null) {
  if (prototype === null || prototype === Object.prototype) return true
  if (types.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null) return false
  const recordConstructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
  return (
    typeof recordConstructor === 'function' &&
    Function.prototype.toString.call(recordConstructor) === objectConstructorSource
  )
}

type FunctionBinding = [string, (...args: never[]) => unknown]

export function copyGlobals(input: unknown, limit: number, bindings: FunctionBinding[]) {
  if (
    !input ||
    typeof input !== 'object' ||
    types.isProxy(input) ||
    !isRecordPrototype(Object.getPrototypeOf(input))
  ) {
    invalidValue('globals', 'expected a plain record')
  }
  const { value, buffers, errors } = copyValue(input, limit, 'globals', bindings)
  return { value: value as Record<string, SandboxValue>, buffers, errors }
}

export function copyValue(
  input: unknown,
  limit: number,
  root: string,
  globalFunctions?: FunctionBinding[],
) {
  const budget = new ValueBudget(limit)
  const ancestors = new Set<object>()
  const buffers: ArrayBuffer[] = []
  const errors: ErrorDetails[] = []
  let fields = 0
  let losslessJson = true

  function copy(value: unknown, path: string): SandboxValue {
    budget.enter(ancestors.size, path)
    if (value === undefined) {
      losslessJson = false
      return value
    }
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || Object.is(value, -0)) losslessJson = false
      budget.charge(8, path)
      return value
    }
    if (typeof value === 'string') {
      budget.charge(Buffer.byteLength(value), path)
      return value
    }
    if (typeof value === 'bigint') {
      losslessJson = false
      budget.charge(value.toString(16).length, path)
      return value
    }
    if (typeof value !== 'object' || types.isProxy(value)) invalidValue(path, 'expected plain data')
    if (types.isDate(value)) {
      losslessJson = false
      budget.charge(8, path)
      return new Date(Date.prototype.getTime.call(value))
    }
    if (types.isRegExp(value)) {
      losslessJson = false
      budget.charge(Buffer.byteLength(regexpSource.call(value)), path)
      const pattern = structuredClone(value)
      budget.charge(pattern.flags.length, path)
      return pattern
    }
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
    ancestors.add(value)
    if (types.isNativeError(value)) {
      losslessJson = false
      const error = copyHostError(value, path, copy, errors)
      ancestors.delete(value)
      return error
    }
    if (types.isMap(value)) {
      losslessJson = false
      const result = new Map<SandboxValue, SandboxValue>()
      Map.prototype.forEach.call(value, (item, key) => {
        const entry = `${path}[${result.size}]`
        result.set(copy(key, `${entry}.key`), copy(item, `${entry}.value`))
      })
      ancestors.delete(value)
      return result
    }
    if (types.isSet(value)) {
      losslessJson = false
      const result = new Set<SandboxValue>()
      Set.prototype.forEach.call(value, (item) => result.add(copy(item, `${path}[${result.size}]`)))
      ancestors.delete(value)
      return result
    }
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
    let enumerable = 0
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable) continue
      enumerable++
      if (typeof key !== 'string') invalidValue(path, 'symbol keys are unsupported')
      const child = array ? `${path}[${key}]` : fieldPath(path, key)
      if (!('value' in descriptor)) invalidValue(child, 'expected a data property')
      if (array && !isArrayIndex(key)) invalidValue(child, 'expected an array index')
      if (!array) budget.charge(Buffer.byteLength(key), child)
      if (globalFunctions && value === input && typeof descriptor.value === 'function') {
        budget.charge(1, child)
        globalFunctions.push([key, descriptor.value])
        continue
      }
      Object.defineProperty(result, key, { ...dataProperty, value: copy(descriptor.value, child) })
    }
    fields += enumerable
    if (array && enumerable !== value.length) losslessJson = false
    ancestors.delete(value)
    return result
  }

  const value = copy(input, root)
  return {
    value,
    buffers,
    errors: errors.length ? errors : undefined,
    fields,
    losslessJson: losslessJson && buffers.length === 0,
  }
}

// Each field in the direct representation costs a separate property write into Wasm.
const minJsonFields = 256
const encoder = new TextEncoder()

export function copyInput(input: unknown, limit: number) {
  const { value, buffers, errors, fields, losslessJson } = copyValue(input, limit, 'input')
  // Only stringify our validated copy. An inherited toJSON hook could still change its contents.
  if (
    fields >= minJsonFields &&
    losslessJson &&
    !('toJSON' in Array.prototype) &&
    !('toJSON' in Object.prototype)
  ) {
    try {
      const text = JSON.stringify(value)
      if (Buffer.byteLength(text) <= limit) {
        const json = encoder.encode(text).buffer
        return { value: undefined, json, buffers: [json] }
      }
    } catch (error) {
      // Escapes can expand a valid input past V8's maximum string length.
      if (!(error instanceof RangeError)) throw error
    }
  }
  return { value, json: undefined, buffers, errors }
}

export function isArrayIndex(key: string) {
  const index = Number(key) >>> 0
  return index !== 0xffffffff && String(index) === key
}
