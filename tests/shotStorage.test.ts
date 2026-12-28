// 截圖儲存（T075，architecture 第 21.5 節）：假 storage.session（有總容量與呼叫紀錄）、假 Web Locks
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPending,
  getRec,
  getShot,
  purgeOrphanShots,
  removePending,
  removeRec,
  removeShot,
  setPending,
  setRec,
  setShot,
  type PendingPack,
  type RecState,
  type ShotRecord,
} from '../src/services/storage.ts';
import type { TimelineEvent } from '../src/types/index.ts';

/** 死結時要很快失敗，不要等預設逾時 */
const NO_DEADLOCK = { timeout: 1_500 };
const TAB = 7;

/** 每次呼叫都跨一個 macrotask，沒有上鎖就一定會交錯 */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const sizeOf = (key: string, value: unknown): number => key.length + JSON.stringify(value).length;

function installFakeSession() {
  const data = new Map<string, unknown>();
  const log: string[] = [];
  let capacity = Infinity;
  const used = (): number => [...data].reduce((sum, [k, v]) => sum + sizeOf(k, v), 0);
  const describeItem = ([key, value]: [string, unknown]): string => {
    const { status } = value as { status?: string };
    return status ? `${key}=${status}` : key;
  };
  const session = {
    get: vi.fn(async (key: string | null) => {
      log.push(`get ${key ?? '*'}`);
      await tick();
      if (key === null) return Object.fromEntries(structuredClone([...data]));
      return data.has(key) ? { [key]: structuredClone(data.get(key)) } : {};
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      log.push(`set ${Object.entries(items).map(describeItem).join(',')}`);
      await tick();
      const next = new Map([...data, ...Object.entries(structuredClone(items))]);
      const total = [...next].reduce((sum, [k, v]) => sum + sizeOf(k, v), 0);
      if (total > capacity) throw new Error('Session storage quota bytes exceeded.');
      for (const [k, v] of next) data.set(k, v);
    }),
    remove: vi.fn(async (key: string) => {
      log.push(`remove ${key}`);
      await tick();
      data.delete(key);
    }),
    setAccessLevel: vi.fn(async () => {}),
  };
  vi.stubGlobal('chrome', { storage: { session } });
  return {
    data,
    log,
    session,
    /** 從現在起只剩這麼多空間 */
    leaveRoom: (bytes: number) => {
      capacity = used() + bytes;
    },
  };
}

/** 假 LockManager：同名依序執行、不可重入（巢狀取鎖會卡死，和真的一樣） */
function installFakeLocks() {
  const names: string[] = [];
  const tails = new Map<string, Promise<unknown>>();
  const locks = {
    request: vi.fn((name: string, task: () => Promise<unknown>) => {
      names.push(name);
      const run = (tails.get(name) ?? Promise.resolve()).then(task);
      tails.set(
        name,
        run.catch(() => {}),
      );
      return run;
    }),
  };
  vi.stubGlobal('navigator', { locks });
  return { names, locks };
}

const events = (count: number): TimelineEvent[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `e${i}`,
    type: 'click',
    timestamp: i,
    selector: 'button',
    text: 'x'.repeat(50),
  }));

const META = {
  url: 'http://app.test/',
  viewport: '1x1',
  userAgent: 'UA',
  lateInjection: false,
};

const rec = (count = 4): RecState => ({
  startedAt: 1,
  meta: META,
  events: events(count),
  dropped: { quota: 0, expired: 0 },
});

const pack = (packId: string, createdAt = 1, count = 4): PendingPack => ({
  packId,
  tabId: TAB,
  kind: 'navigation',
  createdAt,
  events: events(count),
  meta: { ...META, startedAt: 1, endedAt: 2, dropped: { quota: 0, expired: 0 } },
});

const IMAGE = `data:image/jpeg;base64,${'A'.repeat(5_000)}`;

const shot = (packId: string, createdAt = 1, patch: Partial<ShotRecord> = {}): ShotRecord => ({
  packId,
  createdAt,
  status: 'ok',
  kind: 'afterNavigation',
  dataUrl: IMAGE,
  ...patch,
});

const failedShot = (packId: string, createdAt = 1): ShotRecord => ({
  packId,
  createdAt,
  status: 'failed',
  kind: 'afterNavigation',
});

