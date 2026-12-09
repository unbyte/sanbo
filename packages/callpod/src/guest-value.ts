import { JSValueHandle, type QuickJS } from 'quickjs-wasi'
import { invalidValue, SandboxError } from './error'
import { type ErrorDetails, errorKind, readGuestError } from './error-value'

import { dataProperty, fieldPath, isArrayIndex, type SandboxValue, ValueBudget } from './value'

function allocated(handle: JSValueHandle) {
  if (handle.vm._getExports().qjs_is_exception(handle.ptr)) {
    throw new SandboxError('RESOURCE_LIMIT', 'Guest heap exhausted while copying a value')
  }
  return handle
}

export function setGuestGlobal(
  vm: QuickJS,
  setup: JSValueHandle,
  name: string,
  value: JSValueHandle,
) {
  const defined = vm.callFunction(
    setup.getProp('setGlobal'),
    vm.undefined,
    allocated(vm.newString(name)),
    value,
  )
  if (!defined.toBoolean()) {
    throw new SandboxError('ENTRY_POINT', `Cannot redefine guest global ${JSON.stringify(name)}`)
  }
}

export function writeGuestUtf8(vm: QuickJS, buffer: ArrayBuffer) {
  const engine = vm._getExports()
  const size = buffer.byteLength
  const ptr = engine.wasm_malloc(size + 1)
  if (!ptr) throw new SandboxError('RESOURCE_LIMIT', 'Guest could not allocate the input text')
  try {
    const memory = new Uint8Array(engine.memory.buffer)
    memory.set(new Uint8Array(buffer), ptr)
    memory[ptr + size] = 0
    return allocated(new JSValueHandle(vm, engine.qjs_new_string(ptr, size)))
  } finally {
    engine.wasm_free(ptr)
  }
}

export function writeGuestValue(
  vm: QuickJS,
  setup: JSValueHandle,
  value: SandboxValue,
): JSValueHandle {
  if (value === undefined) return vm.undefined
  if (value === null) return vm.null
  if (typeof value === 'boolean') return value ? vm.true : vm.false
  if (typeof value === 'number') return allocated(vm.newNumber(value))
  if (typeof value === 'string') return allocated(vm.newString(value))
  if (typeof value === 'bigint') {
    // The binding's native bigint accessors only carry a signed 64-bit value.
    const magnitude = value < 0n ? -value : value
    return vm.callFunction(
      setup.getProp('fromHex'),
      vm.undefined,
      allocated(vm.newString(`0x${magnitude.toString(16)}`)),
      value < 0n ? vm.true : vm.false,
    )
  }
  if (value instanceof Date)
    return vm.construct(setup.getProp('Date'), allocated(vm.newNumber(value.getTime())))
  if (value instanceof RegExp)
    return vm.construct(
      setup.getProp('RegExp'),
      allocated(vm.newString(value.source)),
      allocated(vm.newString(value.flags)),
    )
  if (value instanceof Error) {
    const kind = errorKind(value)
    return vm.callFunction(
      setup.getProp('makeError'),
      vm.undefined,
      allocated(vm.newString(kind)),
      allocated(vm.newString(value.name)),
      allocated(vm.newString(value.message)),
      Object.hasOwn(value, 'cause') ? vm.true : vm.false,
      writeGuestValue(vm, setup, value.cause as SandboxValue),
      value instanceof AggregateError ? writeGuestValue(vm, setup, value.errors) : vm.undefined,
    )
  }
  if (value instanceof Map) {
    const map = vm.construct(setup.getProp('Map'))
    const set = setup.getProp('mapSet')
    for (const [key, item] of value)
      vm.withScope(() =>
        vm.callFunction(
          set,
          map,
          writeGuestValue(vm, setup, key),
          writeGuestValue(vm, setup, item),
        ),
      )
    return map
  }
  if (value instanceof Set) {
    const set = vm.construct(setup.getProp('Set'))
    const add = setup.getProp('setAdd')
    for (const item of value)
      vm.withScope(() => vm.callFunction(add, set, writeGuestValue(vm, setup, item)))
    return set
  }
  if (value instanceof Uint8Array) return allocated(vm.newUint8Array(value))
  if (value instanceof ArrayBuffer) return allocated(vm.newArrayBuffer(value))

  const result = allocated(Array.isArray(value) ? vm.newArray() : vm.newObject())
  for (const [key, item] of Object.entries(value)) {
    vm.withScope(() => {
      const name = allocated(vm.newString(key))
      const child = writeGuestValue(vm, setup, item)
      // defineProp discards the engine's allocation status. A failed field would silently
      // turn a complete host record into a partial guest record.
      const configurableWritableEnumerable = 7
      if (
        vm
          ._getExports()
          .qjs_define_prop_value(result.ptr, name.ptr, child.ptr, configurableWritableEnumerable) <
        0
      ) {
        throw new SandboxError('RESOURCE_LIMIT', 'Guest heap exhausted while defining a property')
      }
    })
  }
  if (Array.isArray(value))
    vm.newNumber(value.length).consume((length) => result.setProp('length', length))
  return result
}

