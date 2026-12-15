# 技术方案设计文档：Antigravity 实时语音模式历史字幕插件（`agy-powertools-mods-voice-history`）

> 版本：v1.0  
> 目标客户端：Google Antigravity 2.0 桌面端（实测版本 `2.40.0`，Windows）  
> 共存基线：`agy-powertools` v2.20.6（完全隔离、零修改）

---

## 1. 结论先行与总体选型

本项目采用 **「Antigravity 原生 Sidecar + 独立 CDP 并发附着 + Powertools 社区伴生插件规范」** 架构（插件 ID：`agy-powertools-mods-voice-history`）：

1. **为什么必须前端捕获**：实测与前端源码分析确认，Antigravity 原生实时语音界面（`[data-testid="live-docked-scroll"]`）是一个**单轮覆盖式提词器（Teleprompter）**——用户说完 700ms 后原节点淡出销毁，AI 回复结束后被下一轮用户语音替换；且纯对话轮次不会实时写入 `transcript.jsonl`。因此必须在前端渲染层通过受控作用域的 `MutationObserver` 实时捕获并归档。
2. **为什么选原生 Sidecar + 独立 CDP**：
   - Antigravity 2.0 原生支持插件目录下的 `sidecars/<name>/sidecar.json` 生命周期托管；
   - 本机实测验证，Electron 的本地 CDP 调试端口（`%APPDATA%\Antigravity\DevToolsActivePort`）允许**多个独立 WebSocket 客户端并发附着到同一主窗口 Target**，与 `agy-powertools` 零冲突、零互干扰；
   - 无需修改 `app.asar`、无需改动 `agy-powertools/` 任何文件，且可通过插件开关与卸载脚本完全可逆地启停/移除。
3. **关键抗脆弱设计**：
   - 采用 **3 级字幕定位策略**（语义 `data-testid` → ARIA/结构启发式回退 → 手动点选容器重绑定）；
   - 结合 **DOM 节点身份追踪（`WeakMap` Token）+ 文本相似度/前缀合并 + 角色切换/打断感知 + 静默超时封口** 实现低噪、无碎片、抗改写的流式归档算法；
   - 严格使用 `document.createElement` / `textContent` 构建全部界面，禁用 `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`eval`。

---

## 2. 候选接入方案对比与取舍

| 评估维度 | 方案 A：原生 Sidecar + 独立 CDP 伴生插件（**推荐**） | 方案 B：外部独立 Node 守护进程 + CDP | 方案 C：仅 Sidecar Aux Pane Web UI（不注入主窗口） | 方案 D：修补 `app.asar` 或 Hook `agy-powertools` |
| :--- | :--- | :--- | :--- | :--- |
| **实时 DOM 捕获能力** | 支持，直接在主窗口运行受控 `MutationObserver` | 支持 | **不支持**（Aux Pane 为独立跨域 `iframe`，无法访问主窗口 DOM） | 支持 |
| **侵入性与安全红线** | **零侵入**，符合 `COMPANION_PLUGINS.md` 与安全红线 | 零侵入 | 零侵入 | **违反红线**（破坏本体或 Powertools SHA-256 校验） |
| **进程生命周期管理** | 由 Antigravity 原生 Sidecar 托管，启停/卸载自动清理 | 需外部开机自启脚本，易留孤儿进程 | 原生托管 | 随客户端 |
| **与 `agy-powertools` 共存** | 独立插件目录、独立 CDP 连接、独立 `Runtime.addBinding`、独立 `.ptmod-voice-history-*` 命名空间，实测兼容 | 共存可行，但不在 Powertools 伴生插件目录体系内 | 共存 | 冲突严重 |
| **版本升级抗脆弱性** | 高（3 级选择器 + 失效告警 + 应急手动重绑） | 高 | 中 | 极低（每次客户端/Powertools 更新即失效） |
| **前提依赖** | 客户端开启远程调试端口（本机已有 `agy-powertools` 时默认开启；无端口时由 Aux Pane 与 README 提示启动参数） | 同左 | 无 | 无 |

**取舍结论**：选择 **方案 A**，并附带轻量级 Aux Pane 状态页（`has_web_ui: true`）用于展示连接状态、私有缓存统计与缺失调试端口时的诊断指引（不篡改系统快捷方式，避免与 `agy-powertools` 的 launcher 修复逻辑竞争）。

---

## 3. 实时语音模式 DOM 测绘结论（实测 Antigravity `2.40.0`）

通过只读分析本地运行中的 Antigravity 主窗口前端包（`http://127.0.0.1:<port>/main.js`）与实时 DOM 环境，测绘结果如下：

### 3.1 关键容器与节点结构

