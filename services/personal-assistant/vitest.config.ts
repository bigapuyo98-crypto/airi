import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: '@proj-airi/personal-assistant',
    include: ['src/**/*.test.ts'],
  },
})
