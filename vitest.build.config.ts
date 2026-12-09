// 建置產物檢查：必須在 npm run build 與 npm run build:e2e 之後執行
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/buildOutput.test.ts'],
  },
});
