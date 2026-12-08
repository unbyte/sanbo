# Sandbox benchmarks

Run `pnpm bench` from the workspace root to build the package and measure calls through its public API. The cold measurement starts before pool creation and ends when the first call returns. Warm measurements reuse one worker and a cached module. Each call still creates a fresh guest.

## Latency

One run on an Apple M4 with Node 26.7.0 produced these timings.

| Workload                             | Calls | Median (ms) | p95 (ms) |
| ------------------------------------ | ----: | ----------: | -------: |
| Create sandbox and finish first call |    20 |      46.279 |   64.658 |
| Warm scalar                          | 1,453 |       0.259 |    0.840 |
| Small record                         | 1,266 |       0.280 |    1.010 |
| Record with 256 KiB of nested bytes  | 1,057 |       0.371 |    0.830 |
| 64-byte slice of a 4 MiB buffer      | 1,582 |       0.252 |    0.459 |
| Await a host file stat               | 1,202 |       0.327 |    0.831 |

## Memory at capacity

The memory probe runs in a separate Node process. It records resident memory before pool creation and again while four guests each hold 256 KiB of input and await a host reply. The same run measured 57.2 MiB before pool creation and 226.1 MiB at capacity, an increase of 168.9 MiB across the process.

## Record encoding

The runtime sends structured records and transfers their owned buffers. A local comparison tested this choice against a CBOR prototype using `cbor-x` 1.6.9. The prototype cached the guest codec as setup bytecode, encoded and decoded on both sides of the call, and returned the same data for these two inputs. Each median covers 240 warm round trips on one worker per implementation.

| Workload                            | Structured record (ms) | CBOR prototype (ms) |
| ----------------------------------- | ---------------------: | ------------------: |
| Small record                        |                  0.328 |               0.715 |
| Record with 256 KiB of nested bytes |                  0.414 |               0.942 |
