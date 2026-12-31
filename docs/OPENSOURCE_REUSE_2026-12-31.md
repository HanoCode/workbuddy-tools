# GitHub 开源复用调研：WorkBuddy Tools 可集成 / 可提升项

> 查询日期：**2026-12-31** · 范围：**调研 / 评估 / 借鉴**（不接入、不改业务代码）
> 方法：基线 → 缺口 → 候选筛选 → 源码级取证 → 局部实测 → 采用判断
> 证据层级：**1 源码核查**（读过实现/依赖/许可/测试，未运行） · **2 局部实测**（特定版本 + 合成样本验证部分行为） · **3 集成验证**（已接入并通过业务回归） · **4 待验证 / 不采用**
> 本次交付：**无层级 3 项**（纯研究）；层级 2 项见第 5 节；推荐项均为「建议采用」，不代表已接入。
>
> **后续实施（同日）**：用户要求按推荐落地，并明确追加「云端 / 系统定时任务签到」与「多客户端 / 多平台纳管」，
> §7 中这两项「不采用」结论由用户推翻；实施清单见第 9 节。§7 保留当时的边界证据与理由供追溯。

---

## 0. 结论速览

| 优先级 | 建议采用项 | 解决的本地问题 | 形态 | 层级 |
|---|---|---|---|---|
| **P0-1** | 限流台账改「反证优先」+ 本地只读日志证据 | `resetAt` 被当作解锁时刻、客户端侧限流捕获不到 | 借鉴设计 + 自写 Node | 2 |
| **P0-2** | 官方响应契约回归测试（合成 fixture + 负例） | 哨兵能发现形状变化，但解析层无回归护栏 | 借鉴测试方法 | 2 |
| **P1-1** | 能力矩阵 ↔ 路由/面板一致性护栏测试 | 已有 Pro 门一致性测试，缺 capabilities 断言 | 借鉴测试方法 | 1 |
| **P1-2** | 运行日志有界分片 + 出站脱敏 + 面板可读 | 单文件截断、无级别、面板无入口 | 借鉴设计 | 1 |
| — | **不采用**：反向网关 / 重引入离线签名 / 云签到 / 桌面悬浮窗 / 多客户端纳管 | 见第 7 节，均有明确不匹配证据 | — | 4 |

**一句话**：本项目在「号池 + 会话保留 + 签到成长 + 外部模型 + 更新 + 安全」上已比多数同类完整，真正值得复用的不是功能代码，而是**三个正确性判据**（限流反证、响应契约回归、能力矩阵护栏）和**一个工程化方法**（有界可交付日志）。

---

## 1. 项目基线（以当前源码核实，非历史报告）

| 维度 | 实测值 |
|---|---|
| 版本 / 许可 | `0.5.9` · AGPL-3.0-or-later · 仓库 `HanoCode/workbuddy-tools` |
| 技术栈 | 纯 Node ≥22.5（`node:sqlite`），**零第三方依赖**（`package.json` 无 dependencies），无构建链 |
| 部署 | macOS / Windows / Linux 桌面；本地回环 `127.0.0.1:47832` daemon + CDP 注入面板 + `/console` |
| 数据来源 | 官方 HTTP API（`adapter.js` 集中层）+ 本地官方文件（auth / `models.json` / JSONL / SQLite） |
| 代码规模 | daemon 13,959 行 / panel 3,410 / bin 539 / test 3,395 · **129 条 `/api/*` 路由** · **167 个测试用例** |
| CI | `.github/workflows/ci.yml`：3 OS × Node 22/24，`node --check` 全 JS + `npm test` |
| 业务约束 | 不改官方客户端文件、不代替用户点击、不回传令牌、数据全留本机、不做批量注册 |

**已有能力（推荐前先确认，避免重复造轮子）**：

- `adapter.js`：`ENDPOINTS` 集中登记 + 每端点**双前缀兜底**（404/405/网络错自动试下一个）+ `officialJson` 唯一入口 + `setRateLimitSink` 限流观测钩子。
- `upstream-watch.js`：6 个只读端点的**形状指纹哨兵**（只取字段名/类型，深度 ≤2，不落盘业务数据与凭据），6h 一轮，限流即中止；已接 `scheduler.js:156`、`doctor.js:197`、`/api/upstream-watch`。
- `gateway.js` + `protocol.js`：**外部模型供应商 → OpenAI/Anthropic 协议转换**（含 SSE 逐事件转译、401 强刷重试、鉴权在令牌交换之前），是「给客户端用外部模型」，与同类 `workbuddy2api-*`「把账号变成 API」方向相反。
- `session-lineage.js` + `session-sync.js`：语义指纹、血缘幂等、增量补齐、冲突分支、副本回流；`test/session-lineage.test.js` 8 个用例覆盖。
- 其它：`verify.js` 服务端回读确认、`release-updater.js` SHA-256 校验 + 大小上限 + 回滚、`ratelimit.js` 台账、`transfer.js` 加密导出、`config-pack.js` 白名单配置包、`doctor.js` 脱敏自检、`license.js` Pro 门、`watchdog.js` 指数退避。

### 缺口方向（当前实现 → 缺口 → 想复用的能力 → 必须保留的行为）

| # | 当前实现 → 缺口 / 重复成本 | 希望复用的能力 | 必须保留的行为 |
|---|---|---|---|
| G1 | `ratelimit.js` 以 `resetAt > now` 判 active；数据源为 daemon 自身官方调用（`adapter.reportRateLimit`）+ 面板上报；客户端 5.14.1 起限额提示改为客户端重绘，且本项目 README 明示 5.14.1 CDP 注入被 strip | 「反证优先」判据 + 纯本地只读日志扫描（不依赖注入通道） | 只存 uid/model/resetAt/code，不存正文与令牌；`resetAt` 来自官方、本地不推算；跨账号去重语义 |
| G2 | 哨兵能报「形状变化」，`doctor.js` 生成待办，但**没有任何测试断言解析函数在变化后仍正确**；167 测试全是离线单测 | 合成 fixture + 负例的契约回归测试组织方式 | 零依赖、`npm test` 一行接入、测试不出网不碰真实数据 |
| G3 | `GET /api/capabilities` 有能力矩阵；`http-security.test.js` 只断言 `PRO_PATHS ↔ 真实路由` | 能力枚举 ↔ 调用方逐字对齐的跨层护栏测试 | 能力自检为只读、失败降级不锁死 |
| G4 | `core.js log()` 单文件 `daemon-lite.log`，超 1MB 截尾 512KB；无级别、无出站脱敏、面板不可读；另有 `watchdog.log`、`doctor/diagnostics` | 有界分片 + 出站脱敏 + 设置页可读 + 三类日志分工 | 日志旁路永不失败、错误日志不写令牌、诊断包对外路径不出现 |

