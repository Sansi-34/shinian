# 拾念 SHINIAN · Android 原生客户端

> **让想法自由生长，让行动自然发生，让成长有迹可循。**
>
> 拾念 Android 原生客户端采用 **Kotlin + Jetpack Compose + Material Design 3 + Room + Retrofit/OkHttp + DataStore + WorkManager + Android Keystore** 构建，严格遵循 Local-first 架构，独立位于仓库 `android/` 目录，不破坏原有 Electron 桌面端与 Web 端任何功能。

---

## 一、成品 APK 与安装说明

### 1. 构建产物位置
- **Release R8 瘦身 APK（推荐体验）**：`android/app/build/outputs/apk/release/app-release.apk`（`v0.5.0`，开启 R8 代码压缩与资源裁剪后仅 **3.00 MB**，相比 Debug 包体积缩减 **85.4%**）
- **Debug APK**：`android/app/build/outputs/apk/debug/app-debug.apk`（约 20.55 MB）
- **包名**：正式包 `com.shinian.app` / 调试包 `com.shinian.app.debug`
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

### 3. 从源码自行构建（含 R8 Release 正式签名）
```powershell
cd D:\联动日程表\android
# 运行全部 49 项单元测试并构建 Debug 包
.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug

# 构建 R8 代码压缩 + 资源裁剪 Release 包（正式分发请在 android/keystore.properties 配置正式密钥）
.\gradlew.bat :app:assembleRelease
```
> **提示**：
> - 正式签名支持两种安全注入方式（均已加入 `.gitignore`，严禁将密钥提交到仓库）：
>   1. 创建 `android/keystore.properties`，填写 `storeFile`、`storePassword`、`keyAlias`、`keyPassword`；
>   2. 或配置环境变量 `SHINIAN_KEYSTORE_PATH`、`SHINIAN_KEYSTORE_PASSWORD`、`SHINIAN_KEY_ALIAS`、`SHINIAN_KEY_PASSWORD`。
>   未配置外部证书时将自动回退调试签名，便于本机直装实测 R8 瘦身包。
> - 请确保 `android/local.properties` 中的 `sdk.dir` 指向本机 Android SDK 路径，且 JDK 版本为 **JDK 17**。
> - Windows 下若仓库位于中文目录，工程已在 `android/gradle.properties` 中启用 `android.overridePathCheck=true`。
> - 若本机 `~/.gradle/gradle.properties` 配置了已关闭的本地代理（例如旧的 `127.0.0.1:8927`），请先注释或更新代理后再运行 `gradlew`。

---

## 二、手机端使用说明

底部采用 **iOS 26 悬浮液态毛玻璃五区导航**：左侧 4-Tab 磨砂胶囊（**「今日」「日程」「探索」「我的」**）+ 右侧独立 58dp 圆形拾念蓝 **「＋」** 快速记录按钮（配合防重影渐变护底）。

1. **「＋」快速记录（3 秒文字 / 语音 / 视觉速记）**
   - 点击右下独立蓝色「＋」弹出 32dp 圆角原生底部面板，自动聚焦输入框。
   - 支持 **文字速记 / 快速任务 / 快速日程 / 实践结果 / 保存链接** 五种记录模式，内置双引擎语音速记与 **拍照 / 相册选图视觉速记**（调用多模态大模型一键将白板、书页或课表截图提炼为念头或直接预填日程表单）。
   - 同时注册了 Android 系统分享菜单（`ACTION_SEND` `text/plain` 与 `image/*`）：在其他浏览器、相册或 App 中点「分享 → 拾念」，直接拉起快速记录并自动载入文本、链接或待识别图片。
2. **「今日」工作台（精简直出 + 心流专注）**
   - 顶栏配备合并双按钮液态玻璃胶囊（AI 伙伴 / 刷新同步）与极简日期抬头；下方单行快捷胶囊条一键直达 **「专注 25/45/60/90m」心流计时器**（锁屏/通知栏前台保活倒计时 + 结束轻复盘并可自动勾选完成关联行动）、每日早报、晚间复盘与近 7 日节奏浮层。
   - 去掉旧版重复方格与嵌套折叠抽屉，按「个性化」顺序直出纯净单层卡片：**「此刻」焦点卡**、**「今日行动」极简清单卡**（支持 `待办 → 进行中 → 已完成` 推进）、**「最近念头」无框手账卡**与紧凑三格节奏摘要。
