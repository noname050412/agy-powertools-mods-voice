# Antigravity 实时语音模式历史字幕插件（`agy-powertools-mods-voice-history`）

> 适用于 **Google Antigravity 2.0（Windows 桌面端）** 的社区伴生插件，解决原生实时语音模式（Live Voice Mode / Gemini Live）单轮覆盖式字幕导致无法边聊边回看前文的痛点。

---

## 核心特性

- **实时前端捕获，不依赖离线落盘**：在 Antigravity 进入实时语音模式时，自动将受控作用域的 `MutationObserver` 挂载至原生实时字幕容器（`[data-testid="live-docked-scroll"]`），实时捕获每一轮用户语音转写与 AI 回答。
- **多轮持久留痕与流式归档**：
  - 同一轮流式增长与 ASR 中间态纠错（如「伊心模型」→「伊辛模型」）自动就地更新，不拆碎片刷屏；
  - 轮次切换、静默停顿、打断（Barge-in）自动精准切分，并保留被打断前的 AI 半句回复与「已打断」标记；
  - 新发言覆盖原生界面时，历史框内所有历史轮次完整保留，按时间顺序自由滚动回看。
- **原生风格与零干扰交互**：
  - 自动复用 Antigravity 与 `agy-powertools` 语义 CSS 变量（`--card`、`--background`、`--border`、`--foreground`、`--muted-foreground`、`--primary`），无缝适配浅色/深色及自定义主题；
  - 非语音模式下默认收起为右上角极简悬浮胶囊，进入语音模式后自动展开；支持拖拽、缩放、折叠、智能自动滚动（上翻暂停、回到底部恢复）、搜索过滤、字体大小/透明度调节、一键清空与复制/导出 Markdown；
  - 按会话 ID（`conversationId`）自动缓存至本插件私有数据目录，刷新或退出语音模式后仍可回看。
- **版本升级抗脆弱与零侵入共存**：
  - 三级选择器容错策略（语义 `data-testid` → ARIA 结构回退 → 选择器失效告警 + 手动点选容器重绑定）；
  - 与 `agy-powertools` 并排安装于 `~/.gemini/config/plugins/`，独立 CDP 连接、独立命名空间（`.ptmod-voice-history-*`），**不修改 `app.asar`、不修改 `agy-powertools/` 任何文件、零 `innerHTML`/`eval`**。

---

## 目录结构

```text
.
├── DESIGN.md                        # 技术方案设计文档与 DOM 测绘结论
├── README.md                        # 使用、维护与卸载说明
├── LICENSE                          # MIT 许可证
├── package.json                     # 项目元信息与测试/安装脚本
├── plugin.json                      # Antigravity + Powertools 伴生插件清单
├── install.ps1 / uninstall.ps1      # Windows 一键安装与卸载脚本
├── assets/logo.svg                  # 插件图标
├── sidecars/voice-history/
│   ├── sidecar.json                 # Antigravity 原生 Sidecar 声明
│   └── main.mjs                     # Sidecar 后端主进程
├── lib/
│   ├── paths.mjs                    # 路径与 DevToolsActivePort 解析
│   ├── stream-engine.mjs            # 纯函数流式去重、纠错合并、打断与轮次切分算法
│   ├── session-store.mjs            # 按会话 ID 原子持久化与配置存储
│   ├── runtime-control.mjs          # 本地健康检查与卸载前优雅停机接口
│   ├── cdp-host.mjs                 # 独立 CDP 多窗口附着、自愈与存储桥
│   ├── sidecar-ui.mjs               # Sidecar Aux Pane 状态与诊断页
│   └── renderer-client.js           # 注入渲染层的安全前端面板与 MutationObserver
├── scripts/
│   ├── install.mjs                  # 安装脚本实现（支持热更新覆写）
│   └── uninstall.mjs                # 卸载脚本实现（停止进程 + 清理文件）
└── test/
    └── stream-engine.test.mjs       # 单元测试与前端安全红线静态扫描
```

---

## 安装、启用与卸载

### 前置条件

- Windows + Google Antigravity 2.0 桌面端
- Node.js `>= 22.13`
- Antigravity 已开启本地远程调试端口（`%APPDATA%\Antigravity\DevToolsActivePort` 存在；本机已安装 `agy-powertools` 时默认自动开启。如未安装 Powertools，请以 `Antigravity.exe --remote-debugging-port=9222` 启动客户端）

### 一键安装

在项目目录中执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

或使用 Node 直接安装：

```powershell
node .\scripts\install.mjs
```

