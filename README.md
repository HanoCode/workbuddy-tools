# WorkDaddy Lite

WorkBuddy 号池管理工具：**账号池 · 会话保留 · 自动签到 · 外部模型**。
基于 CDP 的纯 UI 面板注入 + 本地 daemon 数据面——**不修改 WorkBuddy 任何文件与外观，不代替用户做任何页面操作**。

> 本项目为 WorkDaddy（AGPL-3.0）的重构延续，遵循 **AGPL-3.0** 许可；与 WorkBuddy/CodeBuddy 官方无隶属。
> 设计与分析文档见 `temp/REFACTOR_ANALYSIS.md`，UI 基准见 `temp/ui-mock/index.html`。

## 当前里程碑

**M1+M2（0.1.0）——全部实机验证**
- ✅ 面板注入：WorkBuddy CN/AI 均可（CN 需 `NODE_ENV=development` 走官方 dev 开关，见下方说明）
- ✅ 账号池：登录监听自动备份（兼容原版数据目录）、账号列表、**切换账号**（凭据写入 + accountSnapshot 导航免重启生效，失败回退 reload/重启提示）
- ✅ **会话保留**：切换时把源账号最近会话（默认 50）复制映射到目标账号（JSONL 重绑 + 官方索引事务插入 + 血缘幂等 + 副本防翻倍），实测 45 复制/0 失败
- ✅ **切换身份闭环**：写凭据 → accountSnapshot 导航 → webapp 身份校验（JWT 对账）→ 不匹配自动重启 → 身份确认。5.14.1 实测身份正确翻转（陈→AHao 双向验证）
- ✅ **无感 OAuth 登录**：面板「登录新账号」→ 官方授权页 → 自动入池（start/poll 实测）
- ✅ **每日签到**：官方令牌解密（ELECTRON_RUN_AS_NODE 取钥 + AES-GCM 信封）→ 签到 API 直调，per-uid 每日幂等（实测 5 账号：3 已签幂等 + 1 成功 + 1 令牌失效正确暴露）
- ✅ 状态页 `http://127.0.0.1:47832/console`
- ✅ **自动签到调度器（M3）**：daemon 常驻每 15 分钟一拍（启动 20s 首轮），sticky 优先，同拍自动积分巡检填充缓存；面板不设手动签到入口，「自动化」Tab 可开关/立即执行
- ✅ **健康巡检 + 积分（M3）**：`POST /v2/billing/meter/get-user-resource` 直调（Σ CapacityRemain，5 分钟缓存）；面板巡检弹窗展示健康/积分/积分包明细，账号卡显示剩余积分与到期明细
- ✅ **成长中心（M3）**：`growth/streak`（连续/月签/补签卡/档位）+ `growth/tasks`（进度/可领奖）双端点兜底，「成长」Tab 实数据
- ✅ **外部模型（M3.5，供应商模式）**：自定义「供应商 → 多模型」（参考 Magpie：名称/Base URL/密钥显隐/获取模型/逐模型测试/能力开关），写入官方 `~/.workbuddy/models.json`（vendor=供应商名 + 本地台账 0600 含密钥，编辑留空沿用旧密钥，删除按台账精确回收）；API 响应永不回传密钥
- ✅ **失效账号重登录（M3.5）**：列表/详情主操作变「重新登录」——非当前账号=切换过去（客户端进登录页，手动登录后 fs.watch 自动备份入池）；当前账号=重启客户端进登录页（`POST /api/client/restart`）
- ✅ **账号详情页（M3.5）**：点卡片进入二级页（概览三卡/积分包全列/成长/账号信息/备注编辑/操作组），列表卡片同步精简（额度胶囊与积分明细收进详情）
- ✅ **号池加密导出/导入（M3）**：scrypt + AES-256-GCM，备份字节级打包（含应用级凭据 + meta + 自有模型），错误口令正确拒绝
- ✅ **完整控制台（M3）**：`/console` 升级（`/api/summary` 公开只读汇总；调度器操作需本机 token）
- ✅ **设置 Tab 实装（M3.5）**：自动签到开关 / 巡签节奏（3–60 分钟，运行时生效）/ 签到门控 HH:MM / 会话保留条数（config 白名单读写）；客户端重启与重新注入；关于
- ✅ **WorkBuddy 家族多实例管理（M3.5）**：内置 workbuddy-cn / codebuddy-cn / workbuddy-ai / codebuddy-ai 注册表（`family.json` 可扩展；端口表避让原版 WorkDaddy AI daemon 的 47833）；面板头部实例切换器（状态点/当前账号，未运行点「管理」自动启动），跨实例数据面经 daemon 代理 `/api/i/<id>/api/*`（目标实例令牌内存转发，防递归禁 family/i）——一个面板管理整个家族
- ✅ **成长领奖（M4）**：端点从官方 growth SPA bundle 反查 + 活体验证确证——任务领取 `POST /activity/growth/tasks/{code}/claim`、档位兑换 `POST /activity/growth/redeem {tier,client_token}`（幂等键）、补签卡 `POST /activity/growth/makeup-cards/use`；成长 Tab 领取/兑换按钮（7d 档兑换已实机兑现验证）
- ✅ **健康联动自动切号（M4，默认关）**：当前账号失格（令牌失效/积分耗尽）且非 sticky → 冷却防抖（默认 300s）后自动切到最优健康账号（sticky 优先 → 积分降序），执行完整切换链；设置页可开关与调冷却
- ✅ **CC Switch / Magpie 导入（M4）**：扫描 `~/.cc-switch/config.json`（universal providers + claude/codex per-app providers）或 `~/.config/magpie/providers.json`（providers[].chat OpenAI 兼容端点），面板勾选批量导入为供应商；Anthropic 原生端点自动跳过（WorkBuddy 仅消费 OpenAI 兼容）
- ✅ **控制台扩展页（M4）**：总览/账号池/成长/模型/自动化 五页签；数据页与操作需本机 token（localStorage）
- ✅ **停用二次确认（M4）**：详情页停用账号需确认弹窗（启用无需）

