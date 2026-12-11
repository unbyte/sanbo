---
"callpod": minor
---

Add `queueTimeoutMs` to `createSandbox` to control how long a call waits for an available worker.

The default (`0`) rejects immediately with `CAPACITY`. A positive integer sets the maximum wait in milliseconds, and `Infinity` waits indefinitely.

The execution deadline (`timeoutMs`) starts when the call gets a worker.
