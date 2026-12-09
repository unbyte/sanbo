# Sandbox benchmarks

Run `pnpm bench` from the workspace root to compare the local callpod source with the pinned `run@2.1.14` release. Each workload uses Vitest’s `bench.compare` to time the two engines and report their results. Source workers load TypeScript through `tsx`, which contributes to cold-start time and resident memory. The measurements were taken on December 10, 2026 with an Apple M4, macOS arm64, Node 26.7.0, Vitest 5.1.2, and callpod source tree `8404bd7446b8`. The timing tables use the median and p99 from Vitest’s JSON report.

## Application workloads

Each engine executes the same guest function over the same fixture. Before timing, the suite checks the complete return value against an expected result, including every byte of the grayscale image. Each warm application benchmark uses 20 warmups and 200 timed calls per engine. Source construction, fixture creation, and correctness checks happen outside the timed calls. [Workload definitions](./workloads.ts)

| Workload                                                                    | callpod median (ms) | callpod p99 (ms) | run median (ms) | run p99 (ms) | run / callpod median |
| --------------------------------------------------------------------------- | ------------------: | ---------------: | --------------: | -----------: | -------------------: |
| Price 12 cart lines with four sequential catalog lookups and compute tax    |               0.634 |            2.098 |           2.096 |        3.262 |                3.31× |
| Rank the top five stores from 512 supplied sales records, excluding refunds |               1.422 |            2.825 |           3.901 |        8.509 |                2.74× |
| Rank the same stores with one host fetch on each engine                     |               2.247 |            3.043 |           3.844 |        4.503 |                1.71× |
| Convert a 256 × 256 RGBA image to grayscale, returning 64 KiB               |               9.005 |           13.767 |          11.253 |       18.499 |                1.25× |
| Compute peak and RMS amplitude for 2,048 PCM16 samples in a 4 MiB recording |               0.673 |            3.928 |           2.158 |        3.252 |                3.21× |

For caller-supplied data, callpod passes `input` and `run` fetches the fixture through one host callback. The host-fetched sales row makes the callback count identical and exercises each engine's host-return codec. The checkout catalog is an in-memory price table. For sliced byte views, the `run` callback copies the visible range during the timed call so both guests receive the same bytes. [Runtime adapters](./runtimes.ts)

## DOM snapshot

The fixture is a data-only snapshot of a product catalog. Its document, elements, and text make up 10,002 nodes across 16 sections. The guest visits every node and finds 1,248 product links, 312 images missing alt text, and 1,248 headings with the expected multilingual text. The snapshot occupies 669,978 bytes as UTF-8 JSON. [Fixture and guest audit](./dom.ts)

| Caller supplies | callpod median (ms) | callpod p99 (ms) | run median (ms) | run p99 (ms) |
| --------------- | ------------------: | ---------------: | --------------: | -----------: |
| Tree of records |              40.089 |           73.072 |          64.832 |       72.377 |
| JSON text       |              14.184 |           17.107 |          22.944 |       47.445 |

Each DOM benchmark uses six warmups and 40 timed calls per engine. In the first row, callpod validates and snapshots the records, encodes them as UTF-8 JSON, and transfers one owned buffer to the worker. The worker copies the bytes into Wasm and QuickJS parses the tree before invoking the guest function. callpod's previous field-by-field path took 58.806 ms median on the same workload at commit `73e8314`.

In the second row, the caller runs `JSON.stringify(tree)` on every call and the guest runs `JSON.parse(text)` before the same audit. Both operations are timed. callpod receives a single string in this case, so the caller takes responsibility for how its tree maps to JSON.

### Edit and return the full tree

QuickJS updates all 1,248 product links to include the product name and fills the missing alt text on 312 images. It returns the entire 10,002-node document, which now occupies 692,302 bytes as UTF-8 JSON. Before timing each engine, the benchmark compares the host's result with an independently built edited tree and checks that the caller still holds the original. [Fixture and guest edits](./dom.ts)

| Caller supplies | Guest returns   | callpod median (ms) | callpod p99 (ms) | run median (ms) | run p99 (ms) |
| --------------- | --------------- | ------------------: | ---------------: | --------------: | -----------: |
| Tree of records | Tree of records |             257.732 |          340.233 |         289.854 |      419.118 |
| Tree of records | JSON text       |              50.610 |           83.649 |         261.064 |      310.773 |
| JSON text       | JSON text       |              25.448 |           28.302 |         218.640 |      287.185 |

Each row uses the same 40-call sampling procedure as the audit. Timing starts with a tree on the host and ends with the edited tree on the host, including every stringify and parse. With the same record input, returning JSON text reduced callpod's median from 257.7 to 50.6 ms. The structured return walks the guest's properties individually. The JSON return copies one string out of QuickJS and parses it on the host. Run this comparison with `pnpm bench -t 'edit and return'`.

## Call and transfer costs

These smaller operations use the same warm sampling procedure. Both engines use a 32 MiB guest heap limit, a 256 KiB stack limit, a one-second guest execution budget, and a ten-second wall deadline.

| Operation                                        | callpod median (ms) | callpod p99 (ms) | run median (ms) | run p99 (ms) |
| ------------------------------------------------ | ------------------: | ---------------: | --------------: | -----------: |
| Return a constant with zero host calls           |               0.301 |            2.083 |           1.780 |        2.448 |
| Double a supplied number                         |               0.294 |            1.498 |           1.771 |        2.590 |
| Round-trip a three-field record                  |               0.335 |            1.698 |           1.912 |        8.547 |
| Round-trip a record with 256 KiB of nested bytes |               0.535 |           17.826 |           3.465 |        7.012 |
| Round-trip a 64-byte slice of a 4 MiB buffer     |               0.293 |            1.571 |           1.723 |        2.769 |
| Await one host file stat                         |               0.380 |            1.270 |           1.835 |        6.832 |

## Cold startup and memory at capacity

Each of the 20 cold samples per engine starts in a fresh Node process. Timing begins after package import, immediately before creating the runtime, and ends when the first scalar result arrives.

| First call | Median (ms) | p99 (ms) |
| ---------- | ----------: | -------: |
| callpod    |      70.650 |   99.241 |
| run        |      71.914 |   85.753 |

The memory probe takes one process-wide RSS reading after import and another while four guests each hold 256 KiB of input and await a host reply. Each engine runs in its own process. [Probe implementation](./probe.ts)

| Runtime | Baseline RSS (MiB) | At capacity (MiB) | Increase (MiB) |
| ------- | -----------------: | ----------------: | -------------: |
| callpod |               73.5 |             252.1 |          178.7 |
| run     |               80.8 |             255.3 |          174.5 |

## Earlier record-encoding experiment

callpod uses the JSON buffer for initial inputs with at least 256 enumerable fields or array entries across the tree when JSON preserves the values and the encoding fits the value budget. Small records and inputs with bytes, holes, `undefined`, or special numbers use the structured representation. The measurements recorded in commit `9ddb5ed` compared the structured representation with a CBOR prototype using `cbor-x` 1.6.9. The prototype cached the guest codec as setup bytecode, encoded and decoded on both sides of the call, and returned the same data for these two inputs. Each median covers 240 warm round trips on one worker per implementation.

| Workload                            | Structured record (ms) | CBOR prototype (ms) |
| ----------------------------------- | ---------------------: | ------------------: |
| Small record                        |                  0.328 |               0.715 |
| Record with 256 KiB of nested bytes |                  0.414 |               0.942 |