---

## 2. 候选检索与维护状态核查

用 GitHub 官方接口（`gh search repos` / `gh api repos/...` / `gh api .../git/trees?recursive=1` / `contents?ref=<SHA>` 加 Accept raw）检索。本次 `gh` 已登录账号 **HanoCode**（与技能环境记录中的 `Lyb-L-dev` 不同），全部接口可用；未使用 `raw.githubusercontent.com`，统一走 `api.github.com` content 接口。

**阅读的固定 commit SHA（2026-12-31 的 main HEAD）**：

| 仓库 | SHA | 许可（`LICENSE` 正文） | 语言 | Stars | archived |
|---|---|---|---|---|---|
| `magicapple123/workbuddy-shift` | `35385d4583afc3193fef139b096ca635dde208df` | **MIT**（`NOTICE`：衍生自 `changexbc/workbuddy-switch` MIT） | Rust | 324 | false |
| `ithtelab/workbuddy-manager` | `d55a67862f0a5b8ad88e2a2e34240b1ced6f9870` | **MIT**（正文 + Third-party notices：设计 token 来自 `linux-do/cdk` MIT） | Python/Go | 3970 | false |
| `NextAgentX/qoder-trae-workbuddy-switch` | `9d75859fab7059e3f2296da13a9f97ce23f3b288` | **PolyForm Noncommercial 1.0.0**（`SESSION-LINKS-MIT.txt` 为单独 MIT 模块） | Rust | 878 | false |
| `yreidev/workbuddy2api-panel` | `1a3bc36829866c54c64b02a808b8c4c7f5f308ac` | AGPL-3.0 | Go | 445 | false |
| `L0NE-6/WorkBuddy-Daily` | `d464bdefe671867f33f115c13a1c44c459cb617e` | MIT | Python | 956 | false |
| `88lin/workbuddy-auto-signin` | `c90d5a7b63ee2ed39dedeb1da54edb5aa17ad3bc` | MIT | Python | 3452 | false |
| `linguo2625469/workbuddy2api-panel` | — | MIT | Go | 5262 | false · 2026-10-21 后未推送 |
| `niyouqianma/workbuddy2api-hub` | — | MIT | Python | 1133 | false |
| `CangShui/workbuddy-gateway` | — | 无 `LICENSE` | Go | 502 | false |
| `ggzhzc/workbuddy-trae-checkin` | — | 无 `LICENSE` | JavaScript | 194 | false |
| `yangtao109/workdaddy`（本项目重构上游） | — | NOASSERTION | JavaScript | 129 | false · 2026-12-12 后未推送 |

> `gh api repos/... --jq .license.spdx_id` 对 `ithtelab` 返回 `NOASSERTION`、`NextAgentX` 返回 `NOASSERTION`，**均以实际 `LICENSE` 正文为准**（前者 MIT，后者 PolyForm Noncommercial）。许可不明或含附加条款的代码不进入直接复制建议。

### 「可直接调用的库」这一类为何为空

`README.md` 明确「纯 Node 源码，零第三方依赖」，`package.json` 无 `dependencies`，打包产物三平台逐字节一致（66 文件 / 48 JS）。候选生态为 Rust / Python / Go + 各自框架（Tauri、serde、httpx、FastAPI…），引入任何发布包都会破坏零依赖与三平台一致性约束。因此本次 **不引入任何依赖**；所有推荐项落在「局部实现借鉴」「可迁移的设计思路」两类，用自写 Node 代码落地。

---

## 3. 候选对照（含适配判断与采用决定）

| 仓库 / 具体借鉴内容 | 适配判断 | 许可相容性 | 层级 | 决定 |
|---|---|---|---|---|
| `NextAgentX` `client_limits.rs`：**反证优先**判「仍受限」、`evidenceAt`、只读 jsonl 尾部有界读取 + 缓存 + 并行解析 | 高：直接对应 G1；本项目 `usage.js` 已有 `walkJsonl`/`parseFile`/`sessionOwners` 可复用 | ❌ PolyForm **非商业** 与 AGPL-3.0 不相容 → **仅借鉴设计/事实结论，禁止复制代码** | 1+2 | **建议采用（设计）** |
| `magicapple123` README §5「限额监听」：合并本机日志与客户端 hook 信号；只认结构完整的官方报错；5.14.1 起读客户端 SDK 会话日志 | 高：给出官方改版后的**替代数据源**，不依赖 CDP 注入 | ✅ MIT（借鉴思想无义务；复制代码需保留版权+许可声明） | 1 | **建议采用（设计）** |
| `ithtelab` `dev/verify_credit_contract.py` + `.github/workflows/upstream-tests.yml` + `dev/apply_upstream_patches.py` | 高：对应 G2；负例（未知 Kind / 重复组）必须失败；CI 用固定已发布版本重放 | ✅ MIT，但 Python/httpx 框架不可搬 | 1+2 | **建议采用（方法）** |
| `L0NE-6` `tests/test_credit_expiry.py`、`test_channel_limit_1105.py` 等带 issue 编号回归 | 中：契约测试组织方式可参考 | ✅ MIT | 1 | **建议采用（方法）** |
| `yreidev` `cmd/server/credit_floor_config_test.go`、`cmd/login/realm_test.go` 等 | 中：同为「官方响应/配置」契约测试；主备入口 + HTTPDNS 描述**未做源码核查** | ✅ AGPL-3.0（同本项目） | 1 | 方法采用；网络韧性**待验证** |
| `NextAgentX` `capability.rs`：`product_spec_capabilities_match_frontend_registry` 跨语言护栏测试 | 中：对应 G3，成本极低 | ❌ 同上，仅借鉴思路 | 1 | **建议采用（方法）** |
| `NextAgentX` `runtime_log.rs`：4MiB×4 分片/天、7 天、出站 `redact`、设置页可读、三类日志分工 | 中：对应 G4；本项目已有单文件日志 + 诊断包，属增量改造 | ❌ 同上，仅借鉴思路 | 1 | **建议采用（设计）** |
| `ithtelab` `docs/release-signing.md`：2026-10-14 起取消强制验签，改 HTTPS + Release sha256 + size | 本项目现状已与结论一致 → **不是缺口** | — | 1 | **不采用**（反向印证） |
| `workbuddy2api-*` 家族（网关/面板/Hub） | 与产品边界冲突，见 §7 | 混合 | 1 | **不采用** |
| `88lin` / `ggzhzc` 云端·定时任务签到 | 凭据需出本机；本项目已有常驻调度 | MIT / 无许可 | 1 | **不采用** |
| `magicapple123` companion 悬浮窗、`NextAgentX` Tauri 托盘 | 需新 GUI 栈，破坏零依赖三平台一致 | MIT / PolyForm | 1 | **不采用（成本）** |
| `NextAgentX` `SESSION-LINKS-MIT.txt` 会话关联、`magicapple123` 关联会话三档判定 | 本项目 `session-lineage.js` + `session-sync.js` 已覆盖且测试齐全 → **已解决** | — | 1 | **不采用（已有）** |

