import { types } from 'node:util'
import type { JSValueHandle, QuickJS } from 'quickjs-wasi'
import { invalidValue } from './error'
import type { SandboxValue } from './value'

export const errorConstructors = {
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
  AggregateError,
}
type ErrorKind = keyof typeof errorConstructors

// Structured clone normalizes custom error names and can drop AggregateError members.
// The target also appears in the message's value, so restoring it works inside maps and sets.
export interface ErrorDetails {
  target: Error
  kind: ErrorKind
  name: string
  errors?: SandboxValue[]
}

const nativeKinds = new Map<string, ErrorKind>()
for (const kind of Object.keys(errorConstructors) as ErrorKind[]) {
  nativeKinds.set(Function.prototype.toString.call(errorConstructors[kind]), kind)
}

export function errorKind(value: Error): ErrorKind {
  for (
    let proto = Object.getPrototypeOf(value);
    proto && !types.isProxy(proto);
    proto = Object.getPrototypeOf(proto)
  ) {
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value
    if (typeof ctor === 'function') {
      const kind = nativeKinds.get(Function.prototype.toString.call(ctor))
      if (kind) return kind
    }
  }
  return 'Error'
}

function copyError(
  kind: ErrorKind,
  path: string,
  readField: (key: string, inherited: boolean) => { value: SandboxValue } | undefined,
  details: ErrorDetails[],
) {
  function text(key: string, fallback: string) {
    const field = readField(key, true)
    if (!field) return fallback
    if (typeof field.value !== 'string') invalidValue(`${path}.${key}`, 'expected a string')
    return field.value
  }
  const name = text('name', kind)
  const message = text('message', '')
  const cause = readField('cause', false)
  let members: SandboxValue[] | undefined
  if (kind === 'AggregateError') {
    const list = readField('errors', false)?.value
    if (!Array.isArray(list)) invalidValue(`${path}.errors`, 'expected an array')
    members = list
  }
  const target = new Error(message, cause && { cause: cause.value })
  delete target.stack
  details.push({ target, kind, name, errors: members })
  return target
}

export function copyHostError(
  value: Error,
  path: string,
  copy: (value: unknown, path: string) => SandboxValue,
  errors: ErrorDetails[],
) {
  return copyError(
    errorKind(value),
    path,
    (key, inherited) => {
      const child = `${path}.${key}`
      for (let owner = value; owner; owner = Object.getPrototypeOf(owner)) {
        if (types.isProxy(owner)) invalidValue(child, 'expected a data property')
        const descriptor = Object.getOwnPropertyDescriptor(owner, key)
        if (descriptor) {
          if (!('value' in descriptor)) invalidValue(child, 'expected a data property')
          return { value: copy(descriptor.value, child) }
        }
        if (!inherited) break
      }
    },
    errors,
  )
}

export function readGuestError(
  vm: QuickJS,
  setup: JSValueHandle,
  value: JSValueHandle,
  path: string,
  read: (value: JSValueHandle, path: string) => SandboxValue,
  errors: ErrorDetails[],
) {
  let kind: ErrorKind = 'Error'
  const identify = setup.getProp('errorKind')
  for (
    let proto = value.getPrototypeOf();
    !proto.isNull && !proto.isProxy;
    proto = proto.getPrototypeOf()
  ) {
    const name = vm.callFunction(identify, vm.undefined, proto)
    if (name.isString) {
      kind = name.toString() as ErrorKind
      break
    }
  }
  return copyError(
    kind,
    path,
    (key, inherited) => {
      const child = `${path}.${key}`
      for (let owner = value; !owner.isNull; owner = owner.getPrototypeOf()) {
        if (owner.isProxy) invalidValue(child, 'expected a data property')
        const descriptor = owner.getOwnPropertyDescriptor(key)
        if (descriptor) {
          if (!descriptor.value) invalidValue(child, 'expected a data property')
          return { value: read(descriptor.value, child) }
        }
        if (!inherited) break
      }
    },
    errors,
  )
}

const hidden = { writable: true, configurable: true, enumerable: false }

export function restoreErrors(details?: ErrorDetails[]) {
  if (!details) return
  for (const { target, name, kind, errors } of details) {
    Object.setPrototypeOf(target, errorConstructors[kind].prototype)
    if (name !== kind) Object.defineProperty(target, 'name', { ...hidden, value: name })
    if (errors) Object.defineProperty(target, 'errors', { ...hidden, value: errors })
  }
}
