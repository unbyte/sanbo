# Sandbox benchmarks

Run `pnpm bench` from the workspace root to build Sanbo and compare its public API with the pinned `run@2.1.14` release. The figures below come from an Apple M4 running Node 26.7.0 on macOS arm64.

## Application workloads

Each engine executes the same guest function over the same fixture. Before timing, the suite checks the complete return value against an expected result, including every byte of the grayscale image. Each row contains 200 serial calls per engine on a warm worker. The two blocks of 100 calls each have ten warmups and reverse the engine order. Source construction, fixture creation, and correctness checks happen outside the timed calls. [Workload definitions](./workloads.mjs)

| Workload                                                                    | Sanbo median (ms) | Sanbo p95 (ms) | run median (ms) | run p95 (ms) | run / Sanbo median |
| --------------------------------------------------------------------------- | ----------------: | -------------: | --------------: | -----------: | -----------------: |
| Price 12 cart lines with four sequential catalog lookups and compute tax    |             0.472 |          1.274 |           2.110 |        3.161 |              4.47× |
| Rank the top five stores from 512 supplied sales records, excluding refunds |             1.210 |          1.441 |           3.964 |        4.593 |              3.28× |
| Rank the same stores with one host fetch on each engine                     |             2.145 |          3.195 |           3.847 |        4.191 |              1.79× |
| Convert a 256 × 256 RGBA image to grayscale, returning 64 KiB               |             9.137 |          9.710 |          11.581 |       12.564 |              1.27× |
| Compute peak and RMS amplitude for 2,048 PCM16 samples in a 4 MiB recording |             0.683 |          0.935 |           2.261 |        2.749 |              3.31× |

For caller-supplied data, Sanbo passes `input` and `run` fetches the fixture through one host callback. The host-fetched sales row makes the callback count identical and exercises each engine's host-return codec. The checkout catalog is an in-memory price table. For sliced byte views, the `run` callback copies the visible range during the timed call so both guests receive the same bytes. [Runtime adapters](./runtimes.mjs)

## DOM snapshot

The fixture is a data-only snapshot of a product catalog. Its document, elements, and text make up 10,002 nodes across 16 sections. The guest visits every node and finds 1,248 product links, 312 images missing alt text, and 1,248 headings with the expected multilingual text. The snapshot occupies 669,978 bytes as UTF-8 JSON. [Fixture and guest audit](./dom.mjs)

| Caller supplies | Sanbo median (ms) | Sanbo p95 (ms) | run median (ms) | run p95 (ms) |
| --------------- | ----------------: | -------------: | --------------: | -----------: |
| Tree of records |            29.604 |         40.515 |          64.624 |       88.213 |
| JSON text       |            13.979 |         29.775 |          23.790 |       36.326 |

Each row covers 40 warm serial calls per engine in two blocks of 20, with three warmups per block and reversed engine order. In the first row, Sanbo validates and snapshots the records, encodes them as UTF-8 JSON, and transfers one owned buffer to the worker. The worker copies the bytes into Wasm and QuickJS parses the tree before invoking the guest function. Sanbo's previous field-by-field path took 58.806 ms median on the same workload at commit `73e8314`.

In the second row, the caller runs `JSON.stringify(tree)` on every call and the guest runs `JSON.parse(text)` before the same audit. Both operations are timed. Sanbo receives a single string in this case, so the caller takes responsibility for how its tree maps to JSON.

### Edit and return the full tree

QuickJS updates all 1,248 product links to include the product name and fills the missing alt text on 312 images. It returns the entire 10,002-node document, which now occupies 692,302 bytes as UTF-8 JSON. Before timing each engine, the benchmark compares the host's result with an independently built edited tree and checks that the caller still holds the original. [Fixture and guest edits](./dom.mjs)

| Caller supplies | Guest returns   | Sanbo median (ms) | Sanbo p95 (ms) | run median (ms) | run p95 (ms) |
| --------------- | --------------- | ----------------: | -------------: | --------------: | -----------: |
| Tree of records | Tree of records |           245.069 |        285.063 |         310.013 |      375.022 |
| Tree of records | JSON text       |            41.361 |         51.739 |         283.650 |      379.891 |
| JSON text       | JSON text       |            26.582 |         30.459 |         242.692 |      286.956 |

Each row uses the same 40-call sampling procedure as the audit. Timing starts with a tree on the host and ends with the edited tree on the host, including every stringify and parse. With the same record input, returning JSON text reduced Sanbo's median from 245.1 to 41.4 ms. The structured return walks the guest's properties individually. The JSON return copies one string out of QuickJS and parses it on the host. Run this comparison with `pnpm bench -t 'edit and return'`.

## Call and transfer costs

These smaller operations use the same warm sampling procedure. Both engines use a 32 MiB guest heap limit, a 256 KiB stack limit, a one-second guest execution budget, and a ten-second wall deadline.

| Operation                                        | Sanbo median (ms) | Sanbo p95 (ms) | run median (ms) | run p95 (ms) |
| ------------------------------------------------ | ----------------: | -------------: | --------------: | -----------: |
| Return a constant with zero host calls           |             0.287 |          0.804 |           1.882 |        2.387 |
| Double a supplied number                         |             0.254 |          1.059 |           1.811 |        2.543 |
| Round-trip a three-field record                  |             0.275 |          1.155 |           1.773 |        2.522 |
| Round-trip a record with 256 KiB of nested bytes |             0.372 |          1.311 |           3.323 |        4.030 |
| Round-trip a 64-byte slice of a 4 MiB buffer     |             0.263 |          0.802 |           1.907 |        2.933 |
| Await one host file stat                         |             0.329 |          0.825 |           1.742 |        2.451 |

## Cold startup and memory at capacity

Each of the 20 cold samples per engine starts in a fresh Node process. Timing begins after package import, immediately before creating the runtime, and ends when the first scalar result arrives.

| First call | Median (ms) | p95 (ms) |
| ---------- | ----------: | -------: |
| Sanbo      |      48.525 |   49.910 |
| run        |      70.559 |   71.889 |

The memory probe takes one process-wide RSS reading after import and another while four guests each hold 256 KiB of input and await a host reply. Each engine runs in its own process. [Probe implementation](./probe.mjs)

| Runtime | Baseline RSS (MiB) | At capacity (MiB) | Increase (MiB) |
| ------- | -----------------: | ----------------: | -------------: |
| Sanbo   |               57.4 |             216.4 |          158.9 |
| run     |               62.7 |             253.7 |          191.0 |

## Record encoding

Sanbo uses the JSON buffer for initial inputs with at least 256 enumerable fields or array entries across the tree when JSON preserves the values and the encoding fits the value budget. Small records and inputs with bytes, holes, `undefined`, or special numbers use the structured representation. A local comparison tested the structured representation against a CBOR prototype using `cbor-x` 1.6.9. The prototype cached the guest codec as setup bytecode, encoded and decoded on both sides of the call, and returned the same data for these two inputs. Each median covers 240 warm round trips on one worker per implementation.

| Workload                            | Structured record (ms) | CBOR prototype (ms) |
| ----------------------------------- | ---------------------: | ------------------: |
| Small record                        |                  0.328 |               0.715 |
| Record with 256 KiB of nested bytes |                  0.414 |               0.942 |