```text
[data-testid="voice-teleprompter-slot"]   (data-leaving="false|true", class 含 agy-live-dock-slot)
  └─ section[data-testid="live-docked"]   (aria-label="Live" | "Voice mode", data-collapsed="false|true")
       ├─ [data-testid="voice-call-controls"]   (顶部控制条，禁止遮挡)
       │    ├─ [data-testid="live-turn-speaker"] (data-speaker="you" | "agent")
       │    └─ [data-testid="voice-call-collapse"] / [data-testid="voice-call-end"] / ...
       └─ [data-testid="live-docked-replies"]
            └─ [data-testid="live-docked-scroll"] (aria-live="polite|off"，实时字幕渲染区)
                 ├─ 状态 1（用户说话/刚说完 700ms 内）：
                 │    div[data-testid="live-user-turn"][data-leaving="false|true"] > p
                 ├─ 状态 2（AI 语音回复）：
                 │    div[data-testid="live-agent-turn"]
                 │      ├─ p[data-testid="live-lead"] > span* (逐词/空白 token 增量显现)
                 │      └─ p[data-testid="live-body"] > span* (后续句子段落)
                 └─ 状态 3（等待/空闲占位，应忽略）：
                      p ("Thinking ..." / "Listening. Ask anything." / 重连提示)
```

### 3.2 测绘发现的 4 个关键工程细节

1. **单轮覆盖根因**：原生渲染函数 `xVd` 根据最新一轮用户说话与 AI 回复进行三选一互斥渲染（`live-user-turn` / `live-agent-turn` / 占位提示）。用户停止说话后，原 `live-user-turn` 仅保留 **700ms**（`data-leaving="true"` 淡出）即被替换为 `"Thinking"` 或 AI 回复。
2. **React Key 与节点身份**：原生 UI 对每个用户轮次使用 `key="u<seq>"`，对每个 AI 轮次使用 `key="v<seq>"`。因此在同一轮内，外层容器 DOM 引用保持不变；切到新一轮时必然挂载新的 DOM 节点。这为我们提供了极其可靠的轮次边界信号。
3. **AI 字幕逐词增量（`spokenChars`）**：`live-agent-turn` 内部按句子拆分为 `<p data-testid="live-lead">` 与 `<p data-testid="live-body">`，每个词与空白符都是独立 `<span>`，随音频播放进度逐步追加。直接按 `<p>` 收集 `textContent` 并用 `\n` 连接，可完整保留中英文混排空格与分段。
4. **原生折叠卸载现象**：点击原生卡片的折叠按钮后，约 300ms 后 `live-docked-scroll` 会被暂时卸载（`live-docked[data-collapsed="true"]`）。插件必须区分「原生字幕已折叠」与「选择器失效告警」，避免误报。

### 3.3 三级选择器容错策略

- **Tier 1（主锚点，稳定语义属性）**：
  - 外壳：`[data-testid="live-docked"]`
  - 滚动字幕区：`[data-testid="live-docked-scroll"]`
  - 轮次与角色：`[data-testid="live-user-turn"]`（角色 `user`）、`[data-testid="live-agent-turn"]`（角色 `ai`），辅以 `[data-testid="live-turn-speaker"][data-speaker]`。
- **Tier 2（ARIA 与结构启发式回退）**：
  - 当 Tier 1 缺失但检测到 `section[aria-label="Live"], section[aria-label="Voice mode"]` 或 `[role="group"][aria-label*="Voice"], [role="group"][aria-label*="Live"]` 时，定位其内带 `aria-live` 或可滚动文本容器，并依据 `[data-speaker="you"|"agent"]` 推断角色；无法推断时显式回退为 `unknown`（界面标注「未知角色」）。
- **Tier 3（选择器失效告警 + 手动点选重绑）**：
  - 若检测到语音会话处于激活态（如存在 `[data-testid="voice-call-controls"]`、`[data-testid="voice-end-button"]` 或处于激活态的 `[data-testid="voice-live-pill"]`，且非折叠态），但连续 3 秒未命中 Tier 1/2 字幕容器，状态栏切换为 **红色「选择器失效告警」**，并允许用户点击「重绑容器」在页面上点选任意字幕元素作为临时自定义容器。

---

## 4. 流式字幕去重与归档算法设计（`lib/stream-engine.mjs`）

将流式合并引擎抽离为**零 DOM 依赖的纯状态机模块**（同时服务于浏览器端与 Node 单元测试）：

1. **输入快照**：`{ role, text, leaving, nodeToken, now }`，其中 `nodeToken` 由浏览器端 `WeakMap<Element, number>` 分配。
2. **噪声过滤**：剔除空白文本及原生占位文案（`Listening. Ask anything.`、`Thinking`、`Connecting...`、`Reconnecting...`、`Nothing said yet` 等）。
3. **更新与切分规则**：
   - **同节点更新**（`active && !active.finalized && active.nodeToken === nodeToken && active.role === role`）：
     - 就地更新当前条目文本，支持逐字增长与 ASR 中间态纠错（如「伊心模型」→「伊辛模型」）；
     - 淡出保护：若 `leaving === true` 且新文本只是旧文本的截断前缀，保留更长文本，防止退场闪烁丢字；
     - 若 `leaving === true`，保留最终文本后标记 `finalized = true`。
   - **角色切换 / 打断（Barge-in）**（`active && active.role !== role`）：
     - 立即封口上一轮；若上一轮为 `ai` 且在 1.2s 内仍在流式输出时被 `user` 接管，为上一轮附加 `interrupted: true` 标记（界面展示轻量「已打断」标签）；
     - 立即开启新一轮条目。
   - **同角色换节点（防重复 vs 连续发言判定）**：
     - 若与上一条文本完全一致（4s 内），或新文本是上一条的前缀延续/高相似修正（2.5s 内、字符重叠度 ≥ 0.65 且非显著新句），视为 React 重渲染或折叠恢复引起的重复，**合并更新而非重复追加**；
     - 否则视为用户的连续新一轮发言，封口上一条并创建新条目。
   - **容器清空 / 静默封口**：
     - 字幕区切回 `Thinking` / `Listening` 或节点移除时，立即同步 flush 最后一次文本快照并封口；
     - 连续 4 秒无变更时触发静默自动封口，保证 Tier 2/3 模式下也能稳定切分轮次。