**M5（0.2.0）——数据面增强与新能力（沙箱合成数据验证，未做实机消耗性验证）**
- ✅ **adapter 集中层**：全部官方端点（签到/积分/令牌刷新/OAuth/成长/旅行/盲盒/抽奖/用量/会话）登记为「主前缀 + 备用前缀」数组，`officialJson()` 统一请求；code 6000/6004 自动入限流台账；401/令牌类文案归类 `authFailed`；`GET /api/capabilities` 输出能力矩阵（keyring/authfiles/authstate/sqlite/projects/modelsfile/cdp/clientapp → ok/degraded/down）
- ✅ **令牌主动保活**：`tokenKeepalive.ensureUid` 走 `X-Refresh-Token` + `/v2/plugin/auth/token/refresh`，结果按原信封重新加密写盘（**绝不降级明文**）；调度器 `autoTokenRefresh`（默认开，阈值 12h 可调）；`GET /api/token/keepalive`、`POST /api/token/keepalive/run`
- ✅ **活跃保活 + 奖励领取**：`growth-keepalive` 用 heatmap 判断今日活跃，未活跃则走 ACP 云端会话激活（创建会话 → session → SSE 取 `acp-connection-id` → `initialize` + `session/prompt`）；`growth.sweepAccount` 巡收任务接取/领奖/档位兑换/旅行派出与领取/盲盒/抽奖；`POST /api/growth/keepalive`、`GET /api/growth/keepalive/status`、`POST /api/growth/action`
- ✅ **客户端路径自动发现**：`appdiscover` 扫 /Applications 与 ~/Applications 的 Info.plist，按 profile 匹配可执行文件；`GET /api/apps`、`POST /api/apps/target` 手工锁定到 `workbuddy-target.json`
- ✅ **会话分支**：以消息锚点（`#n` 或 `MM-DD HH:MM`）切分，新 jsonl 重绑 `sessionId` + SQLite 事务插入新行（标题追加「· 分支」）；`GET /api/session/anchors`、`POST /api/session/fork`
- ✅ **Token / 积分 / 模型用量统计**：`usage.scanTokens` 扫 `projects/**/*.jsonl`（排除复本、全库 sha256:occ 去重）出按日/按模型/按账号统计；`usage.syncCredits` 分页写自有 `usage.db`；`GET /api/usage`、`POST /api/usage/sync`
- ✅ **账号个性化跟随切换（默认关）**：仅旧版布局生效，切走快照、切入写回，写前备份到 `persona-backups`；`GET /api/persona`、`POST /api/persona/config|capture|restore`
- ✅ **会话备份体检与回收**：`inspectCopies`（missing-jsonl / orphan-jsonl / empty / corrupt / owner-mismatch / gone）与 `repairCopies`（从源重建、损坏先备份、孤儿移入备份并摘血缘）；`housekeeping.scan/prune` 按 2GB 上限回收 `.modify_backup_meta` / `modify_backup_v2`；`GET /api/session/inspect`、`POST /api/session/repair`、`GET /api/housekeeping`、`POST /api/housekeeping/prune`
- ✅ **工作目录修复**：`POST /api/session/cwd-repair` 补建缺失会话目录（`mkdirNoFollow` + 退避 + missingRoots 汇总，支持 dryRun）
- ✅ **脏索引 / 置顶同步 / 冲突修复**：脏标记 `session-dirty.json`（`GET /api/session/dirty`）；切换时把源账号置顶经血缘映射为队列，目标身份就绪后经 CDP 落地（`GET /api/pins`、`POST /api/pins/sync`）；冲突副本走 `POST /api/session/repair`
- ✅ **限流台账**：`GET /api/ratelimit`、`POST /api/ratelimit/report|clear`，记录 modelId / resetAt / 预计解封时间，并标注是否跨账号 `global`
- ✅ **系统能力**：单实例锁（`daemon.lock`，重复启动 exit 3）与 watchdog（`sbin/watchdog.sh start|stop|status`，指数退避重启，`watchdog.stop` 优雅停止）；开机自启 `GET/POST /api/autostart`（LaunchAgents / systemd 用户单元）；防休眠 `GET/POST /api/sleep-mode`、`POST /api/sleep-now`（caffeinate / systemd-inhibit，调度任务期间自动抑制）；静默更新 `GET /api/update/status`、`POST /api/update/config|check|download|apply|rollback`（HTTPS 清单 + SHA-256 + 防路径穿越 + 备份 journal + 启动 finalize，失败自动回滚，已沙箱验证 apply/rollback）
- ✅ **控制台（M5）**：总览 / 账号池 / 成长 / 用量 / 会话 / 模型 / 自动化 / 系统 八页签
- ✅ **M5.1 加固与提升**：
  - 自动更新闭环：调度器启动 90s 后首查、每 6h 巡检；配了 `feed` 且 `autoUpdate:true` 时自动下载+校验+应用，检测到 watchdog 则退出由其拉起新版
  - 危险操作保护：`session/repair`、`session/cwd-repair`、`housekeeping/prune` 默认仅预览，实际执行须同时传 `confirm:true`；`prune` 的 `minAgeMs` 下限 1 分钟；`update/apply`、`update/rollback` 须 `confirm:true`（控制台按钮已带确认）
  - per-uid 互斥：签到 / 奖励巡收 / 令牌保活 / 活跃保活 / 成长动作按账号串行；切号、会话分支、副本修复、目录修复共用 `#store` 互斥
  - watchdog 心跳探活：`GET /api/health`（免 token、无敏感信息），watchdog 每 15s 探测，连续 3 次无响应强杀重启
  - 更新安全：清单/下载必须与 feed 同源且禁重定向；配置 ed25519 `pubkey` 后清单必须携带 `sig` 验签（签名覆盖 version/url/sha256/files）；apply 前对暂存 JS 执行 `node --check` 预检
  - 令牌刷新防覆盖：刷新开始记录备份文件指纹（mtime+size），落盘前若已被登录监听更新则放弃写回
  - 控制台 CSP：`/console` 响应加 nonce CSP + `nosniff` + `no-referrer`；外部链接改用 `execFile` 参数数组（不经 shell）
  - 状态清理：调度器每日清理过期限流记录、7 天前活跃状态、30 天前令牌保活记录、14 天前脏索引，并裁剪置顶队列
  - 体验：面板设置页新增令牌保活/活跃保活/工作目录修复开关与「系统状态」区（能力自检降级项、限流预计解封时间、今日活跃）；用量解析缓存持久化到 `usage-cache.json`；能力矩阵 30s 缓存；版本号单一来源（`package.json`）
  - 跨平台：Windows 自启（`schtasks` 登录任务，带实例环境变量）与防休眠（PowerShell `SetThreadExecutionState`）
  - 自动化测试：`npm test`（`node --test test/unit.test.js`，8 组：互斥、单实例锁、端点兜底、更新下载/验签/预检/回滚、会话分支、用量去重与缓存、刷新落盘保护、限时免费额度解析与换算）
