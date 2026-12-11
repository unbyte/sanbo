import { availableParallelism } from 'node:os'
import { MAX_STACK_SIZE } from 'quickjs-wasi'

/** Pool capacity and per-invocation limits. Sizes are in bytes and times are in milliseconds. */
export interface SandboxOptions {
  /** Maximum concurrent calls. Busy or restarting workers occupy a slot. Defaults to at most four CPUs. */
  maxWorkers?: number
  /** Maximum wait for a worker. Defaults to 0 (fail immediately). Infinity waits indefinitely. */
  queueTimeoutMs?: number
  /** Total time from admission, including worker startup and host I/O. Defaults to 10 seconds. */
  timeoutMs?: number
  /** Time executing in the guest, excluding waits for host replies. Defaults to one second. */
  cpuTimeoutMs?: number
  /** QuickJS heap limit for each VM. Defaults to 32 MiB. */
  memoryLimitBytes?: number
  /** QuickJS stack limit. Defaults to 256 KiB and supports up to 512 KiB. */
  maxStackBytes?: number
  /** Maximum UTF-8 size of the original module. Defaults to 256 KiB. */
  maxSourceBytes?: number
  /** Budget per input, globals record, result, argument list, or host return. Defaults to 8 MiB. */
  maxValueBytes?: number
  /** Total host calls a guest can start, including failed calls. Defaults to 256. */
  maxHostCalls?: number
  /** Host calls that may await a response at the same time. Defaults to 16. */
  maxPendingHostCalls?: number
}

export function resolveOptions(options: SandboxOptions): Required<SandboxOptions> {
  const limits = {
    maxWorkers: options.maxWorkers ?? Math.min(4, availableParallelism()),
    queueTimeoutMs: options.queueTimeoutMs ?? 0,
    timeoutMs: options.timeoutMs ?? 10_000,
    cpuTimeoutMs: options.cpuTimeoutMs ?? 1000,
    memoryLimitBytes: options.memoryLimitBytes ?? 32 * 1024 * 1024,
    maxStackBytes: options.maxStackBytes ?? 256 * 1024,
    maxSourceBytes: options.maxSourceBytes ?? 256 * 1024,
    maxValueBytes: options.maxValueBytes ?? 8 * 1024 * 1024,
    maxHostCalls: options.maxHostCalls ?? 256,
    maxPendingHostCalls: options.maxPendingHostCalls ?? 16,
  }
  for (const [name, value] of Object.entries(limits)) {
    const queueTimeout = name === 'queueTimeoutMs'
    if (queueTimeout && value === Infinity) continue
    const minimum =
      queueTimeout || name === 'maxHostCalls' || name === 'maxPendingHostCalls' ? 0 : 1
    if (!Number.isSafeInteger(value) || value < minimum || value > 0x7fffffff) {
      throw new RangeError(
        `${name} must be an integer between ${minimum} and 2147483647${queueTimeout ? ' or Infinity' : ''}`,
      )
    }
  }
  if (limits.maxStackBytes > MAX_STACK_SIZE) {
    throw new RangeError(`maxStackBytes must be at most ${MAX_STACK_SIZE}`)
  }
  return limits
}
