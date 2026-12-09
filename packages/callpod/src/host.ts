import { types } from 'node:util'
import type { MessagePort } from 'node:worker_threads'
import { SandboxError } from './error'
import { restoreErrors } from './error-value'
import type { HostReply, HostRequest } from './protocol'
import { copyValue } from './value'

export function serveHost(
  port: MessagePort,
  handlers: ((...args: never[]) => unknown)[],
  signal: AbortSignal,
  limit: number,
) {
  port.on('message', async ({ id, binding, args, errors }: HostRequest) => {
    if (signal.aborted) return
    let result: unknown
    try {
      restoreErrors(errors)
      result = await Reflect.apply(handlers[binding], undefined, [...args, { signal }])
    } catch (error) {
      if (signal.aborted) return
      const message = types.isNativeError(error)
        ? Object.getOwnPropertyDescriptor(error, 'message')?.value
        : error
      port.postMessage({
        id,
        ok: false,
        message: typeof message === 'string' ? message.slice(0, 1024) : 'Host call failed',
      } satisfies HostReply)
      return
    }
    if (signal.aborted) return
    try {
      const { value, buffers, errors } = copyValue(result, limit, 'host return')
      port.postMessage({ id, ok: true, value, errors } satisfies HostReply, buffers)
    } catch (error) {
      const cause =
        error instanceof SandboxError
          ? error
          : new SandboxError('SERIALIZATION', 'Invalid host return')
      port.postMessage({
        id,
        ok: false,
        message: cause.message,
        code: cause.code,
      } satisfies HostReply)
    }
  })
}
