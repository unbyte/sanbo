import { stat } from 'node:fs/promises'
import type { Workload } from './runtimes'

function checkout() {
  const prices: Record<string, number> = { tea: 375, coffee: 1299, sugar: 220, cocoa: 650 }
  const skus = Object.keys(prices)
  const cart = Array.from({ length: 12 }, (_, index) => ({
    sku: skus[index % skus.length],
    quantity: 1 + (index % 3),
  }))
  const subtotal = cart.reduce((sum, { sku, quantity }) => sum + prices[sku] * quantity, 0)
  return {
    name: 'price 12 cart lines',
    input: cart,
    host: { unitPrice: (sku: string) => prices[sku] },
    entry: async (lines: typeof cart, host: { unitPrice(sku: string): Promise<number> }) => {
      const catalog = new Map<string, number>()
      let subtotal = 0
      for (const { sku, quantity } of lines) {
        let price = catalog.get(sku)
        if (price === undefined) {
          price = await host.unitPrice(sku)
          catalog.set(sku, price)
        }
        subtotal += price * quantity
      }
      const tax = Math.round(subtotal * 0.075)
      return { subtotal, tax, total: subtotal + tax }
    },
    expected: {
      subtotal,
      tax: Math.round(subtotal * 0.075),
      total: subtotal + Math.round(subtotal * 0.075),
    },
  }
}

function salesReports() {
  const rows = Array.from({ length: 512 }, (_, index) => ({
    store: index % 16,
    cents: 125 + ((index * 137) % 10_000),
    refunded: index % 7 === 0,
  }))
  const expected = Array.from({ length: 16 }, (_, store) => {
    const sales = rows.filter((row) => row.store === store && !row.refunded)
    return { store, orders: sales.length, cents: sales.reduce((sum, row) => sum + row.cents, 0) }
  })
    .sort((a, b) => b.cents - a.cents || a.store - b.store)
    .slice(0, 5)

  const entry = async (input: typeof rows | undefined, host: { sales(): Promise<typeof rows> }) => {
    const totals = new Map<number, (typeof expected)[number]>()
    for (const row of input ?? (await host.sales())) {
      if (row.refunded) continue
      const total = totals.get(row.store) ?? { store: row.store, orders: 0, cents: 0 }
      total.orders++
      total.cents += row.cents
      totals.set(row.store, total)
    }
    return [...totals.values()].sort((a, b) => b.cents - a.cents || a.store - b.store).slice(0, 5)
  }
  return [
    { name: 'rank stores, supplied sales', entry, input: rows, expected },
    { name: 'rank stores, host-fetched sales', entry, host: { sales: () => rows }, expected },
  ]
}

function grayscale() {
  const width = 256
  const height = 256
  const rgba = new Uint8Array(width * height * 4)
  const gray = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x
      rgba.set([x, y, x ^ y, 255], pixel * 4)
      gray[pixel] = Math.floor((77 * x + 150 * y + 29 * (x ^ y)) / 256)
    }
  }
  const input = { width, height, bytes: rgba }
  return {
    name: 'convert RGBA to grayscale',
    input,
    entry: ({ width, height, bytes }: typeof input) => {
      const gray = new Uint8Array(width * height)
      for (let pixel = 0; pixel < gray.length; pixel++) {
        const i = pixel * 4
        gray[pixel] = (77 * bytes[i] + 150 * bytes[i + 1] + 29 * bytes[i + 2]) >>> 8
      }
      return { width, height, bytes: gray }
    },
    expected: { width, height, bytes: gray },
  }
}

function audioWindow() {
  const recording = new Uint8Array(4 * 1024 * 1024)
  const window = recording.subarray(128 * 1024, 128 * 1024 + 4096)
  const samples = new DataView(window.buffer, window.byteOffset, window.byteLength)
  let sumSquares = 0
  let peak = 0
  for (let i = 0; i < window.length / 2; i++) {
    const sample = ((i * 37) % 65536) - 32768
    samples.setInt16(i * 2, sample, true)
    peak = Math.max(peak, Math.abs(sample))
    sumSquares += sample ** 2
  }
  return {
    name: 'meter a PCM16 audio window',
    input: window,
    entry: (bytes: Uint8Array) => {
      const samples = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      let sumSquares = 0
      let peak = 0
      for (let offset = 0; offset < samples.byteLength; offset += 2) {
        const amplitude = Math.abs(samples.getInt16(offset, true))
        peak = Math.max(peak, amplitude)
        sumSquares += amplitude * amplitude
      }
      return { peak, rms: Math.round(Math.sqrt(sumSquares / (samples.byteLength / 2))) }
    },
    expected: { peak, rms: Math.round(Math.sqrt(sumSquares / (window.length / 2))) },
  }
}

export async function workloads(): Promise<Workload[]> {
  const identity = (value: unknown) => value
  const record = { sku: 'tea', price: 125, quantity: 3 }
  const nested = { item: { name: 'tea', bytes: new Uint8Array(256 * 1024) } }
  const slice = new Uint8Array(4 * 1024 * 1024).subarray(128, 192)
  const file = new URL('../package.json', import.meta.url)
  return [
    { name: 'constant, no host calls', entry: () => 42, expected: 42 },
    { name: 'scalar', entry: (n: number) => n * 2, input: 21, expected: 42 },
    { name: 'small record', entry: identity, input: record, expected: record },
    { name: 'nested 256 KiB', entry: identity, input: nested, expected: nested },
    { name: '64 B slice of 4 MiB', entry: identity, input: slice, expected: slice },
    {
      name: 'host file stat',
      entry: (_: unknown, host: { size(): Promise<number> }) => host.size(),
      host: { size: async () => (await stat(file)).size },
      expected: (await stat(file)).size,
    },
    checkout(),
    ...salesReports(),
    grayscale(),
    audioWindow(),
  ]
}
