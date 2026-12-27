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
- ✅ **CC Switch 导入（M4）**：扫描 `~/.cc-switch/config.json`（universal providers + claude/codex per-app providers），面板勾选批量导入为供应商；Anthropic 原生端点自动跳过（WorkBuddy 仅消费 OpenAI 兼容）
- ✅ **控制台扩展页（M4）**：总览/账号池/成长/模型/自动化 五页签；数据页与操作需本机 token（localStorage）
- ✅ **停用二次确认（M4）**：详情页停用账号需确认弹窗（启用无需）
- 🔜 下一里程碑：活跃保活（云端会话激活刷活跃）、奖励巡收（Buddy 旅行/盲盒到期领取）、可领任务自动接取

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
sbin/pack.sh       # 打包 dist/WorkDaddy-Lite-<v>-darwin.zip + SHA-256
sbin/release.sh    # 发布（tag vX + GitHub Release）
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
   ├─ pool.js           账号池：登录监听备份、列表、切换（字节级，不碰令牌内容）
   ├─ server.js         本地 API（token + CORS 白名单）
   └─ core.js           路径/日志/原子写
panel/panel.js           注入面板（Apple 风格，纯展示与操作入口）
```

安全边界：仅回环监听；响应不含任何凭据；账号备份为官方登录文件字节级副本（0600）；
不实现批量注册；错误日志不写令牌。

## 邀请好友

通过邀请链接下载并登录 WorkBuddy，可获得最高 **2000 积分** 的新人奖励（官方活动，规则以邀请页为准）：

**邀请链接**：<https://www.workbuddy.cn/events/invite?inviteCode=fntjcqbnstn4>

## 许可

AGPL-3.0-or-later，见 [LICENSE](./LICENSE)。
