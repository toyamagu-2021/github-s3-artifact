import {defineConfig} from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['__tests__/**/*.test.ts'],
    testTimeout: 30000,
    server: {
      deps: {
        // Let tests mock `fs.lstat` as used by archiver's queued stat path.
        inline: ['archiver']
      }
    }
  }
})