---

## 4. 推荐项详述（固定证据、本地落点、不能照搬的部分）

### P0-1 限流台账：反证优先 + 本地只读证据

**固定源码证据**

- `https://github.com/NextAgentX/qoder-trae-workbuddy-switch/blob/9d75859fab7059e3f2296da13a9f97ce23f3b288/crates/buddy-switch-core/src/modules/client_limits.rs`
  - 模块注释「★★『仍受限』必须有实证」：上游 `6004` 文案里的 `will reset at <T> UTC+8` **不是解锁时刻，是配额窗口重置时刻**；实测 17:20 报 429「reset at 次日 09:04」，17:36 同一会话已恢复正常产出，按 `reset_at > now` 判「仍受限」会把 6/6 全判错。现判据为**反证优先**：仅当「该限流事件之后确实有成功的模型活动」这一反证不存在时才判仍受限，出口字段 `evidenceAt`。
  - 只读硬约束：`workbuddy.db` 以 `SQLITE_OPEN_READ_ONLY` 打开，绝不写库；唯一写操作是自身扫描缓存；jsonl 尾部有界读取（32KB 起翻倍）、解析前子串廉价预筛、并行解析、缓存键 = 绝对路径 + (mtime,size)；冷启 20.4s → 4.5s、热刷 1.4s → 0.05s。
- `https://github.com/magicapple123/workbuddy-shift/blob/35385d4583afc3193fef139b096ca635dde208df/README.md` §5「限额监听」：合并本机日志与客户端 hook 信号；只认**结构完整**的官方报错（带请求号、以报错开头、短文案），不会把正文里引用过这句话的回复当成真限流；**「WorkBuddy 5.14.1 起限额提示改为客户端重绘，本工具会同时读取客户端 SDK 会话日志里的官方额度耗尽错误来识别」**。
- 本项目对照：`daemon/ratelimit.js` 注释「resetAt 完全来自官方错误体（本地不推算）」，`list()` 中 `active: r.resetAt === null || r.resetAt > now`，`hasElsewhereIn()` 用 `resetAt` 严格相等判「模型全局限制」；`adapter.js:85-126` 的 `reportRateLimit` 只在 daemon 自己发出的 `officialJson` 调用里触发；`README.md:129-137` 明示 CN 5.14.1 面板注入被 strip。

**本地落点**

1. `daemon/ratelimit.js`：新增 `evidenceAt` 字段（该 uid+model 在 `observedAt` 之后的首个成功模型活动时刻）；`list()` 的 `active` 改为「`resetAt` 未过 **且** 无成功活动反证」；`hasElsewhereIn` 的全局判定同步改口径。
2. 新增 `daemon/ratelimit-scan.js`（只读）：复用 `usage.js` 的 `walkJsonl` / `parseFile` / `sessionOwners` 与「只追加 → 尾部有界读取」假设，扫描 `projects/**/*.jsonl` 的限流错误与随后成功产出；沿用现有 0600 缓存落盘纪律。不碰官方 SQLite 写路径。
3. `daemon/scheduler.js` 或 `doctor.js` 接线为低频巡检；`panel/src/07-usage-system.js` 展示「哪个模型 · 是否有恢复实证」。

**必要改造 / 不能照搬**

- 不能照搬 Rust 代码（PolyForm 非商业）；仅复用判据这一**事实性结论**与工程思路。
- 候选扫描覆盖 Trae / CodeBuddy IDE / CLI / VSCode / JetBrains 五类客户端；本项目只需 WorkBuddy 单客户端 + 现有 `family.js` profile，范围显著更小。
- 候选「恢复时刻固定按 UTC+8 解释，不按系统时区」；本项目 `free-quota.js` 已有重置时间归一化口径，两者需对齐后再落地，不要引入第二套时区规则。
- 必须保留：台账只存 uid/model/resetAt/code（新加 `evidenceAt` 为时间戳，不含正文/令牌）、`resetAt` 仍来自官方不推算、30 天清理与 500 条上限。

**验证层级**：2（第 5 节实测 A 证明差异成立）+ 1（候选源码）。

### P0-2 官方响应契约回归测试

**固定源码证据**

- `https://github.com/ithtelab/workbuddy-manager/blob/d55a67862f0a5b8ad88e2a2e34240b1ced6f9870/dev/verify_credit_contract.py`：合成国内五组 / 国际四组账单，保留 JSON 数字与十进制字符串两种金额格式；负例 `unknown`（新增 `Kind='future'`）与 `duplicate`（重复组）**必须失败**，防止两端忽略冲突直接累加套餐。
- 同 SHA `.github/workflows/upstream-tests.yml`：路径触发的 `Upstream Tests`，用**固定已发布版本** `v2.13.2` 的 tar.gz 重放补丁并验证（`verify_paired_upstream.py`）。
- 同 SHA `dev/apply_upstream_patches.py`：`.wb2a-patches.json` 补丁 ancestry 清单（补丁 sha256），重入按哈希精确跳过；`_already_applied` 按整行/出现次数比较而非子串匹配。
- `L0NE-6/WorkBuddy-Daily@d464bde`：`tests/test_credit_expiry.py`、`test_channel_limit_1105.py`、`test_token_concurrency.py` 等带 issue 编号回归。
- 本项目对照：`daemon/health.js:38` `parseCredits` 的 `Accounts` 分支与通用 `CreditGroups` 分支；`daemon/expiry.js:9` `classifySegment` 只按 `/month|包月|月度|…/` 分类，不识别 `Kind`；`daemon/upstream-watch.js:28` 指纹哨兵；`test/improvements.test.js` 有「B 端点指纹」「C 积分总账」但无响应形状 fixture。

**本地落点**