3. **「日程」管理（周历直出 + 轻浮层工具 + 莫兰迪时间轴）**
   - 顶部常驻轻盈 **本周 7 天日历条**，点选日期即刻切换下方 **莫兰迪时间轴**（含左竖色条与 `NOW HH:mm` 当前时刻横贯线、冲突二次确认与提前 10 分钟通知提醒）。
   - 辅助工具收敛为单行轻量胶囊，均以底部浮层 Sheet 按需唤出：**月历与全天节奏能量带**、**待排期行动池 · 智能找空一键排槽**、**7/14/30 天自主动态使用曲线** 与分类筛选。
4. **「探索」原创四视角（脉络 / 星图 / 日记 / 沉淀）**
   - **脉络**：单行「拾起沉睡念头」微光轻推条 + 全部念头清单直达首屏 + 归档箱。
   - **星图**：100% Jetpack Compose `Canvas` 绘制的原生交互式 **多维连线知识星图**，支持点选星体、筛选「孤立念头」与任意点对点手动连线。
   - **日记**：**拾念成长时间河**按日自动聚合念头、已完成实践与日程轨迹，支持一键补写今日成长日记。
   - **沉淀**：实践行动记录与结果反馈，支持一键将实践观察 **「沉淀为经验笔记」**（`kind = "experience"`）。
5. **「我的」极简分组设置与 AI 成长伙伴进阶**
   - 主页收敛为顶部个人档案成长概览卡 + 三个简洁圆角分组入口：**「账户」**（工作区登录、一次性配对与 0.1.6 同步）、**「个性化」**（统一整合外观主题、三档液态玻璃质感、6 款专属强调色、16 型 MBTI 与习惯 DIY、首页模块排序与自由设定）、**「AI 成长伙伴」**、**「模型与语音」**与**「隐私与通用」**（指纹/面容隐私锁、日程提醒、桌面小组件与本机 JSON 备份）。
   - **AI 成长伙伴进阶（Room v4 无损升级）**：支持**持久化多会话历史**（新建/切换/重命名/删除，联动服务端 `/api/conversations*`）、**自然语言日程规划确认流**（对话或「智能排今日」生成可编辑时段确认卡再写入日程）以及**个人长期记忆管理与待确认候选审阅**（含全局总开关与零静默写入约束）。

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

### 步骤 3：使用一次性设备配对码绑定多端增量同步（拾念 0.1.6 推荐）

1. 在电脑浏览器登录同一台拾念 Web 工作空间，进入 **「设置 → 多端同步」** 生成 5 分钟有效的一次性设备配对码（如 `ABCD-EFGH-JKLM`）。
2. 回到手机端 **「电脑联动与多端同步」** 页面下方 **「2. 一次性设备配对与双向同步」**：
   - 输入本机设备名与一次性配对码，点击 **「兑换配对码并核验工作空间」**；
   - 客户端会通过已登录主人会话单次调用 `POST /api/settings/sync/pairings/redeem`（不带 Agent Bearer、不记录配对码到 URL/日志/存储），随后使用无 Cookie 的独立通道向同一已确认服务调用 `GET /api/agent/v1/sync/status` 核验工作空间头/体一致性与 `canPush=true`，通过后经 Android Keystore 加密保存并绑定。
   - 如需兼容旧版 `shn_...` 手动设备令牌，可展开同页折叠的 **「旧版手动设备令牌」** 入口（同样执行工作空间与写入权限主动核验）。
