import { createRequire } from 'node:module'
import { MessageChannel, type Transferable } from 'node:worker_threads'
import { kTransferable, kValue, Tinypool, type TinypoolWorker } from 'tinypool'
import { SandboxError } from './error'
import { restoreErrors } from './error-value'
import { serveHost } from './host'
import { resolveOptions, type SandboxOptions } from './options'
import type { Invocation, Outcome } from './protocol'
import { copyGlobals, copyInput, type SandboxValue } from './value'

export { SandboxError, type SandboxErrorCode } from './error'
export type { SandboxOptions } from './options'
export type { SandboxValue } from './value'

/** Appended to each host handler's guest-supplied arguments. */
export interface HostContext {
  /** Aborts when the invocation ends. Pass this signal to cancellable host I/O. */
  readonly signal: AbortSignal
}

/** Type a host handler's guest arguments as a tuple, for example `HostFunction<[sku: string]>`. */
export type HostFunction<Args extends unknown[]> = (...args: [...Args, HostContext]) => unknown

// biome-ignore lint/suspicious/noExplicitAny: each handler accepts its own guest argument list
type HostHandler = (...args: any[]) => unknown

/** One call to a self-contained JavaScript or erasable TypeScript module. */
export interface RunOptions {
  /** Module source with a callable default export accepting `(input, host)`. */
  source: string
  /** Source name used in compile errors and guest stack frames. Defaults to `guest.ts`. */
  filename?: string
  /** A {@link SandboxValue} copied into the guest. Omission passes `undefined`. */
  input?: unknown
  /**
   * Per-call handlers, exposed as async functions in the guest. Each receives the guest arguments
   * followed by a {@link HostContext}. A thrown error sends up to 1024 message characters to the guest.
   */
  host?: Record<string, HostHandler>
  /**
   * Names installed on the guest's global object before the module runs. Data is validated
   * and copied as a {@link SandboxValue}.
   * Top-level functions are async in the guest and receive a {@link HostContext} on the host.
   * Redefining a non-configurable global rejects the call with `ENTRY_POINT`.
   */
  globals?: object | Record<string, SandboxValue | HostHandler>
  /** Cancels a queued call, or stops a running guest and signals its outstanding host work. */
  signal?: AbortSignal
}

/** A reusable worker pool. Each accepted call starts with a fresh guest VM. */
export interface Sandbox {
  /**
   * Call the default export and await its copied result. A supplied result type describes
   * the caller's expectation. Validate the returned data when a runtime guarantee is needed.
   */
  run<Result = SandboxValue>(options: RunOptions): Promise<Result>
  /** Stop accepting calls, wait for accepted calls within their deadlines, and release the workers. */
  close(): Promise<void>
}

/**
 * Create a reusable sandbox that runs each call in a fresh QuickJS VM on a Node.js worker thread.
 *
 * @example
 * const sandbox = createSandbox({ maxWorkers: 2 })
 * try {
 *   const total = await sandbox.run<number>({
 *     source: 'export default (item: { price: number }) => item.price * 2',
 *     input: { price: 125 },
 *   })
 * } finally {
 *   await sandbox.close()
 * }
 */
