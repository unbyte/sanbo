# callpod

## 0.1.0

### Minor Changes

- [`5767aac`](https://github.com/unbyte/callpod/commit/5767aac061cbef9616dbdbb91d3c0575eff37673) - Add `queueTimeoutMs` to `createSandbox` to control how long a call waits for an available worker.
  
  The default (`0`) rejects immediately with `CAPACITY`. A positive integer sets the maximum wait in milliseconds, and `Infinity` waits indefinitely.
  
  The execution deadline (`timeoutMs`) starts when the call gets a worker.
