// 單元測試設定：happy-dom；E2E（tests/e2e）由 Playwright 跑，不在這裡
// buildOutput.test.ts 需要先建置，另外用 npm run test:build 跑
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'happy-dom',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    exclude: ['tests/e2e/**', 'tests/buildOutput.test.ts', 'node_modules/**'],
  },
});