3. 配对本身绝不自动开启同步或上传本机离线存量。首次打开 **「开启双向增量同步」** 或点击 **「立即增量同步」** 时，会弹出 **「确认首次同步与合并范围」** 对话框，明确列出本地存量与删除传播边界，经用户确认后执行。
4. 同步引擎严格按 `itemResults[]` 逐条核对并匹配发送快照（`seq/op/revision`），防止请求在途再编辑丢字、旧服务缺逐条回执误清队或失败项阻塞后续记录；遇到 `401 / 403 / 409` 或工作空间响应头缺失/不匹配立即暂停自动同步并保留全部本地数据与游标；切换服务器、账号或工作空间时自动将旧草稿隔离归档并支持在页面底部一键取回。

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
| **Apple Liquid Glass 液态玻璃 · 今日首页（AGSL 实时折射底栏与悬浮双按钮胶囊）** | OLED 纯黑深色 | [16_liquid_glass_today_dark.png](docs/screenshots/16_liquid_glass_today_dark.png) |
| **Apple Liquid Glass 液态玻璃 ·「我的」三档玻璃质感切换与连续滑动水晶控件** | OLED 纯黑深色 | [16b_liquid_glass_mine_dark.png](docs/screenshots/16b_liquid_glass_mine_dark.png) |
| **Apple Liquid Glass 液态玻璃 · 温润纸白清透水晶底栏与顶栏折射** | 温润纸白浅色 | [16c_liquid_glass_today_light.png](docs/screenshots/16c_liquid_glass_today_light.png) |
| **v0.4.0 今日首页 · 2×2 紧凑小方框仪表格与可折叠小组件** | OLED 纯黑深色 | [17_today_bento_dark.png](docs/screenshots/17_today_bento_dark.png) |
| **v0.4.0 日程 · 自主使用动态平滑曲线（7/14/30 天）与双小方框抽屉** | OLED 纯黑深色 | [17b_schedule_curve_dark.png](docs/screenshots/17b_schedule_curve_dark.png) |
| **v0.4.0 探索 · 多维真实连线知识星图（手动连线 + 主题 + 语义虚线）** | OLED 纯黑深色 | [17c_star_graph_links_dark.png](docs/screenshots/17c_star_graph_links_dark.png) |
| **v0.4.0 我的 · 2×2 核心功能小方框与一屏可折叠设置组件** | OLED 纯黑深色 | [17d_mine_bento_dark.png](docs/screenshots/17d_mine_bento_dark.png) |
| **v0.4.0 念头详情 · 原生 Markdown 纯净阅读排版视图（一键切换编辑）** | OLED 纯黑深色 | [17e_capture_reader_dark.png](docs/screenshots/17e_capture_reader_dark.png) |

---

## 五、功能完成度清单

