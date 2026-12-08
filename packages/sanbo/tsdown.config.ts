import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/worker.ts'],
  outDir: 'lib',
  format: ['esm', 'cjs'],
  fixedExtension: true,
  platform: 'node',
  dts: true,
  clean: true,
  minify: false,
  treeshake: true,
  sourcemap: false,
})
