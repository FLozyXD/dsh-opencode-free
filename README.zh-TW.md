# dsh-opencode-free

[English](README.md) | **繁體中文**

[![npm](https://img.shields.io/npm/v/dsh-opencode-free)](https://www.npmjs.com/package/dsh-opencode-free)
[![CI](https://github.com/x5427876/dsh-opencode-free/actions/workflows/ci.yml/badge.svg)](https://github.com/x5427876/dsh-opencode-free/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

在 DeepSeek Harness（DSH）中使用 [OpenCode Zen](https://opencode.ai/docs/providers)
免費模型，不必安裝 OpenCode，也不必另外架設伺服器。預設匿名使用；若本機有 OpenCode
帳號，可從插件詳情頁列出並唯讀選取帳號、查看其今日（約莫斯科時間 03:00 起）與
30 天用量及額度計量，也可設定選用的 Zen API key。

> [!IMPORTANT]
> **匿名路徑盡力而為，隨時可能失效。** Zen 文件寫明 *Free-tier chat models require OpenCode*
> （[Zen 文件〈Endpoints〉](https://opencode.ai/docs/zen)），而本插件不是 OpenCode。
> OpenCode [服務條款](https://opencode.ai/legal/terms-of-service)（2026-11-25 生效）
> 也把使用限於 *your own internal use*，並排除 OpenCode 未合理預期的用途。請自行閱讀兩者，
> 判斷這種用法是否適合你的情況。
> 穩定的替代方案是 Zen API key：其他客戶端**只能用付費模型**，費用記在你的帳戶；
> 請見〈[選用 API key](#選用-api-key)〉。

- **匿名層可用：** Zen 免費層依請求內容判斷（工具宣告、`<env>` 區塊、TLS 密碼套件清單），
  不只看標頭。插件會調整匿名請求以符合這些條件；請見
  [免費層檢查什麼](docs/free-tier-gate.zh-TW.md)，內含標註日期的實測。
- **沒有內建模型清單：** 選單跟隨 Zen 官方模型清單：對話模型且所有已宣告價格皆為零。
  更新採惰性觸發，更新失敗時保留上一份可用清單。可在詳情頁隱藏個別模型。
- **帳號選取與用量：** 詳情頁以唯讀方式列出本機 OpenCode OAuth 帳號，在插件設定中選取
  （不寫入 OpenCode 資料庫），並顯示各帳號今日（約 03:00 MSK 起）與 30 天 token
  用量；上游有回報時也顯示預算／Go 額度計量，免費層沒有額度 API 時會如實標示。
  **檢查額度**會對每個可用帳號送出一次最小請求，顯示哪些帳號仍能回答、哪些回報額度用盡，
  以及檢查時看到的公開 IP。
- **DSH 原生整合：** 模型出現在 **OpenCode Zen Free** 下，支援串流、推理、工具呼叫、
  用量與取消請求。
- **可用性檢查：** 詳情頁提供探測結果與延遲；額度限制與准入拒絕不會移除模型。
- **一個版本對一個 DSH：** 每個插件版本只支援一個 DSH 版本。

> [!WARNING]
> 這是非官方插件，與 OpenCode 或 DeepSeek 官方無關。匿名請求由本插件送出 OpenCode CLI
> 格式的身份欄位，並非由官方 CLI 發出。上游不保證第三方存取，隨時可能因規則變動而失效。同一出口 IP 的呼叫者
> 共用匿名額度。
>
> 插件以 DSH 的權限執行，並針對 Zen inference 端點包裝行程層級的 HTTP 入口。
> 安裝前請閱讀〈[安全與限制](#安全與限制)〉及 DSH 的
> [安全說明](https://github.com/deepseek-ai/deepseek-harness/blob/master/SAFETY.md)。

## 快速開始

### 環境需求

| 項目 | 版本 |
|---|---|
| DeepSeek Harness | `0.4.0-rc.2`（必須完全相同） |
| Node.js | `^22.19.0` 或 `>=24.0.0` |

每個插件版本只支援一個 DSH 版本。四個執行期 peer 依賴都是必要的，請勿忽略
peer dependency 警告。舊版對應的 DSH 請看該版的
[GitHub Release](https://github.com/x5427876/dsh-opencode-free/releases)，或執行
`npm view dsh-opencode-free@<版本> peerDependencies`。

### 安裝

先確認 DSH 版本，再安裝固定版本的套件：

```sh
dsh --version
dsh plugin --profile web add dsh-opencode-free@0.12.0
```

請將 `web` 換成你的目標 profile。若已安裝，請改用下方的更新指令，不要重複新增。

檢查套件與合成後的設定：

```sh
dsh plugin --profile web list dsh-opencode-free --depth 0
dsh --profile web --dump-config | grep -cE '^[[:space:]]*- id: opencode-free$'
```

套件應出現一次，計數應為 `1`。不要單獨執行 `--dump-config`：完整輸出會印出
插件設定，包括你設定的 `config.apiKey`。重啟 DSH（或等待 HMR 重載），
再從 **OpenCode Zen Free** 選擇模型。

### 更新或移除

```sh
dsh plugin --profile web update dsh-opencode-free
dsh plugin --profile web remove dsh-opencode-free
```

## 使用方式

更新間隔、探測結果、快取復原與 key 驗證方式，請見[使用指南](docs/usage.zh-TW.md)。

模型選單顯示當前目錄，不採用固定模型清單。上下文大小、圖片支援與推理等級取自
各模型已發布的資料；但 `deepseek-v4.1-flash-free` 的免費後端會在提示超過約 330,000 token 時拒絕，
因此其上下文視窗由本機覆寫為 330,000 token，並將輸出上限由本機提高為 128,000 token
（官方目錄列為 32,000）。更新失敗時保留快取；沒有快取時，退回 pi-ai 內建的模型集。

詳情頁也提供本機 OpenCode 帳號區塊。選取帳號（或**自動**）只會寫入本插件的
`openCodeAccountId` 設定，不會在 OpenCode 內切換帳號，也不會編輯 `opencode.db`。
每個列出的帳號會顯示今日用量（自 00:00 UTC，約 03:00 MSK 起；免費層確切重置時間
未公開）與來自 OpenCode Console 的 30 天 token 用量，以及上游提供時的額度計量；
兩者取自同一份用量匯出。每個帳號的實際費用會換成估算節省金額：DeepSeek 模型按
各 UTC 用量日適用的 DeepSeek API 官方價格計價（當日高峰與離峰時段取平均），其餘零成本 token 按同款模型的 Zen 付費公開價計價；
沒有參考價格的 token 不計入總額。帳號清單下方
另有所有帳號今日與最近 30 天的用量與節省合計。帳號資料快取 5 分鐘，按**重新整理用量**可
再次抓取；免費層帳號沒有上游額度 API，會顯示無額度資料的提示。**檢查額度**直接詢問推理端點：
對每個可用帳號送出恰好一次最小請求（16 個輸出 token，不重試也不切換通道），
並標示**額度正常**、**額度用盡**或**檢查失敗**及原因。每次執行也會從
`opencode.ai/cdn-cgi/trace` 查詢一次公開出口 IP（不帶帳號憑證），並顯示在實際執行檢查的
帳號旁；查詢失敗時只省略 IP。只有按下按鈕才會消耗推理額度；開啟或重新整理面板不會；
各帳號上次的判定、檢查時間與 IP 會保留，並隨之後的用量重新整理一起顯示。
使用本機 OpenCode 帳號的正常請求若收到 429，插件會另行恢復：先用新的 session 重試一次，
再視需要檢查並切換到其他健康的本機帳號（預設開啟；詳見[使用指南](docs/usage.zh-TW.md)的
「收到 429 時的自動恢復」一節）。

在插件詳情頁啟用或隱藏模型，並按「立即探測」檢查可用性。讀取模型清單時，
每天也會自動觸發一輪檢查。**檢查會送出真實推理請求並消耗額度**，逐一詢問已啟用
的模型。結果會保留至重啟之後。

只有目錄下架或上游明確表示模型不可用時，才會移除模型；准入拒絕、額度用完、key
無效與網路失敗都屬於無法判定。更新、移除與快取行為詳見
[模型目錄判定規則](docs/adr/0002-catalogue-source-of-truth.md)。

## 選用 API key

優先順序：插件 `config.apiKey` → 環境變數 `OPENCODE_API_KEY` → 本機選取的 OpenCode
帳號（唯讀；`openCodeAccountId` 留空時為作用中帳號）→ 匿名 `public`。帳號沿用預設開啟；
在插件設定加上 `useOpenCodeAccount: false` 可略過。插件沒有自己的登入流程，不會寫入
OpenCode 的憑證資料庫，也不會自動切換付費模型。憑證只改變驗證身份與額度，不改變模型
清單，也不保證能存取已不可用的模型。

本機帳號備援只會以唯讀方式讀取 OpenCode `opencode.db` 中所選的 `opencode` OAuth 憑證
（自動模式為作用中的憑證），且僅在未過期時使用；明確選取的帳號若缺少、過期或無法讀取，
會退回匿名 `public`，不會改用其他本機帳號。OpenCode 帳號請求與匿名請求使用相同的
免費層請求調整，並加上 OpenCode 要求的系統提示語句。上述明確選取規則的唯一例外，
是使用本機 OpenCode 帳號時實際收到 429 且開啟 `autoSwitchAccount`：插件可能切換到其他
健康的本機帳號、把選擇寫入 `openCodeAccountId`，再重試該請求。

Zen 對 OpenCode 以外的客戶端只提供付費模型，費用記在 key 所屬帳戶
（[Zen 文件〈Endpoints〉](https://opencode.ai/docs/zen)）。key 是匿名路徑的穩定付費替代，
不是從 OpenCode 以外使用免費模型的方法。

Desktop 請在目標 profile 的 `cordis.patch.yml` 設定 key，不要依賴 shell 環境：

```yaml
- id: opencode-free
  name: dsh-opencode-free
  config:
    apiKey: <your Zen key>
    # useOpenCodeAccount: false  # 選用：略過本機 OpenCode 帳號
    # autoSwitchAccount: false  # 選用：保留 session 重試，停用帳號切換
```

修改設定後請重載 DSH。妥善保管 key 與設定檔，不要附在問題回報中。

## 運作原理

實作依據來自維護者分析 OpenCode CLI 原始碼與驗證請求的結果。插件透過 DSH 的
`PiAiAdapter` 註冊 `opencode-zen-free` provider，再以 pi-ai 傳輸層直接呼叫
`https://opencode.ai/inference/openai/v1`。工具仍由 DSH 執行。

匿名請求帶有 OpenCode CLI 身份標頭、時間編碼的 session ID、串流設定，以及具有
實質內容的 `read` 與 `bash` 工具宣告。上游最小准入規則尚未完整驗證，也可能改變。
來源與證據界限詳見[協定分析紀錄](docs/protocol-notes.md)。

### 模型請求有哪些改動

以下調整適用於匿名請求與本機 OpenCode 帳號請求；明確的 API key（`sk-...`）保留原本的工具與提示。

| 調整 | 模型看到的差異 |
|---|---|
| Windows shell | DSH 的 `pwsh` 以 `bash` 呈現，回傳呼叫再還原為 `pwsh`。讀檔與 shell 參數名稱會轉換，但保留宿主限制。 |
| 缺少工具 | 缺少 `read`／`shell` 時，補上僅供准入的宣告，不增加執行能力；不存在的工具呼叫會在交給宿主前拒絕。保留呼叫端明確指定的工具選擇。 |
| 上下文壓縮 | DSH 0.4.0-rc.2 以一般對話請求（含工具與歷史）送出檢查點請求，套用一般匿名工具、身份與環境調整，保留其檢查點指示。較舊、符合條件的無工具摘要請求仍改用 OpenCode 風格的摘要系統提示。 |
| 帳號提示 | 本機作用中的 OpenCode 帳號請求會加入一次 OpenCode 系統提示語句；匿名與明確 API key 請求不會加入。 |

工具說明與准入宣告會增加 token。DSH 的檢查點壓縮保留對話前綴與工具，並在最後一則
使用者訊息加入摘要指示；較舊的無工具摘要請求則取代系統提示的 token。相同工具組合的
工具與歷史改寫維持穩定前綴，但切換匿名與帶 key 存取會改變前綴。上下文壓縮是獨立請求。

## 安全與限制

- **行程層級攔截：** 包裝 `globalThis.fetch` 與 `node:http(s)` 的 `request`／`get`，
  僅限 Zen inference 的 HTTPS origin 及 `/inference/openai/v1` 路徑與子路徑。同一行程內
  其他插件呼叫該端點時，也會套用身份標頭。
- **Profile 依賴：** 詳情頁路由需要 `webServer` 服務，內建的 `headless` profile
  不提供這項服務。
- **帳號用量請求：** 帳號面板由主機唯讀讀取 OpenCode OAuth 中介資料與權杖，只會把所選
  帳號的權杖送往 `opencode.ai` 的 Console／Go 用量端點，並快取 5 分鐘的今日與 30 天
  加總非機密結果；不會把 access／refresh 權杖或上游原始內容送回瀏覽器。權杖更新由
  OpenCode 負責，過期權杖會略過。節省金額估算也會讀取 Zen 的公開模型清單，不帶帳號
  憑證；DeepSeek 模型則使用插件內建的官方價。**檢查額度**按鈕另外會以每個可用帳號的權杖向推理端點
  送出一次最小推論請求，且只在按下時送出。每次執行也會不帶憑證向
  `opencode.ai/cdn-cgi/trace` 查詢一次公開出口 IP；只保留與回傳判定、白名單原因、HTTP
  狀態與（取得時的）IP，不包含權杖或上游原始內容。
- **除錯隱私：** `DSH_OPENCODE_FREE_DEBUG=1` 可啟用診斷。記錄只標示憑證種類
  （`anonymous` 或 `key`），不含任何片段；上游拒絕只記錄狀態、閘門標記與錯誤代碼，
  不記錄其文字。請求與 session 識別碼仍會出現，請不要公開原始記錄。
- **驗證範圍：** 相容性驗證結果不存放在儲存庫：結果取決於環境、版本、時間與共用的
  匿名額度。需要目前的證據時，請依[相容性驗證指南](docs/compat-run.md)自行執行。
  headless 驗證不涵蓋 Web、Desktop 與上下文壓縮。

## 疑難排解

| 狀況 | 建議處理方式 |
|---|---|
| 插件未載入 | 確認 DSH 精確版本、必要 peer 依賴、目標 profile 與 `webServer` 服務。 |
| `403 FreeTierError … only be used from within OpenCode` | 上游拒絕准入，單憑此訊息無法判定是 IP 限制、key 無效或模型下架。重裝不能修復准入規則。 |
| 灰色「未測到」 | 本輪無法判定，不代表模型已下架。先閱讀橫幅原因，再決定是否重試探測。 |
| HTTP `200` 但沒有回覆 | HTTP 成功不等於回覆完成。請嘗試其他模型，並保留模型 ID 與已去敏的錯誤供診斷。 |
| 帳號區塊顯示無額度資料 | 免費層沒有公開每日額度 API，此提示屬正常；Go／預算計量只在 Console 回報時顯示。 |
| 帳號用量不可用 | 檢查 `opencode.ai` 連線與本機帳號權杖是否過期；OpenCode 更新權杖後按**重新整理用量**。 |
| 同一對話持續 429，但**檢查額度**顯示正常 | 本機 OpenCode 帳號的 429 可能只綁定該對話的 Zen session。插件會更換 session，若仍失敗且未停用 `autoSwitchAccount`，會檢查並切換到其他可用的本機帳號。重啟 DSH 只會清掉行程內的 session 對應，不是此恢復機制的前提。 |

請透過 [GitHub Issues](https://github.com/x5427876/dsh-opencode-free/issues)
回報問題，附上插件與 DSH 版本、作業系統、profile 及去敏後的錯誤。
不要張貼 key、原始記錄或對話內容。

## 開發

依任務尋找指南，請見[文件索引](docs/README.zh-TW.md)。
貢獻前請閱讀[工程標準](docs/standards.md)與[已知差距](docs/standards-gap.md)。
請修改 `src/`；`lib/` 是產生的檔案。

```sh
pnpm install
pnpm run check  # 本地連結、型別檢查、建置、離線測試與打包
```

預設測試使用 fixture 與暫存的 `DSH_HOME`，不連網，也不消耗推理額度。
實際連線檢查獨立執行，必須取得明確授權：

- 用一則訊息驗證設定的路徑，請見[使用指南](docs/usage.zh-TW.md#驗證設定的路徑)。
- 真實宿主驗證與退出碼定義，請見[相容性驗證指南](docs/compat-run.md)。
- 版本歷史與 Agent 安裝流程，請見 [GitHub Releases](https://github.com/x5427876/dsh-opencode-free/releases) 與 [AGENTS.md](AGENTS.md)。

## 授權

[MIT](LICENSE)。
