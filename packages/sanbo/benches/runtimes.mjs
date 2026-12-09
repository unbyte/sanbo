const memoryLimitBytes = 32 * 1024 * 1024
const maxStackBytes = 256 * 1024
const timeoutMs = 10_000
const cpuTimeoutMs = 1000

export function prepare({ entry, input, host, encodeInput }) {
  const hasInput = input !== undefined
  const readInput = () => (encodeInput ? encodeInput(input) : input)
  const hostFunctions = {}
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
    sanbo: {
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

export async function loadRuntime(name) {
  if (name === 'sanbo') {
    const { createSandbox } = await import('../lib/index.mjs')
    return (maxWorkers) => {
      const sandbox = createSandbox({
        maxWorkers,
        memoryLimitBytes,
        maxStackBytes,
        timeoutMs,
        cpuTimeoutMs,
      })
      return { call: (task) => sandbox.run(task.sanbo), close: () => sandbox.close() }
    }
  }
  if (name === 'run') {
    const { createRunner, setMaxWorkers } = await import('run')
    return (maxWorkers) => {
      setMaxWorkers(maxWorkers)
      const runner = createRunner()
      return {
        async call(task) {
          const result = await runner.run(task.run)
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
