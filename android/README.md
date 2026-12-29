# 拾念 SHINIAN · Android 原生客户端

> **让想法自由生长，让行动自然发生，让成长有迹可循。**
>
> 拾念 Android 原生客户端采用 **Kotlin + Jetpack Compose + Material Design 3 + Room + Retrofit/OkHttp + DataStore + WorkManager + Android Keystore** 构建，严格遵循 Local-first 架构，独立位于仓库 `android/` 目录，不破坏原有 Electron 桌面端与 Web 端任何功能。

---

## 一、成品 APK 与安装说明

### 1. 构建产物位置
- **Debug APK**：`android/app/build/outputs/apk/debug/app-debug.apk`
- **包名（Debug）**：`com.shinian.app.debug`（正式包名 `com.shinian.app`）
- **最低系统要求**：Android 8.0（API 26）及以上（`compileSdk = 35`，`targetSdk = 35`）

### 2. 安装方式

#### 方式 A：直接拷贝到手机安装
1. 将 `android/app/build/outputs/apk/debug/app-debug.apk` 传输到安卓手机。
2. 在手机文件管理器中点击 APK 文件，如系统提示“允许来自此来源的应用”，开启后确认安装。
3. 桌面将出现「拾念」图标，首次打开默认进入 **独立离线模式**，无需注册或配置服务器即可使用全部基础功能。

#### 方式 B：通过 ADB 命令行安装（适合开发者 / 真机调试）
```powershell
adb install -r "D:\联动日程表\android\app\build\outputs\apk\debug\app-debug.apk"
```

### 3. 从源码自行构建
```powershell
cd D:\联动日程表\android
.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug
```
> **提示**：
> - 请确保 `android/local.properties` 中的 `sdk.dir` 指向本机 Android SDK 路径，且 JDK 版本为 **JDK 17**。
> - Windows 下若仓库位于中文目录，工程已在 `android/gradle.properties` 中启用 `android.overridePathCheck=true`。
> - 若本机 `~/.gradle/gradle.properties` 配置了已关闭的本地代理（例如旧的 `127.0.0.1:8927`），请先注释或更新代理后再运行 `gradlew`。

---

## 二、手机端使用说明

底部采用 **iOS 26 悬浮液态毛玻璃五区导航**：左侧 4-Tab 磨砂胶囊（**「今日」「日程」「探索」「我的」**）+ 右侧独立 58dp 圆形拾念蓝 **「＋」** 快速记录按钮（配合防重影渐变护底）。

1. **「＋」快速记录（3 秒记下念头）**
   - 点击右下独立蓝色「＋」弹出 28dp 圆角原生底部面板，自动聚焦输入框。
   - 支持 **文字速记 / 快速任务 / 快速日程 / 实践结果 / 保存链接** 五种记录模式，并支持调用系统语音输入和关联已有主题。
   - 同时注册了 Android 系统分享菜单（`ACTION_SEND` `text/plain`）：在其他浏览器或 App 中点「分享 → 拾念」，将直接拉起快速记录并自动填入文本或链接。
2. **「今日」工作台**
   - 顶栏配备合并双按钮磨砂胶囊（AI 伙伴 / 刷新同步）、32sp Display 大字日期抬头与极简无框联动状态点。
   - **「此刻」Hero 卡片**：大号等宽时间段与莫兰迪圆点展示正在进行/即将开始的日程，右侧快捷直达日程与 AI 伙伴。
   - **「最近念头」无框手账卡**：0.5dp 极细线分隔、零卡片嵌套，底部行内 `+ 记一条念头`。
   - **等高双列卡片**：左卡「今日推进」含本地 Room 真实数据驱动的 7 日迷你柱状图；右卡「节律复盘」一键打开每日早报与晚间复盘弹窗（支持存为念头）。
   - **「今日重点行动」极简清单卡**：点击圆环按 `待办 → 进行中 → 已完成` 推进状态，绝不因超时自动标成失败。
