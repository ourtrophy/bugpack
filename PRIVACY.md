# Privacy Policy — BugPack

Last updated: 2026-12-28 (draft)

## English

### What we collect

Nothing is sent to us. BugPack does not transmit, sell or share any personal data or browsing data. There is no account, analytics, telemetry, advertising or remote server, and the extension does not connect to any external domain.

All recording, redaction and Markdown generation happen locally in your browser.

### What BugPack reads, and where

BugPack only runs on domains you enabled for the Dashcam (localhost by default) and on a tab where you started a manual recording. On those pages it reads:

- clicks (a short CSS selector and up to 30 characters of the element's text);
- values typed into non-sensitive input fields (up to 50 characters); values of sensitive fields such as passwords are masked at capture time;
- page navigations, including single-page-app URL changes;
- `console.error` and `console.warn` messages, uncaught errors and unhandled promise rejections (message and up to 10 stack lines);
- the page URL, viewport size and browser user agent.

To record network activity, BugPack wraps the page's `fetch` and `XMLHttpRequest` (in the page's own memory) and reads, for **every** request: the method, URL, status, duration and request headers. The request body is read whenever it is a string or `URLSearchParams` (up to 5,120 characters), regardless of its `Content-Type`. The response body is read only when its `Content-Type` is JSON, `text/*` (except streaming SSE) or `application/x-www-form-urlencoded` and its declared size (`Content-Length`) is not over 1 MB; an XHR whose `responseType` is `json` is read regardless of `Content-Type` and converted to text. Up to 5,120 characters of a request or response body are kept, for failed and successful requests alike. Successful requests for static files and common tracking services are dropped right away at capture time. In the last 60 seconds, at most 60 successful requests are kept in memory (older ones are dropped first). During a manual recording, the same limit of 60 successful requests applies (stored in the browser's session storage, without the 60-second window). When the timeline is packed, **all** recorded `fetch` and `XMLHttpRequest` calls are kept, including the request and response bodies of successful calls, cut to your "Max API body length". To keep the output short, once the bodies of successful calls (not counting suspected business errors) exceed 30,000 characters in total, the bodies of older ones are left out of the output; those calls are still listed. A request with an HTTP 2xx status whose body looks like an error (for example `{"success": false}` or an error code with a message) is marked as a "suspected business error"; this check runs only on your computer.

**Screenshots**: when you pack a timeline (by capturing the Dashcam or stopping a manual recording), BugPack also takes a screenshot of the visible area of that tab. This is on by default; you can turn off "Attach a screenshot when packing" in Settings. No screenshots are taken in the background while the Dashcam or a manual recording is running.

- The image shows whatever is visible on the page at that moment, which can include personal data and content embedded from other sites. **Screenshots are not automatically redacted.** Check the image before you share it; you can remove it from the pack.
- If a full page navigation ended a manual recording, the recorded page is no longer there. Instead, the first time you open that bundle, BugPack takes a screenshot of the page the tab shows at that point, and only if it is on the same host (including the port) as the recorded page.
- If Chrome does not allow the screenshot, or it takes too long, the pack simply has no image. The text is not affected.

**Redaction timing**: redaction applies to text only, not to screenshots. Sensitive request headers (for example `Authorization` and `Cookie`) and sensitive input fields are masked at capture time. Full redaction of all other text (tokens, keys, sensitive fields in URLs and bodies, your custom blocklist, and emails and card numbers) runs when the timeline is packed, before you see it. Redaction applies to every request that is kept, including successful ones.

### Where data is stored

- **Page memory**:
  - the Dashcam keeps only the last 60 seconds of events in the page's memory. It is cleared when the page is closed or reloaded;
  - a screenshot is normally kept only in memory while the drawer is open. It is cleared when you close the drawer, capture again, or close or reload the page. If you click "Remove", the image stays in memory until then so that you can undo it.
- **`chrome.storage.local`** (stays on your computer, never synced to the cloud):
  - your settings: the Dashcam domain list, your custom redaction blocklist, the email and card-number redaction switch (on by default, can be turned off in Settings), the default prompt preset, whether to attach a screenshot, and the "Max API body length", which limits both request and response bodies in the output (2,048 characters by default, at most 5,120);
  - small interface state, such as where the recording bar is docked, whether the first-recording tip was dismissed, and how many times the screenshot tip was shown. Screenshots are never stored here.
  - These remain until you change them or uninstall the extension.
- **`chrome.storage.session`** (in memory only, cleared when Chrome closes). These are the **raw events before full redaction** and, in the cases below, unredacted screenshots, but only the extension's own trusted pages can read them (`TRUSTED_CONTEXTS`); web pages and content scripts cannot:
  - a manual recording in progress, until you stop or discard it, or the tab is closed;
  - a recorded bundle waiting to be opened:
    - when a full page navigation ends a manual recording, a navigation bundle is created. It is deleted when you discard it, and is replaced by a newer navigation bundle from the same tab;
    - when you choose "Open in new tab" after copying failed, or open a new tab to copy the screenshot (needed on `http://` sites other than local addresses such as `localhost`), a backup bundle is created. It has no discard button and is not replaced by newer bundles;
    - a bundle can no longer be opened 30 minutes after it was created. It is not deleted at that exact moment, but at the next cleanup (for example when the extension's background process starts or another bundle is saved). Bundles are also removed when storage space runs low (oldest first), and always when Chrome closes;
  - the screenshot of a waiting bundle, only when you open a pack that has a screenshot in a new tab, or when a screenshot was taken after a navigation (see above). At most two images are kept. An image is deleted when you remove it in the new tab, when its bundle is deleted, when a newer image takes its place, or when storage space runs low (images go before bundles). After you remove an image in the new tab, it stays in that tab's memory so that you can undo it; if you click "Undo", it is saved to `chrome.storage.session` again. A preview tab that is already open keeps its content in that tab's memory until you close or reload it.

### When data leaves your computer

Only when you do it yourself: copying the Markdown or the screenshot and pasting it somewhere, or sending a downloaded `.md` file to someone. The text and the screenshot are copied separately: the first click copies only the text, the second click copies only the image. Text redaction is best effort and screenshots are not redacted, so please review both before you share them.

### Permissions and why they are needed

- **`activeTab`**: lets you start a manual recording on the tab you are looking at, only after you click the toolbar icon to open the popup or press a shortcut. It also lets the popup read the current tab's URL to show whether the Dashcam is running there, and lets BugPack take a screenshot of the visible area of the current tab as described above. Before and after taking a screenshot, the extension's background process also reads the tab's URL, to check that the tab is still on the same origin or host.
- **`scripting`**: injects the recorder into pages you chose (Dashcam domains or the tab you started recording on).
- **`storage`**: saves your settings, temporary recordings and temporary screenshots as described above.
- **Host permissions for `localhost`, `127.0.0.1` and `[::1]`**: runs the Dashcam on local development servers by default. You can turn this off in Settings.
- **Optional host permissions (`http://*/*`, `https://*/*`)**: requested only when you add another domain to the Dashcam list, and only for that domain. You can remove it at any time.

BugPack does not request the `tabs`, `webNavigation` or `clipboardWrite` permissions, and has no feature that sends data over the network.

### Contact

support@ourtrophy.net — please never include real secrets in your message.

---

## 繁體中文

最後更新：2026-12-28（草稿）

### 我們蒐集什麼

不會傳送任何資料給我們。BugPack 不傳送、不販售、不分享任何個人資料或瀏覽資料；沒有帳號、分析、遙測、廣告或遠端伺服器，也不連任何外部網域。

所有錄製、遮蔽與 Markdown 產生，都在你的瀏覽器本機完成。

### BugPack 讀取什麼、在哪裡讀

BugPack 只在你啟用 Dashcam 的網域（預設為 localhost），以及你開始手動錄製的分頁上執行。在這些網頁上會讀取：

- 點擊（簡短的 CSS 選擇器，以及元素最多 30 字的文字）；
- 非敏感輸入欄位的值（最多 50 字元）；密碼等敏感欄位的值在擷取時就先遮蔽；
- 頁面導航，包括單頁應用（SPA）的網址變更；
- `console.error`、`console.warn` 訊息、未捕捉的錯誤與未處理的 Promise 拒絕（訊息與最多 10 行堆疊）；
- 頁面網址、視窗大小（viewport）與瀏覽器 User Agent。

為了記錄網路活動，BugPack 會在網頁自己的記憶體中包裝 `fetch` 與 `XMLHttpRequest`，對**每一個**請求讀取：方法、網址、狀態碼、耗時與 request headers。request body 只要是字串或 `URLSearchParams` 就讀入（最多 5,120 字元），不看 `Content-Type`。response body 只在 `Content-Type` 為 JSON、`text/*`（不含 SSE 串流）或 `application/x-www-form-urlencoded`，且宣告大小（`Content-Length`）不超過 1 MB 時讀取；XHR 的 `responseType` 為 `json` 時不看 `Content-Type`，直接轉成文字讀入。request 與 response body 不論失敗或成功請求，都最多保留 5,120 字元。成功的靜態檔案與常見追蹤服務請求在擷取時就立即丟棄。最近 60 秒內，記憶體中最多保留 60 筆成功請求（超過時先丟最舊的）。手動錄製期間同樣最多保留 60 筆成功請求（暫存在瀏覽器工作階段儲存區，不設 60 秒視窗）。打包時會**保留所有**記錄到的 `fetch` 與 `XMLHttpRequest` 請求，包括成功請求的 request 與 response body，依「API 內容長度上限」截短。為了控制輸出長度，成功請求（不含疑似業務錯誤）的 body 合計超過 30,000 字元時，較舊的那些不輸出 body，但該請求仍會列出。HTTP 狀態碼為 2xx、但 body 看起來像錯誤的回應（例如 `{"success": false}`，或帶錯誤碼與訊息），會標成「suspected business error」（疑似業務錯誤）；這項判斷只在你的電腦本機進行。

**截圖**：打包時（擷取 Dashcam，或停止手動錄製），BugPack 會一併拍下該分頁目前可見範圍的截圖。這項功能預設開啟，可在設定關閉「打包時附上畫面截圖」。Dashcam 或手動錄製在背景執行期間不會拍截圖。

- 圖片會拍到當下頁面上看得到的所有內容，可能包括個人資料與嵌入的其他網站內容。**圖片不會自動遮蔽**，分享前請先檢查；你可以把截圖從打包中移除。
- 如果手動錄製是因為整頁跳轉而結束，原本錄製的頁面已經不在。你第一次開啟那份打包時，BugPack 會改拍分頁當時顯示的頁面，而且只在它與錄製的頁面是同一主機（含連接埠）時才拍。
- Chrome 不允許拍照或逾時的話，那份打包就沒有圖片，文字不受影響。

**遮蔽時機**：遮蔽只套用在文字，不包括截圖。敏感的 request header（例如 `Authorization`、`Cookie`）與敏感輸入欄位在擷取時就先遮蔽；其餘文字的完整遮蔽（token、金鑰、網址與內容中的敏感欄位、自訂黑名單、Email 與卡號）在打包時、顯示給你之前執行。遮蔽同樣套用在所有保留的請求上，包括成功的請求。

### 資料存在哪裡

- **網頁記憶體**：
  - Dashcam 只在網頁記憶體中保留最近 60 秒的事件，關閉或重新整理網頁即清除；
  - 截圖一般只在抽屜開著時留在記憶體，關閉抽屜、重新擷取、關閉或重新整理網頁即清除。按「移除」後，圖片會留在記憶體到上述時機為止，讓你可以復原。
- **`chrome.storage.local`**（只在你的電腦上，不同步雲端）：
  - 你的設定：Dashcam 網域清單、自訂遮蔽黑名單、Email 與卡號遮蔽開關（預設開啟，可在設定關閉）、預設提示範本、是否附上截圖，以及「API 內容長度上限」（同時限制輸出中的 request 與 response body，預設 2,048 字元、最多 5,120 字元）；
  - 少量介面狀態，例如錄製條停靠的角落、首次錄製提示是否已關閉、截圖提示已顯示幾次。截圖不會存在這裡。
  - 這些資料會保留到你修改設定或移除擴充功能為止。
- **`chrome.storage.session`**（只在記憶體中，關閉 Chrome 即清除）。這裡存的是**尚未完整遮蔽的原始事件**，以及下列情況中未遮蔽的截圖，但只有擴充功能自己的受信任頁面能讀取（`TRUSTED_CONTEXTS`），網頁與 content script 讀不到：
  - 進行中的手動錄製，直到你停止、放棄或關閉該分頁；
  - 等待開啟的錄製打包：
    - 整頁跳轉結束手動錄製時，建立「跳轉打包」；你按「丟掉」就刪除，也會被同一分頁新的跳轉打包取代；
    - 複製失敗後你選擇「在新分頁開啟」，或為了複製截圖而開新分頁（`http://` 網站需要這樣做，`localhost` 等本機位址除外）時，建立「備援打包」；它沒有丟掉按鈕，也不會被新打包取代；
    - 任何打包建立滿 30 分鐘後就打不開，但不會在那一刻立即刪除，而是在下次清理時刪除（例如擴充功能的背景程式啟動，或儲存另一份打包時）。儲存空間不足時也會清除（從最舊的開始），關閉 Chrome 時一定清除；
  - 等待開啟的打包所附的截圖：只有你把有截圖的打包在新分頁開啟，或跳轉後補拍了截圖（見上文）時才會存。最多保留兩張圖片。你在新分頁移除截圖、所屬的打包被刪除、被較新的圖片取代，或儲存空間不足（先刪圖片，再刪打包）時，圖片就會刪除。你在新分頁移除截圖後，圖片仍留在該分頁的記憶體，讓你可以復原；按「復原」會再存回 `chrome.storage.session`。已經開著的預覽分頁，內容會留在該分頁的記憶體，直到你關閉或重新整理它。

### 資料何時離開你的電腦

只有你自己動手時：複製 Markdown 或截圖貼到別處，或把下載的 `.md` 檔傳給別人。文字與截圖分開複製：第一下只複製文字，第二下只複製圖片。文字遮蔽是盡力而為，圖片則不會遮蔽，分享前請兩者都檢查。

### 權限與用途

- **`activeTab`**：讓你在目前分頁開始手動錄製；只有在你點工具列圖示開啟 Popup 或按快捷鍵之後才會取得。也讓 Popup 讀取目前分頁的網址，顯示 Dashcam 是否在該分頁執行，並讓 BugPack 依上文所述拍下目前分頁的可見範圍。拍照前後，擴充功能的背景程式也會讀取該分頁的網址，用來確認分頁仍在同一來源或主機。
- **`scripting`**：把錄製程式注入你選擇的網頁（Dashcam 網域，或你開始錄製的分頁）。
- **`storage`**：儲存上述的設定、暫存錄製與暫存截圖。
- **`localhost`、`127.0.0.1`、`[::1]` 主機權限**：預設在本機開發伺服器上執行 Dashcam，可在設定中關閉。
- **選用主機權限（`http://*/*`、`https://*/*`）**：只有在你把其他網域加入 Dashcam 清單時才會詢問，而且只針對該網域；隨時可以移除。

BugPack 不使用 `tabs`、`webNavigation`、`clipboardWrite` 權限，也沒有任何傳送資料的網路功能。

### 聯絡方式

support@ourtrophy.net——請不要在信中附上真實的機密。
