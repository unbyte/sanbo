import type { MessagePort } from 'node:worker_threads'
import type { SandboxErrorCode } from './error'
import type { ErrorDetails } from './error-value'
import type { SandboxOptions } from './options'
import type { SandboxValue } from './value'

export interface Invocation {
  source: string
  filename: string
  input: SandboxValue
  inputJson?: ArrayBuffer
  errors?: ErrorDetails[]
  globals?: Record<string, SandboxValue>
  limits: Required<SandboxOptions>
  names: string[]
  hostCount: number
  port?: MessagePort
}

export type Outcome =
  | { ok: true; value: SandboxValue; errors?: ErrorDetails[] }
  | { ok: false; code: SandboxErrorCode; message: string; stack?: string }

export interface HostRequest {
  id: number
  binding: number
  args: SandboxValue[]
  errors?: ErrorDetails[]
}

export type HostReply =
  | { id: number; ok: true; value: SandboxValue; errors?: ErrorDetails[] }
  | { id: number; ok: false; message: string; code?: SandboxErrorCode }
