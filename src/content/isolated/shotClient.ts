// 拍照用戶端（architecture 第 21.2 節）：藏自己的 UI → 等畫面更新 → 請 SW 拍 → 還原
// - 任何失敗、逾時、例外都當作沒拍到，而且一定還原 UI，不可留下看不見的抽屜
// - 圖片可能含敏感畫面：不寫 log、不進錯誤訊息，只短暫留在記憶體
import { LIMITS } from '../../types/index.ts';
import type {
  RequestShotMessage,
  RequestShotResponse,
  ShotUiMessage,
  ShotUiResponse,
} from '../../types/messages.ts';
import { hasOwnUi, hideOwnUi, ownUiMountSeq } from '../ui/mountRoot.ts';

/** 等畫面更新的上限；分頁在背景時 rAF 不會觸發，等不到就放棄拍照 */
const PAINT_TIMEOUT_MS = 150;
/** SW 要求隱藏後沒來還原（例如 SW 被關掉）時，自動還原的時間 */
const SHOT_UI_AUTO_RELEASE_MS = 1500;

const FAILED: RequestShotResponse = { status: 'failed' };

type ShotOk = Extract<RequestShotResponse, { status: 'ok' }>;

/** 一次拍照 */
interface ShotAttempt {
  promise: Promise<RequestShotResponse>;
  /** 開始藏 UI 的時間；整段時限由此起算 */
  startedAt: number;
  /** 送出 requestShot 的時間與當時的網址（送出前是開始時的值） */
  requestedAt: number;
  url: string;
  /** 結束（完成、逾時、取消）後為 aborted，等待中的步驟一併取消 */
  signal: AbortSignal;
  /** 立即還原 UI 並以沒拍到結束 */
  cancel(): void;
}

interface RecentShot {
  shot: ShotOk;
  url: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

interface SwHide {
  /** 畫面更新後是否確實藏好 */
  ready: Promise<boolean>;
  release(): void;
}

let inFlight: ShotAttempt | undefined;
/** 剛拍好、短時間內可沿用的圖 */
let recent: RecentShot | undefined;
/** SW 要求的隱藏，以 token 區分 */
const swHides = new Map<string, SwHide>();

/** 等 2 個 rAF（第 2 個觸發時，前一個畫面已經更新）；期限內等不到或 signal 取消都回 false */
export function waitForPaint(signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let frame = 0;
    const finish = (painted: boolean): void => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      signal?.removeEventListener('abort', giveUp);
      resolve(painted);
    };
    const giveUp = (): void => finish(false);
    const timer = setTimeout(giveUp, PAINT_TIMEOUT_MS);
    signal?.addEventListener('abort', giveUp);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => finish(true));
    });
  });
}

/** 計時器在主執行緒卡住時會晚到，所以關鍵步驟前後要自己比時間 */
const isExpired = ({ startedAt }: ShotAttempt): boolean =>
  performance.now() - startedAt > LIMITS.shotTimeoutMs;

/** 等畫面更新後請 SW 拍 */
async function shoot(attempt: ShotAttempt): Promise<RequestShotResponse> {
  let paintedSeq: number | undefined;
  // 等待期間又有宿主掛載時再等一輪；重複掛載最多耗到整段逾時
  while (hasOwnUi() && paintedSeq !== ownUiMountSeq()) {
    paintedSeq = ownUiMountSeq();
    if (!(await waitForPaint(attempt.signal))) return FAILED;
  }
  // 來不及了就不送，免得白白耗用 Chrome 每秒 2 次的額度
  if (attempt.signal.aborted || isExpired(attempt)) return FAILED;
  attempt.requestedAt = performance.now();
  attempt.url = location.href;
  const message: RequestShotMessage = { type: 'requestShot' };
  const response = (await chrome.runtime.sendMessage(message)) as RequestShotResponse | undefined;
  return response?.status === 'ok' && response.dataUrl && !isExpired(attempt) ? response : FAILED;
}

function clearRecent(): void {
  clearTimeout(recent?.timer);
  recent = undefined;
}

/** 沿用期限從送出 requestShot 起算：畫面是那之後不久拍的，回覆可能晚很多 */
function remember(shot: ShotOk, { requestedAt, url }: ShotAttempt): void {
  clearRecent();
  const expiresAt = requestedAt + LIMITS.shotReuseMs;
  const timer = setTimeout(clearRecent, expiresAt - performance.now());
  recent = { shot, url, expiresAt, timer };
}

function startShot(): ShotAttempt {
  // SW 的逾時從收到訊息才起算，這裡從藏 UI 起自己計時
  const startedAt = performance.now();
  const release = hideOwnUi();
  const controller = new AbortController();
  const { signal } = controller;
  let settle!: (response: RequestShotResponse) => void;
  const promise = new Promise<RequestShotResponse>((resolve) => {
    settle = resolve;
  });
  const finish = (response: RequestShotResponse): void => {
    if (signal.aborted) return; // 遲到的結果直接丟掉
    controller.abort();
    clearTimeout(timer);
    release();
    if (inFlight === attempt) inFlight = undefined;
    if (response.status === 'ok') remember(response, attempt);
    settle(response);
  };
  const cancel = (): void => finish(FAILED);
  const timer = setTimeout(cancel, LIMITS.shotTimeoutMs);
  const attempt: ShotAttempt = {
    promise,
    startedAt,
    requestedAt: startedAt,
    url: location.href,
    signal,
    cancel,
  };
  shoot(attempt).then(finish, cancel);
  return attempt;
}

/**
 * 拍目前畫面（不含自己的 UI）；永不 reject，從藏 UI 起最多等 LIMITS.shotTimeoutMs。
 * 同網址才共用進行中的拍照、沿用 LIMITS.shotReuseMs 內的成功結果（Chrome 每秒最多拍 2 次）；
 * 進行中的是別的網址時當作沒拍到，不同時拍兩張
 */
export async function takeShot(): Promise<RequestShotResponse> {
  const url = location.href;
  if (recent && recent.url === url && performance.now() < recent.expiresAt) return recent.shot;
  clearRecent();
  if (inFlight && inFlight.url !== url) return FAILED;
  inFlight ??= startShot();
  return inFlight.promise;
}

function startSwHide(token: string): SwHide {
  const releaseUi = hideOwnUi();
  const controller = new AbortController();
  const release = (): void => {
    controller.abort();
    clearTimeout(timer);
    if (swHides.get(token) === entry) swHides.delete(token);
    releaseUi();
  };
  const timer = setTimeout(release, SHOT_UI_AUTO_RELEASE_MS);
  const entry: SwHide = {
    release,
    // 等待期間就被還原時會取消等待而得到 false，不會誤報已藏好
    ready: waitForPaint(controller.signal).then((painted) => {
      if (!painted) release();
      return painted;
    }),
  };
  swHides.set(token, entry);
  return entry;
}

/**
 * 處理 SW 的 shotUi：隱藏時等畫面更新後才回 ok: true，等不到就當場還原並回 ok: false。
 * 同 token 重送只算一次；沒收到還原時自動還原
 */
export async function handleShotUi({
  hidden,
  token,
}: Pick<ShotUiMessage, 'hidden' | 'token'>): Promise<ShotUiResponse> {
  const existing = swHides.get(token);
  if (!hidden) {
    existing?.release();
    return { ok: true };
  }
  return { ok: await (existing ?? startSwHide(token)).ready };
}

/** 收攤：立即還原全部隱藏、清掉計時器與暫存的圖；進行中的拍照以沒拍到結束 */
export function dispose(): void {
  inFlight?.cancel();
  for (const { release } of [...swHides.values()]) release();
  clearRecent();
}