3. **「日程」管理（拾念时间节奏 × 行动智能排槽）**
   - 默认进入 **莫兰迪时间轴视图**（同时支持 **周视图 / 月视图** 切换与分类筛选：课程 / 考试 / 学习 / 个人事务 / 实践行动）。
   - **时间节奏能量带**：实时呈现 `06:00–24:00` 全天莫兰迪色块占用比例与当日留白专注时长。
   - **未排期行动池 · 智能找空一键排槽**：直接联动拾念待办行动，自动避开当日冲突扫描下一个无冲突 60 分钟空档（如 `09:00–10:00`），一点拉起预填面板直接排入日程。
   - 采用莫兰迪低饱和四色竖条、连续垂直时间细轴与节点、已过去事件柔和降透明，并在今日自动插入 **`NOW HH:mm` 当前时刻横贯指示线**；内置本地与远端冲突二次确认及提前 10 分钟原生系统通知提醒。
4. **「探索」原创四视角（脉络 / 星图 / 日记 / 沉淀）**
   - **脉络**：顶部四阶演化漏斗（`念头 → 实践 → 经验 → 主题`）+ 独创「拾起一条沉睡念头」唤醒轻推卡（随机拾起尚未迈出第一步的念头并一键拆成行动）+ 全部念头与归档箱。
   - **星图**：100% Jetpack Compose `Canvas` 绘制的原生交互式 **知识星图**，由真实主题、念头、经验及关联边实时渲染，支持点选星体、筛选「孤立念头」与一键连入主题星群。
   - **日记**：**拾念成长时间河**按日自动聚合念头、已完成实践与日程轨迹，支持一键补写今日成长日记。
   - **沉淀**：实践行动记录与结果反馈，支持一键将实践观察 **「沉淀为经验笔记」**（`kind = "experience"`）。
5. **「我的」核心工作台、个性 DIY 与大模型 API 配置**
   - 首屏直接突出 **「AI 成长伙伴」**（一键「开始对话」/「配置模型 API」）、**「个性与习惯 DIY」** 与 **「服务器连接与多端同步」** 三大核心卡片，下方紧凑呈现成长资产统计与外观/提醒/导出设置。
   - **MBTI 与个人习惯 DIY 引擎**：支持 16 型 MBTI 速配与一键套用，并允许用户随时自由定制称呼/宣言、6 款克制专属主题强调色（全 App 实时换色）、作息节律与单次专注块时长（25/45/60/90m，实时联动日程智能找空排槽与问候语）、AI 伙伴性格与自定义指令、首页模块自由排序与开关、以及默认快记与探索视角。
   - **自定义大模型 API 配置**：支持 **手机直连 API**（DeepSeek、OpenAI、通义千问、硅基流动、智谱 GLM、本地 Ollama 及任意 OpenAI 兼容中转站，支持自定义 API 网址、Keystore 加密 API Key、一键拉取模型列表、连接测试与本机成长上下文融合）与 **拾念服务端 AI** 双引擎自由切换；写入正式数据前必经可编辑确认弹窗。

---

## 三、电脑端与手机端联动配置教程

手机端严格支持两种使用模式：**独立离线模式** 与 **联动模式**，且严格遵守拾念安全与隐私边界：
- 不直接暴露 Electron 内部回环端口，不绕过认证，不直接共享活跃 SQLite 文件。
- **普通登录会话 Cookie（`shinian_sid`）** 与 **多端同步设备令牌（`shn_...`，需具备 `sync` 权限）** 完全分离，均经 **Android Keystore（AES-256-GCM）** 加密存储。
- 用户未手动打开「开启双向增量同步」开关前，绝不自动上传任何本地数据。

### 步骤 1：在电脑端启动受保护的拾念 Web 服务（局域网或自部署服务器）

