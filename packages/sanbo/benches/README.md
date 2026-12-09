# Sandbox benchmarks

Run `pnpm bench` from the workspace root to build Sanbo and compare its public API with the pinned `run@2.1.14` release. The figures below come from an Apple M4 running Node 26.7.0 on macOS arm64.

## Application workloads

Each engine executes the same guest function over the same fixture. Before timing, the suite checks the complete return value against an expected result, including every byte of the grayscale image. Each row contains 200 serial calls per engine on a warm worker. The two blocks of 100 calls each have ten warmups and reverse the engine order. Source construction, fixture creation, and correctness checks happen outside the timed calls. [Workload definitions](./workloads.mjs)

| Workload                                                                    | Sanbo median (ms) | Sanbo p95 (ms) | run median (ms) | run p95 (ms) | run / Sanbo median |
| --------------------------------------------------------------------------- | ----------------: | -------------: | --------------: | -----------: | -----------------: |
| Price 12 cart lines with four sequential catalog lookups and compute tax    |             0.522 |          1.397 |           2.210 |        3.237 |              4.23× |
| Rank the top five stores from 512 supplied sales records, excluding refunds |             2.213 |          3.309 |           4.171 |        4.888 |              1.88× |
| Rank the same stores with one host fetch on each engine                     |             2.207 |          3.400 |           4.135 |        4.875 |              1.87× |
| Convert a 256 × 256 RGBA image to grayscale, returning 64 KiB               |             9.792 |         11.178 |          12.655 |       14.149 |              1.29× |
| Compute peak and RMS amplitude for 2,048 PCM16 samples in a 4 MiB recording |             0.718 |          1.021 |           2.386 |        2.979 |              3.33× |

For caller-supplied data, Sanbo passes `input` and `run` fetches the fixture through one host callback. This keeps each workload's source stable as its input changes. The host-fetched sales row makes the callback count identical and produced nearly the same median ratio as the supplied-sales row. The checkout catalog is an in-memory price table. For sliced byte views, the `run` callback copies the visible range during the timed call so both guests receive the same bytes. [Runtime adapters](./runtimes.mjs)

## Call and transfer costs

These smaller operations use the same warm sampling procedure. Both engines use a 32 MiB guest heap limit, a 256 KiB stack limit, a one-second guest execution budget, and a ten-second wall deadline.

| Operation                                        | Sanbo median (ms) | Sanbo p95 (ms) | run median (ms) | run p95 (ms) |
| ------------------------------------------------ | ----------------: | -------------: | --------------: | -----------: |
| Return a constant with zero host calls           |             0.362 |          1.172 |           2.079 |        2.848 |
| Double a supplied number                         |             0.264 |          0.922 |           1.935 |        2.665 |
| Round-trip a three-field record                  |             0.300 |          1.159 |           2.023 |        6.135 |
| Round-trip a record with 256 KiB of nested bytes |             0.443 |          1.734 |           3.697 |        4.690 |
| Round-trip a 64-byte slice of a 4 MiB buffer     |             0.284 |          0.768 |           1.866 |        2.708 |
| Await one host file stat                         |             0.369 |          0.936 |           1.897 |        2.674 |

## Cold startup and memory at capacity

Each of the 20 cold samples per engine starts in a fresh Node process. Timing begins after package import, immediately before creating the runtime, and ends when the first scalar result arrives.

| First call | Median (ms) | p95 (ms) |
| ---------- | ----------: | -------: |
| Sanbo      |      50.838 |   56.490 |
| run        |      73.377 |   76.903 |

The memory probe takes one process-wide RSS reading after import and another while four guests each hold 256 KiB of input and await a host reply. Each engine runs in its own process. [Probe implementation](./probe.mjs)

| Runtime | Baseline RSS (MiB) | At capacity (MiB) | Increase (MiB) |
| ------- | -----------------: | ----------------: | -------------: |
| Sanbo   |               57.5 |             234.4 |          176.9 |
| run     |               62.7 |             251.6 |          189.0 |

## Record encoding

The runtime sends structured records and transfers their owned buffers. A local comparison tested this choice against a CBOR prototype using `cbor-x` 1.6.9. The prototype cached the guest codec as setup bytecode, encoded and decoded on both sides of the call, and returned the same data for these two inputs. Each median covers 240 warm round trips on one worker per implementation.

| Workload                            | Structured record (ms) | CBOR prototype (ms) |
| ----------------------------------- | ---------------------: | ------------------: |
| Small record                        |                  0.328 |               0.715 |
| Record with 256 KiB of nested bytes |                  0.414 |               0.942 |