4. **节流与同步刷新**：
   - 正常流式突变采用 `80ms` 节流合并渲染，避免高频重排；
   - 一旦 `MutationObserver` 监测到 `removedNodes`（轮次切换/打断瞬间），在节点文本销毁前读取缓存并立即同步 flush。

---

## 5. 主题适配、布局隔离与性能控制

1. **视觉与主题自适应**：
   - 仅使用独立前缀 `.ptmod-voice-history-*` 与根节点 `#ptmod-voice-history-root`，避免与原生及 `agy-powertools` 冲突；
   - 样式全部引用实测存在的语义 CSS 变量：`--card`、`--background`、`--sidebar`、`--border`、`--card-border`、`--foreground`、`--secondary`、`--secondary-foreground`、`--muted-foreground`、`--primary`、`--success`、`--warning`、`--error`；
   - 绝不触碰 `[data-agy-management-page]`、`[data-testid="voice-call-controls"]` 等原生及 Powertools 区域。
2. **默认位置与防遮挡**：
   - 默认停靠于视口右上角安全区（`top: 56px; right: 20px; width: 360px`），远离底部原生语音控制条与输入框；
   - 未进入语音模式且当前会话无历史记录时，默认折叠为极简小巧的悬浮胶囊；一旦进入语音模式自动展开（可随时手动折叠或拖拽至任意位置，位置受视口边界钳制）。
3. **长时运行内存与 CPU 控制（10 分钟+ 稳定性）**：
   - **两级监听机制**：未进入语音模式时，仅以 `1000ms` 低频检查语音容器是否出现，**不**在 `document.body` 上挂全局 `characterData` 监听；进入语音模式后才将 `MutationObserver` 精确挂载到 `[data-testid="live-docked-scroll"]`（或其父级 `[data-testid="live-docked"]`）；退出语音模式立即 `disconnect()`；
   - 单会话历史上限 500 条（FIFO 裁剪），节点增量复用，避免长对话 DOM 膨胀。

---

## 6. 目录结构与安装卸载机制

```text
~/.gemini/config/plugins/agy-powertools-mods-voice-history/   # 独立伴生插件安装目录
├── plugin.json                                                # 标准插件与伴生插件清单
├── sidecars/voice-history/
│   ├── sidecar.json                                           # Antigravity 原生 Sidecar 配置
│   └── main.mjs                                               # Sidecar 主进程
├── lib/
│   ├── paths.mjs                                              # 路径与 DevToolsActivePort 解析
│   ├── cdp-host.mjs                                           # CDP 多窗口附着、自愈与私有存储桥
│   ├── runtime-control.mjs                                    # 本地健康检查与卸载前优雅停机接口
│   ├── session-store.mjs                                      # 会话历史与设置原子持久化
│   ├── sidecar-ui.mjs                                         # Aux Pane 状态与排障页面
│   ├── stream-engine.mjs                                      # 流式去重与轮次切分纯算法引擎
│   └── renderer-client.js                                     # 注入渲染层的前端脚本（零 innerHTML）
└── assets/logo.svg

~/.gemini/antigravity/plugin_data/agy-powertools-mods-voice-history/  # 私有数据目录
├── settings.json                                              # 面板偏好设置（字体/透明度/位置等）
├── sessions/<conversationId>.json                             # 按会话 ID 缓存的语音历史
└── runtime/<pid>-<uuid>.json                                  # 运行期控制句柄（退出时自动清理）
```

- **安装（`install.ps1` / `node scripts/install.mjs`）**：将构建文件安全复制到 `~/.gemini/config/plugins/agy-powertools-mods-voice-history/`（并将已解析的本机 Node 路径写入安装副本的 `sidecar.json` 以防非标准 PATH 丢失），**绝不修改 `agy-powertools/` 及客户端安装目录**。
- **启用/停用**：可在 Antigravity「自定义/插件」面板开关，或在 Powertools「插件的插件」列表中查看；也可在面板内一键暂停监听。
- **卸载（`uninstall.ps1` / `node scripts/uninstall.mjs`）**：通过 `runtime-control` 优雅通知 Sidecar 停止并自动清除主窗口已注入 DOM，随后删除插件目录；默认同时清理私有数据目录（传 `--keep-data` 可保留历史字幕记录）。
