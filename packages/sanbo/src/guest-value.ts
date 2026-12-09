import { JSValueHandle, type QuickJS } from 'quickjs-wasi'
import { SandboxError } from './error'

import {
  dataProperty,
  fieldPath,
  invalidValue,
  isArrayIndex,
  type SandboxValue,
  ValueBudget,
} from './value'

function allocated(handle: JSValueHandle) {
  if (handle.vm._getExports().qjs_is_exception(handle.ptr)) {
    throw new SandboxError('RESOURCE_LIMIT', 'Guest heap exhausted while copying a value')
  }
  return handle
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

export function writeGuestValue(vm: QuickJS, value: SandboxValue): JSValueHandle {
  if (value === undefined) return vm.undefined
  if (value === null) return vm.null
  if (typeof value === 'boolean') return value ? vm.true : vm.false
  if (typeof value === 'number') return allocated(vm.newNumber(value))
  if (typeof value === 'string') return allocated(vm.newString(value))
  if (value instanceof Uint8Array) return allocated(vm.newUint8Array(value))
  if (value instanceof ArrayBuffer) return allocated(vm.newArrayBuffer(value))

  const result = allocated(Array.isArray(value) ? vm.newArray() : vm.newObject())
  for (const [key, item] of Object.entries(value)) {
    vm.withScope(() => {
      const name = allocated(vm.newString(key))
      const child = writeGuestValue(vm, item)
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

  function read(value: JSValueHandle, path: string): SandboxValue {
    budget.enter(ancestors.size, path)
    if (value.isUndefined) return undefined
    if (value.isNull) return null
    if (value.isBool) return value.toBoolean()
    if (value.isNumber) {
      budget.charge(8, path)
      return value.toNumber()
    }
    if (value.isString) {
      // The UTF-16 length is a lower bound on the UTF-8 payload copied out of Wasm.
      const units = value.length
      budget.charge(units, path)
      const text = value.toString()
      budget.charge(Buffer.byteLength(text) - units, path)
      return text
    }
    if (!value.isObject || value.isProxy) invalidValue(path, 'expected plain data')
    const brand = value.className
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
    ancestors.add(id)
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

  return { value: vm.withScope(() => read(input, root)), buffers }
}
