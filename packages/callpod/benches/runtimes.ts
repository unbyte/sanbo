import type { HostFunctions } from 'run'
import type { RunOptions } from '../src'

interface GuestCall {
  entry: string | ((...args: never[]) => unknown)
  input?: unknown
  host?: RunOptions['host']
  encodeInput?: (input: unknown) => string
}

export interface Workload extends GuestCall {
  name: string
  expected: unknown
  decodeResult?: (result: string) => unknown
}

interface Runtime {
  call<Result = unknown>(task: ReturnType<typeof prepare>): Promise<Result>
  close(): void | Promise<void>
}

const memoryLimitBytes = 32 * 1024 * 1024
const maxStackBytes = 256 * 1024
const timeoutMs = 10_000
const cpuTimeoutMs = 1000

export function prepare({ entry, input, host, encodeInput }: GuestCall) {
  const hasInput = input !== undefined
  const readInput = () => (encodeInput ? encodeInput(input) : input)
  const hostFunctions: HostFunctions = {}
  if (host) hostFunctions.host = host
  if (hasInput) {
    hostFunctions.data = {
      // run preserves a typed array's backing store. Supply only the caller's visible bytes.
      read: () =>
        input instanceof Uint8Array && input.byteLength !== input.buffer.byteLength
          ? input.slice()
          : readInput(),
    }
  }

  return {
    callpod: {
      source: `export default ${entry}`,
      get input() {
        return readInput()
      },
      host,
    },
    run: {
      source: `return (${entry})(${hasInput ? 'await data.read()' : 'undefined'}, ${host ? 'host' : 'undefined'})`,
      hostFunctions,
      limits: { memoryLimitBytes, maxStackSizeBytes: maxStackBytes, timeoutMs, cpuTimeoutMs },
    },
  }
}

export async function loadRuntime(name: string): Promise<(maxWorkers: number) => Runtime> {
  if (name === 'callpod') {
    const { createSandbox } = await import('../src/index.ts')
    return (maxWorkers) => {
      const sandbox = createSandbox({
        maxWorkers,
        memoryLimitBytes,
        maxStackBytes,
        timeoutMs,
        cpuTimeoutMs,
      })
      return { call: (task) => sandbox.run(task.callpod), close: () => sandbox.close() }
    }
  }
  if (name === 'run') {
    const { createRunner, setMaxWorkers } = await import('run')
    return (maxWorkers) => {
      setMaxWorkers(maxWorkers)
      const runner = createRunner()
      return {
        async call<Result>(task: ReturnType<typeof prepare>) {
          const result = await runner.run<Result>(task.run)
          if (result.status !== 'completed')
            throw new Error(`Unexpected run status: ${result.status}`)
          return result.value
        },
        close: () => setMaxWorkers(),
      }
    }
  }
  throw new Error(`Unknown runtime: ${name}`)
}
