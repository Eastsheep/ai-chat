# AI Chat

一個放在 GitHub、key 留在自己電腦的多模型聊天前端。支援 **Google Gemini、OpenRouter、DeepSeek**。

- 切換供應商與模型（模型清單會即時從各家 API 抓）
- 🌐 連網搜尋：Gemini 用 Google Search grounding、OpenRouter 用 web plugin，回答下方附參考來源
- 🎨 生圖：Gemini image 模型（Nano Banana）、Imagen、OpenRouter 上可輸出圖片的模型
- 📎 讀檔：圖片、PDF、純文字/程式碼/CSV、Word（.docx）、Excel（.xlsx）；可貼上或拖曳
- 對話存在瀏覽器（IndexedDB），不需要任何後端資料庫
- 不需要 npm install、沒有建置步驟
- 📄 自動產生檔案：要報告、表格或簡報時，AI 會自己判斷做成可下載的 Word（.docx）、Excel（.xlsx）或 PowerPoint（.pptx），全部在瀏覽器產生、可編輯（簡報可加 AI 封面圖）
- 可以加到手機主畫面，像 app 一樣全螢幕開啟（PWA）

<p><img src="docs/screenshots/m-welcome-light.png" width="240" alt="手機首頁"> <img src="docs/screenshots/m-chat-dark.png" width="240" alt="手機對話（深色）"> <img src="docs/screenshots/m-models.png" width="240" alt="模型選單"></p>

## 加到手機主畫面

- **iPhone（Safari）**：開啟網址 → 分享 → 加入主畫面
- **Android（Chrome）**：開啟網址 → 右上選單 → 安裝應用程式／加到主畫面

從主畫面開啟時，請在「設定」打開 **記住 key**，否則每次開啟都要重新輸入。

## 兩種使用方式

### A. 本機模式（建議）：key 放 `.env`，瀏覽器碰不到

需要 Node.js 18 以上。

```bash
git clone https://github.com/Eastsheep/ai-chat.git
cd ai-chat
cp .env.example .env      # 填入你的 key（.env 已被 .gitignore 排除）
node server.js
```

打開 <http://localhost:8787>。左下角會顯示「本機模式」。

`server.js` 只聽 `127.0.0.1`，並檢查 Host、Origin、Sec-Fetch-Site，避免其他網站透過你的瀏覽器偷用這個 proxy。

### B. GitHub Pages 模式：key 存在瀏覽器

1. Repo → Settings → Pages → Source 選 `Deploy from a branch`，Branch 選 `main` / `(root)`。
2. 打開 `https://eastsheep.github.io/ai-chat/`，在「設定」填 key。

注意事項：

- 預設 key 只存在 **這個分頁**（sessionStorage），關掉就清除。勾「記住 key」才會存 localStorage。
- GitHub Pages 上同一個帳號的所有 repo 共用 `eastsheep.github.io` 這個網域，**其他 repo 的頁面在技術上讀得到同一份 localStorage**。如果你其他 Pages 專案會載入第三方程式碼，就不要勾「記住 key」。
- 頁面設了 CSP，只允許連到三家 API 與 `*.workers.dev`（中繼），第三方程式庫都放在 `vendor/` 自己托管，不從 CDN 載入。
- DeepSeek 若出現 CORS 錯誤（瀏覽器不允許直接呼叫），改用本機模式。

### C. Cloudflare 中繼模式（iPhone 建議）：切到背景也不會中斷

iPhone 切到其他 App 或鎖螢幕時會切斷連線，回覆會斷在一半。部署一個免費的 Cloudflare Worker 當中繼：由 Worker 代替手機呼叫 AI、把回覆暫存起來，你切回來時自動接上；App 被系統關掉重開也能接續。key 改存在 Cloudflare Secrets，手機上只放一組自己設定的存取 token。

一步一步的部署教學（可全程用瀏覽器完成）：[`worker/README.md`](worker/README.md)

三種模式可以並存，優先順序是 本機模式 → 中繼模式 → 瀏覽器裡的 key。

## 各家功能對照

| 功能 | Gemini | OpenRouter | DeepSeek |
|---|---|---|---|
| 讀圖片 | ✅ | 依模型 | ❌（會提示未送出） |
| 讀 PDF | ✅ 原生（含圖表） | ✅ 由 OpenRouter 解析 | 在瀏覽器轉成文字後送出 |
| Word / Excel / 文字檔 | 轉成文字送出 | 轉成文字送出 | 轉成文字送出 |
| 連網搜尋 | ✅ Google Search | ✅ web plugin（另計費） | ❌ |
| 生圖 | ✅ `*-image`、`imagen-*` | ✅ 輸出含 image 的模型 | ❌ |
| 思考過程 | — | ✅（模型有提供時） | ✅ `deepseek-reasoner` |

## 安全建議

- 到各家後台設 **用量上限／預算警示**（OpenRouter 可對 key 設 credit limit；Google AI Studio 可設預算）。
- key 外洩時立刻到後台 revoke。
- 不要把 `.env` 加進 git；`git status` 看到 `.env` 就是設定錯了。

## 檔案

| 檔案 | 用途 |
|---|---|
| `index.html` / `style.css` / `app.js` | 前端 |
| `manifest.webmanifest` / `sw.js` / `icons/` | PWA 設定、離線殼層（不快取任何 API 請求）、app icon |
| `files.js` | 自動產生檔案：提示詞、解析回覆中的檔案區塊、產生 .docx（docx）與 .xlsx（SheetJS） |
| `slides.js` | 簡報的 PPTX 版面（PptxGenJS） |
| `server.js` | 本機模式的靜態伺服器 + API proxy |
| `worker/` | Cloudflare 中繼伺服器（Worker + Durable Object），部署教學在 `worker/README.md` |
| `vendor/` | marked、DOMPurify、pdf.js、mammoth、SheetJS、PptxGenJS、docx（授權見 `vendor/licenses/`） |
