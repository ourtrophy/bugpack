// services/storage（假 chrome.storage）：migrate 規則、讀寫、onSettingsChanged 篩選、ui 狀態
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_UI_STATE,
  getSettings,
  getUiState,
  migrateSettings,
  migrateUiState,
  onSettingsChanged,
  updateSettings,
  updateUiState,
} from '../src/services/storage.ts';
import { DEFAULT_SETTINGS, SETTINGS_SCHEMA_VERSION } from '../src/types/index.ts';

type ChangeListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  areaName: string,
) => void;

function installFakeStorage(initial: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(initial));
  const listeners = new Set<ChangeListener>();
  const local = {
    get: vi.fn(async (key: string) => (data.has(key) ? { [key]: structuredClone(data.get(key)) } : {})),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    }),
  };
  const onChanged = {
    addListener: vi.fn((cb: ChangeListener) => listeners.add(cb)),
    removeListener: vi.fn((cb: ChangeListener) => listeners.delete(cb)),
  };
  vi.stubGlobal('chrome', { storage: { local, onChanged } });
  const emit: ChangeListener = (changes, area) => {
    for (const cb of listeners) cb(changes, area);
  };
  return { data, local, onChanged, listeners, emit };
}

const BUILTIN = ['*://localhost/*', '*://127.0.0.1/*', '*://[::1]/*'];

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('getSettings', () => {
  it('空儲存回預設值，且是複本（改了不影響 DEFAULT_SETTINGS）', async () => {
    installFakeStorage();
    const settings = await getSettings();
    expect(settings).toEqual(DEFAULT_SETTINGS);
    settings.dashcamDomains[0]!.enabled = false;
    settings.customBlacklist.push('x');
    expect(DEFAULT_SETTINGS.dashcamDomains[0]!.enabled).toBe(true);
    expect(DEFAULT_SETTINGS.customBlacklist).toEqual([]);
  });

  it('沒有 chrome.storage.local（測試／非擴充功能環境）時回預設值', async () => {
    vi.stubGlobal('chrome', {});
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
    vi.stubGlobal('chrome', undefined);
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('真的讀取失敗時往外拋，不回預設值', async () => {
    const fake = installFakeStorage({ settings: { redactPii: false } });
    fake.local.get.mockRejectedValueOnce(new Error('boom'));
    await expect(getSettings()).rejects.toThrow('boom');
    fake.local.get.mockRejectedValueOnce(new Error('boom'));
    await expect(getUiState()).rejects.toThrow('boom');
  });

  it('格式壞掉（不是物件）回預設值', async () => {
    installFakeStorage({ settings: 'garbage' });
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('缺 schemaVersion 的舊資料升到目前版本，保留合法欄位', async () => {
    installFakeStorage({ settings: { redactPii: false, maxBodyChars: 1000 } });
    const settings = await getSettings();
    expect(settings.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
    expect(settings.redactPii).toBe(false);
    expect(settings.maxBodyChars).toBe(1000);
    expect(settings.dashcamDomains).toEqual(DEFAULT_SETTINGS.dashcamDomains);
  });

  it('刪掉內建 localhost 列後讀回會補上，且保留其他內建列的 enabled: false', async () => {
    installFakeStorage({
      settings: {
        ...DEFAULT_SETTINGS,
        dashcamDomains: [
          { pattern: '*://127.0.0.1/*', enabled: false, builtin: true },
          { pattern: '*://[::1]/*', enabled: true, builtin: true },
        ],
      },
    });
    const settings = await getSettings();
    expect(settings.dashcamDomains.map((d) => d.pattern)).toEqual(BUILTIN);
    expect(settings.dashcamDomains.every((d) => d.builtin)).toBe(true);
    expect(settings.dashcamDomains[0]).toEqual({ pattern: '*://localhost/*', enabled: true, builtin: true });
    expect(settings.dashcamDomains[1]?.enabled).toBe(false);
  });

  it('內建 localhost 列存成 enabled: false 時保留，builtin 被竄改也改回 true', async () => {
    installFakeStorage({
      settings: {
        ...DEFAULT_SETTINGS,
        dashcamDomains: [
          { pattern: 'https://staging.example.com/*', enabled: true, builtin: true },
          { pattern: '*://localhost/*', enabled: false, builtin: false },
        ],
      },
    });
    const settings = await getSettings();
    expect(settings.dashcamDomains).toEqual([
      { pattern: '*://localhost/*', enabled: false, builtin: true },
      { pattern: '*://127.0.0.1/*', enabled: true, builtin: true },
      { pattern: '*://[::1]/*', enabled: true, builtin: true },
      { pattern: 'https://staging.example.com/*', enabled: true, builtin: false },
    ]);
  });

  it('maxBodyChars: 999999 夾到 5120；太小夾到 256；非數字用預設', async () => {
    installFakeStorage({ settings: { maxBodyChars: 999999 } });
    expect((await getSettings()).maxBodyChars).toBe(5120);
    expect(migrateSettings({ maxBodyChars: 3 }).maxBodyChars).toBe(256);
    expect(migrateSettings({ maxBodyChars: '1000' }).maxBodyChars).toBe(2048);
    expect(migrateSettings({ maxBodyChars: Number.NaN }).maxBodyChars).toBe(2048);
  });
});

describe('migrateSettings', () => {
  it('型別不對的欄位用預設', () => {
    const settings = migrateSettings({
      redactPii: 'yes',
      customBlacklist: 'token',
      defaultPromptPreset: 'vue',
      dashcamDomains: 'all',
    });
    expect(settings).toEqual(DEFAULT_SETTINGS);
  });

  it('customBlacklist 只留非空字串並去重', () => {
    const settings = migrateSettings({
      customBlacklist: ['secret', '', '  ', 42, null, 'secret', ' token ', 'token'],
    });
    expect(settings.customBlacklist).toEqual(['secret', 'token']);
  });

  it('defaultPromptPreset 合法值保留，不合法回 generic', () => {
    expect(migrateSettings({ defaultPromptPreset: 'backend' }).defaultPromptPreset).toBe('backend');
    expect(migrateSettings({ defaultPromptPreset: 'react-next' }).defaultPromptPreset).toBe('react-next');
    expect(migrateSettings({ defaultPromptPreset: 42 }).defaultPromptPreset).toBe('generic');
  });

  it('attachScreenshot 預設開，布林值保留，非布林用預設', () => {
    expect(migrateSettings({}).attachScreenshot).toBe(true);
    expect(migrateSettings({ attachScreenshot: false }).attachScreenshot).toBe(false);
    expect(migrateSettings({ attachScreenshot: 0 }).attachScreenshot).toBe(true);
  });

  it('dashcamDomains 濾掉不合法項目與重複項', () => {
    const settings = migrateSettings({
      dashcamDomains: [
        null,
        'https://a.example.com/*',
        { pattern: 'not a pattern', enabled: true },
        { pattern: 'ftp://a.example.com/*', enabled: true },
        { pattern: 'https://ok.example.com/*', enabled: 'yes' },
        { pattern: 'https://ok.example.com/*', enabled: false },
        { pattern: 'https://ok.example.com/*', enabled: true },
        { pattern: '*://*.example.org/*', enabled: true },
      ],
    });
    expect(settings.dashcamDomains.slice(3)).toEqual([
      { pattern: 'https://ok.example.com/*', enabled: false, builtin: false },
      { pattern: '*://*.example.org/*', enabled: true, builtin: false },
    ]);
  });

  it('dashcamDomains 濾掉過寬、帶埠號、user@、壞 IPv6 等 pattern', () => {
    const bad = [
      '*://*/*',
      'https://*/*',
      'https://*.com/*',
      'https://com/*',
      'https://[zz::1]/*',
      'https://[::1]:3000/*',
      'https://example.com:8080/*',
      'https://user@example.com/*',
      'https://Example.com/*',
      'https://192.168.01.1/*',
      'https://*./*',
      '<all_urls>',
    ];
    const good = ['https://*.example.com/*', 'http://192.168.1.20/*', '*://host.docker.internal/*'];
    const settings = migrateSettings({
      dashcamDomains: [...bad, ...good].map((pattern) => ({ pattern, enabled: true })),
    });
    expect(settings.dashcamDomains.map((d) => d.pattern)).toEqual([...BUILTIN, ...good]);
  });

  it('未來版本：保留版本號與不認得的欄位，只補缺欄位', () => {
    const settings = migrateSettings({
      schemaVersion: SETTINGS_SCHEMA_VERSION + 1,
      redactPii: false,
      futureField: { a: 1 },
    });
    expect(settings.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION + 1);
    expect(settings.redactPii).toBe(false);
    expect((settings as unknown as Record<string, unknown>).futureField).toEqual({ a: 1 });
    expect(settings.maxBodyChars).toBe(DEFAULT_SETTINGS.maxBodyChars);
    expect(settings.dashcamDomains).toEqual(DEFAULT_SETTINGS.dashcamDomains);
  });

  it('目前版本不保留不認得的欄位', () => {
    const settings = migrateSettings({ schemaVersion: SETTINGS_SCHEMA_VERSION, junk: 1 });
    expect(settings).toEqual(DEFAULT_SETTINGS);
  });
});

describe('updateSettings', () => {
  it('只改指定欄位，其餘保留並寫回 storage.local', async () => {
    const fake = installFakeStorage({
      settings: { ...DEFAULT_SETTINGS, redactPii: false, customBlacklist: ['secret'] },
    });
    const result = await updateSettings({ maxBodyChars: 4096 });
    expect(result).toEqual({
      ...DEFAULT_SETTINGS,
      redactPii: false,
      customBlacklist: ['secret'],
      maxBodyChars: 4096,
    });
    expect(fake.data.get('settings')).toEqual(result);
  });

  it('寫入前也經過 migrate（夾上限、補內建列）', async () => {
    const fake = installFakeStorage();
    const result = await updateSettings({ maxBodyChars: 999999, dashcamDomains: [] });
    expect(result.maxBodyChars).toBe(5120);
    expect(result.dashcamDomains.map((d) => d.pattern)).toEqual(BUILTIN);
    expect(fake.data.get('settings')).toEqual(result);
  });

  it('local.get 失敗時 reject、不呼叫 set，storage 內容不變', async () => {
    const saved = { ...DEFAULT_SETTINGS, redactPii: false, customBlacklist: ['secret'] };
    const fake = installFakeStorage({ settings: saved });
    fake.local.get.mockRejectedValueOnce(new Error('storage busy'));
    await expect(updateSettings({ maxBodyChars: 4096 })).rejects.toThrow('storage busy');
    expect(fake.local.set).not.toHaveBeenCalled();
    expect(fake.data.get('settings')).toEqual(saved);
  });

  it('沒有 chrome.storage.local 時 reject，不會拿預設值寫入', async () => {
    vi.stubGlobal('chrome', {});
    await expect(updateSettings({ redactPii: false })).rejects.toThrow();
    await expect(updateUiState({ recTipDismissed: true })).rejects.toThrow();
  });

  it('前一次寫入失敗不會擋住後面排隊的寫入', async () => {
    const fake = installFakeStorage();
    fake.local.set.mockRejectedValueOnce(new Error('QUOTA_BYTES'));
    const first = updateSettings({ redactPii: false });
    const second = updateSettings({ maxBodyChars: 300 });
    await expect(first).rejects.toThrow('QUOTA_BYTES');
    await expect(second).resolves.toMatchObject({ maxBodyChars: 300, redactPii: true });
    expect(fake.data.get('settings')).toMatchObject({ maxBodyChars: 300, redactPii: true });
  });

  it('patch 中值為 undefined 的鍵不會蓋掉既有值', async () => {
    const fake = installFakeStorage({ settings: { ...DEFAULT_SETTINGS, maxBodyChars: 4096 } });
    const result = await updateSettings({ maxBodyChars: undefined, redactPii: false });
    expect(result.maxBodyChars).toBe(4096);
    expect(result.redactPii).toBe(false);
    expect(fake.data.get('settings')).toEqual(result);
  });

  it('同時兩次 update 不會互相蓋掉', async () => {
    const fake = installFakeStorage();
    await Promise.all([updateSettings({ redactPii: false }), updateSettings({ maxBodyChars: 300 })]);
    expect(fake.data.get('settings')).toMatchObject({ redactPii: false, maxBodyChars: 300 });
  });
});

describe('onSettingsChanged', () => {
  it('只對 local 區的 settings 鍵觸發，並傳入 migrate 後的新舊值', () => {
    const fake = installFakeStorage();
    const cb = vi.fn();
    onSettingsChanged(cb);

    fake.emit({ settings: { newValue: { redactPii: false } } }, 'sync');
    fake.emit({ settings: { newValue: { redactPii: false } } }, 'session');
    fake.emit({ ui: { newValue: { recBarCorner: 'tl' } } }, 'local');
    expect(cb).not.toHaveBeenCalled();

    fake.emit({ settings: { newValue: { redactPii: false } } }, 'local');
    expect(cb).toHaveBeenCalledTimes(1);
    const [next, prev] = cb.mock.calls[0] as [typeof DEFAULT_SETTINGS, unknown];
    expect(next).toEqual({ ...DEFAULT_SETTINGS, redactPii: false });
    expect(prev).toBeUndefined();

    fake.emit({ settings: { oldValue: DEFAULT_SETTINGS, newValue: DEFAULT_SETTINGS } }, 'local');
    expect(cb.mock.calls[1]?.[1]).toEqual(DEFAULT_SETTINGS);
  });

  it('回傳的取消函式會移除監聽', () => {
    const fake = installFakeStorage();
    const cb = vi.fn();
    const off = onSettingsChanged(cb);
    off();
    expect(fake.listeners.size).toBe(0);
    fake.emit({ settings: { newValue: {} } }, 'local');
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('ui 狀態', () => {
  it('空儲存回預設 br、0、false', async () => {
    installFakeStorage();
    const expected = {
      recBarCorner: 'br',
      recTipShownCount: 0,
      recTipDismissed: false,
      shotTipShownCount: 0,
      shotTipDismissed: false,
    };
    expect(await getUiState()).toEqual(expected);
    expect(DEFAULT_UI_STATE).toEqual(expected);
  });

  it('截圖提示欄位：合法值保留，壞值用預設', () => {
    expect(migrateUiState({ shotTipShownCount: 2.7, shotTipDismissed: true })).toEqual({
      ...DEFAULT_UI_STATE,
      shotTipShownCount: 2,
      shotTipDismissed: true,
    });
    expect(migrateUiState({ shotTipShownCount: -1, shotTipDismissed: 1 })).toEqual(DEFAULT_UI_STATE);
  });

  it('壞值用預設', () => {
    expect(migrateUiState({ recBarCorner: 'middle', recTipShownCount: -1, recTipDismissed: 1 })).toEqual(
      DEFAULT_UI_STATE,
    );
  });

  it('updateUiState 在 local.get 失敗時 reject、不呼叫 set', async () => {
    const saved = { recBarCorner: 'tl', recTipShownCount: 3, recTipDismissed: true };
    const fake = installFakeStorage({ ui: saved });
    fake.local.get.mockRejectedValueOnce(new Error('storage busy'));
    await expect(updateUiState({ recTipShownCount: 4 })).rejects.toThrow('storage busy');
    expect(fake.local.set).not.toHaveBeenCalled();
    expect(fake.data.get('ui')).toEqual(saved);
  });

  it('updateUiState 只改指定欄位並寫到 local 的 ui 鍵，不碰 settings', async () => {
    const fake = installFakeStorage({ ui: { recBarCorner: 'tl', recTipShownCount: 2, recTipDismissed: false } });
    const result = await updateUiState({ recTipDismissed: true });
    expect(result).toEqual({
      recBarCorner: 'tl',
      recTipShownCount: 2,
      recTipDismissed: true,
      shotTipShownCount: 0,
      shotTipDismissed: false,
    });
    expect(fake.data.get('ui')).toEqual(result);
    expect(fake.data.has('settings')).toBe(false);
  });
});