export function readGuestValue(
  vm: QuickJS,
  setup: JSValueHandle,
  input: JSValueHandle,
  limit: number,
  root: string,
) {
  const budget = new ValueBudget(limit)
  const ancestors = new Set<number>()
  const buffers: ArrayBuffer[] = []
  const errors: ErrorDetails[] = []

  function readText(value: JSValueHandle, path: string) {
    // The UTF-16 length is a lower bound on the UTF-8 payload copied out of Wasm.
    const units = value.length
    budget.charge(units, path)
    const text = value.toString()
    budget.charge(Buffer.byteLength(text) - units, path)
    return text
  }

  function read(value: JSValueHandle, path: string): SandboxValue {
    budget.enter(ancestors.size, path)
    if (value.isUndefined) return undefined
    if (value.isNull) return null
    if (value.isBool) return value.toBoolean()
    if (value.isNumber) {
      budget.charge(8, path)
      return value.toNumber()
    }
    if (value.isString) return readText(value, path)
    if (value.isBigInt) {
      const hex = readText(
        vm.callFunction(setup.getProp('bigintText'), value, vm.newNumber(16)),
        path,
      )
      return hex.startsWith('-') ? -BigInt(`0x${hex.slice(1)}`) : BigInt(`0x${hex}`)
    }
    if (!value.isObject || value.isProxy) invalidValue(path, 'expected plain data')
    const brand = value.className
    if (brand === 'Date') {
      budget.charge(8, path)
      return new Date(vm.callFunction(setup.getProp('dateTime'), value).toNumber())
    }
    if (brand === 'RegExp') {
      const source = readText(vm.callFunction(setup.getProp('regexpSource'), value), path)
      const flags = readText(
        vm.callFunction(setup.getProp('regexpFlags'), vm.undefined, value),
        path,
      )
      return new RegExp(source, flags)
    }
    if (brand === 'Uint8Array' || brand === 'ArrayBuffer') {
      const getter = setup.getProp(brand === 'Uint8Array' ? 'byteViewLength' : 'bufferLength')
      budget.charge(vm.callFunction(getter, value).toNumber(), path)
      let buffer: ArrayBuffer
      try {
        buffer = value.toArrayBuffer()
      } catch {
        invalidValue(path, 'cannot copy a detached buffer')
      }
      buffers.push(buffer)
      return brand === 'Uint8Array' ? new Uint8Array(buffer) : buffer
    }

    const id = value.identity
    if (ancestors.has(id)) invalidValue(path, 'cyclic reference')
    ancestors.add(id)
    if (value.isError) {
      const error = readGuestError(vm, setup, value, path, read, errors)
      ancestors.delete(id)
      return error
    }
    if (brand === 'Map' || brand === 'Set') {
      const map = brand === 'Map'
      const result = map ? new Map<SandboxValue, SandboxValue>() : new Set<SandboxValue>()
      const iterator = vm.callFunction(setup.getProp(map ? 'mapEntries' : 'setValues'), value)
      const next = setup.getProp(map ? 'mapNext' : 'setNext')
      for (;;) {
        const done = vm.withScope(() => {
          const step = vm.callFunction(next, iterator)
          if (step.getProp('done').toBoolean()) return true
          const entry = step.getProp('value')
          const child = `${path}[${result.size}]`
          if (result instanceof Map)
            result.set(
              read(entry.getProp('0'), `${child}.key`),
              read(entry.getProp('1'), `${child}.value`),
            )
          else result.add(read(entry, child))
          return false
        })
        if (done) break
      }
      ancestors.delete(id)
      return result
    }
    const array = value.isArray
    let result: SandboxValue[] | Record<string, SandboxValue>
    if (array) {
      const length = value.length
      budget.charge(length, path)
      result = new Array(length)
    } else {
      const proto = value.getPrototypeOf()
      if (
        brand !== 'Object' ||
        !(proto.isNull || proto.identity === setup.getProp('objectPrototype').identity)
      ) {
        invalidValue(path, 'expected a plain record')
      }
      result = {}
    }
    const keys = vm.callFunction(setup.getProp('ownKeys'), vm.undefined, value)
    const count = keys.length
    for (let index = 0; index < count; index++) {
      vm.withScope(() => {
        const keyHandle = keys.getProp(String(index))
        const descriptor = value.getOwnPropertyDescriptor(keyHandle)
        if (!descriptor?.enumerable) return
        if (!keyHandle.isString) invalidValue(path, 'symbol keys are unsupported')
        const units = keyHandle.length
        if (!array) budget.charge(units, path)
        const key = keyHandle.toString()
        const child = array ? `${path}[${key}]` : fieldPath(path, key)
        if (!descriptor.value) invalidValue(child, 'expected a data property')
        if (array && !isArrayIndex(key)) invalidValue(child, 'expected an array index')
        if (!array) budget.charge(Buffer.byteLength(key) - units, child)
        Object.defineProperty(result, key, {
          ...dataProperty,
          value: read(descriptor.value, child),
        })
      })
    }
    ancestors.delete(id)
    return result
  }

  const value = vm.withScope(() => read(input, root))
  return { value, buffers, errors: errors.length ? errors : undefined }
}
