# BugPack

BugPack is a free, open-source Chrome extension that turns the last moments of a web bug (clicks, console errors, failed API calls and the API traffic around them) into a redacted, AI-ready Markdown timeline you can paste into Claude Code, Cursor or Windsurf.

## Features

- **Dashcam (last 60 seconds)**: on domains you enable (localhost by default), BugPack keeps a rolling in-memory record of the last 60 seconds. Press the shortcut (default `Ctrl+Shift+Y`) right after a bug happens to capture it.
- **Manual recording**: click the toolbar icon to open the popup, or press the shortcut (default `Ctrl+Shift+E`), to start recording on the current tab; reproduce the bug, then stop.
- **Screenshot**: when you pack, BugPack also takes a screenshot of the visible area of the page (on by default, can be turned off in Settings). Screenshots are not automatically redacted; check the image, or remove it, before you share it.
- **Automatic text redaction**: common secrets (tokens, API keys, auth headers, cookies and sensitive fields) in the text are masked locally before it is shown to you. Emails and card numbers are also masked by default; you can turn this off in Settings. You can add your own blocklist in Settings.
- **AI-ready Markdown**: review the redacted timeline, add a one-line note, pick a prompt preset, then copy it. The first click copies only the text; click again to copy only the screenshot. If copying the text fails, you can download it as `.md` or open it in a new tab.

## Install

