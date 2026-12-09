/** Stable reasons a sandbox call can fail. Inspect `SandboxError.code` when handling a rejection. */
export type SandboxErrorCode =
  | 'CAPACITY'
  | 'CLOSED'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'CPU_TIMEOUT'
  | 'RESOURCE_LIMIT'
  | 'SOURCE'
  | 'ENTRY_POINT'
  | 'SERIALIZATION'
  | 'HOST_CALL_LIFECYCLE'
  | 'EXECUTION'

/** A rejected sandbox invocation. Guest frames in `stack` refer to the supplied source. */
export class SandboxError extends Error {
  constructor(
    readonly code: SandboxErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'SandboxError'
  }
}

export function invalidValue(path: string, reason: string): never {
  throw new SandboxError('SERIALIZATION', `${path}: ${reason}`)
}
