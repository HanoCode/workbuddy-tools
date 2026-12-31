# 云端定时签到：使用说明

> 可选能力，**默认关闭**。 workflows 与凭据分离：工作流在 `.github/workflows/scheduled-checkin.yml`，
> 签到脚本 `scripts/cloud-checkin.js`，凭据来自仓库 Secret `WD_CLOUD_ACCOUNTS`。
> 未配置 Secret 时脚本打印「未配置 WD_CLOUD_ACCOUNTS…跳过」并退出 0，不产生 CI 红灯。

## 一、先选路径

| | 本机系统定时签到（推荐） | 云端定时签到（本文件） |
|---|---|---|
| 命令 / 入口 | `wd schedcheckin install 9 5` 或面板「自动化 → 定时签到 → 系统定时签到」（**默认开启**） | GitHub Actions cron `5 1 * * *`（09:05 UTC+8） |
| 凭据位置 | 只在本机登录文件 | 复制到 GitHub Secrets，**离开本机** |
| daemon 挂掉 | 仍可按点补签 | 不依赖本机 daemon |
| 依赖 | launchd / systemd timer / schtasks | 拥有该 GitHub 仓库的 Settings 权限 |
| 面板开关 | 有（自动化 Tab「定时签到」区直接开/关，首次启动自动开启） | **无**：生效点在仓库 Secret，面板只能看「使用说明」并「复制云端串」 |

只要不希望凭据出本机，用左侧路径即可，功能等价。

## 二、开启步骤

前置：`.github/workflows/scheduled-checkin.yml` 需已推送到仓库 `main`（未推送时 Actions 页看不到该工作流）。

1. **生成凭据串**（在本机、项目根目录）：
   ```
   node bin/wd.js cloudexport                 # 默认只打印脱敏摘要（uid 前 8 位 / 过期状态）
   node bin/wd.js cloudexport --show          # 显式索取明文串
   node bin/wd.js cloudexport --show --base64 # 或输出 base64
   ```
   格式：`[{ "uid": "...", "token": "eyJ...", "domain": "可选" }]`（JSON 数组或 base64(JSON)）。
   `token` 为官方 access token（JWT，脚本从 `iss` 推 host），`uid` 仅用于日志展示且只打印前 8 位。
   也可用面板：自动化 Tab →「定时签到」区 →「云端定时签到 / 使用说明」查看开启步骤，弹窗内点「复制云端串」（先弹风险确认，再写入剪贴板，页面不渲染明文）。

2. **建 Secret**：仓库 **Settings → Secrets and variables → Actions → New repository secret**
   - Name：`WD_CLOUD_ACCOUNTS`
   - Value：上一步的串
   
3. **验证**：Actions 页选 `Scheduled Checkin (optional)` → `Run workflow` 手动触发一次。
   日志出现 `<uid前8位> CLAIMED` 或 `ALREADY` 即生效；末尾有 `云端签到完成：成功 n/m`。

4. 之后每天 09:05（UTC+8）自动执行，无需本机开机。

## 三、关闭 / 轮换

| 目的 | 操作 |
|---|---|
| 关闭云端签到 | 删除 Secret `WD_CLOUD_ACCOUNTS`（脚本回到「跳过」），或在 Actions 页停用该 workflow |
| 令牌过期 / 换号 | 重新 `cloudexport --show`，更新同名 Secret 的 Value |
| 只做本机签到 | 删 Secret + `wd schedcheckin install 9 5` |

## 四、状态与排错

| 现象 | 含义 |
|---|---|
| `未配置 WD_CLOUD_ACCOUNTS…跳过` | Secret 缺失或格式非法，退出 0 |
| `CLAIMED` / `ALREADY` | 签到成功 / 今日已签 |
| `INACTIVE` | 活动未开、已过期或暂停，下轮自动重试，不判失败 |
| `RETRY` | 429 / 稍后重试，下轮自动重试 |
| CI 变红 | 仅 401 / 令牌类硬失败，提示凭据需要轮换 |

脚本零第三方依赖、不读本机文件、不写盘、不调第三方服务；日志不打印令牌。

## 五、边界与风险

- 云端路径下凭据离开本机并由 GitHub Secrets 保管；仓库 `permissions: contents: read`，不授予写权限。
- 签到接口由桌面端逆向，官方改版即可能失效，届时表现为 `INACTIVE`/`FAILED`。
- 默认数据面（daemon / 号池 / 系统定时签到）不依赖本工作流，随时停用不影响其它能力。
- README 的「凭据永不离开本机」描述的是**默认边界**；开启云端签到属用户显式选择的最小必要放宽。