1. 新增 `test/contract.test.js` + `test/fixtures/official-*.json`（**脱敏合成**，不来自真实账号）：覆盖 `health.parseCredits`、`expiry.classifySegment/buckets`、`free-quota` 解析、`verify.parseCheckinStatus`；正例断言字段归属与数值口径，负例断言未知形状/重复组/畸形时间不被静默吞掉。零依赖、自动进 `npm test`。
2. 可选：CI 增加「用固定 fixture 版本重放」步骤，把 `upstream-watch` 的「形状变化」与契约测试的「解析仍正确」串成闭环。

**必要改造 / 不能照搬**

- 不能照搬 Python 的 `httpx` / `server.services` 依赖与 Go 测试框架；本项目等价物是**纯函数**，无需联网。
- 补丁 ancestry 清单是给「打包上游 Go 源码」用的，本项目不打包上游源码；只保留「清单 + 哈希固定版本」的思想用于 fixture 版本化。
- 必须保留：测试不出网、不碰 `DATA_DIR` 真实数据（用 `WD_DATA_DIR` 隔离或纯函数）、不降低现有 167 用例的通过率。

**验证层级**：2（实测 B / C）+ 1。

### P1-1 能力矩阵一致性护栏

**证据**：`NextAgentX@9d75859` `capability.rs` 注释「⚠️ 取值与前端 `Capability` 联合类型逐字对齐……两侧漂移由 `product.rs` 的跨语言护栏测试 `product_spec_capabilities_match_frontend_registry` 兜住」，并强调「能力」与「用户偏好」正交、必须在**命令分发层默认拒绝**校验而非靠 UI 隐藏。

**落点**：`test/capabilities.test.js`（或并入 `test/improvements.test.js`）——断言 `GET /api/capabilities` 产出的每个键都在已知能力集内、且存在对应路由/处理器与面板可读字段；与现有 `http-security.test.js` 的 `PRO_PATHS ↔ 真实路由` 断言并列。
**不能照搬**：Rust 枚举 + TS 联合类型；本项目是 JS 单语言，不需要跨语言解析。成本约几十行。

### P1-2 运行日志可交付化

**证据**：`NextAgentX@9d75859` `runtime_log.rs` —— GUI release 无控制台，`eprintln!` 写进虚无；日志落文件并在设置页可读；四条硬约束「永不失败/panic」「有界：4MiB×4 分片/天、7 天保留」「出站 `redact`（token/密码/JWT/信封），日志可能被贴进 issue」「本机全路径允许（诊断包才不许出现路径）」；三日志分工（工具自身 / 网关请求 / 上游客户端）。

**本地对照**：`daemon/core.js:38` `log()` 单文件 `daemon-lite.log`，超 1MB 截断保留尾部 512KB；`daemon/watchdog.js:25` 另写 `watchdog.log`；`doctor.js:143` 一次性 `diagnostics` 脱敏包；无日志级别、无面板读取端点。
**落点**：`core.js` 分片轮转 + `redact`；`handlers.js`/`routes.js` 加只读日志端点；`panel/src/07-usage-system.js` 系统页可读。
**必须保留**：日志旁路永不抛错、错误日志不写令牌、对外诊断包仍不出现本机路径（按候选的「日志本机 / 诊断包对外」分工区分，不要合并）。**层级 1，未实测。**

---

## 5. 局部实测（隔离目录、不出网、合成数据）

环境：`Node v22.23.4`（满足 ≥22.5）、`WD_DATA_DIR=/tmp/wd-reuse-verify/data`、工作树无改动。样本为脱敏合成数据，不依赖任何外部资源；脚本内嵌于本节，可直接复现：

```js
// /tmp/wd-reuse-verify/verify.js
process.env.WD_DATA_DIR = '/tmp/wd-reuse-verify/data';
const D = '/Users/bws/code/github/workbuddy-tools/daemon/';
const ratelimit = require(D + 'ratelimit.js');
const health = require(D + 'health.js');
const expiry = require(D + 'expiry.js');
const uw = require(D + 'upstream-watch.js');
const now = Date.now();
ratelimit.clear({});
ratelimit.record({ uid:'u1', modelId:'sonnet-4-5', reasonCode:6004, resetAt: now + 2*3600e3, source:'verify' });
console.log('[A]', ratelimit.list().items[0].active, ratelimit.list().items[0].remainingMin);
const accountsShape = { Accounts:[
  { CapacityUnit:'credits', CapacityRemain:100, CapacitySize:200, DeductionEndTime:now+3*86400e3, PackageName:'基础包', PackageCode:'base' },
  { CapacityUnit:'credits', CapacityRemain:35.00000001, CapacitySize:40, DeductionEndTime:now+86400e3, PackageName:'活动赠送', PackageCode:'reward' } ]};
const groupsShape = { TotalCredits:'50.00000001',
  Packages:[{ PackageCode:'reward', CycleTotalCapacity:'40', CycleUsedCapacity:'4.99999999', CycleRemainCapacity:'35.00000001' },
            { PackageCode:'base', CycleTotalCapacity:15, CycleUsedCapacity:0, CycleRemainCapacity:15 }],
  CreditGroups:[{ Kind:'plan_base', CycleTotalCapacity:15, CycleRemainCapacity:15 },
                { Kind:'benefit', CycleTotalCapacity:40, CycleRemainCapacity:'35.00000001' },
                { Kind:'model_exclusive', CycleTotalCapacity:0, CycleRemainCapacity:0 }] };
console.log('[B] accounts segments =', health.parseCredits(accountsShape).segments.length,
            '| groups segments =', health.parseCredits(groupsShape).segments.length,
            '| groups credits =', health.parseCredits(groupsShape).credits,
            '| classify(plan_base) =', expiry.classifySegment({ packageCode:'plan_base' }));
console.log('[C] fp(accounts) =', uw.fingerprint(accountsShape), '| fp(groups) =', uw.fingerprint(groupsShape));
```

**实际输出（关键行）**：

```
[A] true 120
[B] accounts segments = 2 | groups segments = 0 | groups credits = 50.00000001 | classify(plan_base) = campaign
[C] fp(accounts) = 680bb278 | fp(groups) = 57779712
```

**结论（层级 2，仅覆盖上述机制）**

