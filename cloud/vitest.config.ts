import { defineConfig } from 'vitest/config'

// cloud/ の中で npm test を動かすときの設定（リポジトリの直下からは、直下の vite.config.ts が、同じテストを拾う）
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
