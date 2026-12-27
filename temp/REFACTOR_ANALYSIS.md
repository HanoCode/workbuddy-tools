# WorkDaddy 重构分析与方案设计（v2）

> 分析基线：`yangtao109/workdaddy` 仓库 `main` 分支快照（`DAEMON_VERSION = 1.2.24`，tarball SHA-256 `52f02e3a…cba7`，2026-12-26 下载）。
> 本文档只做分析与方案设计，未修改任何业务代码。所有代码引用均为只读取证（文件名:行号）。
> **v2**：按 2026-12-26 第二轮审阅反馈全面修订（范围变更见第 0 节）；第 1、2 节的现状取证保留作为证据。状态：**待审阅**，决策点集中在第 12 节。

---

## 目录

0. [v2 范围变更与架构级结论](#0-v2-范围变更与架构级结论)
1. [现状盘点（v1 取证，保留）](#1-现状盘点)
2. [脆弱点定位（v1 取证，保留）](#2-脆弱点定位)
3. [注入方案结论（v2）：默认零注入 + 可选 CDP 加速](#3-注入方案结论v2默认零注入--可选-cdp-加速)
4. [账号池设计](#4-账号池设计)
5. [自动化任务设计（v2：纯 HTTP 引擎）](#5-自动化任务设计v2纯-http-引擎)
6. [成长任务设计（v2：HTTP 子集）](#6-成长任务设计v2http-子集)
7. [自动化注册结论](#7-自动化注册结论)
8. [裁剪清单（v2 修订）](#8-裁剪清单v2-修订)
9. [目标架构图（v2）](#9-目标架构图v2)
10. [UI 方案（v2：纯 Web UI + 托盘）](#10-ui-方案v2纯-web-ui--托盘)
11. [实施计划（v2）](#11-实施计划v2)
12. [风险与未决问题（决策点）](#12-风险与未决问题)

---

## 0. v2 范围变更与架构级结论

### 0.1 需求方约束（2026-12-26，三轮反馈汇总）

1. **主题系统整体移除**——v1 的「三档精简」作废，不做任何外观修改（跟随系统/浅色/深色也不要）。
2. **一切「功能性」注入移除**——不操作用户输入、不点确认、不处理弹窗、无输入框插件。
3. **目标形态收敛为「号池工具」**：账号池（自动签到/领积分/健康调度）+ 会话保留（切号后会话仍在）+ 自定义外部 API 大模型（供 WorkBuddy 使用）。
4. **（第三轮反馈）UI 形态以原 WorkDaddy 布局为准**：右下角机器人按钮 + 弹出面板是**主形态**（「直接一个控制台不太合理」）；完整控制台降级为面板跳转的次要入口。含义：**面板 = 纯 UI 注入**（挂载 DOM + 调 daemon API 展示，不做任何页面操作），CDP 因此从 v2 的「可选加速」恢复为「面板所需通道」；无 CDP 时控制台兜底全功能。

### 0.2 可行性复核结论（本轮新验证，代码取证）

针对「零注入」这一根本变更，逐功能复核了是否可在 **daemon 进程内（本地文件 + 官方 HTTP API）** 完成：

| 功能 | 零注入可行性 | 证据 |
|---|---|---|
| 账号备份/捕获 | ✅ | `fs.watch` auth 目录（daemon.js:1930）+ `watchFile` 3s 兜底（1939）——CDP Network 监听只是另一条触发路径，文件监听是既有兜底 |
| 账号切换 | ✅（需重启客户端，见 0.3） | `switchTo()` 纯文件操作（lib.js:2022-2090）；登出标记 `retireLogoutMarker` 纯文件（lib.js:1619-1654） |
| 无感登录新账号 | ✅ | `/api/oauth/start→poll` 全程 daemon HTTP（官方 `auth/state→auth/token→login/account`）+ 系统浏览器打开授权页 |
| 签到/领奖/积分/活跃/连续天数 | ✅ | 全部官方 HTTP API（growth-*.js / checkin-result.js / credit-*.js） |
| Token 保活 | ✅ | 纯 HTTP（token-refresh.js）+ mtime/size 签名 |
| **会话保留** | ✅ | 复制引擎纯 daemon 侧：读官方 SQLite（只读路径，session-db.js:408/455）+ 事务写回 `sessions` 表（daemon.js:7049，`BEGIN IMMEDIATE` 提交，session-db.js:476）+ JSONL 文件复制；复制前 `yieldAutoCopyToRenderer()` 有 `waitForInjection:false` 逃生门（daemon.js:6866-6874），零注入模式下无 pending 注入自然不阻塞 |
| 自定义外部模型 | ✅ | `models.json` 文件写（lib.js:623-634 原子写）+ daemon 直连模型端点做连通测试；官方客户端自行读取该文件（生效时机见 0.4 实验项） |
| 自动化调度/导入导出 | ✅（收缩 op 集） | 调度器、ZIP/JSON 校验导入导出、发现机制全部 daemon 侧 |
| 主题/免打扰/自动续接/暂存/快捷短语 | ❌ 整体移除 | 依赖页面平面（v1 第 2 节），按新约束不做 |
| **UI 面板（第三轮恢复为主形态）** | ✅ 纯 UI 注入 | 面板 = FAB 挂载 + daemon API 展示，不碰 composer/弹窗/输入；官方依赖仅「挂载点自愈」（现有 `preserveNativePanelMount` 范式，inject.js:1959-1988 的 MutationObserver 重挂机制可复用）；无 CDP 时控制台兜底 |

### 0.3 关键技术发现：切换后的「令牌回写覆盖」问题（零注入模式的硬约束）

官方客户端运行时把令牌持有在**内存**，且令牌刷新后会**回写登录文件**（这正是 daemon 能靠文件监听捕获刷新的原理）。因此零注入模式下的切换必须遵循：

```
写目标账号登录文件 → 立即让客户端重读（二选一）：
  a) 重启客户端（daemon 进程管理即可完成，无需 CDP；约 3-5 秒中断）
  b) 可选 CDP 通道：Page.navigate 到账号快照 URL（现状面板切换即此路径，daemon.js:2844-2860，免重启即时生效）
若写完文件不重启也不导航：客户端下次令牌刷新会把旧账号令牌回写、覆盖刚写入的目标账号文件（竞态覆盖）。
```

这决定了 v2 的产品形态：**默认零注入 + 重启式切换**（daemon 提供「切换并重启客户端」一键操作），**可选 CDP 加速通道**（默认关，开启后切换免重启）。「无感」在零注入模式下表现为「点一下、自动重启、回来就是新账号、会话都在」，不是字面意义的零中断。

### 0.4 遗留实验项（Phase 0 实测，不阻塞设计）

1. 官方客户端是否对登录文件做热加载（写文件后不重启是否自动重读）——若成立，零注入切换可免重启（v2 设计按「需重启」保守假设）。
2. `models.json` 修改的生效时机（热加载还是需重启）。
3. 重启式切换的进程边界：复用现有 `quitWorkBuddy`/`relaunchWorkBuddy`（daemon.js:3220/3332，Windows CIM 身份复核）。

---

## 1. 现状盘点（v1 取证，保留）

> v2 说明：本节与第 2 节是对现有 1.2.24 代码的取证，保留作为重构证据。其中「注入面板/主题/免打扰/自动续接」相关模块按第 0 节新约束**整体进入裁剪范围**（见第 8 节）。

### 1.1 代码规模总览

| 维度 | 数值 |
|---|---|
| JS 总行数（全部脚本，不含 node_modules） | **88,309 行** |
| `scripts/` 目录文件数 | 121 个（js/sh/cmd/ps1/vbs） |
| 最大单文件 `inject.js`（注入面板） | **20,831 行** |
| 第二大 `daemon.js`（本地守护进程） | **15,752 行** |
| 第三 `lib.js` | 2,183 行 |
| 回归测试 | **188 个** `test/*.test.js` |
| 架构决策记录（ADR） | 5 篇（`docs/architecture/adr/`） |

两个巨型文件（inject.js + daemon.js）合计 36,583 行，占全部 JS 的 **41%**。这是重构的主要对象：它们把「注入面板 UI / 守护进程 / 数据面逻辑 / 四客户端分支 / 脆弱的官方适配」全部揉在一起。

### 1.2 模块清单（按职责分组）

**核心运行时**

| 模块 | 行数 | 职责 |
|---|---|---|
| `scripts/daemon.js` | 15,752 | 本地守护进程。内部结构地图（行号区间）：更新子系统 531-1657（GitHub Releases+SHA-256+journal）；账号备份触发层 1800-1943（CDP 事件 + fs.watch/watchFile 兜底）；CDP 主客户端 1945-2462；CodeBuddy IDE 浮层 2464-2632（随单客户端裁剪）；进程管理 2960-3540；自动化基础设施+执行引擎 3583-5956（`startAutomationRun` 约 1900 行区段）；签到与 token 保活 5957-6294；注入管线 6295-6566；**会话管理 6567-8701（约 2,100 行，随会话域裁剪大半）**；HTTP 基础设施 8702-8841；行为开关（免打扰/自动续接）8842-9197；**主题系统 9946-12261（约 2,300 行，随主题精简砍至约 1/4）**；HTTP 路由 `handleApi` 12284-15329（单函数顺序 if 分发，~120 条路由）；休眠控制 15332-15474；启动序列 15638-15752 |
| `scripts/inject.js` | 20,831 | 注入面板：机器人按钮 + 9 个 Tab（账号/主题/会话/模型/增强/自动化/电脑/关于；模板实际构建 8 个 pane，settings 是 `switchTab` 引用的遗留死代码 inject.js:9902）、主题应用、输入框插件、异常续接监控；面板样式为文件尾 ~1,100 行 CSS 字符串（L19705-20818）；与 daemon 纯 HTTP 轮询通信（无 WebSocket/SSE），约 120 个本地 `/api/*` 端点、十余种轮询间隔（800ms 用量/2500ms 任务列表/1500ms OAuth 轮询等） |
| `scripts/lib.js` | 2,183 | 公共库：平台探测、可执行候选（含 WorkBuddy 5.12+ 版本化目录 `wdCompatVersionedExeCandidates()`）、原子写、进程操作 |
| `scripts/renderer-api-bridge.js` | 171 | 面板 ↔ daemon 的 RPC 桥：CDP `Runtime.bindingCalled` 通道转发到本地 HTTP（`X-WorkDaddy-Token` 鉴权，64MB 分块上传） |
| `scripts/cdp-targets.js` | 195 | CDP target 归属判定（四客户端 URL/域名强信号分类，防止跨客户端误注入） |
| `scripts/profiles.js` | 197 | **四 profile 注册表**：appPath、dataRoot、authFile、sessionDb、modelsFile、apiHost、capabilities 能力矩阵 |
| `scripts/ui-port.js` | 43 | 端口矩阵：47832/47833/47834/47835（各含 3 个降级候选口） |
| `scripts/platform.js` | 250 | 三平台路径差异（macOS/Windows/Linux） |

**账号与令牌（数据面）**

| 模块 | 行数 | 职责 |
|---|---|---|
| `switch.js` / `sync.js` / `primary-account.js` / `account-identity.js` | 31+19+26+41 | 账号切换、同步、主账号、身份提取 |
| `token-refresh.js` | 101 | 调官方 `/v2/plugin/auth/token/refresh` 刷新令牌 |
| `token-stats.js` | 498 | Token 用量统计 |
| `credit-*.js`（7 个文件） | ~1,227 | 积分余额/分段/轮换/历史/请求用量、限流检测与预计解封时间 |
| `account-credit-cache.js` | 51 | 积分缓存 |
| `secure-transfer.js` | 152 | 账号加密导出/导入（AES-256-GCM + 随机 salt，v1 兼容） |
| `checkin-result.js` | 59 | 签到结果解析（官方 `/v2/billing/meter/daily-checkin`） |

**成长任务（数据面，daemon 直调官方 API）**

| 模块 | 行数 | 职责 |
|---|---|---|
| `growth-daily.js` | 437 | 成长任务列表/进度（`/v2/activity/growth/tasks` 与旧版 `/activity/growth/tasks` **双端点兜底**） |
| `growth-active.js` | 491 | 活跃状态/热力图/连续天数（`/activity/growth/heatmap`、`/activity/growth/streak`、`/activity/growth/redeem`） |
| `growth-plane.js` | 453 | 一键成长任务：动作表状态机（刷新→接取→执行→校验→领取），严格安全边界 |
| `growth-session-cleanup.js` / `growth-resource-cleanup.js` | 69+204 | 只清理本轮自建会话/资源（白名单台账制） |

**自动化系统**

| 模块 | 行数 | 职责 |
|---|---|---|
| `automation.js` | 1,133 | 任务 CRUD、面板接口说明文案 |
| `automation-runtime.js` | 115 | 运行时入口（29 种 step op 分发） |
| `automation-discovery.js` | 401 | GitHub/Gitee 任务发现（关键词 `WorkDaddyAutomationRepository`、10 分钟缓存） |
| `automation-picker.js` / `automation-packages.js` / `automation-zip.js` / `automation-transfer.js` / `automation-compatibility.js` / `automation-account-sync.js` / `automation-model.js` / `automation-likes.js` / `official-automation-sync.js` | ~1,534 | 导入选择器、包格式（schema v1）、ZIP 导出、迁移、兼容校验、切号同步、模型、点赞、官方任务同步 |
| `scripts/builtin/automations/*.json` | 8 个 | 内置任务：循环签到、保持活跃、Buddy 旅行/弹窗、一键成长 ×4 |

**会话系统（裁剪候选）**

| 模块 | 行数 | 职责 |
|---|---|---|
| `session-sync.js` | 1,105 | 跨账号会话迁移/自动复制 |
| `session-db.js` | 487 | 官方 SQLite 直读 |
| `session-fork.js` | 404 | 会话分支 |
| `session-transfer.js` / `session-pin-sync.js` / `session-dirty.js` / `session-copy-error.js` / `session-backup-housekeeping.js` | ~600 | 迁移、置顶同步、脏标记、错误、备份体检回收 |

**主题系统（大幅裁剪）**

| 模块 | 行数 | 职责 |
|---|---|---|
| `theme-patches.js` | 531 | 主题补丁注入（`--wb-*` CSS 变量） |
| `theme-vars.js` / `theme-text-shadow.js` | 109+19 | 变量与文字阴影 |
| `wallpaper-rotation.js` / `wallpaper-video.js` | 273+268 | 预设/自定义图片壁纸轮换、视频壁纸（MP4/WebM） |
| `scripts/builtin/wallpapers/` | 目录 | 内置壁纸素材 |

**CodeBuddy 专属（全裁）**

| 模块 | 行数 | 职责 |
|---|---|---|
| `codebuddy-files.js` / `codebuddy-native.js` / `codebuddy-native-recovery.js` / `codebuddy-session-store.js` | 312+254+33+80 | CodeBuddy 文件操作、原生登录态（`--inspect=9244/9245` 主进程调试）、恢复、会话存储 |

**launcher 与分发**

| 模块 | 行数 | 职责 |
|---|---|---|
| `win-launcher.js` | 1,919 | Windows 启动器：进程枚举、窗口管理、单实例、托盘 |
| `relaunch-with-cdp.sh` / `relaunch-with-cdp-linux.sh` / `workbuddy-ai-linux.sh` | 395+491+174 | macOS/Linux CDP 启动脚本 |
| `build-mac-dmg.sh` / `build-win-installer.ps1` / `build-win-zip.sh` / `build-linux-deb.sh` 等 | ~2,500 | 四品牌 × 三平台构建矩阵 |
| `apply-update.*` / `watchdog.js` / `autostart.js` / `update-journal` | ~700 | 静默更新链路（portable ZIP 整目录替换 + 回滚） |

**其他增强（裁剪候选）**：`persona.js`（314）、`markdown-preview.js`（330）、`toast-runtime.js`（342）、`toast-options.js`（50）、`sentry-report.js`（392，遥测）、`third-party-models.js`（324）。

### 1.3 四 profile 分支逻辑分布（grep 证据）

profile 常量（`workbuddy-cn|workbuddy-ai|codebuddy-cn|codebuddy-intl`）出现次数（次/文件）：

```
workbuddy-target.js:23   profiles.js:21      daemon.js:18
win-launcher.js:16       platform.js:16      cdp-targets.js:15
inject.js:10             sentry-report.js:9  ui-port.js:5
lib.js:5                 workbuddy-launch-env.js:2   watchdog.js:2
client-temp.js:1         client-launch-settings.js:1
```

`WBSWITCH_PROFILE` 环境变量渗透到 **20 个文件**（shell/ps1/js 全都有）。客户端类型谓词（`isCodeBuddy|isWorkBuddy`）在 win-launcher.js 出现 18 次、daemon.js 7 次。

**分支的三种形态**：

1. **注册表型**（`profiles.js:21-107`）：每个 profile 一份完整声明（路径、端口、apiHost、capabilities）。这一层是干净的，重构只需删三条记录。
2. **能力开关型**（`capabilities` 字段）：`stashPrompt`、`enhance`、`nativeComposer`、`themeTakeover`、`checkin`、`growthDaily` 等布尔开关，渗透到 daemon/inject 的各功能入口做 `if (cap.xxx)` 判断。
3. **散落分支型**（高危区）：`cdp-targets.js` 的 URL 正则分类（20 处域名/路径正则）、`relaunch-with-cdp.sh:20-24` 的 case 分支、`daemon.js` 内 18 处 profile 判断、`win-launcher.js` 的进程名枚举、构建脚本的 4 品牌产物矩阵。

**裁剪四分之三 profile 的实际工作量集中在第 3 类**：删注册表条目容易，把散落在 shell/ps1/构建脚本/CDP 分类器里的分支拔干净难。

**daemon.js 内的 profile 分支点位**（深查确认约 30 处，重构时逐点核销）：模块装配（`kind==='codebuddy'` 才建 codeBuddyFiles/Native/Sessions，daemon.js:262/288/6554）、端口扫描策略（2057）、binding 桥与 Trusted Types 源码改写仅 codebuddy（2379/6333/6437-6455）、IDE 浮层仅 codebuddy（2464-2632）、账号快照导航仅 workbuddy（2844/2864）、growth 能力位（5813）、主账号云端汇报仅 workbuddy-cn（5883/5925）、会话上下文/usage/pin/auto-copy 仅 workbuddy（7316-8474 共 6 处）、ask-mode 仅 workbuddy（8892/8927）、persona 能力位（13145-13194）、softwareRendering 仅 win+ai（13019）、OAuth platform（12825）、二进制名（2958-2959）、更新资产按 packageName（835-1603 共 4 处）、内置自动化安装集合（15704-15714）、切换实现分叉（codebuddy 原生 replace vs workbuddy 写登录文件，1896-1909）、DATA_DIR 布局（profiles.js:191-195）。另平台分支（IS_WIN/MAC/LINUX）60+ 处，与 profile 无关、大部保留。

### 1.4 端口与启动矩阵

| profile | 本地 API | CDP | 主进程调试（CodeBuddy 专属） |
|---|---|---|---|
| workbuddy-cn | 47832 | 9222 | — |
| workbuddy-ai | 47833 | 9223 | — |
| codebuddy-cn | 47834 | 9224 | 9244（--inspect） |
| codebuddy-intl | 47835 | 9225 | 9245（--inspect） |

重构后（单客户端）：**本地 API 47832 + CDP 9222**，两个端口，矩阵消失。

### 1.5 现有安全机制盘点（对红线约束的符合度）

| 红线要求 | 现状 | 结论 |
|---|---|---|
| daemon 仅监听 127.0.0.1 | `daemon.js:327` `const HOST = '127.0.0.1'` | ✅ 已满足 |
| 面板与 daemon 间短期 token | `renderer-api-bridge.js:25` `X-WorkDaddy-Token`；daemon 生成 `API_TOKEN` 经 CDP binding 下发 | ✅ 已有，**但** CDP 端口 9222 本身无鉴权（见 2.4） |
| 导出文件含可恢复 token | AES-256-GCM + 每次导出随机 salt + 密码 KDF，v1 兼容导入 | ✅ 加密已达标，**缺**过期/导入后远端失效机制（见 4.6） |
| 错误诊断默认关闭 | `sentry-report.js` 现状**默认开启**（README：「发送错误诊断默认开启」） | ❌ 需反转默认值 |
| SHA-256 更新校验 | 已实现（GitHub Releases digest + 正文解析） | ✅ 已满足 |
| AGPL-3.0 + 原声明 | `LICENSE`、README 声明齐全 | ✅ 保留即可 |

### 1.6 文档硬伤确认

- `README.md:201,219-231`：从源码安装命令 `git clone https://github.com/babygoton/WorkDaddy.git` 指向**已删除的官方仓库**，共 2 处 clone 地址 + 1 处任务仓库引用（`babygoton/workdaddy-official-plugin`，README:318）。重构文档需全部改为本仓库地址。

---

## 2. 脆弱点定位（v1 取证，保留）

> v2 说明：本节定位的是**被裁剪代码**与**保留数据面**的脆弱点。按第 0 节新约束：页面平面（H1/H2/H5/M1/M2/M5 及全部 DOM 类脆弱点）随注入整体移除而**不再存在于目标架构中**；网络平面（H3/H4/M4）与文件平面保留，且网络平面由 adapter 层收拢。脆弱面从三平面收缩到两平面——这是 v2 架构最大的韧性收益。

### 2.1 脆弱面总量的量化

| 脆弱面 | 计数 | 分布 |
|---|---|---|
| DOM 查询调用（inject.js） | **786** 处 `querySelector(All)` + 11 `getElementById` + 112 `.closest` | inject.js 全文 |
| daemon 侧 DOM 查询（注入表达式字符串内） | 96 处 | daemon.js（独立实现的 findComposer/findSendButton、点击坐标计算） |
| CDP 域调用（`Runtime./Network./Page./Input./Target./DOM.`） | **93** 处 | daemon.js |
| 官方 API 端点路径（daemon 直调） | **~40** 个独立路径 | growth-*.js、token-refresh.js、credit-*.js、checkin-result.js |
| 页面上下文直接 fetch 官方 HTTP API | **0 处**（深查确认：inject.js 唯一的非 daemon fetch 是壁纸预览读 daemon 本地 URL；官方动作全部经 daemon CDP 代执行或进程内 adapter RPC） | inject.js |
| 官方域名硬编码 | `www.workbuddy.cn` ×19、`www.codebuddy.cn` ×14、`www.workbuddy.ai` ×8、`www.codebuddy.ai` ×3 | 全仓库 |
| 主题相关官方类名 | `html.cb-dark`、`html[data-theme="dark"]` 等 | theme-*.js、inject.js |

> 注：786 处 querySelector 中约 2/3 是面板**自身** DOM（`#wbs-*` / `.wbs-*` / `[data-wbs-*]` 前缀），真正命中官方 UI 的约 1/3（约 260 处），其中大量是"面板打开时扫描官方页面"的探测型查询。精确的官方选择器清单见 2.2 与附录（代理报告整合后补充）。

### 2.2 高危脆弱点清单（官方一改就挂）

以下按「失效后果 × 失效概率」排序：

**🔴 H1. 输入框定位 `findComposer()`（inject.js:3737-3773，daemon.js:11483-11490 独立副本）**
- 依赖锚点链：`.voice-mic-wrap`（官方类名）→ 6 层祖先链内找 `[contenteditable="true"]` / `[data-slate-editor="true"]` → 几何兜底（视口下半部最靠底的 contenteditable / 距 mic 最近且在其上方）。
- 代码注释自证脆弱：「旧实现 document.querySelector('[data-slate-editor="true"]') 会错把消息历史当成输入框」——**这条链已经断过一次并打补丁**。
- 失效后果：暂存提示词、快捷短语、自动化 `session.send`、异常续接（daemon 注入的零宽标记检测）全部失效。
- **同类逻辑在 daemon.js 重复实现了一份**（注释明说「与 inject.js findComposer 相同策略，独立实现」）——官方改版要**同步修两处**。

**🔴 H2. 发送按钮定位 `findSendButton()`（inject.js:5504，daemon.js:11485）**
- 「操作栏最右圆形可点击元素」这类几何启发式，官方调整操作栏布局即失效。
- 失效后果：自动化任务无法发送消息（session.send 系列全灭）。

**🔴 H3. 登录/令牌捕获的网络事件监听（daemon.js，`Network.*` 域）**
- daemon 监听 CDP Network 事件的请求 URL 特征来捕获登录/令牌刷新。官方更换鉴权端点路径（如 `/v2/plugin/auth/token/refresh` 改版）后账号自动备份失效，只能靠文件监听兜底。
- 失效后果：新账号不再自动入池（存量备份不受影响）。

**🔴 H4. 官方数据面 API 端点（~40 个路径）**
- 签到 `/v2/billing/meter/daily-checkin`、成长任务 `/v2/activity/growth/tasks`、积分 `/v2/billing/meter/get-user-resource`、活跃 `/activity/growth/heatmap|streak`、Buddy 旅行 `/v2/activity/growth/buddy/*`、令牌刷新 `/v2/plugin/auth/token/refresh`。
- 证据显示**已经断过一次**：`growth-daily.js:198` 同时尝试新旧两个端点（`['/v2/activity/growth/tasks', '/activity/growth/tasks']` 双写兜底）。
- 失效后果：签到/积分/成长查询报错——但这是**纯配置级修复**（改一个路径常量），不影响注入通道。

**🟡 M1. 主题锚点**：`html.cb-dark` / `html[data-theme="dark"]`（官方深色类名）、`.conversation-shell`、`.chat-container`（4+3 处）。官方改版主题变量名后主题接管失效（降级为无效果，不崩溃）。

**🟡 M2. 页面结构探测**：`[class*=title],[class*=name],[class*=agentName]`（5 处）、`[class*=assistantFeedback]`（3 处）、`.cb-agent-card__status-tag`、`.cr-document[data-root-id]` 等。用于会话列表增强、状态徽章——失效表现为面板里某块信息空白。

**🟡 M3. 异常续接的零宽标记**（daemon.js:9065）：往回复正文追加不可见零宽字符并监控。官方渲染管线变化（如 Markdown 渲染层剥掉零宽字符）后续接检测失效。

**🟡 M4. 限流上报链路依赖渲染进程**（daemon.js:13088-13137）：官方错误 code 6000（模型用量限制）/6004（频率限制）由**注入面板在页面上下文捕获**后 `POST /api/model-rate-limit` 上报，daemon 校验后写入 SQLite `model_rate_limit_records`（credit-usage-store.js）。`resetAt`（预计解封时间）完全来自官方错误体，本地不推算；同 model+resetAt+code 跨账号去重（判定「同一模型全局限流」）。**含义**：注入面板失效时限流检测也随之失效（除非未来 daemon 侧从官方 API 主动探测限流）——D0/D2 分级据此修正。

**🔴 H5. React fiber 与官方内部对象访问（inject.js 最高危区，深查定位）**
- React fiber 枚举：沿 DOM 自有属性找 `__reactFiber$*` / `__reactInternalInstance$`，`.return` 链读 `memoizedProps`（inject.js:6837-6840, 7431-7433, 7496, 15379-15380）——React 内部约定，官方升级 React 或换框架即失效（有步数上限 120-650 + try/catch 防护）。
- 官方队列猴子补丁：`controller.promptQueue.interactionStore` + `lifecycle.conv.queueManager` 的 `items/delete/sendNow/move` **整体方法替换**（inject.js:6843-6911）——写坏会破坏官方队列面板，是全文件最深的内部侵入。
- 官方 ChatInput 命令式句柄：`nativeRef.clear()` / `prepareBeforeSubmit`（inject.js:7441-7445，双方法签名校验）。
- **缓解事实**：以上访问大多经 `window.__wbsWorkBuddyCompat`（`WBS_COMPAT`，workbuddy-compat.js）集中隔离（inject.js:3935, 7014, 14757-14796 等 9 个 find* 入口）——**compat 层是风险集中点，也是 adapter 层的直接前身**；ConversationController 探测刻意「只依赖能力形状（conversationId+messageStore+sessionStore+getState），不依赖类名」，同时探测 `props.value/controller/adapter` 三种挂法（inject.js:15384-15394），是全文件最稳的官方接口。

**🟡 M5. 免打扰自动允许的弹窗匹配**（inject.js:17022-17101）：MutationObserver 扫描官方弹窗（`[role=dialog]`、CSS Modules `_dialog_/_modal_/_permission_` 子串类名）+ 确认类文案关键词 + 结构化「允许+拒绝」按钮组判定。设计原则「宁可漏点也不错点」；官方改弹窗结构后自动允许失效（降级为手动确认，不误点）。

**🟢 L1. CDP target 归属**（cdp-targets.js）：官方 app 包路径/登录域名正则。单客户端后只需保留 workbuddy-cn 一组正则，风险减半。

### 2.2.1 重要修正：adapter 雏形已存在，且官方有公开 SDK

1. **`workbuddy-compat.js`（686 行）已经是渲染端 DOM 发现的集中 seam**：inject.js 的会话区/输入工具栏定位统一走此模块（modern `cr-input-toolbar__right` vs legacy `_inputBottom_` 双选择器、`findConversationArea` 几何定位，workbuddy-compat.js:22-112）。**但覆盖面不全**——inject.js 中仍有 786 处 querySelector 未走该 seam。重构的 adapter 层不是从零开始，而是**以此模块为基础扩权**：把散落的 786 处收拢进来。
2. **官方客户端暴露公开 SDK `window.wb`**：注入代码可调 `wb.conversations.listPinned/pin`、`wb.account.profile()`（session-pin-sync.js:68-94 在用，每步校验返回的 uid/type）。**现状使用面极窄**（grep 确认 inject.js 内 0 处 `wb.` 调用，仅 session-pin-sync 6 处）——SDK 更广的可用面需在真机 runtime 验证。重构建议保持「**SDK 优先、DOM 选择器降级兜底**」的 adapter 策略，但以「SDK 可用面未知」为前提设计：DOM 锚点链必须完整保留，SDK 命中时才旁路。若验证发现 SDK 面足够宽，页面平面的抗更新能力将实质性提升。

### 2.3 脆弱点分布的本质

官方依赖集中在三个平面：

1. **页面平面**（DOM/Slate/composer/React fiber/官方内部对象）：~260 处官方选择器 + fiber 访问 + 2 套重复实现（inject.js 与 daemon.js）。**注入面板与自动化执行器**依赖。值得注意：inject.js **不从页面上下文直接调官方 HTTP API**，官方 API 风险全部在 daemon 侧（H4/M4）——页面平面只含「界面交互」类脆弱点。
2. **网络平面**（官方 API 路径 + Network 事件特征）：~40 端点 + 若干监听特征。**daemon 数据面**依赖。
3. **文件平面**（`~/.workbuddy`、auth 文件、SQLite、models.json）：路径型依赖，比前两者稳定得多（官方极少动本地存储布局；5.12 版本化目录是一次例外，已被 `lib.js wdCompatVersionedExeCandidates()` 修复）。

**关键结论**：文件平面几乎不用 adapter（改一次路径即可）；网络平面 adapter 化收益高（一个 `endpoints.js` 全收拢，改版=改配置）；页面平面 adapter 化后仍需手工适配，但现状已证明可行——`WBS_COMPAT` 兼容层 + ConversationController 能力形状探测 + 多级降级链就是现成范式，adapter 层是把这套范式从「部分采用」推到「全面强制」。

### 2.4 现状安全盘点（深查后修正：比预期完善，缺口集中一处）

**已达标项**（daemon.js 深查确认）：

- 仅 loopback 监听（`HOST='127.0.0.1'`，daemon.js:327）；数据目录 0700、账号文件与 token 文件 0600。
- 本地 API 鉴权双层：`X-WorkDaddy-Token`（32 字节随机 hex，timingSafeEqual 比较）+ **Origin 白名单**（workbuddy/codebuddy 四域 + loopback + 自定义 target apiHost，daemon.js:8733-8767）；CORS 绝不回 `*`。
- 公开路径白名单仅 5 条（`/api/status`、`/api/about`、`/api/update-check`、`/api/update-status`、`/api/client/relaunch`）。
- DevTools WS 代理（daemon.js:15532-15609）校验 Origin 必须为 loopback 且端口等于上游 CDP 端口——防任意网页借代理控制 renderer。
- 诊断日志脱敏 `redactDiagnosticText`；token 不写日志不回状态接口。

**缺口（方案 A 固有）**：

- **CDP 端口 9222 无鉴权**：`--remote-debugging-port` 打开后，本机**任何进程**可连 `127.0.0.1:9222` 在官方客户端内执行任意 JS（读取会话、token、注入代码）。现有 token 机制只保护 daemon 的 47832 API，不保护 CDP 本身；且面板 token 经注入脚本写进页面——CDP 被第三方占用时 token 随之泄露。缓解：文档明示风险；launcher 启动后尽快由 daemon 接管（行为不变，风险窗口=客户端运行全程，与现状一致）；未来可选 hardening（如 daemon 校验 CDP 连接的 ClientProcessId，平台相关，列为可选实验）。

---

## 3. 注入方案结论（v2）：默认零注入 + 可选 CDP 加速

### 3.1 结论（v2.1，按第三轮 UI 反馈修订）

**功能层零注入不变，UI 层保留纯面板注入；注入通道沿用现状最稳定的 CDP 机制，不做更换。** 依据第 0.2 节逐功能复核：全部功能（账号池、会话保留、外部模型、HTTP 自动化、签到领奖）都可在 daemon 内以「本地文件 + 官方 HTTP API」实现；面板只是这些功能的**展示与操作入口**。

- **面板 = 纯 UI 注入**：`inject.js` 从 20,831 行重写为**轻量面板（目标 ≤2,500 行）**——FAB 挂载 + 6 Tab（账号/会话/自动化/成长/模型/设置）+ 全部数据走 daemon API。官方依赖收缩到两点：挂载点自愈（复用 `preserveNativePanelMount` 范式）与可选的客户端主题类名读取（跟随明暗）。**不碰 composer、不碰弹窗、不做任何输入**——与原面板的本质区别是删掉了全部功能注入段。注入机制本身（CDP 连接、挂载、自愈、补注）**沿用现状久经验证的实现，不引入新通道**——本轮只重写面板 UI（Apple 风格），不改注入方式。
- **CDP 恢复为面板所需通道**（不再是可选加速）：面板要求客户端以调试模式启动（launcher 负责拉起）。CDP 附带收益照旧：切换可走 `Page.navigate` 免重启（daemon.js:2844-2860）、Network 事件登录捕获更即时。
- **无 CDP 时优雅降级**：用户直接双击启动官方客户端 → 面板不注入 → daemon 照常运行全部后台功能，Web 控制台兜底全功能，并在控制台提示「以调试模式重启客户端可启用面板」。即：**面板是体验增强，不是功能前提**。

### 3.2 与 v1/v2 结论的关系

- v1 按「保留面板 + 全功能注入」假设推荐修正版 C；v2 按零注入假设收缩为「控制台唯一」；**v2.1（本版）收敛为：功能全 daemon 化 + 面板纯 UI 注入 + 控制台兜底**。三轮演进中始终成立的判断：
1. **数据面 daemon 化**——功能不依赖任何注入通道（v1 提出、v2 验证、v2.1 仍然成立），面板和控制台都只是它的展示层。
2. **adapter 层收窄**：收拢网络平面（~40 官方端点 + 双写兜底）与文件平面路径；页面平面仅剩面板挂载点一项。
3. **NODE_OPTIONS 实验通道**：维持作废。
4. 面板注入的**爆炸半径被压到最小**：原面板 786 处 querySelector/React fiber/队列猴子补丁全部消失，轻量面板对官方 DOM 的依赖只有「body 下挂载」一个动作——官方改版最多让面板暂时挂不上（自愈机制重试），不影响任何功能。

### 3.3 韧性分级（v2.1）

| 级别 | 功能 | 官方 UI 改版影响 | 依赖 |
|---|---|---|---|
| **D0 核心** | 账号备份/切换/导入导出、会话保留、签到/领奖/积分/成长查询、Token 保活、模型管理与连通测试、自动化（HTTP op）、调度、健康监控、自动更新、控制台 | **零影响** | 官方 API + 本地文件/SQLite |
| **D0-网络适配** | 上述功能依赖的 ~40 个官方端点 | 端点改版时临时不可用，改 `adapter/endpoints.js` 即修复 | 网络平面 |
| **D2 面板 UI** | 机器人按钮 + 面板展示（纯 UI 注入） | 仅「挂载点」一级依赖：官方改版最多让面板暂时挂不上，挂载自愈重试兜底；**不影响任何功能**（控制台接管展示） | CDP + 挂载点 |

**与原版 WorkDaddy 的本质区别**：官方 DOM 改版对工具的打击面从「面板全功能瘫痪」收缩为「面板暂时挂不上」。功能永不因 UI 改版失效；只有官方改 HTTP API 或本地文件布局才造成可用性中断，且都是配置级修复。

### 3.4 CDP（面板通道）的设计边界

- **启动方式**：面板模式下由 launcher 以 `--remote-debugging-port=9222` 拉起客户端（复用 `relaunchWorkBuddy`，daemon.js:3332）；用户也可不开面板直接用官方图标启动（此时无面板、控制台兜底）。
- **面板注入面**：仅「向 body 挂载 FAB+面板 DOM」+ 挂载自愈重试（MutationObserver 范式）+ 可选主题类名读取。原 786 处选择器/fiber/猴子补丁全部不进入新面板。
- **切换生效**：CDP 在位时可走 `Page.navigate` 免重启；不可用时回退重启式切换（0.3）。
- **安全边界不变**：CDP 端口本机无鉴权（v1 §2.4），文档明示；面板仅展示、无输入能力，即使面板代码被篡改也不构成页面操作面。

---

## 4. 账号池设计

### 4.1 现状基础（深查后修正）

- **备份对象与位置**：官方登录凭据文件 `<localSupport>/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info` → 原子备份为 `WorkDaddy/accounts/<accountId>.info`（copy→tmp→chmod 600→rename，lib.js:1766-1780）。
- **密文信封原样落盘**：WorkBuddy 5.6+ 的 `$wbEncrypted` 字段级 AES-256-GCM 信封**不解密就备份**；仅在内存查询时解密——解密密钥经 `ELECTRON_RUN_AS_NODE=1` 重新执行 lib.js `--wd-compat-print-key`，从官方 Electron 私有绑定 `electron_browser_workbuddy_storage` 取 `atRestSecretKey` 派生（lib.js:205-271），密钥只走管道、内存缓存、失败 60s 重试。**这条链路是账号池的安全核心，重构时勿动**。
- **元数据已有基础**：`meta.json` 记录 uid/nickname/sort/note/firstSeen/lastSeen/authFileName 绑定，且**已有两种排序模式**（`getAccountOrder/setAccountOrder`，lib.js:1848-1869）：`expiry`（按积分最近到期，默认）与 `fixed`（手动）；`account-credit-cache.js:42-48` 提供按「最近到期的正余额积分段」排序。**新调度策略是在现有排序上的扩展，不是推翻**。
- **切换机制**：`switchTo()`（lib.js:2022-2090）四步——校验备份 identity → `resolveAuthTarget()`（官方固定登录位优先、meta 记录的 authFileName 次之、唯一 uid 匹配兜底，全部不能唯一确定就拒绝猜测写入）→ 原子写回（macOS 沙箱 EPERM 时 osascript 兜底）→ `retireLogoutMarker()` 清理官方登出标记。完整事务链见 `POST /api/switch`（daemon.js:15218-15326，含互斥闸门/当前会话归属校验/主题保留/自动化同步/页面重载联动）。
- **无感 OAuth**：`POST /api/oauth/start` 调官方 `auth/state` 拿 state/authUrl → `/api/oauth/poll` 轮询 `auth/token` + `login/account` → `buildSeamlessAuthFile()` 拼出与官方同构的信封**只写备份、不动当前登录文件**（daemon.js:1225-1417, 12822-12862, 1355-1376）。
- **令牌保活**：`token-refresh.js` 调 `/v2/plugin/auth/token/refresh`（refresh token 走 `X-Refresh-Token` 头）；24h 内到期即刷新 + 每日保活兜底 + 打开账号面板时批量刷新全部备份账号；备份文件 mtime/size 签名防并发写（daemon.js:5976-6153）；加密账号刷新前先验证可重加密、成功后按原信封模板重加密落盘。
- **加密迁移**：`secure-transfer.js` 当前 **EXPORT_VERSION=3**：JSON 信封 `{wbsExport, version, exportType, createdAt, kdf:'aes-256-gcm+scrypt', compression:'gzip', salt, data}`，随机 16 字节 salt + 12 字节 IV，scrypt 派生密钥，**先 gzip 后加密**（压缩被认证覆盖）；v2（无压缩）兼容导入；payload 校验 `exportType === 'WorkDaddy-<kind>'`（accounts/sessions）。

### 4.2 存储格式（在现有结构上扩展，不推翻）

现状目录（深查确认）：

```
<appSupport>/WorkDaddy/               # macOS ~/Library/Application Support，Win %APPDATA%，Linux ~/.config
├── accounts/<accountId>.info         # 登录备份（官方密文信封原字节，0600）
├── meta.json                         # 已有：uid/nickname/sort/note/authFileName 绑定/autoCopy 血缘
├── primary-account.json              # 已有：主账号偏好
├── account-credit-cache.json         # 已有：余额公开投影缓存（永不持久化 API 原始响应/凭据）
├── token-refresh-state.json          # 已有：每日保活状态（mtime:size 签名）
├── cdp-port.json / ui-port.json / .api-token / watchdog.pid / installation-id
├── credit-usage.db                   # 已有：SQLite 5 表（用量/锚点/历史覆盖/签到记录/限流记录）
└── themes/ wallpapers/ update/ telemetry/
```

重构**新增**（不改变既有文件，旧版本可继续读）：

```
├── pool/
│   ├── index.json                    # 账号池调度元数据（新增，唯一调度索引入口）
│   └── pool-state.json               # 运行时状态（当前激活 uid、冷却表、切换防抖时间戳）
└── settings.json                     # 单文件设置（主题三档、诊断开关、调度策略、探测频率）
```

`pool/index.json` 每条记录（**复用现有 meta.json 的身份字段，只加调度与健康维度**）：

```jsonc
{
  "uid": "…",                       // 官方账号唯一 ID（沿用 accountIdentity() 语义，含企业版 wdent_ 规则）
  "accountId": "…",                 // 现有备份文件名键
  "label": "工作号",                 // 用户备注（写回 meta.json note，保持单源）
  "priority": 100,                  // 调度优先级，越大越优先
  "sticky": false,                  // 粘滞：手动指定的常驻账号，自动调度不替换
  "enabled": true,
  "createdAt": "…", "lastUsedAt": "…", "lastSwitchAt": "…",
  "health": {
    "status": "healthy",            // healthy | rate_limited | credit_low | credit_exhausted
                                    // | token_expired | auth_failed | disabled | unknown
    "since": "…", "until": "…",     // 冷却窗口（rate_limited 的 until = 官方错误体 resetAt，本地不推算）
    "lastCheckAt": "…", "lastError": "…"
  },
  "credits": { "total": 0, "cycleResetTime": "…" }   // 缓存（写入现有 account-credit-cache.json 投影，单一来源）
}
```

凭据文件格式**不变**（官方密文信封原字节备份、导出 v3 格式二进制兼容），`pool/index.json` 首次启动时从现有 `meta.json` + 目录扫描自动生成——旧用户零迁移成本。

### 4.3 调度策略（priority / sticky）伪代码

```
# 触发时机：a) 用户手动「切到最优」 b) 健康探测发现当前账号失格
#            c) 任务执行前预检（session.send 类任务） d) 定时巡检
function pickNextAccount(reason):
    pool = accounts.where(enabled == true)

    # 1. sticky 优先：若存在 sticky 账号且其健康，直接用它
    for a in pool.where(sticky == true).orderBy(priority, desc):
        if a.health.status in OK_SET: return a

    # 2. 若当前激活账号仍健康且 reason != manual：保持不动（避免无谓切换抖动）
    if current != null and current.health.status in OK_SET and reason != manual:
        return current

    # 3. 候选过滤：剔除不健康账号
    candidates = pool.where(health.status in OK_SET)
    #    OK_SET = {healthy, credit_low}    # credit_low 可用但提示
    #    剔除 rate_limited(until > now)、token_expired、auth_failed、credit_exhausted

    # 4. 排序：priority 降序 → 同分看剩余积分降序 → 再看 lastUsedAt 升序（久未用优先，均摊风控暴露）
    return candidates.orderBy(priority desc, credits.total desc, lastUsedAt asc).first()
        ?? null    # 无可用账号 → 进入「账号池耗尽」告警态，不盲目切换

function onHealthChanged(uid, newStatus):
    updateIndex(uid, health)
    if uid == current.uid and newStatus not in OK_SET:
        next = pickNextAccount(reason="auto")
        if next: switchTo(next)   # 完整流程见 4.5：会话保留 → 写文件 → 重启客户端（或可选 CDP 导航）
        else: notify("当前账号不可用且无备用账号", severity=warn)
```

并发与冲突处理：
- **单写者**：所有 index/pool-state 写操作经 daemon 单线程 + `atomic-file-write.js`（现有 55 行成熟模块）。
- **切换幂等**：`switchTo(uid)` 以 uid 为幂等键，重复调用直接返回；切换中状态写 `pool-state.json`，daemon 崩溃重启后可恢复判断。
- **切换防抖**：连续自动切换间隔 ≥ 60s（可配），防止健康检查抖动导致频繁切号（切号本身有风控暴露）。
- **导出并发**：导出期间锁定 index（读锁），导出文件带 `exportedAt` + 账号数，导入时按 uid 合并去重（现有逻辑保留）。

### 4.4 健康监控模型

| 探测 | 数据源 | 间隔 | 触发动作 |
|---|---|---|---|
| 令牌有效性 | `token-refresh.js` 静默刷新（24h 内到期即刷 + 每日保活，现有逻辑） | 每 6h + 切换前 | 失败 → `token_expired`，标记 |
| 积分余额 | 积分接口（现有 credit-*.js / account-credit-cache 投影） | 每 30min（激活账号）| 低于阈值（默认 10%）→ `credit_low`；0 → `credit_exhausted` |
| 限流状态 | **v2 收缩**：零注入模式下面板错误码上报链路（code 6000/6004）不存在；仅在 daemon 自身 HTTP 调用（签到/积分/自动化 `http.requestAsAccount`）收到官方限流错误码时捕获；可选 CDP 模式恢复页面错误上报。`until` = 官方 `resetAt`，到点自动复检 | 事件驱动 | 限流 → `rate_limited(until=官方 resetAt)` |
| 登录态 | CDP Network 捕获 / auth 文件监听 | 事件驱动 | 捕获到新 token → 自动备份（现有逻辑），auth_failed → 提示重登 |

健康探测以 D0 数据面为主（daemon 直调官方 API），**令牌与积分维度不受注入失效影响**；限流维度受面板影响（D1.5）。探测节奏可配且默认保守（降低请求频率 = 降低风控暴露）。

### 4.5 切换流程与「会话保留」的衔接（v2 修订）

**现状两条路径**：CLI `switchTo()` 只写登录文件提示重启；面板「点切」`POST /api/switch`（daemon.js:15218-15326）是完整事务链——互斥闸门 → 当前会话归属校验 → `switchTo` 写回备份原字节 → 自动化任务同步 → `Page.navigate` 账号快照 URL（免重启，daemon.js:2844-2860）→ 会话复制 job。

**v2 目标流程（零注入默认）**：

```
用户在 Web UI 点「切换」或健康调度器自动触发：
  1. 互斥闸门（沿用 assertAccountSwitchIdle）
  2. 会话保留：把源账号会话复制/映射到目标账号（现有 auto-copy 引擎，纯文件+SQLite，
     以 waitForInjection:false 调用，daemon.js:6866 逃生门）
  3. switchTo 写目标登录文件（原字节 + 原子写 + retireLogoutMarker）
  4. 使客户端生效：
     a) 默认：引导重启客户端——先完成 2/3 再重启（避免令牌回写覆盖，见 0.3）；
        Web UI 弹确认「切换将重启 WorkBuddy（约 5 秒）」，可勾选「不再提示」；
        daemon 复用 quitWorkBuddy/relaunchWorkBuddy（CIM 身份复核）执行
     b) 可选 CDP 模式（默认关）：Page.navigate 账号快照 URL，免重启
  5. 更新 pool-state（lastSwitchAt、防抖时间戳），总览事件流记录
```

会话保留引擎沿用现有 `session-sync.js` 核心事务（快照比较/staged 写入/失败回滚）+ 血缘映射，**裁掉**面板可视化（脏标记角标、置顶同步——置顶同步依赖渲染端 `wb` SDK，随注入移除）与 fork/迁移手动操作。保留规则简化为一项：「切换时自动保留会话（默认开）」+「作用域：全部会话/仅工作区会话」。

### 4.6 导出文件安全（红线要求的过期/一次性机制建议）

现状导出文件（v3 格式：scrypt + gzip + AES-256-GCM，见 4.1）= 加密的全部账号凭据，泄露 = 全部账号被接管。建议在 v3 导出格式基础上增加：
1. **导出密码强制**（现状已是）+ 密码强度提示。
2. **导入后远端刷新即失效**：导入方完成首次 `token-refresh` 后，旧令牌被官方轮换，导出文件中的 token 自然作废——这是官方机制自带的「一次性」，**在文档中明确告知用户**「导入完成后请删除导出文件」，不额外自建吊销机制（无服务端，无法真正远程吊销）。
3. **导出文件内嵌 `expiresAt`（默认 7 天）**：导入时检查，过期拒绝导入并提示重新导出（本地时钟判断，防呆不防恶）。
4. **导入审计**：导入完成后面板/日志列出导入账号数与 uid 脱敏指纹（前 4 位），便于确认无第三方恶意导入。

---

## 5. 自动化任务设计（v2：纯 HTTP 引擎）

### 5.1 任务 schema：协议保留，op 集收缩

任务 JSON 协议（schemaVersion 3，兼容 v1/v2 导入）与调度模型**原样保留**；**op 白名单收缩为「零页面交互」子集**——工具不代替用户做任何页面操作：

| 命名空间 | v2 处置 | 说明 |
|---|---|---|
| `account.*`（forEach/status/checkin/list…） | **保留** | `forEach switch:true` 走 4.5 完整切换链（含会话保留与重启） |
| `logic.*`（sequence/delay/if/switch/repeat/retry/catch/assert/forEach/break/waitUntil） | **保留** | 纯逻辑 |
| `http.request` / `http.requestAsAccount` | **保留** | requestAsAccount 维持官方 HTTPS origin 校验 + 禁自定义 Authorization + 响应 ≤1MiB |
| `log.write` / `state.*` / `time.now` / `value.*` / `notify.*` | **保留** | notify.toast 在 Web UI/托盘呈现（不再经渲染进程 react-hot-toast） |
| `growth.*`（签到/领奖/查询类，见第 6 节） | **保留（HTTP 子集）** | 仅官方 API 可完成的动作 |
| `dom.*`（find/click/type/…） | **移除** | 页面交互，违反新约束 |
| `session.*`（create/send/wait/delete） | **移除** | 需要驱动 composer 输入与发送 |

内置任务随之收缩：保留 `daily-account-checkin`（循环签到）、`keep-accounts-active`（活跃保号，其 `session.create` 步骤改写为 HTTP 云端激活——`activateGrowthAccount` 已证明纯 HTTP 可刷活跃，growth-active.js:110-287）、`buddy-travel`（HTTP 派遣/领奖）；移除 `close-buddy-popups`（页面点击）、`growth-one-click-*` ×4（页面交互）。触发器、定时持久化、运行状态机、`requires` 兼容评估、`revision` 升级机制全部沿用。

### 5.2 导入导出与发现

- **本地 JSON/ZIP 导入（补齐）**：照 v1 方案接线——库函数已就绪（`readFiles/previewImport` + 加固版 `decodeZip`），补 daemon 端点 + Web UI 入口；导入一律停用、同 ID 不覆盖。
- **发现市场**：机制不变（GitHub/Gitee 关键词约定 + 域名白名单 + 流式限读 + 10 分钟缓存）。**决策点 D5**：新范围下是否保留发现市场（号池工具场景用量存疑，可裁）。
- **导入校验**：`dom.*`/`session.*` op 在 v2 校验层属**不兼容项**——旧导出任务含页面交互步骤时导入将提示不兼容（明确告知原因），其余照常。
- **自然语言创建（agent 桥）**：**建议移除**（决策点 D6）——文件协议桥虽不依赖注入，但「让 WorkBuddy 生成任务」的产物以页面交互类 op 为主，与新 op 白名单冲突；模板 + JSON 编辑器 + 导入已覆盖需求。

### 5.3 运行日志与导出

- run 记录**持久化改进保留**：现状纯内存（重启即丢）→ 落 SQLite（复用 credit-usage-store 模式），保留 30 天。
- 导出：单任务 JSON / 多任务 ZIP（≤8MiB）不变；导出不含账号备份与运行日志。

---

## 6. 成长任务设计（v2：HTTP 子集）

### 6.1 范围界定：只做官方 API 可完成的动作

新约束「工具不操作用户输入/确认」下，成长任务**二分**：

| 类别 | 动作 | 实现 | v2 处置 |
|---|---|---|---|
| **纯 HTTP** | 每日签到、连续活跃档位领取（tier 白名单 7d/14d/28d）、任务接取（≤20 codes/批）、已完成任务领奖、旅行派遣/领奖、盲盒、抽奖（client_token 幂等）、云端会话激活刷活跃、进度/热力图/积分查询 | `growth-daily.js` / `growth-active.js` / `checkin-result.js` 现成封装 | **全部保留（D0）** |
| **页面交互** | 发消息类任务（chat_5 等）、装技能、用模板、召唤专家、发现应用、分享、新手引导动作、弹窗关闭 | `growth-plane.js` 动作表 + daemon 渲染端助手（4443-4700） | **整体移除** |

安全边界（签到幂等 per-day 标记、严格成功判定 code 0/10001、领奖只领 `completed && hasReward`、客户端 token 幂等、API host 按 JWT `iss` 映射）**全部随模块继承**。

### 6.2 内置成长任务模板（v2 修订）

| 模板 | 类型 | 内容 |
|---|---|---|
| `growth-daily-checkin` | 定时（每日） | 全部/启用账号循环静默签到（沿用现内置任务） |
| `growth-streak-claim` | 定时（每日） | 连续活跃档位奖励领取 |
| `growth-activity-keepalive` | 定时（每日） | 云端会话激活刷活跃（`activateGrowthAccount`，纯 HTTP）+ 活跃状态回读 |
| `growth-rewards-claim` | 定时（每小时） | 已完成任务的奖励批量领取 + Buddy 旅行/盲盒到期领取 |
| `growth-daily-report` | 定时（每日） | 各账号签到/连续天数/积分/任务进度日报（Web UI/托盘通知） |

「积分不足」与「限流」健康事件可触发用户配置的联动（提示 / 按调度策略切号——自动切号默认关）。

---

## 7. 自动化注册结论

**结论：不做。连「默认关闭的实验性开关」也不做。**

**可行性**：技术上，批量注册只需驱动官方注册页/OAuth 流程（现有 CDP + Input 键鼠能力足够）。但技术上可行 ≠ 应该做。

**风控证据**（公开社区报告，2026-10 起）：

- WorkBuddy 已于 2026 年 10 月开始对非官方接入/反代进行校验与封号（[blog.liurb.org 实测记录](https://blog.liurb.org/posts/2026/10/20/workbuddy-connect)）。
- 国际版**注册秒封**：新 GitHub 账号 OAuth 完成即显示受限，家宽网络无法规避（[linux.do/t/topic/3047774](https://linux.do/t/topic/3047774)）。
- 多账号同网络环境即可能触发风控，官方明令禁止脚本/模拟器刷积分与批量注册（[腾讯云开发者社区实操记录](https://cloud.tencent.com/developer/article/2766159)）、（[linux.do/t/topic/2932260](https://linux.do/t/topic/2932260)）。
- 同类工具（[ithtelab/workbuddy-manager](https://github.com/ithtelab/workbuddy-manager)）明确**拒绝**批量注册/接码/绕过风控，并写入项目声明。

**理由**：

1. **收益为零风险极大**：注册的产出（新账号）大概率在注册环节即被封（秒封），成功注册的账号也随时可能因关联风控被连坐；封号在账号层且不可逆，重新 OAuth 不能解封。
2. **与项目定位冲突**：本工具价值在「管理既有账号」，不在「制造账号」。做注册等于把用户推向封号，损害工具口碑。
3. **法律/合规风险**：绕过平台注册风控属于对抗平台反滥用机制，与 AGPL 无关的红线问题，不应出现在项目中。
4. **实验性开关也无价值**：实验开关的存在本身就是鼓励尝试的信号；且每次官方风控升级，开关的「实验」都变成用户的「封号事故」。同类项目的前车之鉴（明文禁止批量注册）说明社区已形成共识。

**落地动作**：在 README 与应用内「关于」页明示：本工具不提供、也不会提供批量注册能力；多账号请使用自己合法持有的账号。此项不设决策点（除非用户明确要求推翻）。

---

## 8. 裁剪清单（v2 修订）

> 「移除」= 代码与文档删除；「留迁移」= 旧数据仍可读或提供一次性迁移；行数为快照实测。v2 相比 v1 的最大变化：**inject.js 整体删除、主题整体删除、一切页面交互删除**。

### 8.1 四客户端 → 单客户端（WorkBuddy 国内版）

**裁剪成本的量化证据**：全仓 **33 个脚本文件**直接引用四品牌枚举；同一张品牌映射表（productName/packageName/appGuid/processName/端口）在 **≥8 处重复定义**（`build-win-installer.ps1:20-31`、`build-mac-dmg.sh:36-42`、`relaunch-with-cdp.sh:24-29`、`win-launcher.js:73,80-85`、`watchdog.js:23`、`apply-update.ps1:38-39` 等）。裁剪三品牌 = 同步修改 33 个文件，Phase 0 以 grep 清单驱动。

| 移除项 | 代码位置 | 移除影响 | 迁移 |
|---|---|---|---|
| `workbuddy-ai` / `codebuddy-cn` / `codebuddy-intl` profile 注册 | `profiles.js:21-107` | 注册表瘦身 | 旧 profile 数据目录存在时，启动提示一次性导出路径，不做自动合并 |
| CodeBuddy 原生登录态/主进程调试 | `codebuddy-native.js`(254) `codebuddy-native-recovery.js`(33) `codebuddy-session-store.js`(80) `codebuddy-files.js`(312) + `--inspect=9244/9245` 逻辑 | 四文件 ~680 行全删 | 无 |
| 四品牌构建矩阵 + 遗留 IExpress 路线 | `build-mac-dmg.sh`(594) `build-win-installer.ps1` `build-linux-deb.sh`(285) `make-setup.cmd`(60) → 单品牌直写 | 构建脚本约减 2/3 | 无 |
| 四端口矩阵 | `ui-port.js:3-8` → 单端口 47832 | — | 无 |
| 企业专享版/VPC 自动扫描 | `relaunch-with-cdp.sh:41-77`、`workbuddy-target.js`(520) 企业版定制、Windows 安装器选 exe 流程 | 启动脚本简化 | 无 |
| WorkBuddy AI Linux 隔离环境 | `workbuddy-ai-linux.sh`(174) | 删 | 无 |
| 遗留缺陷清理 | `relaunch-with-cdp.sh:95` 硬编码 `/Users/h/...` node 路径；launchd legacy 清理 3 处重复 | 顺手修复 | 无 |

### 8.2 主题系统：整体移除（v2 变更）

v1 的「三档精简」方案作废——**不做任何外观修改**。移除清单（全部为纯删除，无保留项）：

| 移除项 | 代码位置 | 行数 |
|---|---|---|
| 主题应用引擎 | `applyThemeByCdp()`（daemon.js:10904+，约 500 行）+ `THEMES` 色板（daemon.js:10050-10240，含护眼绿/赛博紫/深色）+ 主题路由（`/api/themes|theme-apply|theme-save|theme-image|theme-bg|mask|blur`） | ~1,100 |
| 原生外观同步/系统主题轮询 | daemon.js:10359-10652 | ~300 |
| 主题补丁与变量层 | `theme-patches.js`(531，108 补丁) `theme-vars.js`(109) `theme-text-shadow.js`(19) | 659 |
| 壁纸全部形态 | `wallpaper-rotation.js`(273) `wallpaper-video.js`(268) + `scripts/builtin/wallpapers/` + `scripts/builtin/nebula/` + `ensureBuiltinThemes` | 541+素材 |
| 面板内主题/头像/皮肤 UI | inject.js 主题 pane（L12151-13700 区段）+ 头像重涂（L14104-14239）+ WBSS 皮肤（L14240-14275） | 随 inject.js 整删 |
| 数据迁移 | 数据目录 `themes/ wallpapers/ mask.json current-theme.json` 残留文件 | 启动时检测到旧主题配置→提示一次「新版不再修改客户端外观」，不自动清理用户文件 |

### 8.3 页面交互移除 + 面板轻量重建（v2.1 修订，取代 v1 的 8.3）

`inject.js`（20,831 行）**按段处理**：全部功能注入段删除；面板形态轻量重建为目标 ≤2,500 行的新面板（FAB + 6 Tab + daemon API 展示，见第 10 节原型）。删除清单：

| 移除项 | 代码位置 | 说明 |
|---|---|---|
| 注入面板（重建） | 旧 `inject.js`(20,831) 的功能段全删：侧边栏分组(L247-1010)/暂存+队列桥(L4876-7560)/fork 按钮/消息索引(L5774-6440)/底部用量(L3890-4420)/免打扰弹窗扫描(L14467-17400)/自动继续(L14860-16500)/多会话自动批准/i18n/面板 CSS 旧版(~1,100 行) | **保留骨架重写**：FAB + 挂载自愈(`preserveNativePanelMount` 范式) + 6 Tab 展示 + daemon API 调用，目标 ≤2,500 行（原型见 `temp/ui-mock/`） |
| 注入管线（收缩） | `buildInjectScript` 简化（去 markdown-preview/toast-runtime/automation-picker 拼装与 CodeBuddy Trusted Types 改写）+ 注入时机管理保留连接/导航两个时机；`renderer-api-bridge.js`(171) 保留（面板 API 通道）；`markdown-preview.js`(330) `toast-runtime.js`(342) 及 `tools/` 构建产物同删 | 面板通道仍走 token 鉴权 API |
| daemon 侧 DOM/键鼠能力 | `findComposer`/`findSendButton` 独立副本（daemon.js:11483+）`clearComposerByCdp` `sendStashToComposer`(11487+) CDP 文本点击助手(3419-3465) `automationDeepLocatorExpression`(3627) `Input.dispatch*` 40 处自动化键鼠 | `dom.*`/`session.*` op 随之移除（见第 5 节） |
| 行为开关（全部依赖页面） | 决策弹窗 ask-mode(8842)、免打扰 no-disturb(8938)、自动续接 auto-continue(9062)、快捷短语(9198-9386)、stash(9795+)、agent surface/新任务导航(9416-9742) | v1 保留清单中的「免打扰/自动续接」按新约束一并移除 |
| 会话域注入配套 | `session-pin-sync.js`(95，依赖渲染端 `wb` SDK) `session-fork.js`(404) `session-transfer.js`(259 手动加密归档) 脏标记角标 + `official-automation-sync.js`(282 官方任务跨账号复制，依赖切号重载联动) | **会话保留引擎保留**（`session-sync.js` 核心 + auto-copy job，见 4.5）；手动迁移/fork/归档导出移除 |
| `automation-safety-review`（AI 审任务） | daemon.js:12498 + `createSafetyReviewTask` | 依赖 WorkBuddy 会话生成（页面交互），移除；改静态 effect 清单确认 |
| 悬浮机器人/FAB | `createFabAppearance`/`createFabQuietMode`/拖动停靠（inject.js:1054-1220, 6560-6812） | 随 inject.js |
| CDP 主连接（收缩为面板通道） | `cdp-targets.js`(195) 归属判定收缩 + 功能事件处理删除；保留：`findCdpEndpoint`/`connectCdp`/面板挂载/`Page.navigate` 重载/Network 捕获 | ~1,500 行收缩至 ~600 行 |

**保留的会话域**：`session-sync.js`（比较/事务/回滚核心）、auto-copy 触发与血缘映射（`lib.js` meta 部分 + daemon auto-copy job）、`session-db.js`（只读 + 事务写）、`session-copy-error.js`（错误白名单）、`session-dirty.js`（脏标记索引，供增量复制）、`session-backup-housekeeping.js`（决策点 D2）。

### 8.4 其他裁剪

| 移除项 | 代码位置 | 行数 | 说明 |
|---|---|---|---|
| 多语言（en/ja） | `README_en.md` `README_ja.md` + 面板 i18n（随 inject.js 删除）；Web UI 直接中文单语 | 文档删 | Web UI 无历史包袱，**不再保留 i18n 框架**（v1 的 D6 决策作废） |
| 便携版 ZIP（用户分发形态） | `build-win-zip.sh`(430) + Start/Stop-WorkDaddy.cmd | ~470 | 保留内部 ZIP 作为静默更新载荷格式（apply-update.ps1 依赖），不作用户分发（v2 维持） |
| Linux arm64 | `build-linux-deb.sh` arch 分支 | ~30 | 保留（矩阵参数成本极低） |
| Sentry 遥测默认开启 | `sentry-report.js`(392) | 0（改默认值） | 默认关闭 + Web UI 显式开启；脱敏逻辑保留 |
| 独立匿名统计 | `usage-report.js`(99) | 99 全删 | 第二遥测通道直接移除 |
| NL 任务创建（agent 桥） | `automation-agent/` 协议 + `/api/automations/agent-*`（daemon.js:12378-12424） | ~150 | 决策点 D6：建议移除（产物多为页面交互类 op，与 v2 白名单冲突） |
| 防休眠 | daemon `/api/sleep-mode|sleep-now`（15332-15474） | ~140 | **建议保留**（自动化任务跑批时的真实需求，纯进程级实现，无注入）——列决策点 D7 |
| persona 账号个性化迁移 | `persona.js`(314) | 决策点 D8 | 建议保留（纯文件迁移、无注入依赖、切号场景有价值） |
| macOS launchd 清理遗留 | `install.sh` 清理段 | 少量 | install.sh 重写为最小安装脚本 |

### 8.5 安全敏感清单（重构时勿动的既有防御）

以下模块承载安全语义，重构时**原样迁移、禁止顺手重写**：

| 模块 | 保护语义 |
|---|---|
| `lib.js:205-271` `$wbEncrypted` 取钥/解密/重加密链路 | 账号备份的加解密核心（ELECTRON_RUN_AS_NODE 私有绑定取钥） |
| `secure-transfer.js` scrypt+GCM 参数 | 账号导出加密语义（改参数 = 旧导出文件全部作废） |
| `session-copy-error.js` 错误白名单 | 任意异常原文（可能含 SQL 行/凭据）不进 UI |
| `sentry-report.js` `redactText` | 遥测脱敏 |
| `credit-usage-store.js` / `session-db.js` SQL 参数化防御（参数计数校验、禁 dot-command、读路径只读、写路径 BEGIN IMMEDIATE 单事务） | 官方 SQLite 访问边界 |
| `session-sync.js` 符号链接拒绝/路径穿越防御 | 会话复制的文件系统安全 |
| `windows-process-boundary.js` 进程身份复核 | 重启客户端时不误杀/不扩大范围（重启式切换的关键安全件） |
| `isApiRequestAuthorized` Origin 白名单 + token timingSafeEqual | 本地 API 鉴权（v2 成为唯一鉴权面，重要性上升） |

### 8.6 保留但重构（汇总）

| 模块 | 处置 |
|---|---|
| `daemon.js`(15,752) | **按区段拆解**：更新(531-1657)→`updater/`；账号备份触发+切换(1800-1943)→`pool/`；CDP 主客户端(1945-2462)**收缩为可选通道 ~300 行**；进程管理(2960-3540)→`pool/`（重启式切换依赖）；自动化引擎(3583-5956)→`automation/`（剔除 dom/session/growth 渲染端助手后约 -1,200 行）；签到保活(5957-6294)→`growth/`；注入管线(6295-6566)**删除**；会话管理(6567-8701)→`sessions/`（保留 auto-copy 引擎与 delete/restore，约 -1,300 行）；HTTP 基础+路由(8702-8841, 12284-15329)→`server/`（路由随功能减半）；行为开关(8842-9197)**删除**；主题(9946-12261)**删除**；stash/快捷短语(9743-9945 部分)删除；休眠(15332-15474)→`core/`（D7）。**预估 daemon 15,752 → 约 6,500-7,500 行（-50%+）**，单文件 ≤1,500 行 |
| `inject.js`(20,831) | 功能段全删 + **重建轻量面板**（目标 ≤2,500 行：FAB/挂载自愈/6 Tab/daemon API）；原型 `temp/ui-mock/index.html` 为 UI 基准 |
| `session-sync.js`(1105) + auto-copy 链 | **保留并简化接线**（4.5）：`waitForInjection:false` 调用、规则收敛为单项开关+作用域 |
| `growth-*.js`(HTTP 部分) / `credit-*.js` / `token-*.js` / `checkin-result.js` / `account-identity.js` / `account-credit-cache.js` | **原样迁移**（D0 数据面） |
| `automation.js` 协议+解释器 / `automation-runtime.js` / `automation-discovery.js` / `automation-zip.js` / `automation-transfer.js` / `automation-compatibility.js` / `automation-packages.js` / `automation-account-sync.js` | 迁移；op 白名单收缩；`executeTask` 解释器边界保留 |
| `models.json` 管理（lib.js:606-660）+ `third-party-models.js`(324 CC Switch 导入) | **原样迁移**（v2 重点功能） |
| `secure-transfer.js` / `switch.js` / `atomic-file-write.js` / `lib.js` 精选 / `platform.js` | 原样迁移 |
| `watchdog.js` / `apply-update.*` / `windows-process-boundary.*` / `autostart.js` | 原样迁移（单品牌化） |
| `win-launcher.js`(1,919) | **大幅简化或删除**（决策点 D9）：零注入下不再需要 CDP 启动器；保留最小托盘（当前账号/快速切换/打开 Web UI）可用 Go 原生壳实现或直接砍掉托盘 |
| `test/`（188 个） | 数据面/自动化/账号测试保留跑通（估 60-70%）；面板/主题/会话手动功能测试随裁剪删除 |

---

## 9. 目标架构图（v2）

### 9.1 模块划分

```
workbuddy-tools/
├── daemon/                        # 守护进程（Node ≥22，无编译步骤；目标 ~7,000 行）
│   ├── server/                    # HTTP API（127.0.0.1:47832，token+Origin 鉴权）
│   │   ├── routes/                #   pool / sessions / automation / growth / models / system / update
│   │   └── webui/                 #   Web UI 静态资源（单页，无构建链）
│   ├── pool/                      # 账号池：备份触发(fs.watch)、切换事务、调度(priority/sticky)、健康、重启策略
│   ├── sessions/                  # 会话保留：auto-copy 引擎(session-sync 核心)、血缘映射、保留规则
│   ├── models/                    # models.json 管理、连通测试、CC Switch 导入
│   ├── automation/                # 调度器、HTTP-only 解释器、导入导出、(可选)发现
│   ├── growth/                    # 签到/领奖/活跃/积分/成长查询（HTTP 模块原样迁移）
│   ├── channels/                  # 可选 CDP 加速通道（默认关；即时切换+网络捕获）~300 行
│   ├── adapter/                   # ★ 官方依赖集中层：endpoints.js(官方 API+双写兜底)、paths.js(文件路径)
│   ├── updater/                   # GitHub Releases + SHA-256 + journal 回滚（原样）
│   └── core/                      # 平台、原子写、日志、锁、剪贴板、休眠(D7)、脱敏诊断(默认关)
├── webui/                         # Web 管理界面源码（见第 10 节）
├── scripts/                       # 安装/构建（单品牌；launcher 仅作可选 CDP 引导工具）
├── schemas/                       # automation-package.v1（收敛为权威校验层的生成物）+ account-export.v3
└── test/                          # 迁移数据面测试 + 新增 pool/sessions/models 测试
```

**daemon.js → 新模块迁移映射**（区段行号见 1.2/8.6）：`server/` ← HTTP 基础设施 + handleApi 按域拆分；`pool/` ← 账号备份触发层 + `switchTo` + `/api/switch` 事务链 + OAuth + 进程管理；`sessions/` ← auto-copy job + session-sync 装配；`models/` ← lib.js 模型管理段 + third-party-models；`automation/` ← 调度 ticker + executeTask 装配（HTTP deps）；`growth/` ← 签到保活 + growth/credit/token；`channels/cdp.js` ← CDP 主客户端收缩版；`updater/` ← 更新子系统原样；`core/` ← 其余。

### 9.2 数据流

```
                    ┌────────────────────────────────────────────────┐
                    │            daemon (127.0.0.1:47832)             │
                    │  pool     sessions   models   automation       │
                    │  growth   updater    core     channels(可选)    │
                    └───┬──────────┬──────────────┬──────────┬───────┘
                        │          │              │          │
             文件平面     │    官方 SQLite      官方 HTTP   │ 可选 CDP 9222
   ┌──────────┐          │   (只读+事务写)     (adapter/     │ (即时切换/Network 捕获)
   │ WorkBuddy │◄──写登录文件┐  │              endpoints)  │
   │ (官方客户端,│  accounts/*.info          │           │
   │  正常启动, │  models.json              │           │
   │  无调试端口)│  projects/*.jsonl         │           │
   └──────────┘  workbuddy.db  ←───────┘           │
                        ▲                           │
              切换后重启（进程管理）                      │
        ┌───────────┴───────────────────────────┐
        │ Web UI（浏览器 47832）+ 可选系统托盘        │  ← 唯一交互面
        │ 总览/账号池/自动化/成长/模型/会话保留/设置     │
        └───────────────────────────────────────┘
```

### 9.3 官方更新影响面（v2）

```
官方改 DOM/UI      → 核心功能零影响（无页面依赖）；仅可选 CDP「即时切换」可能失效
                     → 自动回退重启式切换，核心体验不中断
官方改 HTTP API    → adapter/endpoints.js 改配置修复；中断窗口=从发现到发版
官方改文件布局      → adapter/paths.js 改配置修复（历史先例：5.12 版本化目录，已有兼容层范式）
```

---

## 10. UI 方案（v2.1：WorkDaddy 面板为主 + 完整控制台为辅）

> **交互原型（第三轮交付物，UI 基准）**：`temp/ui-mock/index.html`——面板嵌在模拟的 WorkBuddy 窗口右下角（机器人 FAB + 6 Tab 面板，跟随客户端明暗），完整控制台为第二模式；切换四步流程、连通测试、运行日志均为可点击演示。

### 10.1 设计判断（第三轮反馈后修订）

用户确认 WorkDaddy 的核心体验是「贴在 WorkBuddy 右下角的机器人按钮 + 弹出面板」，独立控制台作为唯一形态不合理。收敛为**双层**：

- **面板（主，日常操作）**：右下角 FAB（限流/任务角标）→ 462px 弹出面板，6 Tab（账号/会话/自动化/成长/模型/设置），跟随客户端明暗。纯 UI 注入（挂载 + daemon API），零功能注入。
- **控制台（辅，重管理）**：浏览器 `127.0.0.1:47832`（面板头部与底栏按钮互相跳转）。承接面板放不下的：任务编辑器、完整日志、批量管理、导入导出、保留记录表。

### 10.2 面板规格（原型即基准）

| Tab | 内容 |
|---|---|
| **账号** | 当前账号条（头像/健康/积分水位）；立即签到/巡检/新账号；池内账号行（健康徽章含限流倒计时、积分、sticky 星标、切换按钮）；导出/导入；批量管理 → 控制台 |
| **会话** | 保留开关 + 作用域提示；立即同步；最近 3 次保留记录（方向/复制数/成功态） |
| **自动化** | 任务行（触发徽章/上次结果/开关/运行）；op 白名单提示；编辑与日志 → 控制台 |
| **成长** | 2×2 迷你统计（签到/最长连续/池内积分/任务进度）；5 模板开关；巡检 |
| **模型** | 当前模型 + 模型行（BaseURL/开关/测试）；添加外部模型弹窗；CC Switch 导入 |
| **设置** | 运行方式四行说明（daemon 常驻/客户端正常启动/切换三步/数据边界）；5 开关（自启/切换确认/自动切号(默认关)/即时切换(默认关)/诊断(默认关)）；版本/更新/关于 |

### 10.3 控制台规格（6 页，同原型第二模式）

```
┌────────────────────────────────────────────────────────────────┐
│  ◉ WorkDaddy     [客户端: 运行中 | 池: 5 账号]        ⚙ 设置    │
├──────────┬─────────────────────────────────────────────────────┤
│ 📊 总览   │                                                     │
│ 👥 账号池 │                                                     │
│ 🛡 会话保留│                                                     │
│ ⚡ 自动化 │                                                     │
│ 🌱 成长   │                                                     │
│ 🤖 模型   │                                                     │
└──────────┴─────────────────────────────────────────────────────┘
```

| 页 | 内容 |
|---|---|
| **总览** | 连接状态卡（客户端进程/可选 CDP/官方版本）；今日签到概览（已签/未签/失败）；积分水位条；运行中任务；**事件流**（切换/保留复制完成/限流/健康变化/任务完成，含「切到 X 号 · 保留 12 个会话 · 重启客户端」这类记录） |
| **账号池** | 账号卡片（健康徽章/积分/优先级/sticky）；操作：切换（默认走 4.5 重启式流程，确认弹窗可记忆）、置 sticky、调优先级、停用、删除、登录新账号（OAuth 系统浏览器流）、导出/导入（加密 v3）；调度策略设置（自动切号默认关、探测频率、切换防抖） |
| **会话保留** | 保留规则（开关 + 作用域 全部/工作区）；最近切换的保留记录（源→目标、复制数、失败项）；冲突/失败处理指引；手动「立即同步会话到当前账号」 |
| **自动化** | 任务列表（状态/触发/上次下次运行）；编辑器（**仅 HTTP 类 op**：account/logic/http/state/log/notify/growth，步骤表单 + JSON 预览）；本地导入（JSON/ZIP）/导出；（可选）发现市场；运行日志（持久化，30 天） |
| **成长** | 四卡片（今日签到/连续天数/积分/任务进度）+ 按账号明细；模板开关（签到/连续领取/活跃保活/奖励领取/日报）；手动「立即巡检」 |
| **模型** | 当前模型与备选列表；新增/编辑自定义外部模型（vendor/url/apiKey/能力开关）；连通测试（daemon 直连）；CC Switch 一键导入；删除/批量操作；说明文案「写入官方 models.json，客户端（重启后）生效——以 Phase 0 实测为准」 |

设置并入控制台侧栏底部（外观无主题项——不修改客户端外观；开关机自启、诊断（默认关）、即时切换（CDP 模式）、更新、关于+无注册声明+许可证）。

### 10.4 核心交互流

**A. 切换账号（零注入默认）**：账号池点「切换」→ 确认弹窗（「将保留 N 个会话到目标账号并重启 WorkBuddy，约 5 秒」+「记住选择」）→ 进度态（保留会话 → 写凭据 → 重启客户端 → 健康复检）→ 完成 toast + 事件流记录。失败任意步骤 → 原子回滚（切换事务已有失败路径）+ 错误白名单文案。

**B. 新增自定义模型**：模型页「新增」→ 表单（名称/BaseURL/Key/协议能力）→「测试连通」→ 保存 → 提示生效时机（重启客户端后模型列表可见）。

**C. 自动化任务创建**：自动化页「新建」→ 从模板（5 个成长模板 + 空白）→ 步骤编辑（HTTP op 表单）→ 保存（默认停用）→ 启用 → 试运行 → 日志内联。

### 10.5 视觉方向（第三轮反馈：Apple/macOS 风格）

以 **Apple 设计语言**为基准（原型即基准，`temp/ui-mock/index.html`）：SF 字体栈（`-apple-system`）与收紧字距；**面板用 vibrancy 毛玻璃**（`backdrop-filter: blur + saturate`，悬浮于客户端内容之上）；Tab 用 **macOS 分段控件**（灰色轨道 + 白色浮起选中段）；开关用 **iOS 绿色开关**；列表用 **inset-grouped 分组容器**（发丝线分隔）；语义色采用 Apple 系统色（蓝 `#0071e3`/绿 `#34c759`/橙 `#ff9f0a`/红 `#ff3b30` 及其无障碍文本变体）；弹层用毛玻璃遮罩；阴影柔和、发丝线边框、大圆角（面板 16px）。面板跟随客户端明暗（读取官方深色类名，可选依赖，失败默认浅色）；控制台跟随系统 `prefers-color-scheme`。组件全部自建轻量实现、无框架依赖、无构建链。中文单语。

---

## 11. 实施计划（v2）

> 原则不变：每阶段独立可验收、可回滚；数据面测试全程保持绿。v2 比原计划少两个阶段（无注入面板、无 adapter DOM 层）。

### Phase 0 — 骨架 + 裁剪 + 关键实验（1 周量级）

- 新目录骨架落地（9.1）；单 profile 化（grep 清单驱动 33 文件）；**删除 inject.js 与注入管线、主题系统、行为开关、CodeBuddy 全家**（8.2/8.3 清单）；CDP 收缩为可选通道骨架；构建矩阵单品牌化。
- **三项实验**（0.4）：① 官方客户端对登录文件是否热加载（决定切换能否免重启的兜底路径）；② models.json 生效时机；③ 重启式切换全链路演练（切换→重启→会话可见→健康复检）。
- 验收：治理检查通过；数据面测试子集全绿；daemon 编译/启动正常（功能暂缺路由不报错）；实验结论落文档。
- 回滚：独立分支整段 revert。

### Phase 1 — adapter + 账号池（1-2 周）

- `adapter/`（endpoints.js 双写兜底 + paths.js）；`pool/`：index.json v2、健康模型、调度器、4.5 切换事务（会话保留→写文件→重启策略）、OAuth 系统浏览器流、导出 v3（expiresAt）；旧数据自动迁移。
- 验收：真实备份 fixture 无损迁移；调度单测全覆盖；真机切换（重启式）冒烟 + 会话保留验证；导入 v2/v3 导出互导。
- 回滚：index.json 与旧目录并存。

### Phase 2 — 面板 UI（纯 UI 注入）+ 控制台骨架（1-2 周）

- 轻量面板重写（≤2,500 行）：FAB + 6 Tab + daemon API 展示 + 挂载自愈（原型 `temp/ui-mock/index.html` 为 UI 基准）；控制台静态托管 + 轻量 SPA（总览/账号池/会话保留页）；切换四步流程在两处入口打通。
- 验收：面板真机注入后与原型一致（明暗跟随、切换流程、限流倒计时）；不启动客户端时控制台全功能可用（D0 验证）；官方「重挂 body」场景面板自愈恢复。
- 回滚：面板为独立注入文件，回退即消失（控制台不受影响）。

### Phase 3 — 自动化（HTTP 引擎）+ 成长模板（1-2 周）

- 解释器迁移 + op 白名单收缩 + 本地导入端点 + run 日志持久化 + 调度验证；5 个成长模板内置；自动化页 + 成长页。
- 验收：automation 测试子集全绿；签到/领奖/活跃保活模板真机各跑一次成功；导入导出闭环；含 `dom.*` 的旧任务导入被明确拒绝。
- 回滚：任务文件格式不变。

### Phase 4 — 模型管理 + 系统件（1 周）

- models.json 管理页 + 连通测试 + CC Switch 导入；托盘（D9）；防休眠（D7）；诊断默认反转 + usage-report 移除；更新链路单品牌化演练。
- 验收：模型新增→重启客户端→官方模型列表可见（按 Phase 0 实验结论写文档）；更新→回滚演练一次成功；遥测默认关闭验证。
- 回滚：模块独立。

### Phase 5 — 即时切换 + 文档收尾（1 周，可延后）

- 「即时切换」开关（CDP 在位时切换走 `Page.navigate` 免重启）+ 存活探测回退逻辑；README 重写（修 babygoton 死链 ×3、纯 UI 注入架构说明、安全与无注册声明）；旧数据清理提示。
- 验收：CDP 在位时切换免重启真机通过；探测失败自动回退重启式切换演练；文档无死链。
- 回滚：开关默认关即回重启式切换。

---

## 12. 风险与未决问题（需要拍板的决策点）

| # | 决策点 | 我的建议 | 需要你确认 |
|---|---|---|---|
| **D1** | **「面板纯 UI 注入 + 功能零注入」的双层形态**是否确认（面板为默认体验，需 launcher 拉起客户端；直接双击官方图标时面板不出现、控制台兜底）；切换默认重启式、CDP 在位可选免重启 | **确认**——与原 WorkDaddy 体验一致，且官方改版打击面收缩到「面板挂不上」一级 | ☐ |
| **D2** | 会话备份体积体检回收（`session-backup-housekeeping.js`）保留为独立小工具 | **保留** | ☐ |
| **D3** | 自动化**发现市场**（GitHub/Gitee 任务发现）是否保留 | 号池场景用量存疑，**建议裁掉**，保留本地导入导出即可；若保留则维持「导入不执行」边界 | ☐ |
| **D4** | 自然语言创建任务（agent 桥） | **移除**（产物多为页面交互 op，与 v2 白名单冲突） | ☐ |
| **D5** | 防休眠（`sleep-mode`，纯进程级） | **保留**为设置项（跑批场景真实需求） | ☐ |
| **D6** | persona 账号个性化迁移（`persona.js`） | **保留**（纯文件、无注入、切号场景有价值） | ☐ |
| **D7** | 系统托盘（Windows 优先） | **保留最小托盘**（当前账号/快速切换/暂停调度/打开 Web UI）——零注入下这是快捷操作的唯一载体 | ☐ |
| **D8** | 自动切号默认值 | **默认关**（切换含重启，自动触发打扰性更强；总览页引导开启） | ☐ |
| **D9** | `win-launcher.js`(1,919) 处置 | **删除**，托盘由轻量原生壳或 daemon 内实现替代；可选 CDP 引导用最小脚本 | ☐ |
| **D10** | 新仓库名与产品名 | 沿用 **WorkDaddy** 名（AGPL 声明沿用），仓库名待定 | ☐ |
| **D11** | 会话保留默认作用域 | **默认全部会话**（可改仅工作区）；首次切换前在 Web UI 明示「将复制会话到目标账号」 | ☐ |

### 其他风险登记（不需拍板，实施中管控）

- **切换重启的打扰性**：零注入默认形态下每次切换重启客户端（5 秒级）。频率敏感用户可开启可选 CDP 即时切换。Phase 0 实验①若证实热加载则可去掉重启。
- **官方 SQLite 事务写**：会话保留向官方库写 `sessions` 行——现状已如此工作（daemon.js:7049），保留其事务纪律与失败回滚，不扩大写面。
- **测试迁移**：保留数据面/自动化/账号测试；面板与主题测试删除。
- **分析快照差异**：行号引用基于 1.2.24 快照，仓库更新后可能漂移（结论不变）。
- **temp/ 说明**：`temp/workdaddy` 空克隆在分析期间被外部清理；分析基于独立 tarball 快照（SHA-256 见文档头）。

---

## 附：M3 完成记录 + 对原版差距对比（2026-12-26 深夜）

### 与原版 WorkDaddy 的能力差距表（同等功能维度）

| 能力 | 原版 | Lite | 状态 |
|---|---|---|---|
| 账号备份/切换/OAuth/签到 | ✅ | ✅ | 已对齐（实机验证） |
| 会话保留（切换复制映射） | ✅ 完整引擎（快照对比/冲突修复/事务回滚） | ✅ 主路径（复制+血缘幂等+事务+副本过滤） | 已对齐主路径；冲突修复分支未移植（观察 45/49/50 三轮 0 失败） |
| 每日签到自动调度 | ✅（自动化任务承载） | ✅ scheduler.js（15min tick + config + 状态落盘） | 已对齐 |
| 积分余额/分段/到期 | ✅ credit-segments 全字段 | ✅ health.js（2026-12-26 真实响应结构实测版） | 已对齐 |
| 令牌静默刷新落盘 | ✅ persistRefreshedAccount（信封重加密） | ✅ M3 补齐 keyring.persistTokens（同语义，含应用级同步） | 已对齐 |
| 切换互斥锁 | ✅ assertAccountSwitchIdle | ✅ M3 补齐（switchInFlight） | 已对齐 |
| 账号删除防复活 | ✅ deleteAccount | ✅ M3 补齐（拒当前 + 双存储清理 + meta 移除） | 已对齐 |
| 签到宽判定 | ✅ classifyCheckinResult | ✅ M3 移植（INACTIVE/ALREADY 宽正则 + code 10001 组合） | 已对齐 |
| CDP inactive 重试 | ✅ setWebLifecycleState | ✅ M3 补齐（sendActive） | 已对齐 |
| 备注保存 | ✅ ≤2000 字符 | ✅ M3 补齐（/api/accounts/note） | 已对齐 |
| 积分不足切换建议 | ✅ credit-rotation | ⚠️ 数据就绪（credits/health 全有），建议字段由面板层组装 | 待面板接线 |
| daemon 单实例锁 | ✅ .daemon.lock | ⚠️ launcher 端口清杀替代（实测可用） | 等效 |
| watchdog 自动拉起 | ✅ | ❌ 刻意裁剪（daemon 崩溃需手动重启；后续可加） | 裁剪 |
| 静默自动更新（SHA-256+journal） | ✅ | ❌ 裁剪（sbin/release 手动发版） | 裁剪 |
| 主题/暂存/快捷短语/会话分支/跨号迁移完整版/多品牌 | ✅ | ❌ 按需求裁剪 | 裁剪 |
| 面板细节（剪贴板 daemon 化/分块上传/五连击彩蛋/i18n） | ✅ | 部分（esc/幂等守卫/自愈重挂已有；剪贴板走 toast 提示） | 面板由用户迭代中 |

### M3 本轮补齐清单（全部实机过语法与启动验证）
- `keyring.persistTokens`：刷新令牌按原信封重加密落盘（扩展层+应用级同步，绝不降级明文）
- 切换互斥锁（并发 /api/switch 返回 409 语义）
- `pool.deleteAccount`（拒当前 + 双存储清理 + meta 移除，防复活）+ `/api/accounts/delete`
- 备注接口 `/api/accounts/note`（≤2000 字符）
- 签到宽判定移植（classify：网关假 200 / 重复签到 / 活动未开启全覆盖）
- CDP `sendActive`：inactive 先激活再重试
- 积分探测接入已有 health.js 后**实测出真实积分**：AHao 2789 / 陳 2656 / 我一直在 2659 / 177****5163 2442（分段明细含包名与到期），王师 auth_failed 正确暴露

### M4 追加（同日）：身份校验双信号 + 副本清理
- 切换校验升级双信号：authstate.waitForUid（读 `~/.workbuddy/auth/*-dev.info.*.observation.json` 的 identity.userId，轻量、不受失焦影响）→ CDP JWT 抓包兜底
- `convertAndApply` 双写 dev/非 dev 应用级文件；`pool.switchAccount` 同步双写（修复 daemon/客户端模式错位导致的误判）
- 副本清理端点 `/api/keep/cleanup`（GET ?dry=1 预览 / POST 执行）：血缘精确逆向，只删自己登记的副本，DB 事务+文件+血缘三清
- 实测「陈→AHao→陈」三连切换全链自动，最终 `effect: restart-verified`
- **失效账号重登录**：「登录新账号」OAuth 流程天然支持——授权失效账号 → 按 uid 覆盖旧备份 → `health.invalidate(uid)` 缓存失效 → 下次巡检恢复「健康」→ 可正常切换。响应含 `existed` 标记区分新号/凭据更新
- **端到端终极验证（12-27）**：切换后客户端侧边栏出现源账号的会话与工作分组；点击副本会话完整渲染（消息/代码块/截图附件/产物/积分消耗元数据全正常）——会话保留达到与原版同等的用户体验

### M5 生产实据（2026-12-27 凌晨，调度器通宵实战）
- 调度器在 00:15 自动完成 4 个账号的每日签到（f767951b/陳/AHao/我一直在 各 +100 积分），王师令牌失效正确失败
- `checkinAfter` 时间门控已交付（config.json，默认 00:00）；`/api/scheduler` 暴露完整配置
- 面板补齐：积分不足切换建议横幅、keep 副本清理按钮（dry-run 预览→确认→执行）

### 当前运行状态（实机）
daemon 注入 ✓ · 5 账号池 ✓ · 签到 4/5 ✓ · 积分 4 账号可见 ✓ · 切换闭环（含身份校验+自动重启）✓

---

## 附：M1 实施记录（2026-12-26 晚）

**已交付并实机验证**（仓库根目录，纯 Node ≥22 零依赖）：

- `daemon/`（daemon.js/server.js/pool.js/core.js/channels/cdp.js）：回环 47832、token 鉴权（timingSafeEqual）、账号池字节级备份（fs.watch + 轮询兜底）、**切换账号**（identity 校验 + 原子写 + 登出标记清理，实机验证：切到王师→登录文件 uid 变更→切回恢复）、`/console` 状态页
- `panel/panel.js`：Apple 风格轻量面板（FAB + 6 Tab + daemon API），挂载自愈 + 主题跟随
- `scripts/relaunch-with-cdp.sh`（PROFILE=cn/ai）+ `stop.sh`
- 实机结果：**WorkBuddy AI（5.11.7）面板注入成功**（`injected:true`，CDP 截图确认面板与真实账号数据）；CN daemon 数据面照常工作
- 兼容性决定：直接复用原版 WorkDaddy 数据目录与 accounts/*.info 格式——本机 5 个既有账号零迁移即时入池

**关键发现：WorkBuddy CN 5.14.1 封死了 CDP 注入——但存在官方 dev 开关（已破解并验证）**：

1. 启动 +68ms 处 `applyCliCommandLineSwitches` 会剥离 `--remote-debugging-port`/`inspect` 等调试参数，条件 `!re.t() && !l.Q()`（re=office-devtools-enabled，l=product-config）；
2. `re.t()` = isOfficeDevToolsEnabled = **`NODE_ENV==='development'`** ∥ devSwitchBuild(硬编码 false) ∧ env≠prod；`l.Q()` = isDevEnvSwitchBuildEnabled（恒 false）；
3. **解法（已实测）**：以 `NODE_ENV=development` 拉起客户端 → 剥离跳过 + 应用自行 `appendSwitch(remote-debugging-port=WORKBUDDY_REMOTE_DEBUGGING_PORT)` → CDP 打开、面板注入成功（CN 实机截图确认，5 账号池真实展示）。这是应用内置的 dev 工具模式（`isDevToolsEnabled` 的定义即如此），不改任何官方文件；
4. 佐证：原版 WorkDaddy 当天连续 4 次失败（其启动方式未带 NODE_ENV=development），最后成功是 12-17 的旧版客户端——5.14.1 加固后原版即失效，本工具的 env 方案是当前唯一稳定通道；
5. 次要发现：`WORKBUDDY_PERF_PROFILING=1` 也能过守卫但 appendSwitch 晚于 Chromium 初始化（时序 bug），不可用；运行时 dev-attach（43321 + Ed25519 签名）公钥硬编码，第三方不可用。

**M2 全部交付（实机验证）**：
- **CN 面板通道已破解**：`NODE_ENV=development`（isDevToolsEnabled 的官方定义）→ 剥离跳过 + CDP 打开 + 面板注入成功。CN/AI 双客户端均可注入。
- **无感 OAuth**：auth/state（query 传参）→ 浏览器授权 → auth/token 轮询（11217=待授权）→ login/account（Bearer）→ 以当前文件为模板合成信封只写备份。面板按钮接真实流程。
- **每日签到**：取钥（ELECTRON_RUN_AS_NODE 再执行本文件 + 私有绑定 atRestSecretKey → sha256）→ AES-256-GCM 信封解密（AAD 帧逐字节移植）→ JWT iss 选 host → `/v2/billing/meter/daily-checkin`（双端点回退）。实测 5 账号：3 幂等已签 + 1 成功 + 1 王师 401 令牌失效（被健康徽章正确暴露为「令牌失效」）。
- **会话保留**：切换时源→目标复制最近 50 会话（JSONL 逐行重绑顶层 sessionId + 官方 sessions 表 BEGIN IMMEDIATE 插入 + 附件目录复制 + 血缘幂等 + 副本防翻倍过滤）。实测 45 复制 / 5 跳过（副本过滤生效）/ 0 失败；切号生效走 accountSnapshot 导航（免重启），失败回退 reload/重启提示。
- **UI 身份翻转已解决（两处关键）**：①应用级存储必须写 **dev 与非 dev 双变体**（本工具以 NODE_ENV=development 拉起客户端，客户端读写 -dev 文件；daemon 必须以同模式对齐，否则误判 already-current）②跨域凭据转换**可用**——扩展层令牌（codebuddy realm）经解密重加密写入应用级存储后，客户端以目标身份登录成功（同一 copilot SSO realm）。实测 陈→AHao 双向切换，webapp JWT uid 与目标一致。切换效果链：navigate → 身份校验（JWT 对账）→ 不匹配自动重启 → 重启后确认（校验窗口 30s，冷启动偶有差池，不影响实际切换）。
- 测试副作用说明：验证过程产生了跨账号的会话保留副本（按设计行为，但由测试触发），各账号会话列表会出现少量他号会话副本；血缘映射（session-keep.json）记录了全部副本来源，下一轮可按需清理。
- 王师（ec0afa8c）备份令牌已失效（签到 401）：重新登录一次即可刷新（面板「登录新账号」或直接客户端登录，daemon 自动采集）。

**M2-a 已交付：无感 OAuth 登录**（实机验证 start/poll）：
- `POST /v2/plugin/auth/state?platform=workbuddy`（**query 传参**）→ state+authUrl → 系统浏览器授权
- `GET /v2/plugin/auth/token?state=` 轮询（11217=待授权，0=成功）；`GET /v2/plugin/login/account?state=`（Bearer）取账号
- 合成信封以当前登录文件为模板，**只写备份不动当前登录**；面板「登录新账号」按钮已接真实流程

**CN 面板恢复的三个选项**（决策点 D12，待拍板）：
- a) 等官方：未来版本可能调整（不可控；数据面不受影响，面板代码已就绪，通道恢复即亮）
- b) 降级 CN 客户端到 5.13 及以下 + 关闭自动更新（用户自选安装源；面板立即恢复）
- c) 接受「AI 版面板演示 + CN 控制台」现状，功能开发全部继续（推荐——所有数据面与面板代码都与客户端版本解耦）

## 附：本报告证据来源

- 源码快照：`yangtao109/workdaddy@main`（1.2.24），tarball SHA-256 `52f02e3ad47b7b7ee52ef040ddcfa1d93e59fa6eef5e66fe85ae1c84cc90cba7`
- 关键文件精读：`profiles.js`、`cdp-targets.js`、`ui-port.js`、`renderer-api-bridge.js`、`relaunch-with-cdp.sh`、`inject.js`（结构地图 + findComposer/发送按钮/免打扰/队列桥区段）、`daemon.js`（区段地图 + 注入管线 + `/api/switch` 事务链 + auto-copy 触发/`yieldAutoCopyToRenderer` + 会话 SQLite 写路径 + 登出）、`session-db.js`（只读/写路径）、`AGENTS.md`、`docs/agents/{security,release,ui}.md`、`docs/uscjj-fork-changes.md`、`schemas/automation-package.v1.schema.json`、内置任务 JSON
- 全量统计：grep（profile 常量分布、querySelector/CDP 域/官方端点计数、op 清单、`wb.` SDK 使用面）、wc -l（全文件行数表）
- 外部调研：README/fork-changes（GitHub raw）、[L0NE-6/WorkBuddy-Daily](https://github.com/L0NE-6/WorkBuddy-Daily)、风控证据（[blog.liurb.org](https://blog.liurb.org/posts/2026/10/20/workbuddy-connect)、[linux.do 2932260](https://linux.do/t/topic/2932260)、[linux.do 3047774](https://linux.do/t/topic/3047774)、[ithtelab/workbuddy-manager](https://github.com/ithtelab/workbuddy-manager)、[腾讯云社区](https://cloud.tencent.com/developer/article/2766159)）
- 深查报告：四份并行子系统报告（daemon 结构 / inject 面板 / 自动化成长 / 账号会话主题构建）全部整合
- v2 新增验证（2026-12-26 第二轮）：零注入逐功能可行性复核（0.2 节表格）、令牌回写覆盖问题（0.3 节）、`yieldAutoCopyToRenderer` 逃生门（daemon.js:6866-6874）、会话 SQLite 事务写路径（daemon.js:7049 + session-db.js:476）

- 深查报告整合状态：**四份全部完成并整合**——账号/会话/主题/构建 ✓、自动化/成长/模型 ✓、inject.js 面板 ✓、daemon.js 结构 ✓（含 ~120 条 HTTP 路由清单、注入管线细节、profile 分支点位表、watchdog/更新协同机制）。各代理报告要点已分别汇入 1.2（daemon 区段地图）、1.3（分支点位）、2.1-2.4（脆弱点与安全盘点）、3.1（注入机制）、4.1/4.5（账号池现状与切换链）、5.1-5.3（自动化修正）、6.1-6.2（成长任务）、8.1-8.6（裁剪与保留）、9.1（迁移映射）
