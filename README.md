# WorkBuddy Tools

> 把号池管理从「反复点、手动记」变成「一个面板、一套本地服务」。
> **账号池 · 会话保留 · 自动签到 · 限免额度 · 外部模型** | v0.3.1 | macOS / Windows / Linux | AGPL-3.0

[English](./README.en.md) · [LICENSE](./LICENSE) · [完整控制台](http://127.0.0.1:47832/console)

![WorkBuddy Tools 账号面板](./docs/assets/panel-accounts.png)

*真实面板截图：8 个页签、账号池、积分、限免剩余与重置倒计时一目了然。*

---

## 一、这件事从哪里来

一个人持有多个 WorkBuddy 账号时，日常会卡在几件小事上：签到要挨个登、切号会丢聊天记录和长期记忆、积分快到期没人提醒、限免额度剩多少要翻官方页面、外部模型要手改 `models.json`。

WorkBuddy Tools 的解法很克制：**不改官方客户端的任何文件，不代替用户点击页面，不做批量注册**。它把一个悬浮面板注入 WorkBuddy 窗口，所有数据、调度与凭据操作交由本机 daemon 完成——面板只是入口，daemon 才是引擎。

| 边界 | 说明 |
|---|---|
| CDP 注入 | 仅承载 UI；不读页面内容、不操作输入框、不点官方按钮 |
| 数据面 | 纯本地 HTTP 回环 `127.0.0.1:47832`，本机 Token 校验 |
| 凭据 | 只做官方登录文件的字节级备份（0600），**永不回传令牌** |
| 数据归属 | 全部留在本机，可加密导出 / 导入 |

---

## 二、架构：面板负责看，daemon 负责做

![WorkBuddy Tools 架构](./docs/assets/architecture.png)

- `channels/cdp.js`：探测调试端口、注入与补注面板、挂载自愈；顺手隐藏官方 dev 模式的性能浮层。
- `platform-paths.js`：macOS / Windows / Linux 路径解析的唯一来源（应用支持根、扩展数据根、登录凭据、客户端可执行文件候选）。
- `bin/wdctl.js`：三平台统一启停入口；daemon 启动后由 `boot-client.js` 自动完成客户端拉起与面板注入。
- `adapter.js`：官方端点集中登记（主前缀 + 备用前缀双兜底），输出能力矩阵 `GET /api/capabilities`。
- `verify.js`：不把单个 HTTP 200 当成功，签到/领奖/兑换/活跃均做服务端回读确认（`CLAIMED / ALREADY / PENDING / UNVERIFIED …`）。
- `pool-select.js`：加权选号、积分保底、冷却熔断、分组筛选、多时点调度与随机抖动。
- `scheduler.js`：常驻调度——令牌保活、活跃保活、签到、健康巡检、奖励巡收、自动切号。
- `session-keep.js` / `session-fork.js` / `session-sync.js` / `session-maint.js`：会话保留、按锚点分支、增量同步与副本体检。
- `usage.js` / `free-quota.js`：Token 与积分用量统计、限免额度只读查询与重置时间归一化。
- `doctor.js` / `groups.js` / `trash.js` / `config-pack.js`：脱敏自检、分组、回收站与无凭据配置包。
- `panel/panel.js`：Apple HIG 风格的注入面板，8 个页签。

---

## 三、切号闭环：一次点击背后的 6 个步骤

![切号闭环流程](./docs/assets/switch-flow.png)

切号不是「覆盖一个文件」：先备份当前凭据 → 写目标凭据 → 经 `accountSnapshot` 导航免重启生效 → 全量复制源账号会话（JSONL 重绑 + SQLite 事务 + 血缘幂等）→ 并入 agent 长期记忆（标记块原位刷新、链式防携带）→ JWT 对账失败则自动重启。

整个过程是后台异步任务，页面导航或客户端重启不会打断；任务落盘 `switch-task.json`，daemon 中途被杀后重启会自动补跑「会话保留 + 记忆迁移」。

---

## 四、面板里有什么

### 账号 · 一眼挑出该用的号

账号卡片同时呈现积分与到期、健康状态、签到标记，以及**限免剩余百分比 + 重置倒计时 tag**（如「限免 10%」「重置 22小时13分」），悬停可看每个模型的具体剩余与绝对重置时间。当前账号唯一实心强调，异常状态优先露出。

### 模型 · 限免额度与供应商管理

![限免额度卡片](./docs/assets/panel-models.png)

顶部卡片只读查询官方限免活动与按账号额度百分比（不消耗额度、不切换模型），展示每账号最低剩余、重置倒计时与精确时间；下方自定义「供应商 → 多模型」写入官方 `models.json`，支持 CC Switch / Magpie 批量导入、逐模型测试，API 响应永不回传密钥。

### 其余六个页签

| 页签 | 关键能力 |
|---|---|
| 会话 | 各账号会话数、血缘映射、手动同步、按锚点分支、清理测试副本 |
| 自动化 | 自动签到开关 / 立即执行 / 巡收结果明细 / 节奏设置 |
| 成长 | 连续签到、补签卡、任务领取、档位兑换、巡收 |
| 用量 | 7/30/90 天 Token 与积分统计（按模型 / 按账号）、同步积分 |
| 系统 | 能力自检、令牌/活跃保活、限流台账、防休眠、自启、更新、doctor 自检、分组 / 回收站 / 配置包 |
| 设置 | 调度与安全开关、实例管理、客户端重启与面板重注入 |

另有 `bin/wd.js` CLI：`npm run cli -- status|accounts|credits|limits|checkin|sweep|switch|doctor|todo|groups|trash|config|pack`（支持 `--json`）。

---

## 五、快速开始（macOS / Windows / Linux，Node ≥ 22）

| 平台 | 启动 | 停止 | 产物 |
|---|---|---|---|
| macOS | `sh start.sh` | `sh stop.sh` | `WorkBuddy-Tools-<v>-darwin.zip` |
| Windows | 双击 `Start-WorkBuddy-Tools.cmd` | 双击 `Stop-WorkBuddy-Tools.cmd` | `WorkBuddy-Tools-<v>-win64.zip` |
| Linux | `sh start.sh` | `sh stop.sh` | `WorkBuddy-Tools-<v>-linux.zip` |

三个包内容一致（纯 Node 源码，零第三方依赖），仅根入口按平台不同；每个包均附 `.sha256`。Windows 的 `.cmd` 为纯 CRLF、纯 ASCII，优先使用 WorkBuddy 自带 Node，其次 PATH 上的 `node`，找不到会明确提示。

统一入口（三平台通用，`node bin/wdctl.js` 的包装）：

```bash
sh scripts/wdctl.sh start                 # 启动 daemon + 注入面板
sh scripts/wdctl.sh start --profile=ai   # WorkBuddy AI 实例（47836 / 9225）
sh scripts/wdctl.sh stop                 # 停止 daemon 并恢复普通模式客户端
sh scripts/wdctl.sh status               # 平台 / 端口 / 注入 / 数据目录
sh scripts/wdctl.sh dev                  # 开发模式（--watch 自动重启）
sh scripts/wdctl.sh watchdog start|stop|status   # 守护：异常退出指数退避重启

bash scripts/relaunch-with-cdp.sh       # macOS 原有入口（仍可用）
sbin/pack.sh       # 打包三平台 zip + 各自 SHA-256
sbin/release.sh    # 发布 tag + GitHub Release（上传全部平台资产）
npm test           # 离线单元测试（15 组，临时目录合成数据）
```

状态页：`http://127.0.0.1:47832/console`

三平台数据根（与官方客户端布局对齐，由 `platform-paths.js` 统一解析）：

| 用途 | macOS | Windows | Linux |
|---|---|---|---|
| 应用支持根（工具数据） | `~/Library/Application Support` | `%APPDATA%` | `$XDG_CONFIG_HOME`（`~/.config`） |
| 扩展数据根（登录凭据） | 同应用支持根 | `%LOCALAPPDATA%` | `$XDG_DATA_HOME`（`~/.local/share`） |
| 登录凭据 | `<扩展数据根>/CodeBuddyExtension/Data/Public/auth/<id>.info` | 同左 | 同左 |

工具数据落在 `<应用支持根>/WorkDaddy`（沿用原 WorkDaddy，旧备份零迁移可用）；AI 实例为 `WorkDaddy-AI-lite`。

> 窗口里出现 `CPU / Memory / FPS` 浮层？那是官方 dev 模式指示器，与「CDP 端口不被剥离」共用 `NODE_ENV=development` 开关，无法只留其一；daemon 连接后仅以样式隐藏。

### ⚠️ 客户端版本限制（实测）

WorkBuddy CN **5.14.1** 启动早期会剥离 `--remote-debugging-port` 等调试参数，CDP 面板无法注入（原版 WorkDaddy 在该版本同样失效）。daemon 数据面不受影响。

| 客户端 | 版本 | 面板注入 | 说明 |
|---|---|---|---|
| WorkBuddy CN | 5.14.1 | ❌ 被 strip | 自动备份、切换、`/console` 照常 |
| WorkBuddy AI | 5.11.7 | ✅ 正常 | `sh scripts/wdctl.sh start --profile=ai` |

---

## 六、安全与实机验证

**安全边界**：仅回环监听；响应不含凭据；账号备份为官方文件字节级副本（0600）；错误日志不写令牌；危险操作（副本/目录修复、备份回收、更新应用与回滚）默认预览或需 `confirm:true`；配置包导出不含登录凭据、令牌与模型 API 密钥。

**消耗真实调用的能力建议逐项单账号验证**（默认关闭或需手动触发）：

1. `GET /api/capabilities` 确认 `keyring / sqlite / authfiles` 为 ok。
2. 令牌保活 `POST /api/token/keepalive/run {force:true}` → 看 `GET /api/token/keepalive`。
3. 活跃保活 `POST /api/growth/keepalive {id, force:true}` → 看 heatmap 与限流台账。
4. 奖励巡收：成长页「巡收」按钮，结果落 `lastSweepDetail`。
5. 会话分支：`GET /api/session/anchors` → `POST /api/session/fork {id, until:'#n'}`。
6. 自动更新：`check` → `download` → `apply {confirm:true}`，异常可 `rollback`。
7. 回收类操作先 dryRun，确认后再 `confirm:true`。
8. 结果回读：`POST /api/checkin` / `POST /api/growth/sweep` 确认返回 `status / verified`。
9. 选号策略：`GET /api/select` → `POST /api/select/pick {dryRun:true}` → 配置策略与分组。
10. 会话增量同步：`compare` → `POST /api/session/sync {dryRun:true}` 无分歧再写入。
11. 自检待办：`POST /api/doctor`、`GET /api/todo`、CLI `doctor|todo`。
12. 成长补缺：`POST /api/growth/plus` 单账号验证；`autoNightOwl` 默认关。
13. 分组 / 回收站 / 配置包：`GET /api/config-pack/export` 核对无凭据后导入。

## 排障：面板显示「无法连接本地服务」

```bash
curl -s http://127.0.0.1:47832/api/ping   # 无响应即 daemon 未运行
sh scripts/wdctl.sh start                  # 三平台通用：拉起 daemon → 注入面板
sh scripts/wdctl.sh watchdog start         # 或拉起 watchdog → daemon
# macOS 自启（launchd）排障：
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.workdaddy.lite.cn.plist
# Windows 自启由 /api/autostart 登记计划任务；Linux 由 systemd user unit 管理
```

面板断连后自动退避重连（2s→20s），daemon 恢复无需刷新页面。

## 邀请好友

通过邀请链接下载并登录 WorkBuddy，可获得最高 **2000 积分**新人奖励（官方活动，规则以邀请页为准）：
<https://www.workbuddy.cn/events/invite?inviteCode=fntjcqbnstn4>

## 许可

[AGPL-3.0-or-later](./LICENSE) · 与 WorkBuddy / CodeBuddy 官方无隶属 · 不提供批量注册。
设计与分析文档见 `temp/REFACTOR_ANALYSIS.md`。