| 验证 | 结果 | 含义 |
|---|---|---|
| A 正常 + 可能的误判 | 记录 `resetAt = now+2h`，即便假设「限流后已有成功模型活动」，`active` 仍为 `true`、`remainingMin=120` | 与候选「反证优先」判据存在**可复现差异**；G1 成立 |
| B 正常形状 vs 变化形状 | `Accounts` 得 2 个 segments；`CreditGroups` 得 `credits=50.00000001` 但 **segments 全空**，`plan_base` 被归为 campaign | 变化形状下 `expiry.buckets()` 到期分桶会整体失效且**静默**（总额看着正常）；G2 成立 |
| C 发现能力 | 两形状指纹不同 | 哨兵**能**发现变化；缺的是「发现后解析仍正确」的回归护栏，不是发现机制 |

> 边界：合成样例不能证明官方真实响应已是 `CreditGroups` 形状，也不能证明真实网站覆盖率；实测只证明**若**形状如此，本项目解析层的表现。未运行候选上游测试，未接入任何候选代码，未做集成回归。

---

## 6. 按「收益 × 接入成本」排序的后续工作

| 序 | 动作 | 收益 | 成本 / 风险 | 前置 |
|---|---|---|---|---|
| 1 | `test/contract.test.js` + 合成 fixture | 堵住 G2 的静默回归；零运行时风险 | 几十行，自动进 `npm test` 与三平台 CI | 无 |
| 2 | `ratelimit.js` 加 `evidenceAt` + 反证优先判定 | 消除「正在正常使用却被报受限」 | 小；需保留去重键与 30 天清理语义 | 与 `free-quota.js` 时区口径对齐 |
| 3 | 新增只读 `ratelimit-scan.js`（复用 `usage.js` 遍历/缓存） | 客户端 5.14.1+ 限流不再依赖 CDP 注入 | 中；新增低频巡检，须守住「绝不写官方库」 | 2 完成 |
| 4 | `test/capabilities.test.js` 护栏 | 能力矩阵与路由/面板漂移早发现 | 极低 | 无 |
| 5 | 日志分片 + 出站脱敏 + 面板只读端点 | 用户可粘贴日志排障 | 中；改 `core.js` 基础件需回归 watchdog 并发写 | 无 |
| 6 | （待验证）主机级兜底 / HTTPDNS 自动切换 | 官方域名不可达时的网络韧性 | 未做源码核查；`adapter.js` 目前只有**路径级**双前缀兜底 | 先核查 `yreidev` 实现 |

**明确不做的实现动作**：不引入任何第三方依赖、不复制非商业许可代码、不改 `adapter.ENDPOINTS` 现有端点语义、不扩大官方 SQLite 写面、不把面板改成网关/反代。

---

## 7. 不采用与停止深入的候选（记录原因）

| 候选 | 具体不匹配证据 | 层级 |
|---|---|---|
| **反向网关家族** `linguo2625469`/`misakano7545`/`yreidev` `workbuddy2api-panel`、`niyouqianma/workbuddy2api-hub`、`ithtelab/workbuddy-manager` 网关部分、`CangShui/workbuddy-gateway`、`baiyea/workbuddy2api-ui` | 它们把 WorkBuddy 账号转成 OpenAI 兼容 API 对外服务；本项目 README §1 边界「不改官方客户端任何文件、不代替用户点击、不做批量注册」「凭据永不回传令牌、数据全部留在本机」，`docs/REFACTOR_ANALYSIS.md` §7 已引用 2026-10 起官方对非官方接入/反代的校验与封号证据并作出「不做」结论。本项目 `gateway.js`/`protocol.js` 是**反方向**（外部供应商 → 客户端可用模型），已实现且有 `protocol.test.js` 覆盖。 | 4 |
| **重引入发布包离线签名** | `ithtelab@d55a678` `docs/release-signing.md` 明确 2026-10-14 起**取消**强制验签，改 HTTPS + Release `sha256` + `size`，并列出代价（挡不住 GitHub 账号被拿下）与维护成本（每次发版手工签名）；`deploy/verify-release.sh` 头部注释同结论。本项目 `release-updater.js` 已用伴生 `.sha256` / `asset.digest` 双来源 + `MAX_ASSET_BYTES` 上限 + 回滚，`/api/update/*`（ed25519 验签）为弃用兼容通道。现有方案与同类结论一致，**不是缺口**。 | 4 |
| **云端 / 系统定时任务签到** `88lin/workbuddy-auto-signin`、`ggzhzc/workbuddy-trae-checkin` | 前者 README 自述「签到接口从桌面端逆向，腾讯改一版就可能失效」，后者把签到搬到 Cloudflare Worker 并托管账号；凭据需离开本机，违反数据边界。本项目已有 `scheduler.js` 常驻调度（15min tick + `checkinAfter` 门控 + `nextTickDelayMs` 抖动 + `roundBudgetSec` 预算）、`watchdog.js` 与三平台自启，**已解决**。 | 4 |
| **桌面悬浮窗 / 托盘** `magicapple123/companion-ui`、`NextAgentX` Tauri 宿主 | 需 Rust/Tauri 或新 GUI 栈，破坏「纯 Node 源码、零第三方依赖、三平台包逐字节一致」；`docs/REFACTOR_ANALYSIS.md` D7/D9 已把最小托盘列为决策点而非实施项。本项目已有 CDP 注入面板 + `/console` 兜底。 | 4 |
| **多客户端 / 多平台纳管** `NextAgentX`（Trae/Qoder/CodeBuddy CLI/IDE/VSCode/JetBrains）、`magicapple123`（五类客户端） | 属产品范围扩张，非「复用缺口」；本项目 `family.js` 已支持 WorkBuddy 家族多实例（CN/AI），`appdiscover.js` 有可执行文件发现。 | 4 |
| **会话关联 / 血缘算法** `NextAgentX/SESSION-LINKS-MIT.txt`、`magicapple123` 关联会话三档判定 | 本项目 `session-lineage.js`（语义指纹/血缘幂等/冲突分支/增量补齐/副本回流）+ `session-sync.js`（`compareGroup`/`syncIncremental`）+ `test/session-lineage.test.js` 已覆盖主路径与边界。**已解决**，不引新组件。 | 1 |
| **直接调用的库**（全部候选生态） | 见 §2 末：零第三方依赖为硬约束。 | 4 |

---

## 8. 未核查范围

- ~~未阅读 `yreidev` 的「主备入口 + HTTPDNS 自动切换」具体实现~~ → **实施阶段已补查**：`internal/upstream/failover.go`、`address.go`、`httpdns.go`（SHA `1a3bc36`），主备入口 / 熔断 / HTTPDNS 机制见 §9 第 6 项。
- 未运行任何候选仓库的测试或构建；「CI 配置存在」与「CI 成功运行」分开判断，本报告只确认前者文件存在。
- 未核查候选模型的发布标签与本机安装版本差异（本项目不采用发布包，此项不适用）。
- 未做真机 / 官方 API 联网验证（合成样例不证明真实响应形状或覆盖率）。
- 未核查 `CangShui/workbuddy-gateway`、`ggzhzc/workbuddy-trae-checkin` 的 `LICENSE`（`spdx_id` 为空），已按「许可不明不进入直接复制建议」处理。

