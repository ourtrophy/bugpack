// E2E 設定：Playwright 以 channel 'chromium'（完整 Chromium，支援擴充功能）headless 載入 dist-e2e/
// 執行前要先 npm run build:e2e（test:e2e 指令已串好）
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  timeout: 30_000,
  use: {
    channel: 'chromium',
    headless: true,
  },
});