先查出电脑在局域网中的 IP（例如 `192.168.1.10`，在 PowerShell 运行 `ipconfig` 查看 IPv4 地址），然后在 `D:\联动日程表` 下执行：

```powershell
# 首次需先构建前端产物（若尚未构建）
npm run build

# 启动对局域网开放且带密码保护的拾念 Web 服务
$env:HOST = '0.0.0.0'
$env:PORT = '3000'
$env:SHINIAN_REQUIRE_LOGIN = '1'
$env:SHINIAN_OWNER_USERNAME = '你的用户名'
$env:SHINIAN_OWNER_PASSWORD = Read-Host '工作区密码（至少 12 位）' -MaskInput
# 将你的电脑局域网 IP（或域名）加入白名单，否则服务端 Host 校验会返回 403
$env:SHINIAN_ALLOWED_HOSTS = '127.0.0.1,localhost,192.168.1.10'

npm run serve
```

> **注意**：
> - Windows 防火墙如弹出提示，请允许 Node.js 在「专用网络（家庭/局域网）」访问 `3000` 端口。
> - 若在公网 VPS / Docker 部署，强烈建议前置 HTTPS 反向代理（Nginx / Caddy）并设置 `SHINIAN_SECURE_COOKIE=1` 与 `SHINIAN_ALLOWED_HOSTS=你的域名`。
> - 若使用 Android 模拟器调试本机服务，在 `SHINIAN_ALLOWED_HOSTS` 中加入 `10.0.2.2`，手机端填写 `http://10.0.2.2:3000` 即可直连宿主机。

### 步骤 2：在手机端完成账号登录（普通业务接口联动）

1. 确保手机与电脑处于同一 Wi-Fi（或可访问你的自部署域名）。
2. 打开手机端拾念，进入 **「我的 → 服务器连接与多端同步」**。
3. 在 **「1. 拾念 Web 服务与会话登录」** 中填入服务器地址（如 `http://192.168.1.10:3000`），点击 **「测试连接」** 确认服务可达。
4. 输入工作区管理员用户名与 12 位以上密码，点击 **「登录并连接工作区」**。
5. 登录成功后，手机端将经 Android Keystore 加密保存会话，并实时拉取念头、实践、主题与日程；此后在手机端记录或修改念头/日程也会直连真实 API。

### 步骤 3：配置独立设备同步令牌（双向增量同步，按需开启）

1. 在电脑浏览器打开拾念 Web 端，进入 **「设置 → 联网与 Agent 接入」**。
2. 新建一个 Agent Token（勾选 `read` 和 `write` 权限），复制生成的 `shn_...` 密钥。
3. 在该令牌操作栏点击 **「配对为同步设备」**（授予独立的 `sync` 设备复制能力）。
4. 回到手机端 **「电脑联动与多端同步」** 页面下方 **「2. 多端增量同步（独立设备令牌）」**：
   - 粘贴 `shn_...` 令牌并点击 **「加密保存」**；
   - 点击 **「测试令牌」**（调用 `/api/agent/v1/sync/status` 验证）；
   - 按需打开 **「开启双向增量同步」**（支持 WorkManager 15 分钟联网增量同步）或手动点击 **「立即执行双向增量同步」**（调用 `/api/agent/v1/sync/pull` 与 `/api/agent/v1/sync/push`）。
5. 若发生并发编辑冲突，引擎绝不静默覆盖，会自动采用云端最新版并将本机改动另存为 `[同步冲突副本]` 念头并展示在冲突列表中供人工核对。

---

## 四、界面截图（Android 模拟器深浅双主题实机采集）

> 全部截图采集自本地 Android 模拟器 `cf36`（API 36，1080×2400），融合 OLED 纯黑深色与温润纸白浅色 Ink 视觉体系，且均为连接真实拾念隔离后端后的实时业务渲染效果（零静态假数据）。