---

## 9. 实施记录（同日，用户要求「按推荐优化并实现」+ 追加两项）

范围由用户确认：本机 + 云端定时签到都要、纳管扩展到 Trae/Qoder 等、推荐项含第 6 项网络韧性。
全部为纯 Node 源码、零第三方依赖；`npm test` 由 151 → **190 用例全通过**，全 JS `node --check` 通过。

| 序 | 落地内容 | 关键文件 | 验证 |
|---|---|---|---|
| 1 | 官方响应契约回归（合成 fixture + 负例）；修复 `CreditGroups` 形状 segments 静默为空、`plan_base` 误判 campaign、ISO 到期时间误当数字、`parseCheckinStatus` 把键名当值 | `test/contract.test.js`、`test/fixtures/*.json`、`daemon/health.js`、`expiry.js`、`verify.js` | 5 用例 |
| 2 | 限流台账「反证优先」+ `evidenceAt`；只读 `ratelimit-scan.js`（尾部有界读取、缓存、只认结构化报错）；scheduler 30min 巡检、`/api/ratelimit/scan`、面板恢复实证 | `daemon/ratelimit.js`、`ratelimit-scan.js`、`scheduler.js`、`routes.js`、`handlers.js`、`panel/src/07-usage-system.js` | 6 用例 |
| 3 | capabilities ↔ 路由 / 面板一致性护栏 | `test/capabilities.test.js` | 4 用例 |
| 4 | 运行日志 1MiB×4 分片 + 7 天保留 + 出站 redact + `/api/logs` 只读端点 + 面板可读 | `daemon/core.js`、`handlers.js`、`routes.js`、面板 | 4 用例 |
| 5 | 主机级网络韧性：主备入口 + 按入口熔断（依据补查的 `failover.go/address.go`，仅借鉴判据，不复制代码）；钉 IP / HTTPDNS 不实现（需自定义 TLS SNI，超出边界） | `daemon/host-failover.js`、`adapter.js` | 5 用例 |
| 6 | 三平台系统级定时签到（launchd / systemd timer / schtasks）+ 一次性签到 CLI `wd schedcheckin` | `daemon/scheduled-checkin.js`、`bin/checkin-once.js`、`bin/wd.js`、面板 | 5 用例 |
| 7 | 可选云端定时签到（GitHub Actions cron + 纯 Node 脚本，Secrets 显式配置才生效）；README 边界按最小必要放宽 | `.github/workflows/scheduled-checkin.yml`、`scripts/cloud-checkin.js`、`README.md` | 5 用例 |
| 8 | 多客户端纳管：注册表扩展到 Trae / Qoder / CodeBuddy CLI / VSCode / JetBrains；路径隔离、family 实例、面板启停 | `daemon/client-profiles.js`、`appdiscover.js`、`platform-paths.js`、`family.js`、面板 | 5 用例 |

**边界处理**：云端签到不改动本机 daemon 默认数据面，README 明示「默认凭据永不离开本机；云端路径需显式配置且风险自负」；
扩展客户端区分 `desktop`（可启停独立 daemon）与 `extension`（只发现/标记，不启停 daemon、不占端口），避免虚假纳管承诺。

### 9.1 打包后自查反馈修复（同日 22:50，用户截图反馈「Qoder 没有注入面板」）

只读核查全量新增内容的注入链路后确认：**面板装配链无缺口**（`panel/panel.js` 的 `PARTS` 含 `07-usage-system.js`，cdp 每次注入运行时拼接，包内 4 个关键文件与源码 sha256 一致；拼接结果含定时签到 / 多客户端纳管 / 运行日志 / `licNudge`）。

真正缺口在 `daemon/channels/cdp.js` 的 target 评分：硬编码 `WorkBuddy|CodeBuddy` 品牌，Qoder 的 `qoder-app://renderer/...` 与 Trae 同构页面被判 `-1` → 不连接、不注入。本机只读实证：Qoder 实例 daemon（47839，**已是 0.6.0**）返回 `cdpReachable:true` 但 `connected:false, injected:false, target:""`；9229 有真实 page target，9222（CN）正常注入。

修复：`client-profiles.js` 新增 `targetProfile()/isClientTarget()` 作为 CDP target 识别唯一来源（desktop 类按 `appName` 派生 `<slug>-app://` 协议、`.app` 包路径、纯品牌 title），`cdp.js` 改调用它；收紧 title 判据以保留第三方页面护栏。新增 `test/cdp-target.test.js`（6 用例，含 mock `probe()` 行为级验证）。真实端口复测：9229 → `qoder`，9222 → `workbuddy-cn`（CN 不再误标 AI）。`npm test` 191 → **197/197**；覆盖重打包 0.6.0，5 个产物 sha256 重签，三平台包内接线一致，v0.5.9 线上资产未触碰。

### 9.2 范围回退（同日 23:04，用户「算了，去掉管理其他的工具，只管理 workbuddy 系列的」）

起因：用户反馈「管理其他的程序，会导致 workbuddy 重启」。日志实证根因在 `daemon/client.js` 的 `quitClient()` macOS 分支把 appName 硬编码三选一（`WorkBuddy AI / CodeBuddy / WorkBuddy`）；启动 Qoder/Trae 实例时执行 `osascript quit app "WorkBuddy"`，先退出正在运行的 WorkBuddy 再拉起目标客户端。Qoder 实例 `14:49:32`、Trae CN `14:57:20` / `15:02:47` 均有「重启客户端」记录。

用户选择**完全移除扩展客户端**（而非修 quitClient），回退内容：

