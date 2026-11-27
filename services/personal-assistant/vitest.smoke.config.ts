import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: '@proj-airi/personal-assistant-smoke',
    include: ['test/relay-smoke.test.mjs'],
  },
})
