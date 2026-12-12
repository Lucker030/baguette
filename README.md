# baguette

<img src="build/icon-preview.png" alt="baguette icon" width="96" align="right">

把多個 AI CLI 放在同一個視窗裡用分頁開的 Windows 桌面 App。

## 支援的 AI

| | Windows 版 | WSL 版 |
|---|---|---|
| Claude Code | ✅ | ✅ |
| Codex | ✅ | ✅ |
| GitHub Copilot | ✅ | ✅ |
| Antigravity（`agy`） | ✅ | ✅ |
| 一般終端 | PowerShell | WSL bash |

- 裝在 Windows 或 WSL 都會自動偵測；官方安裝程式、npm、pnpm、bun、Volta、Scoop、winget 裝的都找得到。
- 兩邊都有裝時，可在「設定 → CLI 執行環境」選要用哪一版。

## 功能

- **分頁與介面** — 真正的終端，可分組、拖曳排序、改名，側欄 ↻ 一鍵接續重啟；重開 App 會接回上次的對話。提供快速命令列（`Ctrl+K`）、精簡頂欄與底部狀態列。
- **終端外觀客製化** — 可自訂終端字體大小與字型、切換配色主題（GitHub Dark / Tokyo Night / Nord / 純黑），並支援自訂背景圖片、不透明度與模糊度。
- **多帳號** — Claude、Codex、Copilot 支援多帳號隔離與切換；Antigravity（`agy`）支援 Windows 認證管理員單槽加密快照切換（同一時間一組帳號作用）。
- **提醒與系統匣** — 背景分頁跑完或在等你確認時，側欄亮黃點並跳 Windows 通知；關掉視窗可縮到系統匣讓 session 繼續跑。
- **Skills 庫** — 統一管理 `~/.agents/skills`（並相容 `~/.claude/skills` 與專案 skills），支援線上檢視／編輯／刪除 `SKILL.md` 並一鍵分發到各 AI CLI。
- **AI 排程工作** — 支援一次性、定時、每日與 5 欄 Cron 排程，到點自動開分頁或重用分頁送出提示詞／指令，並可透過 MCP 管理。
- **AI 管理分頁與本機／遠端 PowerShell** — AI 可透過 MCP 讀寫所有分頁、非同步派發（`wait: false` + `wait_any` + 增量 `log`）、改名、移群組、切換模型／帳號／唯讀模式、執行本機或遠端 PowerShell，以及跨機加密傳檔。
- **內網裝置與 Antigravity 官方遠端轉接** — 內網 6 位數配對碼加密連線互控與 Skills 三方合併同步；另支援一鍵啟用 Antigravity 官方 `remote-control` 中繼從外部網路控制。
- **節點連線（baguette-link）** — 內網其他機器（含 headless Linux VM）的 Claude Code 透過 MCP 把工作交給這裡的分頁：`list_tabs` → `send` → `get_result`，非同步不會 timeout。雙向 TLS + 指紋固定、配對碼 + GUI 核准、每台裝置獨立 token 可個別撤銷；權限以帳號為單位、預設全關，競賽帳號寫死不開放。只在選定的內網介面上開放。協定見 [`docs/link-protocol.md`](docs/link-protocol.md)。
- **Session 同步與自動更新** — 支援匯出／匯入分頁與 Claude 對話紀錄，並從 GitHub Releases 自動檢查與一鍵更新。

## 安裝

到 [Releases](../../releases) 下載 `baguette-Setup-<版本>.exe` 執行即可。

### 節點（baguette-link）

同一個 Release 裡有 `baguette-link-<os>-<arch>`（Linux amd64/arm64、Windows amd64、macOS arm64）和 `SHA256SUMS`。單一執行檔，不需要 Node：

```sh
curl -LO https://github.com/Lucker030/baguette/releases/latest/download/baguette-link-linux-amd64
sha256sum -c --ignore-missing <(curl -sL https://github.com/Lucker030/baguette/releases/latest/download/SHA256SUMS)
install -m 755 baguette-link-linux-amd64 ~/.local/bin/baguette-link
baguette-link pair      # baguette → 內網裝置 會跳出配對碼，輸入後按「核准」
```

配對完會自動 `claude mcp add --scope user baguette -- baguette-link mcp --as baguette`。接著在 baguette 勾選這台可用的帳號；要免確認可在節點的 `settings.json` 加 `"mcp__baguette__*"`。其他指令：`status`、`unpair`、`update`。

一台節點可以配對多台 baguette，每台是獨立的 MCP server，各自撤銷：

```sh
baguette-link pair --host 192.168.0.121 --as baguette-main   # 主電腦
baguette-link pair --host 192.168.0.124 --as baguette-idle   # 閒置電腦
baguette-link status                                         # 兩台都列出來
```

工具就是 `mcp__baguette-main__send`、`mcp__baguette-idle__send`……，allowlist 各加一行 `"mcp__baguette-main__*"`、`"mcp__baguette-idle__*"`。

**從 Claude Duet 用**：節點的 Claude Code 開 Remote Control 常駐，Duet 連到那個 session，就能用上面的工具叫內網每一台 baguette 裡的分頁。任務是非同步的（`send` 立刻回 task_id，之後 `get_result`），長任務不會讓 Duet 那邊卡住。

## 開發

```sh
npm install
npm run dev     # 開發模式
npm test        # 測試
npm run dist    # 打包安裝檔到 release/
```

發新版：改 `package.json` 的 `version`，commit 後推 `v<版本>` tag，GitHub Actions 會自動建置並發布。
