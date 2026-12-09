import { on } from 'node:events'
import type { Deferred, JSValueHandle } from 'quickjs-wasi'
import { kTransferable, kValue, Tinypool } from 'tinypool'
import { SandboxError } from './error'
import { restoreErrors } from './error-value'
import { compileModule, createGuest, guestException, initializeGuest } from './guest'
import { readGuestValue, setGuestGlobal, writeGuestUtf8, writeGuestValue } from './guest-value'
import type { HostReply, HostRequest, Invocation, Outcome } from './protocol'
import { dataProperty } from './value'

export default async function execute({
  source,
  input,
  inputJson,
  errors: invocationErrors,
  globals,
  names,
  hostCount,
  limits,
  port,
}: Invocation) {
  let cpuRemaining = limits.cpuTimeoutMs
  let cpuDeadline = Infinity
  let failure: SandboxError | undefined
  function interrupted() {
    if (!failure && performance.now() >= cpuDeadline) {
      failure = new SandboxError('CPU_TIMEOUT', 'Guest execution exceeded its CPU time limit')
    }
    return failure !== undefined
  }

  function checkExecution() {
    if (interrupted()) throw failure
  }

  try {
    using vm = await createGuest(limits, interrupted)
    using setup = initializeGuest(vm)
    const bytecode = compileModule(vm, source)
    const host = setup.getProp('host')
    restoreErrors(invocationErrors)
    if (globals) {
      for (const [name, value] of Object.entries(globals)) {
        vm.withScope(() => setGuestGlobal(vm, setup, name, writeGuestValue(vm, setup, value)))
      }
    }
    const pending = new Map<number, Deferred>()
    const replies = port && on(port, 'message')
    let calls = 0

    if (port) {
      const dispatch = vm.newFunction('sanbo:dispatch', (binding, args) => {
        try {
          checkExecution()
          if (calls >= limits.maxHostCalls || pending.size >= limits.maxPendingHostCalls) {
            throw new SandboxError('RESOURCE_LIMIT', 'Guest exceeded its host call limit')
          }
          const { value, buffers, errors } = readGuestValue(
            vm,
            setup,
            args,
            limits.maxValueBytes,
            'args',
          )
          if (!Array.isArray(value)) throw new Error('Invalid host arguments')
          const id = ++calls
          const deferred = vm.newPromise()
          pending.set(id, deferred)
          const request: HostRequest = { id, binding: binding.toNumber(), args: value, errors }
          port.postMessage(request, buffers)
          return deferred.handle
        } catch (error) {
          // Throwing a host Error through the native callback would expose its stack in the guest.
          failure =
            error instanceof SandboxError
              ? error
              : new SandboxError('EXECUTION', 'Host dispatch failed')
          return vm.undefined
        }
      })
      const bind = setup.getProp('bind')
      for (const [index, name] of names.entries()) {
        vm.withScope(() => {
          const handler = vm.callFunction(bind, vm.undefined, dispatch, vm.newNumber(index))
          if (index < hostCount) host.defineProp(vm.newString(name), handler, dataProperty)
          else setGuestGlobal(vm, setup, name, handler)
        })
      }
    }

    async function settle(promise: JSValueHandle): Promise<JSValueHandle> {
      while (promise.isPromise && promise.promiseState === 0) {
        checkExecution()
        // The bulk job runner also drains jobs queued after settlement. Step one job at a
        // time so settlement and the CPU budget are observed between promise reactions.
        const engine = vm._getExports()
        if (engine.qjs_is_job_pending()) {
          if (engine.qjs_execute_pending_job() < 0)
            throw guestException(vm, setup, vm.getException())
          continue
        }

        // The wall timer stays on the host, including when a promise never becomes runnable.
        cpuRemaining = cpuDeadline - performance.now()
        cpuDeadline = Infinity
        if (!replies) return new Promise<JSValueHandle>(() => {})
        const next = await replies.next()
        if (next.done) throw new SandboxError('EXECUTION', 'Host channel closed')
        cpuDeadline = performance.now() + cpuRemaining
        const reply: HostReply = next.value[0]
        const deferred = pending.get(reply.id)
        if (!deferred) throw new Error('Unknown host call')
        pending.delete(reply.id)
        if (reply.ok) {
          restoreErrors(reply.errors)
          writeGuestValue(vm, setup, reply.value).consume((value) => deferred.resolve(value))
        } else if (reply.code) {
          throw new SandboxError(reply.code, reply.message)
        } else {
          vm.newError(reply.message).consume((error) => deferred.reject(error))
        }
        deferred.handle.dispose()
      }
      checkExecution()
      const result = await vm.resolvePromise(promise)
      if (pending.size > 0) {
        throw new SandboxError('HOST_CALL_LIFECYCLE', 'Guest finished with outstanding host calls')
      }
      if ('error' in result) throw guestException(vm, setup, result.error)
      return result.value
    }

    cpuDeadline = performance.now() + cpuRemaining
    const module = await settle(vm.evalBytecode(bytecode))
    const entry = module.getProp('default')
    if (!entry.isFunction)
      throw new SandboxError('ENTRY_POINT', 'Expected a callable default export')
    const guestInput = inputJson ? writeGuestUtf8(vm, inputJson) : writeGuestValue(vm, setup, input)
    const invocation = guestInput.consume((value) =>
      vm.callFunction(
        setup.getProp('invoke'),
        vm.undefined,
        entry,
        value,
        host,
        inputJson ? vm.true : vm.false,
      ),
    )
    const result = await settle(invocation)
    const { value, buffers, errors } = readGuestValue(
      vm,
      setup,
      result,
      limits.maxValueBytes,
      'result',
    )
    checkExecution()
    const outcome: Outcome = { ok: true, value, errors }
    return buffers.length ? Tinypool.move({ [kTransferable]: buffers, [kValue]: outcome }) : outcome
  } catch (error) {
    interrupted()
    const cause = failure ?? workerError(error)
    return {
      ok: false,
      code: cause.code,
      message: cause.message,
      stack:
        cause.code === 'EXECUTION' || cause.code === 'RESOURCE_LIMIT'
          ? cause.stack
              ?.split('\n')
              .filter((line) => /^\s+at .*guest\.ts:\d+/.test(line))
              .join('\n')
          : undefined,
    } satisfies Outcome
  } finally {
    port?.close()
  }
}

function workerError(error: unknown) {
  if (error instanceof SandboxError) return error
  if (
    error instanceof Error &&
    /out of memory|stack overflow|wasm_malloc failed/i.test(error.message)
  ) {
    return new SandboxError('RESOURCE_LIMIT', 'Guest exhausted its heap or stack')
  }
  return new SandboxError('EXECUTION', 'Guest execution failed')
}
