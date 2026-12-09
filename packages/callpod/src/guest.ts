import { readFile } from 'node:fs/promises'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { EvalFlags, type JSValueHandle, QuickJS } from 'quickjs-wasi'
import { SandboxError } from './error'
import { errorConstructors } from './error-value'
import type { SandboxOptions } from './options'

const wasm = readFile(createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm')).then(
  (bytes) => WebAssembly.compile(bytes),
)

export async function createGuest(options: Required<SandboxOptions>, interrupt: () => boolean) {
  return QuickJS.create({
    wasm: await wasm,
    interruptHandler: interrupt,
    memoryLimit: options.memoryLimitBytes,
    maxStackSize: options.maxStackBytes,
  })
}

// Capture intrinsics before the module can replace globals or install prototype accessors.
const setupSource = `(() => {
  const getter = (prototype, key) => Object.getOwnPropertyDescriptor(prototype, key).get
  const slice = Function.prototype.call.bind(String.prototype.slice)
  const stack = Function.prototype.call.bind(getter(Error.prototype, 'stack'))
  const descriptor = Object.getOwnPropertyDescriptor
  const parse = JSON.parse
  const integer = BigInt
  const NativeError = Error
  const prototypes = Object.create(null)
  const kinds = new Map()
  for (const name of ${JSON.stringify(Object.keys(errorConstructors))}) {
    prototypes[name] = globalThis[name].prototype
    kinds.set(prototypes[name], name)
  }
  const kindOf = Map.prototype.get.bind(kinds)
  const setPrototype = Object.setPrototypeOf
  const define = Object.defineProperty
  const defineGlobal = Reflect.defineProperty.bind(Reflect, globalThis)
  const hidden = (target, key, value) => define(target, key, {
    __proto__: null, value, writable: true, configurable: true,
  })
  const apply = Reflect.apply
  const flags = Object.entries({ d: 'hasIndices', g: 'global', i: 'ignoreCase', m: 'multiline',
    s: 'dotAll', u: 'unicode', v: 'unicodeSets', y: 'sticky' })
    .map(([flag, key]) => [flag, getter(RegExp.prototype, key)])
  return {
    host: Object.create(null),
    setGlobal: (name, value) => defineGlobal(name, {
      __proto__: null, value, writable: true, configurable: true, enumerable: true,
    }),
    objectPrototype: Object.prototype,
    rangeError: RangeError.prototype,
    internalError: InternalError.prototype,
    ownKeys: Reflect.ownKeys,
    errorKind: kindOf,
    makeError: (kind, name, message, hasCause, cause, errors) => {
      const error = new NativeError(message)
      setPrototype(error, prototypes[kind])
      if (name !== kind) hidden(error, 'name', name)
      if (hasCause) hidden(error, 'cause', cause)
      if (errors !== undefined) hidden(error, 'errors', errors)
      return error
    },
    fromHex: (magnitude, negative) => negative ? -integer(magnitude) : integer(magnitude),
    bigintText: BigInt.prototype.toString,
    Date, RegExp, Map, Set,
    dateTime: Date.prototype.getTime,
    regexpSource: getter(RegExp.prototype, 'source'),
    regexpFlags: value => {
      let result = ''
      for (let i = 0; i < flags.length; i++) {
        if (apply(flags[i][1], value, [])) result += flags[i][0]
      }
      return result
    },
    mapSet: Map.prototype.set,
    setAdd: Set.prototype.add,
    mapEntries: Map.prototype.entries,
    setValues: Set.prototype.values,
    mapNext: Object.getPrototypeOf(new Map().entries()).next,
    setNext: Object.getPrototypeOf(new Set().values()).next,
    byteViewLength: getter(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength'),
    bufferLength: getter(ArrayBuffer.prototype, 'byteLength'),
    bind: (dispatch, index) => async (...args) => dispatch(index, args),
    invoke: async (entry, input, host, json) => entry(json ? parse(input) : input, host),
    describe: (error, isError) => {
      if (typeof error === 'string') return [slice(error, 0, 1024), '']
      if (!isError) return ['Guest threw a value', '']
      const message = descriptor(error, 'message')?.value
      return [typeof message === 'string' ? slice(message, 0, 1024) : 'Guest error',
        slice(stack(error) ?? '', 0, 8192)]
    },
  }
})()`

let setupBytecode: Uint8Array | undefined

export function initializeGuest(vm: QuickJS) {
  setupBytecode ??= vm.compile(setupSource, 'callpod-setup.js')
  return vm.evalBytecode(setupBytecode)
}

// Each worker loads one engine and one strip transform for the lifetime of this cache.
const modules = new Map<string, Uint8Array>()
let cacheBytes = 0
const maxCacheBytes = 4 * 1024 * 1024

export function compileModule(vm: QuickJS, source: string, filename: string) {
  const key = `${filename}\0${source}`
  const hit = modules.get(key)
  if (hit) {
    modules.delete(key)
    modules.set(key, hit)
    return hit
  }

  let bytecode: Uint8Array
  try {
    bytecode = vm.compile(stripTypeScriptTypes(source), filename, EvalFlags.TYPE_MODULE)
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 1024) : 'Invalid source'
    if (/InternalError: (out of memory|stack overflow)/.test(message)) {
      throw new SandboxError('RESOURCE_LIMIT', message)
    }
    throw new SandboxError('SOURCE', `${filename}: ${message}`)
  }
  const size = Buffer.byteLength(key) + bytecode.byteLength
  if (size <= maxCacheBytes) {
    modules.set(key, bytecode)
    cacheBytes += size
    for (const [key, bytes] of modules) {
      if (cacheBytes <= maxCacheBytes && modules.size <= 128) break
      modules.delete(key)
      cacheBytes -= Buffer.byteLength(key) + bytes.byteLength
    }
  }
  return bytecode
}

export class GuestError extends SandboxError {
  constructor(
    code: 'RESOURCE_LIMIT' | 'EXECUTION',
    message: string,
    readonly frames: string,
  ) {
    super(code, message)
  }
}

export function guestException(
  vm: QuickJS,
  setup: JSValueHandle,
  reason: JSValueHandle,
  filename: string,
) {
  return vm.withScope(() => {
    const details = vm.callFunction(
      setup.getProp('describe'),
      vm.undefined,
      reason,
      reason.isError ? vm.true : vm.false,
    )
    const message = details.getProp('0').toString()
    const frames = details
      .getProp('1')
      .toString()
      .split('\n')
      .filter((line) => /^\s+at /.test(line) && line.includes(`(${filename}:`))
      .join('\n')
    const prototype = reason.isError ? reason.getPrototypeOf().identity : undefined
    const resource =
      (message === 'out of memory' && prototype === setup.getProp('internalError').identity) ||
      (message === 'Maximum call stack size exceeded' &&
        prototype === setup.getProp('rangeError').identity)
    return new GuestError(resource ? 'RESOURCE_LIMIT' : 'EXECUTION', message, frames)
  })
}