| 项 | 处理 |
|---|---|
| `daemon/client-profiles.js` | `PROFILES` 只留 4 个家族实例；删除 `macBins/winBins/linuxBins`、`bins`、`binCandidates`、`EXTENDED`、`IS_MAC/IS_WIN`；保留 `targetProfile/isClientTarget` 供 CDP 判据 |
| `platform-paths.js` / `appdiscover.js` / `family.js` | 删掉扩展候选分支与相关注释；`DESKTOP` 自动回到 4 项，`fallbacks` 自动回到 4 个 `.app` |
| `panel/src/07-usage-system.js` | 区块标题「多客户端纳管」→「WorkBuddy 家族实例纳管」；`/api/family` 纳管区块保留（现只含 4 实例） |
| 测试 | 重写 `test/client-profiles.test.js`（5 用例，断言注册表只 4 项、非家族 id 为 null）、`test/cdp-target.test.js`（5 用例，断言 Qoder/Trae **不**被识别） |
| 运行态 | 已终止残留 Qoder(47839)、Trae CN(47838) 实例 daemon；CN(47832) 保持运行，面板注入正常 |
| 产物 | 覆盖重打包 0.6.0；`npm test` 197 → **196/196** |

§9 表格第 8 项与 §9.1 的 Qoder 注入修复均为当时的实施记录，本回退使其不再生效；`client-profiles.targetProfile` 的注册表驱动架构保留（更优于原先散落的品牌正则），只是注册表缩小后不再识别非家族页面。残留数据目录 `WorkDaddy-Qoder` / `WorkDaddy-Trae-CN` 未删除（无 destructive 操作）。

### 9.3 云端签到「开关 + 使用说明 + 本仓库开启」（同日 23:20）

起因：用户问「云端签到默认关闭怎么开启、用户是否能自己开启」，确认后选择「面板区块 + 导出 CLI + 文档」并「推送 workflow 并写 Secret 立即开启」。

核查前置：`scheduled-checkin.yml` 原先**未提交未推送**，远端 `main` 只有 `ci.yml`；`scripts/cloud-checkin.js` 同样未推送。故首次手动触发失败 `MODULE_NOT_FOUND`，补推脚本后成功。

| 项 | 落地 |
|---|---|
| `daemon/cloud-export.js` | 只读本机登录文件，导出 `WD_CLOUD_ACCOUNTS`（与 `parseAccounts` 契约对齐）；登录文件只有单份 `auth.accessToken`，**不虚造其它账号凭据**；脱敏摘要、JWT 过期判定、不写盘不记日志明文 |
| CLI `wd cloudexport` | 默认只打印脱敏摘要 + 开启指引；`--show` / `--base64` 显式索取才输出明文；`--json` 默认不含 `secret` |
| 面板 | 系统页新增「云端定时签到」行（状态说明 + 「复制云端串」，点击前 confirm 凭据出本机风险，复用 `copyText`，页面不渲染明文）；新增 `GET /api/cloud-checkin/export`（需 token，**不进 SYS_PATHS** 自动拉取、不进 PRO_PATHS） |
| 文档 | `docs/CLOUD_CHECKIN.md`（两条路径对比、开启步骤、关闭/轮换、状态排错、边界风险）；README 云端段指向它；`pack.sh` 把该文档随包分发 |
| 本仓库开启 | 提交并推送 4 文件到 `HanoCode/workbuddy-tools@main`（workflow、脚本、README、docs）；`gh secret set WD_CLOUD_ACCOUNTS`（管道写入、不回显明文）；`workflow_dispatch` 验证 `45f4ad21 ALREADY code=10001`、`成功 1/1`、CI success |
| 测试 | `test/cloud-export.test.js`（5 用例：两端契约、脱敏、负例、CLI 门控、包内文档）；`capabilities.test.js` +1 护栏；`npm test` 196 → **202/202**；覆盖重打包 0.6.0，5 产物 sha256 重签 |

**状态说明**：面板/CLI 不能直接开关仓库 Secret（生效点在 GitHub），所谓「开关」= 一键复制开启所需凭据串 + 明确指引；关闭仍需删 Secret 或停用 workflow。云端路径已实际启用（非默认），凭据由 GitHub Secrets 保管。

### 9.4 面板入口核查与 capabilities 接线修复（同日 23:48 起）

起因：用户截图反馈「没有看到新 tab」。核查结论：**本次实现从未新增 tab**，8 个 tab 与改动前一致；新增能力全部挂在已有「系统」Tab 内（`系统定时签到`、`云端定时签到 / 复制云端串`、`运行日志`、家族实例纳管等行）。

根因是安装目录文件已覆盖为最新 0.6.0（`daemon/cloud-export.js`、面板云端行、`docs/CLOUD_CHECKIN.md` 均在），但 47832 的 daemon 仍是旧进程：`/api/cloud-checkin/export` 返回 404，CDP 注入的也是旧面板。按用户选择重启后，`/api/capabilities`、`/api/cloud-checkin/export`、`/api/scheduled-checkin` 一度返回 500。

| 项 | 结论 / 处理 |
|---|---|
| `capabilities` 500 | **稳定缺陷**：`daemon/handlers.js:378` 调 `adapter.probeCapabilities`，顶部漏 `require('./adapter.js')`；190 阶段接线遗漏，既有测试只断言源码字符串 / 路由表、未实调 handler，故漏检。已补接线 |
| 另两个 500 | 同代码同 env 独立端口复现为 200，多次从 app 目录重启后稳定 200，判定为启动瞬态；未改代码 |
| 护栏 | 新增 `test/handlers-smoke.test.js`：构造 `createHandlers(stub)` 实调 5 个只读 GET handler，断言无 ReferenceError、返回结构化结果，并校验 `EXT_ROUTES` ↔ handler 一致性；`npm test` 202 → **204/204** |
| 运行态 | 修复同步到已安装 app 目录并从 app 目录重启；5 个端点全部 200，CDP 实测系统 Tab `cloudRow / schedRow / copyBtn` 均存在（17 个操作按钮） |
| 产物 | 覆盖重打包 0.6.0，5 产物 sha256 重签并校验通过，包内 `handlers.js` 含 adapter 接线 |

经验：路由表 / 面板字符串一致性护栏挡不住运行期 `ReferenceError`；关键端点至少要有一次 handler 实调。

### 9.5 云端签到使用说明弹窗 + 个性化 500 归因（次日 00:12）

用户反馈两点：云端签到「点击应能显示操作说明」、「个性化跟随」点击报「失败：内部错误」。

