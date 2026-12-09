// Prompt 預設（規格 7.1）：放在 Markdown 最前面，英文 1～3 行
import type { PromptPreset } from '../types/index.ts';

export const PROMPT_PRESETS: Readonly<Record<PromptPreset, string>> = {
  generic: [
    'You are debugging a web app. Below is a redacted timeline of user actions, API calls, and console errors leading up to a bug.',
    'Identify the most likely root cause and propose a concrete fix.',
  ].join('\n'),
  'react-next': [
    'You are a senior React / Next.js engineer. The timeline below shows user actions, API calls, and console errors leading up to a bug.',
    'Find the root cause (state, effects, rendering, hydration, or data fetching) and propose a code fix.',
  ].join('\n'),
  backend: [
    'You are a senior backend engineer. The timeline below shows failing API requests with their payloads and responses.',
    'Identify the server-side root cause (validation, auth, data, or error handling) and propose a fix.',
  ].join('\n'),
};

/** 取得預設文字；未知值退回 generic（設定檔被手動改壞時不致崩潰） */
export function getPromptPreset(preset: PromptPreset): string {
  // 用 Object.hasOwn：避免 'toString' 之類的字串拿到 prototype 上的函式
  return Object.hasOwn(PROMPT_PRESETS, preset) ? PROMPT_PRESETS[preset] : PROMPT_PRESETS.generic;
}