/** 直接放進假 storage 一筆打包與它的圖，不經過被測程式 */
function seed(fake: ReturnType<typeof installFakeSession>, packId: string, createdAt = 1): void {
  fake.data.set(`pending:${packId}`, pack(packId, createdAt));
  fake.data.set(`shot:${packId}`, shot(packId, createdAt));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(['有 navigator.locks', '沒有 navigator.locks'])('%s', (mode) => {
  let fake: ReturnType<typeof installFakeSession>;

  beforeEach(() => {
    fake = installFakeSession();
    if (mode === '有 navigator.locks') installFakeLocks();
    else vi.stubGlobal('navigator', {});
  });

  describe('配額不足先丟圖、不丟事件', () => {
    it('setRec：圖被清掉、紀錄改 failed，事件與 pending 都不變', NO_DEADLOCK, async () => {
      seed(fake, 'a', 1);
      seed(fake, 'b', 2);
      fake.leaveRoom(100);

      const written = await setRec(TAB, rec());

      expect(written).toEqual(rec());
      expect(await getRec(TAB)).toEqual(rec());
      expect(await getPending('a')).toEqual(pack('a', 1));
      expect(await getPending('b')).toEqual(pack('b', 2));
      expect(await getShot('a')).toEqual(failedShot('a', 1));
      expect(await getShot('b')).toEqual(failedShot('b', 2));
    });

    it('setPending：圖被清掉、紀錄改 failed，事件與較舊的 pending 都不變', NO_DEADLOCK, async () => {
      seed(fake, 'a', 1);
      fake.leaveRoom(100);

      const written = await setPending(pack('b', 2));

      expect(written).toEqual(pack('b', 2));
      expect(await getPending('b')).toEqual(pack('b', 2));
      expect(await getPending('a')).toEqual(pack('a', 1));
      expect(await getShot('a')).toEqual(failedShot('a', 1));
    });

    it('清圖後仍不足：才刪最舊的 pending（連同 shot:），再截事件，不會死結', NO_DEADLOCK, async () => {
      seed(fake, 'old', 1);
      seed(fake, 'new', 2);
      fake.leaveRoom(100);

      const written = await setRec(TAB, rec(400));

      expect(written.events.length).toBeGreaterThan(0);
      expect(written.events.length + written.dropped.quota).toBe(400);
      expect(written.dropped.quota).toBeGreaterThan(0);
      expect(fake.data.has('pending:old')).toBe(false);
      expect(fake.data.has('shot:old')).toBe(false);
      expect(fake.data.has('pending:new')).toBe(true);
      expect(fake.log.indexOf('set shot:old=failed,shot:new=failed')).toBeGreaterThan(0);
      expect(fake.log.indexOf('set shot:old=failed,shot:new=failed')).toBeLessThan(
        fake.log.indexOf('remove pending:old'),
      );
    });

    it('setPending 清圖後仍不足也走完整條流程，不會死結', NO_DEADLOCK, async () => {
      seed(fake, 'old', 1);
      fake.leaveRoom(100);

      const written = await setPending(pack('big', 2, 400));

      expect(written.events.length + written.meta.dropped.quota).toBe(400);
      expect(written.meta.dropped.quota).toBeGreaterThan(0);
      expect([...fake.data.keys()]).toEqual(['pending:big']);
    });
  });

  describe('並行', () => {
    /** 需要清圖的 setRec、另一張圖、另一個分頁的 setRec */
    const writes = [
      () => setRec(1, rec(8)),
      () => setShot(shot('b', 2)),
      () => setRec(2, rec(4)),
    ];
    const prepare = () => {
      const target = installFakeSession();
      seed(target, 'a', 1);
      target.data.set('pending:b', pack('b', 2));
      target.leaveRoom(100);
      return target;
    };

    it('同時發出的讀寫不交錯，和一個一個執行的順序、結果完全相同', NO_DEADLOCK, async () => {
      const serial = prepare();
      for (const write of writes) await write();

      const parallel = prepare();
      const [rec1, , rec2] = await Promise.all(writes.map((write) => write()));

      expect(parallel.log).toEqual(serial.log);
      expect([...parallel.data]).toEqual([...serial.data]);
      // 清圖騰出的空間沒有被別的寫入搶走：兩筆錄製都沒丟事件
      expect(rec1).toEqual(rec(8));
      expect(rec2).toEqual(rec(4));
    });

    it('前一個寫入失敗後，下一個仍會執行', NO_DEADLOCK, async () => {
      fake.session.set.mockRejectedValueOnce(new Error('disk on fire'));
      const first = setRec(1, rec());
      const second = setPending(pack('a'));
      await expect(first).rejects.toThrow('disk on fire');
      await expect(second).resolves.toEqual(pack('a'));
      expect(await getPending('a')).toEqual(pack('a'));
    });
  });

  describe('setShot', () => {
    it('成功回 ok，讀得回來', async () => {
      fake.data.set('pending:a', pack('a'));
      expect(await setShot(shot('a'))).toEqual(shot('a'));
      expect(await getShot('a')).toEqual(shot('a'));
    });

    it('已有 2 張圖：寫新圖之前，最舊那張已改成 failed', async () => {
      seed(fake, 'newer', 2);
      seed(fake, 'oldest', 1);
      fake.data.set('pending:c', pack('c', 3));

      expect((await setShot(shot('c', 3))).status).toBe('ok');

      expect(fake.log.filter((line) => line.startsWith('set'))).toEqual([
        'set shot:oldest=failed',
        'set shot:c=ok',
      ]);
      expect(await getShot('oldest')).toEqual(failedShot('oldest', 1));
      expect(await getShot('newer')).toEqual(shot('newer', 2));
    });

    it('覆寫自己的圖、或寫沒有圖的紀錄，都不會清掉別張', async () => {
      seed(fake, 'a', 1);
      seed(fake, 'b', 2);
      await setShot(shot('b', 3));
      expect(await getShot('a')).toEqual(shot('a', 1));

      fake.data.set('pending:c', pack('c', 4));
      await setShot(shot('c', 4, { status: 'otherSite', dataUrl: undefined }));
      expect((await getShot('a'))?.status).toBe('ok');
      expect((await getShot('b'))?.status).toBe('ok');
    });

    it('改成 removed 時一併刪掉 dataUrl；ok 卻沒有圖當作 failed', async () => {
      seed(fake, 'a');
      expect(await setShot(shot('a', 1, { status: 'removed' }))).toEqual({
        ...failedShot('a'),
        status: 'removed',
      });
      expect(JSON.stringify(fake.data.get('shot:a'))).not.toContain('data:image');
      expect(await setShot(shot('a', 1, { dataUrl: undefined }))).toEqual(failedShot('a'));
    });

    it('配額不足：回 failed 並存成 failed，既有 rec:／pending: 完全不變', NO_DEADLOCK, async () => {
      fake.data.set('pending:a', pack('a'));
      fake.data.set(`rec:${TAB}`, rec());
      fake.leaveRoom(500);

      expect(await setShot(shot('a'))).toEqual(failedShot('a'));

      expect(await getShot('a')).toEqual(failedShot('a'));
      expect(fake.data.get('pending:a')).toEqual(pack('a'));
      expect(fake.data.get(`rec:${TAB}`)).toEqual(rec());
    });

    it('連 failed 都寫不進去也不 reject', NO_DEADLOCK, async () => {
      fake.data.set('pending:a', pack('a'));
      fake.leaveRoom(0);
      expect(await setShot(shot('a'))).toEqual(failedShot('a'));
      expect([...fake.data.keys()]).toEqual(['pending:a']);
    });

    it('沒有對應的 pending: 回 failed、不寫入', async () => {
      expect(await setShot(shot('ghost'))).toEqual(failedShot('ghost'));
      expect(fake.session.set).not.toHaveBeenCalled();
    });

    it('讀取失敗、沒有 storage.session 都回 failed 且不 reject', async () => {
      fake.session.get.mockRejectedValueOnce(new Error('boom'));
      expect(await setShot(shot('a'))).toEqual(failedShot('a'));
      vi.stubGlobal('chrome', {});
      expect(await setShot(shot('a'))).toEqual(failedShot('a'));
      expect(await getShot('a')).toBeUndefined();
    });
  });

  describe('刪除', () => {
    it('removePending 連同 shot: 一起刪，不動別筆', async () => {
      seed(fake, 'a');
      seed(fake, 'b');
      await removePending('a');
      expect([...fake.data.keys()]).toEqual(['pending:b', 'shot:b']);
    });

    it('removeShot 只刪截圖', async () => {
      seed(fake, 'a');
      await removeShot('a');
      expect([...fake.data.keys()]).toEqual(['pending:a']);
    });

    it('purgeOrphanShots 只刪沒有對應 pending: 的 shot:', async () => {
      seed(fake, 'a');
      fake.data.set('shot:ghost', shot('ghost'));
      fake.data.set('shot:ghost2', failedShot('ghost2'));
      fake.data.set(`rec:${TAB}`, rec());
      await purgeOrphanShots();
      expect([...fake.data.keys()]).toEqual(['pending:a', 'shot:a', `rec:${TAB}`]);
    });
  });
});

it('有 navigator.locks 時，每個寫入與刪除都只取一次同名的鎖', async () => {
  const fake = installFakeSession();
  const { names, locks } = installFakeLocks();
  seed(fake, 'a');
  const operations = [
    () => setRec(TAB, rec()),
    () => removeRec(TAB),
    () => setPending(pack('a')),
    () => setShot(shot('a')),
    () => removeShot('a'),
    () => purgeOrphanShots(),
    () => removePending('a'),
  ];
  for (const [i, run] of operations.entries()) {
    await run();
    expect(locks.request).toHaveBeenCalledTimes(i + 1);
  }
  expect(new Set(names)).toEqual(new Set(['bugpack-session']));
});

it('getShot 遇到格式壞掉的內容回 undefined', async () => {
  const fake = installFakeSession();
  fake.data.set('shot:a', { packId: 'a', createdAt: 1, status: 'weird', kind: 'capture' });
  fake.data.set('shot:b', 'garbage');
  expect(await getShot('a')).toBeUndefined();
  expect(await getShot('b')).toBeUndefined();
});

it('ScreenshotKind 只在 types/index.ts 定義一次，沒有 ShotKind', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => ({ name: name.replaceAll('\\', '/'), text: readFileSync(join('src', name), 'utf8') }));
  const defined = files.filter(({ text }) => /type ScreenshotKind =/.test(text));
  expect(defined.map(({ name }) => name)).toEqual(['types/index.ts']);
  expect(files.filter(({ text }) => /\bShotKind\b/.test(text))).toEqual([]);
});