### 已完成（第一阶段 MVP + 部分第二/三阶段能力提前落地）
- [x] 独立 `android/` 原生工程（Kotlin 2.0 + Jetpack Compose + Material 3 + Gradle Kotlin DSL）
- [x] 完整双主题 Ink × 液态毛玻璃视觉设计系统（深色 OLED 纯黑 `#000000` + `#121212` 无框 24dp 卡片 / 浅色温润纸白 `#F3F2EE` + `#FFFFFF` / 拾念蓝 + 莫兰迪四色 + `tnum` 等宽数字排版 + 跟随系统/手动切换 + Edge-to-Edge 全面屏适配）
- [x] **v0.4.0 移动端核心体验四大重构**：
  - **原生 Markdown 阅读排版引擎（`ShinianMarkdown.kt`）**：念头详情默认以纯净富文本排版打开（一键切换编辑原文），列表预览、早晚报弹窗、成长日记、经验笔记、AI 伙伴流式回复与桌面小组件全面清洗 `#`、`**`、`*`、`>`、`` ` `` 等原始语法符号
  - **日程自主动态使用曲线（`ScheduleUsageCurveCard.kt`）**：支持 7 / 14 / 30 天平滑贝塞尔曲线流动描线、渐变压影与指尖滑选查看每日使用次数及自由留白，不强制每日打卡
  - **多维连线知识星图（`KnowledgeStarGraphEngine.kt` + Room `v2` 无损迁移）**：新增持久化点对点手动连线表 `knowledge_links`，完整绘制手动连线 + 全量主题归属 + 实践脉络 + 真实中英文关键词共现虚线，加粗清晰微弧星轨与星体文字标注，支持星图内一键点选两颗星自由连线与解绑
  - **紧凑 Bento 小方框与可折叠小组件（`ShinianBentoTile` / `ShinianCollapsibleWidget`）**：全面瘦身「今日」「日程」「探索」「我的」四大主页面，大幅压缩页面长度、按需丝滑展开
- [x] **v0.3.1 Apple iOS 26 Liquid Glass 原生光学引擎**：
  - Android 13+（API 33+）采用 `GraphicsLayer` 实时背景采集 + `RenderEffect` 链式管线 + 自研 AGSL `RuntimeShader`（圆角矩形 SDF 法线边缘透镜折射、极微色散、提鲜 Vibrancy、双焦点动态镜面高光刃），Android 8–12 自动无损降级
  - 严格遵循 Apple HIG 分层与同心圆角（Concentricity）：仅作用于悬浮控制层（底部 4-Tab 液态玻璃底栏、支持手指拖曳切页的连续滑行水晶气泡、圆形液态「＋」钮、顶部悬浮双按钮胶囊、滑动水晶分段控件与快记面板），正文卡片保持纯净零叠玻璃
  - 支持在「我的 → 外观与质感」中一键实时切换 **清透水晶 / 克制磨砂 / 经典纯净** 三档液态玻璃质感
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

- [x] **v0.5.0 移动端全链路体验与工程收口**：
  - **AI 成长伙伴进阶（Room `v3 → v4` 无损迁移）**：持久化多会话列表（本地 + `/api/conversations*`）、自然语言今日时段规划确认流（`/api/ai/daily-plan/propose` + `/api/daily-plan/commit` 与直连 API 同构规划）、个人长期记忆管理与待确认候选审阅（`/api/memories*` + `/api/settings/memory`）
  - **四大主页面极简减法重构**：「我的」收口为账户/个性化/AI/隐私分组，「今日」「日程」「探索」移除重复方格与重型折叠抽屉，统一为首屏直出 + 轻浮层交互
  - **原生专注心流计时器（`FocusTimerEngine` + `FocusTimerService`）**：联动个性化专注时长、Android 14+ 合规前台服务通知栏保活倒计时、顶部悬浮迷你胶囊与结束轻复盘/自动完成关联行动闭环
  - **拍照 / 截图视觉速记（`VisionCaptureEngine`）**：零三方图片库膨胀，支持相机拍摄、相册选图与系统 `image/*` 分享，通过多模态模型一键提炼为念头或直接识别预填日程表单
  - **Release R8 瘦身与正式签名配置**：开启 `isMinifyEnabled = true` 与 `isShrinkResources = true`，完整补齐 Retrofit / Serialization / Room / WorkManager / Service 混淆规则，APK 体积由 20.55 MB 压缩至 **3.00 MB（-85.4%）**

### 后续阶段规划（持续演进项）
- [ ] CI 自动化发版流水线（GitHub Actions 自动运行单测并产出带签名 Release APK 与 SHA-256）
- [ ] 桌面端与 Android 端联动多媒体附件查看（个人资料 PDF/图片轻量浏览）

---

## 六、实际测试结果与已知问题

### 实际测试结果
1. **Gradle 编译、单元测试与 R8 Release 实测**：
   - 单元测试（`:app:testDebugUnitTest`）：**14 个测试类共 49/49 用例全部通过（0 失败，0 错误）**，覆盖 0.1.6 同步保护、Room `v1→v2→v3→v4` 无损迁移、一次性配对、AI 伙伴多会话/排程/记忆契约、专注计时状态与视觉识图日程解析。
   - **R8 Release 瘦身包**（`:app:assembleRelease`）：**`BUILD SUCCESSFUL`**，产物 `app-release.apk` 体积仅 **3.00 MB**（`3,146,043` bytes，相较 Debug 包 `20.55 MB` 缩减 **85.4%**），SHA-256：`37F66505B384A37A6A2215E40166ED32C90458D6079634BEF9452988350D24EC`。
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
