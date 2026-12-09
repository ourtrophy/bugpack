// 效能量測設定（T022）：獨立於 E2E，不進 CI、不進全量 E2E
// 執行：npm run test:perf（先 build:e2e）；正式版 PERF_MINUTES 預設 6；PERF_MINUTES=1 為快速版
import { defineConfig } from '@playwright/test';

const minutes = Number(process.env.PERF_MINUTES ?? '6');
const perfMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : 6;

export default defineConfig({
  testDir: 'tests/perf',
  testMatch: '**/*.perf.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  // 風暴時間＋啟動、取樣、收尾的餘裕
  timeout: (perfMinutes * 60 + 180) * 1000,
  use: {
    channel: 'chromium',
    headless: true,
  },
});
