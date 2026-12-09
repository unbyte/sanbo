import type { MessagePort } from 'node:worker_threads'
import type { SandboxErrorCode } from './error'
import type { SandboxOptions } from './options'
import type { SandboxValue } from './value'

export interface Invocation {
  source: string
  input: SandboxValue
  inputJson?: ArrayBuffer
  limits: Required<SandboxOptions>
  names: string[]
  port?: MessagePort
}

export type Outcome =
  | { ok: true; value: SandboxValue }
  | { ok: false; code: SandboxErrorCode; message: string; stack?: string }

export interface HostRequest {
  id: number
  binding: number
  args: SandboxValue[]
}

export type HostReply =
  | { id: number; ok: true; value: SandboxValue }
  | { id: number; ok: false; message: string; code?: SandboxErrorCode }
