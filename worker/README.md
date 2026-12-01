# Cloudflare 中繼伺服器（讓 iPhone 切到背景也能繼續產生）

## 為什麼需要

iPhone 把網頁或主畫面 App 切到背景、鎖定螢幕時，系統會切斷連線，AI 回到一半就斷掉。

中繼伺服器是一個跑在你自己 Cloudflare 帳號上的小程式（Worker）：

1. 手機把問題交給 Worker，Worker 代替手機呼叫 Gemini／OpenRouter／DeepSeek。
2. 回覆一邊產生、一邊存在 Cloudflare（Durable Object）。
3. 你切回 App 時，網頁從斷掉的地方接著取回。就算 App 被系統整個關掉，重開後也會自動接上。

API key 改存在 Cloudflare 的 **Secrets**（加密保存，部署後連你自己都看不到明文），手機上只放一組你自己設定的「存取 token」。

## 費用

個人使用在 **Workers 免費方案** 內就夠用，不需要綁信用卡。免費方案每天 10 萬次請求，Durable Object（SQLite 版本）也包含在免費方案內。一則回覆通常只用到幾次到幾十次請求。

> 額度以 Cloudflare 官方說明為準，可能會調整：<https://developers.cloudflare.com/workers/platform/pricing/>、<https://developers.cloudflare.com/durable-objects/platform/pricing/>

AI 本身的費用照舊由 Google／OpenRouter／DeepSeek 計算，跟有沒有用中繼無關。

---

## 部署步驟

先準備一組 **存取 token**：一串夠長、別人猜不到的亂數，例如 32 個英數字。可以用密碼管理工具（iPhone 的「密碼」App、1Password 等）產生，或在電腦執行 `openssl rand -hex 24`。先記在安全的地方，等一下要用兩次。

以下兩種方法擇一。**方法 A 全程用瀏覽器**，不用安裝任何東西。

### 方法 A：Cloudflare 網頁後台（建議）

1. 到 <https://dash.cloudflare.com/sign-up> 註冊（已有帳號就登入）。
2. 左側選單 **Workers & Pages** → **Create**（建立）→ 選 **Import a repository**（匯入存放庫）。
3. 第一次會要求連結 GitHub：授權 Cloudflare 讀取 `ai-chat` 這個 repo 即可。
4. 選擇 `ai-chat` repo，設定：
   - **Project name**：`ai-chat-relay`
   - **Root directory**（根目錄）：`worker` ← 一定要改，否則會找不到設定檔
   - 其他保持預設
5. 按 **Deploy**（部署），等一兩分鐘。完成後會看到網址，長得像 `https://ai-chat-relay.你的帳號.workers.dev`，先複製起來。
6. 進入這個 Worker → **Settings**（設定）→ **Variables and Secrets**（變數和密碼）→ **Add**，類型選 **Secret**，依序加入：

   | 名稱 | 值 |
   |---|---|
   | `ACCESS_TOKEN` | 剛才準備的存取 token |
   | `GEMINI_API_KEY` | Google AI Studio 的 key |
   | `OPENROUTER_API_KEY` | OpenRouter 的 key |
   | `DEEPSEEK_API_KEY` | DeepSeek 的 key |

   用不到的供應商可以不填。每加一個都按 **Save / Deploy** 儲存。

> Cloudflare 後台的按鈕名稱偶爾會改版，若找不到，對照上面的英文關鍵字找最接近的選項。

### 方法 B：用電腦的指令列（wrangler）

需要 Node.js 18 以上。

```bash
cd ai-chat/worker
npx wrangler login                      # 會開瀏覽器登入 Cloudflare
npx wrangler deploy                     # 部署，最後會印出 https://ai-chat-relay.xxx.workers.dev
npx wrangler secret put ACCESS_TOKEN    # 貼上存取 token
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put DEEPSEEK_API_KEY
```

### 最後：在手機上填入

1. 打開 AI Chat → **設定** → **中繼伺服器**。
2. **中繼網址** 貼上 `https://ai-chat-relay.你的帳號.workers.dev`（結尾不要加 `/`）。
3. **存取 token** 填剛才那組。
4. 打開 **記住 key**（從主畫面開啟時才不用每次重填），按 **儲存**。
5. 看到「✅ 已連上中繼伺服器」就完成了，左下角設定旁會顯示「中繼模式」。

試試看：問一個需要長回答的問題，送出後馬上切到別的 App，過一會兒再回來，回覆應該已經在繼續或完成。

---

## 安全說明

- **只有帶正確 token 的請求會被處理**，其他一律回 401。token 比對採固定時間比較，無法用回應時間猜。
- Worker **只會轉送到三家官方 API 的固定網址**，不能被當成任意代理。
- 只接受 `ALLOWED_ORIGINS` 列出的網頁呼叫（預設是 `https://eastsheep.github.io` 和本機模式網址）。若你把前端放在別的網址，改 `wrangler.toml` 的 `ALLOWED_ORIGINS` 後重新部署。
- 回覆內容在 Cloudflare 上保存 **1 小時** 後自動刪除；對話紀錄本身仍只存在你的手機（IndexedDB）。
- token 外洩時：到 Cloudflare 把 `ACCESS_TOKEN` 改成新值，手機設定也換新的。舊 token 立即失效。
- 仍建議到各家後台設定用量上限。

## 常見問題

| 狀況 | 處理 |
|---|---|
| 設定顯示「存取 token 不正確」 | 手機上的 token 要和 Cloudflare 的 `ACCESS_TOKEN` 完全一樣（注意前後空白） |
| 「Worker 還沒有設定任何 API key」 | 回到步驟 6 加入 key，記得儲存 |
| 「連不到中繼伺服器」 | 確認網址是 `https://` 開頭、結尾沒有 `/`；剛部署完可能要等一兩分鐘 |
| 用自己的網域（不是 `workers.dev`） | 前端 `index.html` 的 CSP `connect-src` 要加上該網域 |
| Gemini 回「User location is not supported for the API use」 | Worker 被導到香港等 Gemini 不支援的機房。新版已把所有上游呼叫固定在美國（`UPSTREAM_LOCATION = "wnam"`），重新部署即可；若仍出現，可改成 `enam` 再部署 |
| 想暫停中繼 | 設定裡清空中繼網址並儲存，就會回到原本的直接連線 |

## 技術細節

- `POST /jobs`：建立一個 Durable Object 當作這則回覆的工作，在背景向 AI 發出串流請求。
- `GET /jobs/{id}?from=N`：取回第 N 個字元之後的新內容，沒有新內容時最多等 20 秒（長輪詢）。
- `DELETE /jobs/{id}`：按「停止」時中止上游請求。
- `ANY /proxy/{provider}/...`：模型清單等短請求，經由固定地區的 Durable Object 轉送。
- 地區：所有對 AI 的呼叫都由 Durable Object 發出，並以 `locationHint`（`wnam`，美國西部）指定位置，避免台灣流量走香港機房被 Gemini 拒絕。
- `compatibility_date` 設在 2026-11-01，Durable Object 在沒有手機連著時仍會把上游串流跑完（單次最長 15 分鐘）。
