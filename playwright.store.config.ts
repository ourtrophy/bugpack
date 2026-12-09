// 商店截圖設定（T068）：只跑 tests/store，和 E2E（tests/e2e）分開，預設 npx playwright test 不會跑到
// 執行：npm run store:shots（先 build:e2e，產物寫到 docs/store/screenshots/）
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/store',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  timeout: 60_000,
  use: {
    channel: 'chromium',
    headless: true,
  },
});