- ✅ **M5.2 面板完整性与巡收可观测**：
  - 面板扩为 8 个页签：账号 / 会话 / 自动化 / 成长 / 用量 / 模型 / 系统 / 设置；用量页展示 Token 与积分（按日/模型/账号）并支持同步积分；系统页接入能力矩阵、令牌/活跃保活、限流台账、防休眠、开机自启、自动更新、路径发现、个性化跟随、备份回收与会话维护；会话页新增按锚点分支会话
  - 自动巡收结果落 `scheduler-state.json` 的 `lastSweepDetail`（每账号计数与错误），`GET /api/scheduler` 暴露 `lastSweepAt/lastSweep/autoRewardsSweep`，异常写日志并在自动化页展示；官方业务性拒绝（连续登录不足、本月已兑换等）降噪，不计入故障
  - 用量扫描加 8s/2000 文件预算并异步让出事件循环（避免首次全量扫描阻塞 HTTP 探活触发 watchdog 误杀），解析缓存持久化，刷新可逐步补全
- ✅ **M5.3 限时免费模型按账号额度（只读）**：
  - 活动模型来源：官方 `GET /v2/enterprises/personal/models` 的 `modelPromotions`（「限时免费」标签/活动期/文案）与 `productFeaturesConfig.ModelRateLimitCap`（免费/付费模型 ID 对照），端点失效时回退已知候选 ID；调用需带客户端 UA，集中于 `adapter.js`
  - 额度来源：`POST /v2/chat/rate-limit/progress`（每批 ≤20 模型），返回 `percent`（已用百分比）、`reset_at`、`status`、`shared_models`；只读，不调用带副作用的 `/authorize`，不消耗额度、不切换模型，不造绝对次数/Token 数
  - 面板「模型」tab 顶部展示限时免费额度卡片（活动信息 + 每账号每模型剩余%与重置时间 + 手动刷新），「账号」tab 卡片展示「限免 X%」胶囊（取最低剩余%，悬停看明细）；失效账号降噪为「令牌失效」，API 永不回传令牌
  - 5 分钟缓存（`/api/free-quota?refresh=1` 或 `POST /api/free-quota/refresh` 强制刷新），活动目录缓存 1 小时，落盘 `free-quota-state.json` / `free-quota-catalog.json`

