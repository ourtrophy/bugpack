// shotImage：dataURL 檢查、解碼失敗、縮圖尺寸與資源釋放（真實像素由 tests/e2e/shot-image.spec.ts 驗證）
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataUrlToBlob, decodeShot, shotToPng } from '../src/content/ui/shotImage.ts';

const BYTES = [0xff, 0xd8, 0xff, 0x00, 0x80];
const JPEG = `data:image/jpeg;base64,${btoa(String.fromCharCode(...BYTES))}`;

/** 換掉瀏覽器才有的 API，記錄輸出尺寸與 bitmap 有沒有釋放 */
function stubImaging(width: number, height: number, convert?: () => Promise<Blob>) {
  const close = vi.fn();
  const drawImage = vi.fn();
  const sizes: [number, number][] = [];
  const convertToBlob = vi.fn(
    convert ?? ((o: { type: string }) => Promise.resolve(new Blob(['x'], { type: o.type }))),
  );
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(() => Promise.resolve({ width, height, close })),
  );
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(w: number, h: number) {
        sizes.push([w, h]);
      }
      getContext() {
        return { drawImage };
      }
      convertToBlob = convertToBlob;
    },
  );
  return { close, drawImage, sizes };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('dataUrlToBlob', () => {
  it('JPEG dataURL 轉成 image/jpeg Blob，位元組不變', async () => {
    const blob = dataUrlToBlob(JPEG);
    expect(blob?.type).toBe('image/jpeg');
    expect([...new Uint8Array(await blob!.arrayBuffer())]).toEqual(BYTES);
  });

  it.each([
    ['空字串', ''],
    ['image/png', JPEG.replace('jpeg', 'png')],
    ['text/html', 'data:text/html;base64,PGI+'],
    ['沒有 base64 標記', 'data:image/jpeg,abc'],
    ['壞 base64', 'data:image/jpeg;base64,%%%not-base64%%%'],
    ['長度不對的 base64', 'data:image/jpeg;base64,abcde'],
    ['沒有內容', 'data:image/jpeg;base64,'],
  ])('%s 回 null', (_name, input) => {
    expect(dataUrlToBlob(input)).toBeNull();
  });
});

describe('decodeShot', () => {
  it('格式錯誤時回 null，不呼叫 createImageBitmap', async () => {
    stubImaging(1, 1);
    await expect(decodeShot('data:text/html;base64,PGI+')).resolves.toBeNull();
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it('圖片損毀（createImageBitmap 拒絕）時回 null', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.reject(new Error('bad image'))),
    );
    await expect(decodeShot(JPEG)).resolves.toBeNull();
  });
});

describe('shotToPng', () => {
  it.each([
    ['橫圖縮到長邊 2560', 4000, 1000, undefined, [2560, 640]],
    ['直圖縮到長邊 2560', 1000, 4000, undefined, [640, 2560]],
    ['剛好 2560 不縮', 2560, 1440, undefined, [2560, 1440]],
    ['小圖不放大', 800, 600, undefined, [800, 600]],
    ['上限可由參數帶入', 4000, 1000, 1000, [1000, 250]],
    ['極端長寬比短邊至少 1px', 9000, 1, undefined, [2560, 1]],
  ])('%s', async (_name, w, h, max, expected) => {
    const { close, drawImage, sizes } = stubImaging(w, h);
    const png = await shotToPng(JPEG, max);
    expect(png.type).toBe('image/png');
    expect(sizes).toEqual([expected]);
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, ...expected);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('輸出失敗時 reject，bitmap 仍會釋放', async () => {
    const { close } = stubImaging(10, 10, () => Promise.reject(new Error('encode')));
    await expect(shotToPng(JPEG)).rejects.toThrow('encode');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('解碼失敗時 reject，錯誤訊息不帶 dataURL 內容', async () => {
    const error: unknown = await shotToPng('data:text/html;base64,U0VDUkVU').catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('screenshot decode failed');
  });
});
