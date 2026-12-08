import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    benchmark: {
      include: ['packages/*/benches/**/*.bench.mjs'],
      retainSamples: true,
    },
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: ['node_modules/**'],
    },
  },
})