export function createSandbox(options: SandboxOptions = {}): Sandbox {
  const limits = resolveOptions(options)
  const fromSource = import.meta.url.endsWith('.ts')
  const pool = new Tinypool({
    filename: new URL(fromSource ? './worker.ts' : './worker.mjs', import.meta.url),
    execArgv: fromSource ? ['--import', createRequire(import.meta.url).resolve('tsx')] : [],
    runtime: 'worker_threads',
    concurrentTasksPerWorker: 1,
    minThreads: limits.maxWorkers,
    maxThreads: limits.maxWorkers,
    maxQueue: 0,
  })
  const restarting = new Set<TinypoolWorker>()
  const waiting = new Set<() => void>()
  let active = 0
  let pending = 0
  let drained: (() => void) | undefined
  let closing: Promise<void> | undefined

  function atCapacity() {
    return active + restarting.size >= limits.maxWorkers
  }

  function admitWaiting() {
    for (const admit of waiting) {
      if (atCapacity()) break
      admit()
    }
  }

  function acquireWorker(controller: AbortController, start: () => void) {
    if (!atCapacity()) {
      start()
      return
    }
    if (limits.queueTimeoutMs === 0)
      throw new SandboxError('CAPACITY', 'All sandbox workers are busy')

    const { promise, resolve } = Promise.withResolvers<void>()
    const deadline = performance.now() + limits.queueTimeoutMs
    function remove() {
      if (!waiting.delete(admit)) return
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', remove)
      resolve()
    }
    function expire() {
      controller.abort(new SandboxError('CAPACITY', 'Timed out waiting for a sandbox worker'))
    }
    function admit() {
      if (performance.now() >= deadline) return expire()
      start()
      remove()
    }
    const timer = Number.isFinite(limits.queueTimeoutMs)
      ? setTimeout(expire, limits.queueTimeoutMs)
      : undefined
    waiting.add(admit)
    controller.signal.addEventListener('abort', remove, { once: true })
    return { ready: promise, remove }
  }

  function stop(controller: AbortController, reason: SandboxError) {
    if (controller.signal.aborted) return
    const before = new Set(pool.threads)
    controller.abort(reason)
    // Tinypool replaces an aborted worker synchronously. Its slot accepts tasks after
    // the new thread sends its ready message.
    for (const worker of pool.threads) {
      if (before.has(worker)) continue
      restarting.add(worker)
      // An indefinitely queued call has no timer to keep the host alive during replacement.
      worker.ref?.()
      const ready = () => {
        if (restarting.delete(worker)) {
          worker.unref?.()
          admitWaiting()
        }
      }
      worker.once('message', ready)
      worker.once('exit', ready)
    }
  }

  return {
    async run<Result>({ source, filename = 'guest.ts', input, host, globals, signal }: RunOptions) {
      if (closing) throw new SandboxError('CLOSED', 'Sandbox is closed')
      if (signal?.aborted) throw new SandboxError('CANCELLED', 'Invocation was cancelled')
      const controller = new AbortController()
      const cancel = () =>
        stop(controller, new SandboxError('CANCELLED', 'Invocation was cancelled'))
      const timeout = () =>
        stop(controller, new SandboxError('TIMEOUT', 'Invocation exceeded its wall-clock deadline'))
      let deadline = Infinity
      let wallTimer: NodeJS.Timeout | undefined
      const waiter = acquireWorker(controller, () => {
        active++
        deadline = performance.now() + limits.timeoutMs
        wallTimer = setTimeout(timeout, limits.timeoutMs)
      })
      pending++
      signal?.addEventListener('abort', cancel, { once: true })
      const finished = new AbortController()
      let channel: MessageChannel | undefined

      try {
        if (typeof source !== 'string')
          throw new SandboxError('SOURCE', 'Expected module source text')
        if (typeof filename !== 'string' || !filename.length || /[\0\r\n]/.test(filename)) {
          throw new SandboxError('SOURCE', 'Expected a nonempty, single-line filename without NUL')
        }
        if (Buffer.byteLength(source) > limits.maxSourceBytes) {
          throw new SandboxError('RESOURCE_LIMIT', 'Module exceeds the source size limit')
        }
        const { value, json, buffers, errors } = copyInput(input, limits.maxValueBytes)
        const bindings = Object.entries(host ?? {})
        if (bindings.some(([, handler]) => typeof handler !== 'function')) {
          throw new SandboxError('ENTRY_POINT', 'Each host binding must be a function')
        }
        const hostCount = bindings.length
        const globalData =
          globals === undefined ? undefined : copyGlobals(globals, limits.maxValueBytes, bindings)
        if (waiter) {
          await waiter.ready
          controller.signal.throwIfAborted()
        }
        const transferList: Transferable[] = globalData
          ? buffers.concat(globalData.buffers)
          : buffers
        if (bindings.length) {
          channel = new MessageChannel()
          serveHost(
            channel.port1,
            bindings.map(([, handler]) => handler),
            AbortSignal.any([controller.signal, finished.signal]),
            limits.maxValueBytes,
          )
          transferList.push(channel.port2)
        }
        const task: Invocation = {
          source,
          filename,
          input: value,
          inputJson: json,
          errors: globalData?.errors ? globalData.errors.concat(errors ?? []) : errors,
          globals: globalData?.value,
          names: bindings.map(([name]) => name),
          hostCount,
          limits,
          port: channel?.port2,
        }
        if (performance.now() >= deadline) timeout()
        controller.signal.throwIfAborted()
        const payload = transferList.length
          ? Tinypool.move({ [kTransferable]: transferList, [kValue]: task })
          : task
        const outcome: Outcome = await pool.run(payload, { signal: controller.signal })
        if (performance.now() >= deadline) timeout()
        controller.signal.throwIfAborted()
        if (!outcome.ok) {
          const error = new SandboxError(outcome.code, outcome.message)
          if (outcome.stack) error.stack = `${error.name}: ${error.message}\n${outcome.stack}`
          throw error
        }
        restoreErrors(outcome.errors)
        return outcome.value as Result
      } catch (error) {
        controller.signal.throwIfAborted()
        if (error instanceof SandboxError) throw error
        if (
          error instanceof Error &&
          error.message === 'No task queue available and all Workers are busy'
        ) {
          throw new SandboxError('CAPACITY', 'All sandbox workers are busy')
        }
        throw new SandboxError(
          'EXECUTION',
          error instanceof Error ? error.message : 'Worker failed',
        )
      } finally {
        waiter?.remove()
        clearTimeout(wallTimer)
        signal?.removeEventListener('abort', cancel)
        channel?.port1.close()
        channel?.port2.close()
        finished.abort()
        if (wallTimer) {
          active--
          admitWaiting()
        }
        if (--pending === 0) drained?.()
      }
    },
    close() {
      closing ??= (
        pending
          ? new Promise<void>((resolve) => {
              drained = resolve
            })
          : Promise.resolve()
      ).then(() => pool.destroy())
      return closing
    },
  }
}
