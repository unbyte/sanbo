import type { JSValueHandle, QuickJS } from 'quickjs-wasi'
import {
  dataProperty,
  fieldPath,
  invalidValue,
  isArrayIndex,
  type SandboxValue,
  ValueBudget,
} from './value'

export function writeGuestValue(vm: QuickJS, value: SandboxValue): JSValueHandle {
  if (value === undefined) return vm.undefined
  if (value === null) return vm.null
  if (typeof value === 'boolean') return value ? vm.true : vm.false
  if (typeof value === 'number') return vm.newNumber(value)
  if (typeof value === 'string') return vm.newString(value)
  if (value instanceof Uint8Array) return vm.newUint8Array(value)
  if (value instanceof ArrayBuffer) return vm.newArrayBuffer(value)

  const result = Array.isArray(value) ? vm.newArray() : vm.newObject()
  for (const [key, item] of Object.entries(value)) {
    vm.withScope(() =>
      result.defineProp(vm.newString(key), writeGuestValue(vm, item), dataProperty),
    )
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
      const buffer = value.toArrayBuffer()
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
    for (const key of value.getOwnPropertyKeys()) {
      vm.withScope(() => {
        const descriptor = value.getOwnPropertyDescriptor(key)
        if (!descriptor?.enumerable) return
        if (typeof key !== 'string') invalidValue(path, 'symbol keys are unsupported')
        const child = array ? `${path}[${key}]` : fieldPath(path, key)
        if (!descriptor.value) invalidValue(child, 'expected a data property')
        if (array && !isArrayIndex(key)) invalidValue(child, 'expected an array index')
        if (!array) budget.charge(Buffer.byteLength(key), child)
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
