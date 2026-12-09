# Security Policy

## Reporting a problem

Send security issues, including **missed redactions** (a secret that BugPack did not mask) and wrong redactions, to **support@ourtrophy.net**. This is the only reporting channel; the repository does not accept issues or pull requests.

**Never paste real secrets into a report.** Do not send real tokens, API keys, passwords, cookies or customer data. Reproduce the problem with fake values that have the same shape (for example a made-up key with the same prefix and length), and include:

- the BugPack version and Chrome version;
- what kind of value was missed or wrongly masked, and where it appeared (URL, header, request or response body, console message, input field);
- a minimal fake example that reproduces it.

If you accidentally sent a real secret, rotate (revoke and re-issue) it right away.

## Scope of redaction

Redaction is **best effort**. BugPack masks common secret formats and sensitive fields locally before showing the timeline, but it cannot recognize every possible secret. Always review the Markdown before you share it.

The redaction rules are public so they can be inspected: see [`src/core/redactionRules.ts`](src/core/redactionRules.ts). You can also add your own terms to the custom blocklist in Settings.

---

## 繁體中文

- 資安問題（包括**遮蔽漏網**與誤遮）一律寄到 **support@ourtrophy.net**，這是唯一的回報管道。
- **不要把真實的機密貼進回報**（token、API 金鑰、密碼、Cookie、客戶資料都不要），請用格式相同的假值重現，並附上 BugPack 與 Chrome 版本、漏掉或誤遮的值類型與出現位置。
- 不小心寄出真實機密時，請立刻撤銷並重新產生該機密。
- 遮蔽是**盡力而為**，無法辨識所有機密，分享前請自行檢查。遮蔽規則公開在 [`src/core/redactionRules.ts`](src/core/redactionRules.ts)，可自行檢驗；也可以在設定中加入自訂黑名單。