| 页面 | 主题 | 截图文件 |
|---|---|---|
| 今日首页（Display 抬头 + 此刻 Hero + 最近念头 + 悬浮底栏） | OLED 纯黑深色 | [01_today_dark.png](docs/screenshots/01_today_dark.png) |
| 今日首页下方（等高双列卡 · 7 日迷你柱状图 / 早报复盘 + 重点行动） | OLED 纯黑深色 | [02_today_dark_cards.png](docs/screenshots/02_today_dark_cards.png) |
| 今日首页（温润纸白双主题对比） | 温润纸白浅色 | [03_today_light.png](docs/screenshots/03_today_light.png) |
| 快速记录原生底部面板（28dp 圆角 + 自动聚焦 + 多模式胶囊） | OLED 纯黑深色 | [04_quick_capture_dark.png](docs/screenshots/04_quick_capture_dark.png) |
| 日程 · 时间节奏能量带 + 未排期行动智能排槽 + 莫兰迪时间轴 | OLED 纯黑深色 | [05_schedule_timeline_dark.png](docs/screenshots/05_schedule_timeline_dark.png) |
| 日程 · 月视图与莫兰迪卡片 | 温润纸白浅色 | [06_schedule_month_light.png](docs/screenshots/06_schedule_month_light.png) |
| 日程 · 莫兰迪时间轴 + `NOW` 横贯线 | 温润纸白浅色 | [06b_schedule_timeline_light.png](docs/screenshots/06b_schedule_timeline_light.png) |
| 探索 · 思考演化脉络漏斗 + 沉睡念头唤醒 | OLED 纯黑深色 | [07_explore_dark.png](docs/screenshots/07_explore_dark.png) |
| 探索 · 原生 Canvas 交互式知识星图 | OLED 纯黑深色 | [07b_explore_constellation_dark.png](docs/screenshots/07b_explore_constellation_dark.png) |
| 探索 · 拾念成长时间河日记 | OLED 纯黑深色 | [07c_explore_journal_dark.png](docs/screenshots/07c_explore_journal_dark.png) |
| 我的 · 重点双核心卡（AI 伙伴 + 服务器联动）与成长资产 | OLED 纯黑深色 | [08_mine_dark.png](docs/screenshots/08_mine_dark.png) |
| 电脑联动与多端同步（自动地址容错 + 结构化分步诊断卡） | OLED 纯黑深色 | [09_server_sync_config.png](docs/screenshots/09_server_sync_config.png) |
| AI 成长伙伴（直达配置 API 胶囊 + 流式对话） | OLED 纯黑深色 | [10_companion_dark.png](docs/screenshots/10_companion_dark.png) |
| AI 模型与自定义 API 网址配置（6 厂商预设 + 拉取模型 + 测试连接） | OLED 纯黑深色 | [11_ai_model_config.png](docs/screenshots/11_ai_model_config.png) |
| 个性与习惯 DIY（实时名片 + 16 型 MBTI 速配 + 6 专属强调色盘） | OLED 纯黑深色 | [12_persona_diy_mbti.png](docs/screenshots/12_persona_diy_mbti.png) |
| 个性与习惯 DIY（作息专注时长 + AI 性格 + 首页模块积木排序） | OLED 纯黑深色 | [12b_persona_diy_modules.png](docs/screenshots/12b_persona_diy_modules.png) |
| 今日首页 · INTJ 暮霭紫罗兰实时换色 + 首页积木重排效果 | OLED 纯黑深色 | [13_today_intj_diy.png](docs/screenshots/13_today_intj_diy.png) |
| 日程页 · 夜猫子 90m 心流专注块自动找空排槽效果 | OLED 纯黑深色 | [13b_schedule_diy_90m.png](docs/screenshots/13b_schedule_diy_90m.png) |
| 语音速记与云端转写（STT）引擎配置（硅基流动 SenseVoice / Whisper） | OLED 纯黑深色 | [14_voice_stt_config.png](docs/screenshots/14_voice_stt_config.png) |
| 快速记录 · 原生麦克风实时听写与 12 柱动态声波面板 | OLED 纯黑深色 | [14b_quick_capture_voice.png](docs/screenshots/14b_quick_capture_voice.png) |
| 我的 · 生物识别隐私锁与一键固定桌面小组件面板 | OLED 纯黑深色 | [15_mine_native_privacy.png](docs/screenshots/15_mine_native_privacy.png) |
| 手机桌面实景 ·「拾念 · 今日聚焦 4×2」原生双主题桌面小组件 | 系统桌面实拍 | [15d_desktop_widget_live.png](docs/screenshots/15d_desktop_widget_live.png) |