### ⚠️ 重要：WorkBuddy 5.14.1 的面板限制（实测）

WorkBuddy CN **5.14.1** 在启动早期会剥离 `--remote-debugging-port` 等调试参数
（启动日志可见 `[WorkBuddy] stripped N debug launch switch(es)`），CDP 面板因此无法注入 CN 客户端——
**原版 WorkDaddy 在该版本上同样失效**（其启动日志连续报「等待 60 秒未检测到调试端口」）。
实测结论：
- 应用内置的唯一合法开关 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 被产品守卫拦下（性能剖析环境变量虽能通过守卫，但参数追加晚于 Chromium 初始化，端口不会打开）；
- 运行时 dev-attach 通道需要腾讯内网服务与私钥签名，第三方不可用。

**当前可行组合**：
| 客户端 | 版本 | 面板注入 | 说明 |
|---|---|---|---|
| WorkBuddy CN | 5.14.1 | ❌ 被 strip | daemon 数据面照常：自动备份、切换（写凭据 + 手动重启生效）、`/console` 状态页 |
| WorkBuddy AI | 5.11.7 | ✅ 正常 | `PROFILE=ai bash scripts/relaunch-with-cdp.sh`，面板已实测注入成功 |

CN 面板恢复的路径（等官方变化 / 降级客户端 / 官方开放插件 API）见分析文档第 12 节；所有数据面功能不依赖注入。

## 运行（macOS，Node ≥ 22）

```bash
bash scripts/relaunch-with-cdp.sh                 # WorkBuddy CN：daemon + 面板注入（NODE_ENV=development dev 开关）
PROFILE=ai bash scripts/relaunch-with-cdp.sh      # WorkBuddy AI（5.11.7 同样可用）
bash scripts/stop.sh                              # 停止 daemon（WorkBuddy 不受影响）

sbin/dev.sh        # 开发运行（--watch 自动重启 + 自动拉起客户端）
sbin/watchdog.sh start|stop|status  # 守护进程启停（异常退出指数退避重启）
sbin/pack.sh       # 打包 dist/WorkDaddy-Lite-<v>-darwin.zip + SHA-256
sbin/release.sh    # 发布（tag vX + GitHub Release）
npm test           # 单元测试（离线、临时目录合成数据）
```

> 窗口里出现 `CPU / Memory / FPS` 小浮层？那是官方客户端的开发模式指示器（渲染层 `isDev`），
> 由 CN 启动所需的 `NODE_ENV=development` 触发——它和「CDP 端口不被剥离」是同一个开关，无法只留其一。
> daemon 连接后会自动把它隐藏（纯样式，不改官方逻辑），刷新 / 切号导航同样不会闪现。