| 项 | 处理 |
|---|---|
| 云端签到说明 | 按用户选定形态：`panel/src/07-usage-system.js` 的按钮由「复制云端串」改为「使用说明」，新增 `showCloudGuide()` 复用 `openModal` 展示文档要点（两条路径对比、开启 3 步、关闭/轮换、状态与边界、风险），底部 `#wd-cloud-copy` 保留原 confirm + `/api/cloud-checkin/export` + `copyText`；说明内嵌面板，**不加新端点、不进 SYS_PATHS** |
| 一致性 | `README.md`、`docs/CLOUD_CHECKIN.md` 的面板路径同步改；`test/capabilities.test.js` 断言更新为「使用说明入口 + 弹窗复制按钮 + 导出端点仍不自动拉取」 |
| 个性化 500 根因 | **非产品缺陷**：从带 WorkBuddy 沙箱 shim 的 shell 启动 daemon，继承 `NODE_OPTIONS=--require node-language-shim.cjs`，shim 干扰 daemon 内 `atomicWrite`（临时文件 + rename），使写类端点 500、`[api]` 日志也写不进。用 `env -u NODE_OPTIONS` 干净环境重启后 `POST /api/persona/config` 200、CDP 实点按钮 toast「个性化跟随已开启」；用户正常双击 App 启动不带该变量 |
| 验证 | `npm test` **204/204**；覆盖重打包 0.6.0（5 产物 sha256 重签校验）；同步到已安装 app 并干净重启；CDP 实测弹窗标题/开启步骤/Secret 名/复制/关闭齐全（正文 971 字符），5 个端点 200 |

**经验：从本会话的 Bash 启动 daemon 必须用 `env -u NODE_OPTIONS`，否则 shim 会被 daemon 继承，制造出与产品无关的 500 和日志静默。** 该现象也是 §9.4 中另两个端点偶发 500 的统一解释。

### 9.6 面板信息架构重排 + 系统定时签到默认开启（00:23）

用户要求：云端签到放「自动化」Tab 且要有明显区域；系统定时签到也放「自动化」Tab 并默认开启；分析其余菜单/tab 的合理位置。确认范围后选「daemon 首次启动自动开启」+「按分析全面重排」。

**调研结论（8 tab）**：自动化能力散落 3 处——设置「通用」放 9 个自动化开关、自动化 Tab 只有调度器运行状态、两个定时签到藏在系统页「休眠 / 自启 / 更新」组；设置页与系统页重复渲染能力自检/限流/活跃保活、客户端、WorkBuddy 家族；系统页 9 个分区过载。

| 项 | 处理 |
|---|---|
| 自动化 Tab | `panel/src/09-settings-keep-growth.js` 的 `renderAuto()` 扩为 4 个 `sh` 分区：调度器、**定时签到**（独立 `group set` 卡片 + 两条路径说明 hint）、自动执行策略、结果。`loadAuto()` 改拉 `/api/scheduler` + `/api/scheduled-checkin` + `/api/config`；`state` 增 `autoSc` / `autoCfg` |
| 定时签到卡片 | `sysRow('系统定时签到', …)` 显示 `09:05 / launchd / 已开启` + 开关；`sysRow('云端定时签到', …, '使用说明')`。复用 `sysAction(act, btn, onDone)` 新增第 3 参数做跨 Tab 刷新，`showCloudGuide()` / `copyCloudSecret()` 仍在 07 文件（同一 IIFE） |
| 自动执行策略 | 新增 `autoPolicyHtml(cfg)` / `bindAutoPolicy(cfg)`，迁入 8 个开关（巡签节奏、签到门控、奖励巡收、令牌保活、活跃保活、工作目录修复、自动切号、切号冷却），id 用 `wd-a-*` 前缀；保留 `licNudge` 与活跃保活 confirm |
| 系统页 | `SYS_PATHS` 移除 `/api/scheduled-checkin`，`renderSystem()` 删两行定时签到，「休眠 / 自启 / 更新」标题恢复准确 |
| 设置页 | 通用区只留「手动同步上限 / 操作确认提示」并加归位指引；删除与系统页重复的「系统状态」「WorkBuddy 家族」区块及 `data-imanage` / `data-istart` 绑定；`Promise.all` 精简为 3 个端点 |
| 默认开启 | `daemon/scheduled-checkin.js`：`DEFAULT = { enabled:true, hour:9, minute:5, decided:false }`；`install/uninstall` 均写 `decided:true`；新增纯函数 `shouldAutoEnable(c, st)` 与 `ensureDefault()`（未决策 + 平台支持 + 未安装才 install，已安装只补记决策）。`daemon.js` 在 `scheduler.start()` 后接入，异常只记日志不抛错 |
| 护栏 | 新增 `test/scheduled-checkin-default.test.js`（决策矩阵 + 启动接线 + 导出）、`test/panel-layout.test.js`（分区/按钮/绑定/无重复/装配链）；`test/scheduled-checkin.test.js` 默认断言改 `enabled:true, decided:false`。`npm test` 204 → **211/211** |

**边界**：`ensureDefault()` 按 daemon 实例各自执行（profileKey 隔离 label），`checkin-once.js` 当天已签短路，不会重复出网；用户显式关闭后 `decided:true` 永不再拉起。凭据不出本机。文档 `docs/CLOUD_CHECKIN.md`、`README.md` 的面板路径同步改为「自动化 → 定时签到」。

**验证中补修的缺口**：`install()` 先写 `decided:true` 再跑 `launchctl bootstrap`；若 bootstrap 失败会返回 `ok:false`，但决策已写死 → 后续启动不再重试，默认开启被永久锁死。已改为 `ensureDefault()` 在 `r.ok === false` 时把 `decided` 回滚为 `false`，`daemon.js` 同步记「下次启动重试」日志，并补测试断言。

**本机环境观察（非产品缺陷）**：本会话从 Bash 启动时 `launchctl bootstrap gui/501` 返回 `Bootstrap failed: 5: Input/output error`、`launchctl print` 报 `Bad request`，属沙箱 launchd domain 限制。plist 内容正确（指向 app 内 `bin/checkin-once.js`、env 完整、`StartCalendarInterval 09:05`、`RunAtLoad false`），`status()` 的 `enabled` 判据为 plist 存在，故面板显示「已开启」而 `loaded:false`。正常 GUI 登录会话双击 App 启动或下次登录时 `~/Library/LaunchAgents` 会被 launchd 加载。

**CDP 实测**：自动化 Tab 3 个 `sh` 分区 + 定时签到卡片 2 行（tag「已开启」「可选」）+ 8 个策略按钮；「使用说明」弹窗标题/开启步骤/复制/关闭齐全（正文 978 字符）；系统 Tab 7 分区 15 个操作按钮、无两行定时签到；设置 Tab 5 分区、仅剩 4 个 `wd-s-*` 按钮。

**经验：面板信息架构护栏要断言「不在错误位置」（负例），只断言「新区块存在」挡不住迁移后旧位置残留；跨 Tab 复用动作函数时给 `sysAction` 加可选 `onDone` 比复制一遍动作分支更稳。**