---

## 五、功能完成度清单

### 已完成（第一阶段 MVP + 部分第二/三阶段能力提前落地）
- [x] 独立 `android/` 原生工程（Kotlin 2.0 + Jetpack Compose + Material 3 + Gradle Kotlin DSL）
- [x] 完整双主题 Ink × 液态毛玻璃视觉设计系统（深色 OLED 纯黑 `#000000` + `#121212` 无框 24dp 卡片 / 浅色温润纸白 `#F3F2EE` + `#FFFFFF` / 拾念蓝 + 莫兰迪四色 + `tnum` 等宽数字排版 + 跟随系统/手动切换 + Edge-to-Edge 全面屏适配）
- [x] iOS 26 悬浮液态毛玻璃底栏（左侧 4-Tab 磨砂胶囊 + 右侧独立 58dp 圆形拾念蓝「＋」+ 防重影渐变护底 + 触觉反馈）
- [x] 今日首页（顶栏合并双按钮胶囊、Display 大字日期抬头、「此刻」Hero 卡、无框手账式最近念头、等高双列卡含 7 日真实迷你柱状图与每日早报/晚间复盘、极简圆环重点行动）
- [x] 原生快速记录底部面板（自动聚焦输入框、文字速记、系统语音输入调用、快速任务、快速日程、实践结果、保存链接、主题关联、系统分享菜单接收）
- [x] 念头全生命周期管理（新建、编辑 + `revision` 乐观锁、归档/恢复、删除二次确认、一键转为行动或日程）
- [x] 日程管理（时间轴/周视图/月视图、分类筛选、新建/调时间/取消、每日/每周重复规则展开、本地与远端冲突检测 + 重叠二次确认弹窗、提前 10 分钟原生通知提醒）
- [x] 探索页（全局搜索、全部念头、实践记录与结果反馈填写、主题列表与新建、归档箱）
- [x] 我的页（真实 Room 成长统计、外观设置、提醒开关、纯业务 JSON 导出）
- [x] 独立离线模式 + 联动模式双轨运行（Room 本地 SQLite 持久化 + Android Keystore AES-256-GCM 凭据加密）
- [x] 真实后端接口对接：`/api/session/create|check|destroy`、`/api/captures*`、`/api/attempts*`、`/api/today/overview`、`/api/briefing/morning|evening-draft`、`/api/schedules*`、`/api/topics*`、`/api/ai/assist-capture/stream`、`/api/agent/v1/sync/status|pull|push`
- [x] 双向增量同步引擎与 WorkManager 后台调度（严格区分会话与 `sync` 设备令牌、白名单实体约束、未开同步不上传、冲突副本保护）
- [x] AI 伙伴流式对话（SSE 流式输出 + 可编辑草案确认弹窗后落盘）
- [x] 单元测试（日期解析、重复日程展开、MockWebServer API 契约与认证隔离）+ 模拟器真实端到端联调 + Debug APK 构建