安装完成后：
- 插件安装至：`C:\Users\<用户名>\.gemini\config\plugins\agy-powertools-mods-voice-history\`
- 私有数据存放于：`C:\Users\<用户名>\.gemini\antigravity\plugin_data\agy-powertools-mods-voice-history\`
- Antigravity 会自动发现并拉起 Sidecar（若右上角未在数秒内出现「语音历史」悬浮胶囊，重启一次 Antigravity 即可）。

### 启用与停用

- **临时暂停捕获**：点击悬浮面板标题栏的暂停图标，或在右侧 Sidecar 辅助面板（Voice History）中切换开关。
- **彻底停用/启用插件**：在 Antigravity「自定义 / 插件（Customizations -> Plugins）」页面中开关 `Live Voice History`。

### 完整卸载

完全移除插件及本地缓存数据：

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

若希望卸载插件但保留已捕获的语音历史记录：

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 --keep-data
```

卸载脚本会自动通知运行中的 Sidecar 优雅退出并清除主窗口已注入的 DOM 与样式，不会修改 `agy-powertools` 或 Antigravity 本体。如因 Windows 进程目录锁导致空目录残留，完全退出 Antigravity 后删除该目录即可。

---

## 实现原理与 DOM 选择器维护指南

### 运行时范围与隐私透明声明

- **本地读取路径**：`%APPDATA%\Antigravity\DevToolsActivePort`（获取本地调试端口）、本插件安装目录与本插件私有数据目录。
- **本地写入路径**：仅写入 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-voice-history/`（`settings.json`、`sessions/<conversationId>.json`、`runtime/*.json`）。
- **网络访问**：**零外网请求**。仅在 `127.0.0.1` 回环地址上连接 Antigravity 本地 CDP 调试接口与本地 Sidecar HTTP 状态页。
- **安全边界**：绝不读取 `agy-powertools` 凭据库、绝不修改 `app.asar`、绝不使用 `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `eval`。

### DOM 选择器位置（客户端升级维护入口）

所有实时语音 DOM 选择器集中在 [`lib/renderer-client.js`](lib/renderer-client.js) 的 `locateVoiceDom()` 与 `readCaptionSnapshot()` 函数中：

| 级别 | 锚点选择器 | 用途（实测 Antigravity `2.40.0`） |
| :--- | :--- | :--- |
| **Tier 1（主锚点）** | `[data-testid="live-docked"]` | 原生实时语音卡片外壳（含 `data-collapsed="true\|false"`） |
| **Tier 1（主锚点）** | `[data-testid="live-docked-scroll"]` | 实时字幕滚动容器（`MutationObserver` 精确挂载目标） |
| **Tier 1（主锚点）** | `[data-testid="live-user-turn"]` | 当前用户语音转写节点（`data-leaving="true"` 表示本轮收尾） |
| **Tier 1（主锚点）** | `[data-testid="live-agent-turn"]` | 当前 AI 语音回复节点（内含 `p[data-testid="live-lead\|live-body"] > span*`） |
| **Tier 1（辅助角色）** | `[data-testid="live-turn-speaker"][data-speaker]` | 说话人指示器（`you` / `agent`） |
| **Tier 2（ARIA 回退）** | `section[aria-label="Live"], section[aria-label="Voice mode"]` + `[aria-live]` | 主 `data-testid` 变更时的结构启发式回退；无法识别说话人时显式标注「未知角色」 |
| **Tier 3（应急重绑）** | 面板内「设置 → 手动点选字幕容器」或告警栏「重绑容器」 | 客户端大改版导致选择器失效时，无需改代码即可临时点选新容器恢复捕获 |

---

## 常见问题排查

1. **右上角没有出现「语音历史」胶囊**
   - 检查 `%APPDATA%\Antigravity\DevToolsActivePort` 是否存在；若不存在，说明 Antigravity 未带远程调试端口启动（可确认 `agy-powertools` 是否正常运行，或带 `--remote-debugging-port=9222` 启动 Antigravity）。
   - 打开 Antigravity 辅助面板的 `Voice History` 状态页，查看是否显示「已附着 · 正常」或具体错误原因。
2. **提示「原生字幕已折叠，展开原生卡片后恢复捕获」**
   - Antigravity 原生语音卡片折叠约 300ms 后会卸载 `live-docked-scroll` DOM。点击原生语音卡片的展开箭头即可自动恢复捕获。
3. **提示红色「选择器失效告警」**
   - 表示检测到正在进行语音通话，但 3 秒内未命中 Tier 1/2 字幕容器（可能因 Antigravity 升级改动了 `data-testid`）。可立即点击告警栏右侧的 **「重绑容器」** 按钮并在页面上点击字幕区域应急恢复，随后按上表更新 `lib/renderer-client.js`。

---

## 本地测试

运行单元测试与安全红线静态扫描：

```powershell
npm test
```
