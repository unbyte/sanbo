# sanbo

Run JavaScript and TypeScript functions in isolated QuickJS VMs from Node.js. Each call starts with fresh guest state. The sandbox reuses Node.js worker threads across calls.

```js
import { createSandbox } from 'sanbo'

const sandbox = createSandbox()
const inventory = new Map([['tea', 12]])

try {
  const canFillOrder = await sandbox.run({
    source: `export default async ({ sku, quantity }, host) => {
      const available = await host.stock(sku)
      return available >= quantity
    }`,
    input: { sku: 'tea', quantity: 3 },
    host: { stock: (sku) => inventory.get(sku) ?? 0 },
  })
  console.log(canFillOrder)
} finally {
  await sandbox.close()
}
```

The example prints `true`. The guest receives the order as input and can ask for a stock count by SKU. The inventory map stays in the host application.

## Calling guest code

Pass `source` as a self-contained ES module whose default export accepts `(input, host)`. It can return a value or a promise. TypeScript source can use erasable syntax such as type annotations and interfaces. The host requires Node.js 22.13 or later on the 22.x line, or 23.2 or later.

Supply application functions through `host` on each call. Inside the guest, every host function returns a promise, even when the handler returns a value synchronously. Await outstanding host calls before the guest returns. Each handler receives the guest's arguments followed by a context with an `AbortSignal` for cancellable I/O.

## Passing values

Inputs, results, and host function arguments and return values are copied. A guest can edit a tree of records and return it while the caller retains the original. Supported values include strings, numbers, booleans, `null`, `undefined`, bigints, arrays, plain records, `Date`, `RegExp`, `Map`, `Set`, `Error`, `AggregateError`, `ArrayBuffer`, and `Uint8Array`. A sliced byte view carries only its visible bytes. Cycles reject the call with a `SandboxError` whose `code` is `SERIALIZATION`.

## Capacity and deadlines

Set `maxWorkers` on `createSandbox` to limit concurrent calls. When every worker is busy or restarting, `run` rejects immediately with `CAPACITY`. A call defaults to a 10-second deadline including host I/O, a one-second guest execution budget, and a 32 MiB QuickJS heap. Pass a `signal` to `run` to cancel an individual call. When the application is finished, `await sandbox.close()` waits for accepted calls and releases the workers.

The benchmarks compare Sanbo with `run` on host calls, byte transfers, and a 10,002-node document edited in QuickJS and returned to the host. [Workloads and results](https://github.com/unbyte/sanbo/blob/main/packages/sanbo/benches/README.md)