数据目录沿用原 WorkDaddy：`~/Library/Application Support/WorkDaddy`（旧账号备份零迁移可用）；
AI 演示实例独立目录 `WorkDaddy-AI-lite`。切换账号后按提示重启客户端生效
（切换时自动执行会话保留：源账号最近会话复制映射到目标账号，聊天记录跟随切换）。

## 架构

```
WorkBuddy（官方客户端） ←── CDP 纯 UI 注入（FAB + 面板）
   ▲ X-WorkDaddy-Token         │
daemon/daemon.js（127.0.0.1:47832）
   ├─ channels/cdp.js   面板通道：探测/连接/注入/补注/挂载自愈、隐藏官方 dev 性能浮层
   ├─ adapter.js        官方端点集中层（双前缀兜底）+ 能力矩阵
   ├─ pool.js           账号池：登录监听备份、列表、切换（字节级，不碰令牌内容）
   ├─ scheduler.js      调度：令牌保活/目录修复/签到/健康巡检/奖励巡收/活跃保活/自动切号
   ├─ usage.js          用量：jsonl 扫描统计 + 积分台账（自有 usage.db）
   ├─ session-fork.js / session-maint.js / housekeeping.js  会话分支、体检修复、置顶同步、备份回收
   ├─ persona.js / ratelimit.js / sleep.js / autostart.js / updater.js / appdiscover.js / watchdog.js
   ├─ server.js         本地 API（token + CORS 白名单；扩展路由表 EXT_ROUTES）
   └─ core.js           路径/日志/原子写/单实例锁
panel/panel.js           注入面板（Apple 风格，纯展示与操作入口）
```

安全边界：仅回环监听；响应不含任何凭据；账号备份为官方登录文件字节级副本（0600）；
不实现批量注册；错误日志不写令牌。

## 实机验证清单（消耗真实调用的能力建议按此顺序开启）

以下为需要真实账号/官方响应的能力，默认关闭或需手动触发，建议先在**单个账号**上验证：

1. `GET /api/capabilities`：确认 `keyring` / `sqlite` / `authfiles` 均为 ok（降级项会说明原因）。
2. 令牌主动保活（`autoTokenRefresh` 默认开）：先 `POST /api/token/keepalive/run {force:true}` 观察
   `GET /api/token/keepalive` 的 `summary.refreshed / failed`，失败时 `error` 会标明「需重新登录」；确认成功后再依赖自动刷新。
3. 活跃保活（`autoKeepalive` 默认关）：先 `POST /api/growth/keepalive {id, force:true}` 对单个账号触发一次，
   看返回的 `activated/activeAfter` 与 `GET /api/ratelimit` 是否出现限流记录（`code 6000/6004` 会自动入账并给出预计解封时间）。
4. 奖励巡收：`autoRewardsSweep` 默认开但可单独关；手动验证可用面板成长页「巡收」按钮或控制台。
5. 会话分支：先 `GET /api/session/anchors?id=<会话id>` 看锚点，再 `POST /api/session/fork {id, until:'#n'}`，确认新会话出现在列表且源会话未变。
6. 自动更新：配 `feed`（HTTPS 清单）后先 `POST /api/update/check` → `download`；应用前确认 `staged` 版本正确，
   `POST /api/update/apply {confirm:true}`，重启 daemon 后启动日志应出现「更新已生效」；异常时 `POST /api/update/rollback {confirm:true}`。
7. 回收类操作（`housekeeping/prune`、`session/repair`）先跑 dryRun，确认列表与字节数合理后再带 `confirm:true`。

## 排障：面板显示「无法连接本地服务 / Failed to fetch」

原因通常是 daemon 未运行（如关闭了 `sbin/dev.sh` 所在终端），而面板脚本仍留在客户端页面。

```bash
curl -s http://127.0.0.1:47832/api/ping   # 无响应即 daemon 未运行
sbin/watchdog.sh start                     # 拉起 watchdog → daemon，异常退出自动重启
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.workdaddy.lite.cn.plist  # 已生成自启项时立即加载
```

面板在断连时会自动退避重连（2s→20s），daemon 恢复后无需刷新页面；若 daemon 在监听前注入面板，启动顺序已保证先监听再注入。

## 邀请好友

通过邀请链接下载并登录 WorkBuddy，可获得最高 **2000 积分** 的新人奖励（官方活动，规则以邀请页为准）：

**邀请链接**：<https://www.workbuddy.cn/events/invite?inviteCode=fntjcqbnstn4>

## 许可

AGPL-3.0-or-later，见 [LICENSE](./LICENSE)。