- **Chrome Web Store**: [Install BugPack](https://chromewebstore.google.com/detail/gaifbecnagjokmbcpnikaepphoiegbha)
- **Load from source (developers)**:
  1. Install Node.js 24 or later.
  2. Run `npm ci` and then `npm run build`. The extension is built into `dist/`.
  3. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select the `dist/` folder.

## Privacy

- Everything happens in your browser. Recording, redaction and Markdown generation run locally.
- BugPack does not connect to any external domain. There is no analytics, telemetry or remote server.
- BugPack only runs on domains you enabled for the Dashcam (localhost by default) and on a tab where you started a manual recording. There it reads clicks, values of non-sensitive inputs (up to 50 characters), page navigations, console errors and warnings, uncaught errors, the page URL, viewport and user agent.
- It also wraps the page's `fetch` and `XMLHttpRequest` in the page's memory and reads every request's method, URL, status and request headers. The request body is read whenever it is a string or `URLSearchParams` (up to 5,120 characters), regardless of `Content-Type`. The response body is read only when its `Content-Type` is JSON, `text/*` (except streaming SSE) or form-urlencoded and its declared size is not over 1 MB (an XHR whose `responseType` is `json` is read regardless of `Content-Type` and converted to text). Request and response bodies are kept up to 5,120 characters for both failed and successful requests. Successful requests for static files and common tracking services are dropped at capture time, and at most 60 successful requests from the last 60 seconds are kept (a manual recording also keeps at most 60, without the 60-second window). When the timeline is packed, all recorded API calls are kept, including successful ones with their bodies (cut to your "Max API body length"); to keep the output short, once the bodies of successful calls that are not flagged as suspected business errors exceed 30,000 characters in total, the bodies of older ones are left out (the calls are still listed). HTTP 2xx responses whose body looks like an error are marked as a "suspected business error" (checked locally). Redaction applies to every kept request.
- When you pack, it takes a screenshot of the visible area of the tab (on by default, can be turned off in Settings). **Screenshots are not automatically redacted.** The image is normally kept only in memory while the drawer is open. It is stored temporarily in `chrome.storage.session` only when you open the pack in a new tab, or when it was taken after a page navigation ended a recording.
- Sensitive headers and sensitive inputs are masked at capture time; full text redaction runs when the timeline is packed.
- The Dashcam buffer lives only in the page's memory and is cleared when the page is closed or reloaded. Settings are stored in `chrome.storage.local` (never synced to the cloud). Recordings in progress and bundles waiting to be opened are raw (not yet fully redacted) events kept in `chrome.storage.session`, readable only by the extension's trusted pages and cleared when Chrome closes.
- Data only leaves your computer when you paste or send the Markdown or the screenshot somewhere yourself.

Full privacy policy: [PRIVACY.md](PRIVACY.md) (public URL: https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md).

## Known limitations

- Manual recording: only events after you start it are captured.
- Manual recording: a full page navigation or reload ends the recording.
- Cross-origin iframes, WebSocket, streaming (SSE) and sendBeacon are not captured.
- Some requests aren't recorded if the page grabbed fetch before BugPack loaded.
- Redaction is best effort. Please review before sending.
- Screenshots show only the visible area of the page, not the full page.
- Screenshots are not automatically redacted. Check the image before sending.
- There is no screenshot when Chrome has not granted access to the tab, the capture times out, you switch tabs while it is being taken, or the tab has moved to another host. The text is not affected.
- On `http://` sites (local addresses such as `localhost` are not affected), the screenshot can't be copied from the drawer. The button opens the pack in a new tab, where you can copy it.
- Token count is an estimate and is usually underestimated for CJK text and code.

## Contributing

This project does not accept pull requests, issues or feature requests. Forks are welcome (MIT).

The source is public so that the redaction rules and data handling can be inspected. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Reporting problems

Send bug reports, missed or wrong redactions, and security issues to **support@ourtrophy.net**.

**Never paste real secrets into a report.** Reproduce the problem with fake values instead. See [SECURITY.md](SECURITY.md).

Source repository: https://github.com/ourtrophy/bugpack

## Donate

BugPack is free. If it saves you time, you can support it here:

- Ko-fi: https://ko-fi.com/ourtrophy

## License

[MIT](LICENSE)

---

## 繁體中文說明

BugPack 是免費開源的 Chrome 擴充功能，把網頁 Bug 發生前的點擊、Console 錯誤、失敗的 API 與前後的 API 往來整理成已遮蔽機密的 Markdown 時間軸，方便貼給 Claude Code、Cursor 或 Windsurf。

- **功能**：Dashcam 保留最近 60 秒（預設快捷鍵 `Ctrl+Shift+Y`）、手動錄製（點工具列圖示開啟 Popup，或按預設快捷鍵 `Ctrl+Shift+E`）、打包時拍下網頁可見範圍的截圖（預設開啟，可在設定關閉）、在本機自動遮蔽文字中的常見機密（Email 與卡號預設遮蔽，可在設定關閉）、產生給 AI 的 Markdown。第一下只複製文字，再按一下只複製截圖；文字複製失敗時可下載 `.md` 或開新分頁。
- **安裝**：Chrome 線上應用程式商店：https://chromewebstore.google.com/detail/gaifbecnagjokmbcpnikaepphoiegbha ；開發者可執行 `npm ci`、`npm run build` 後，在 `chrome://extensions` 開啟開發人員模式，以「載入未封裝項目」選擇 `dist/`。
- **隱私**：所有處理都在瀏覽器本機完成，不連任何外部網域。只在已啟用 Dashcam 的網域或你開始錄製的分頁執行，讀取點擊、非敏感輸入值（最多 50 字元）、頁面導航、Console 錯誤與警告、未捕捉錯誤、頁面網址／視窗大小／User Agent；並在網頁記憶體中攔截所有 fetch／XHR 的方法、網址、狀態與 request headers；request body 只要是字串或 `URLSearchParams` 就讀入（最多 5,120 字元，不看 Content-Type）；response body 只在 Content-Type 為 JSON、`text/*`（不含 SSE 串流）或 form-urlencoded 且宣告大小不超過 1 MB 時讀取（XHR 的 `responseType` 為 `json` 時不看 Content-Type，直接轉成文字），失敗與成功請求的 request／response body 都最多保留 5,120 字元；成功的靜態檔案與常見追蹤服務請求在擷取時就丟掉，最近 60 秒內最多保留 60 筆成功請求（手動錄製同樣最多 60 筆，不設 60 秒視窗）；打包時保留所有記錄到的 API 請求（含成功請求的 body，依「API 內容長度上限」截短），為了控制長度，成功請求（不含疑似業務錯誤）的 body 合計超過 30,000 字元時，較舊的那些不輸出 body（請求仍列出）；HTTP 2xx 但 body 看起來像錯誤的回應會標成「suspected business error」（只在本機判斷）；遮蔽套用在所有保留的請求上。打包時會拍下分頁可見範圍的截圖（預設開啟，可在設定關閉），**圖片不會自動遮蔽**；圖片一般只在抽屜開著時留在記憶體，只有在新分頁開啟打包，或跳轉結束錄製後補拍時，才會暫存在 `chrome.storage.session`。敏感 header 與敏感輸入在擷取時先遮蔽，文字的完整遮蔽在打包時執行。Dashcam 緩衝只在網頁記憶體，關閉或重新整理即清除；設定存在 `chrome.storage.local`（不同步雲端）；錄製中資料與待取回打包是尚未完整遮蔽的原始事件，存在 `chrome.storage.session`，只有擴充功能的受信任頁面能讀取，關閉 Chrome 即清除。只有你自己把 Markdown 或截圖貼到別處或傳給別人時，資料才會離開你的電腦。詳見 [PRIVACY.md](PRIVACY.md)。
- **已知限制**：見上方 Known limitations（遮蔽是盡力而為，送出前請自行檢查）。截圖只拍網頁可見範圍，不是整頁，也不會自動遮蔽；Chrome 沒有授權存取該分頁、拍照逾時、拍照時切走分頁，或分頁已跳到其他主機時沒有圖，文字不受影響；`http://` 網站（`localhost` 等本機位址不受影響）要到新分頁才能複製圖片。
- **不接受 PR、Issue 與功能請求，歡迎依 MIT 授權自由 fork。**
- **問題回報**：請寄 support@ourtrophy.net，**不要貼真實的機密**，請用假值重現。
- **捐款**：Ko-fi https://ko-fi.com/ourtrophy。
- **授權**：MIT。
