// 三個 Vite 設定共用的小工具
import type { BuildMode } from './manifest.config.ts';

/** 依建置模式決定輸出資料夾：正式 dist/、e2e dist-e2e/ */
export function outDirFor(mode: string): string {
  return mode === 'e2e' ? 'dist-e2e' : 'dist';
}

export function toBuildMode(mode: string): BuildMode {
  return mode === 'e2e' ? 'e2e' : 'production';
}