- [x] **第三阶段 Android 原生特色落地**：
  - 双款 Ink 双主题原生桌面小组件（`今日聚焦 4×2` 与 `3 秒速记 2×2`，实时读取本地 Room，支持一键固定到桌面与隐私锁联动脱敏）
  - 下拉通知栏 / 控制中心快捷磁贴（`QuickCaptureTileService`「拾念速记」，兼容 Android 14+ 与锁屏解锁直达）
  - 桌面图标长按动态快捷方式（`快速记念头` / `语音速记` / `问 AI 伙伴`）
  - 生物识别指纹 / 面容隐私锁（`BiometricPrompt` + 锁屏密码兜底 + 切出即锁 / 1m / 5m 延时 + `FLAG_SECURE` 多任务防窥）
  - 双引擎原生语音速记（内置 `SpeechRecognizer` 实时听写 + 16kHz WAV 录音云端 SenseVoice / Whisper 高精转写）
  - 16 型 MBTI × 个人习惯全链路 DIY 引擎 + 原生 Canvas 交互式知识星图

### 后续阶段规划（未完成 / 持续演进项）
- [ ] AI 伙伴进阶：持久化多会话列表（`/api/conversations*`）、自然语言日程规划确认流（`/api/ai/daily-plan/propose`）、长期记忆候选审阅与总开关
- [ ] 发布工程化：Release 正式签名配置与 R8/ProGuard 混淆实测、CI 自动化构建

---

## 六、实际测试结果与已知问题

### 实际测试结果
1. **Gradle 编译与单元测试**：`gradle :app:testDebugUnitTest :app:assembleDebug` —— **BUILD SUCCESSFUL（0 错误，0 警告）**，7 个测试类共 **18/18 用例全部通过**（`DateTimeUtilsTest` 3/3、`ScheduleRecurrenceTest` 2/2、`ShinianApiContractTest` 1/1、`UrlAndSlotPlannerTest` 3/3、`PersonaProfileTest` 3/3、`VoiceCaptureEngineTest` 3/3、`BiometricLockHelperTest` 3/3）。最终 `v0.3.0` Debug APK 大小 **19.84 MB**（`20,806,065` bytes），SHA-256：`FB9D4A14D7285D26F1293E0F4540B892F8DC775A775D2AF568C64A26C7324102`。
2. **原有桌面端 / Web 端零回归验证**：`npm run typecheck:all`（Web/Server + Desktop + Core 三端严格类型检查）全部 **0 错误通过**。
3. **模拟器真机安装与端到端联调（`cf36`, API 36, 1080×2400）**：
   - APK 安装、冷启动、切换 5 大主界面及二级详情页均 **0 崩溃、0 ANR**。
   - 在独立临时目录拉起受密码保护的真实拾念 Web 服务，通过手机端真实输入地址与管理员账号密码登录 `/api/session/create`，成功拉取电脑端念头、实践、主题与日程；冷重启 App 后 Keystore 加密会话自动保持有效。
   - 在手机端通过「＋」快速记录新建念头，实测确认已实时回写至电脑端隔离 SQLite 数据库（服务端 `GET /api/captures` 核验条数 3 → 4）。
   - 在手机端输入配对 `sync` 权限的 `shn_...` 设备令牌，成功通过 Android Keystore 加密保存。

### 已知问题与说明
1. **Windows 中文路径构建提示**：项目根目录位于 `D:\联动日程表`，AGP 在 Windows 上会对非 ASCII 路径输出 `android.overridePathCheck=true is experimental` 警告；该设置仅用于本地开发构建，不影响 APK 运行。
2. **未签名 Debug 包提示**：当前交付的 `app-debug.apk` 使用 Android 默认调试密钥签名，首次在手机安装时系统会提示允许安装未知来源应用，属正常现象。
3. **本机全局 Gradle 代理环境**：若开发者电脑全局 `~/.gradle/gradle.properties` 中残留失效的本地代理，直接运行 `gradlew.bat` 可能连接失败，清理或更新代理配置后即可恢复正常。
4. **重复日程编辑范围**：当前服务端 `PATCH /api/schedules/:id` 仅支持调整时间与备注（服务端契约如此），修改标题/分类或单次例外将在后续随服务端接口演进同步增强。
