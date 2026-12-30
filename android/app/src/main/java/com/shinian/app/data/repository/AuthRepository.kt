package com.shinian.app.data.repository

import android.content.Context
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.PersistentSessionCookieJar
import com.shinian.app.data.remote.SessionCreateRequest
import com.shinian.app.data.remote.SessionResponse
import com.shinian.app.data.remote.ShinianApiService
import com.shinian.app.data.sync.OfflineMergeScope
import com.shinian.app.data.sync.PairingCoordinator
import com.shinian.app.data.sync.SyncEngine
import com.shinian.app.data.sync.SyncExecutionResult
import com.shinian.app.data.sync.VerifiedDeviceBinding
import com.shinian.app.ui.theme.ThemeMode
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

data class ServerDiagnostic(
    val ok: Boolean,
    val title: String,
    val detail: String,
    val resolvedUrl: String = "",
    val suggestion: String? = null,
)

class AuthRepository(
    private val context: Context,
    private val preferences: AppPreferences,
    private val api: ShinianApiService,
    private val cookieJar: PersistentSessionCookieJar,
    private val syncEngine: SyncEngine,
    private val pairingCoordinator: PairingCoordinator = PairingCoordinator(),
) {
    val settingsFlow = preferences.settingsFlow

    suspend fun setThemeMode(mode: ThemeMode) = preferences.setThemeMode(mode)

    suspend fun setScheduleReminderEnabled(enabled: Boolean) = preferences.setScheduleReminderEnabled(enabled)

    suspend fun switchToOfflineMode() {
        preferences.setAppMode(AppMode.OFFLINE)
        SyncEngine.schedulePeriodicSync(context, enabled = false)
    }

    suspend fun switchToLinkedMode() {
        preferences.setAppMode(AppMode.LINKED)
    }

    /**
     * 安全测试候选服务器地址连通性（0.1.6 安全边界）：
     * - 严格使用无凭据临时客户端（CookieJar.NO_COOKIES），绝不向新地址发送旧会话 Cookie 或旧同步令牌；
     * - 绝不改写当前已保存的 serverUrl、登录会话或同步绑定配置；
     * - 仅返回结构化诊断与推荐的规范化 URL（含 HTTPS 重定向探测结果）。
     */
    suspend fun testServerConnection(rawUrl: String): ServerDiagnostic {
        val normalized = AppPreferences.normalizeServerUrl(rawUrl)
        if (normalized.isBlank() || normalized.toHttpUrlOrNull() == null) {
            return ServerDiagnostic(
                ok = false,
                title = "服务器地址格式无效",
                detail = "请输入完整的地址，例如 http://192.168.1.10:3000 或 https://shinian.example.com",
                resolvedUrl = normalized,
            )
        }

        val probeApi = ApiClientFactory.createIsolatedService(normalized)
        return try {
            val res = probeApi.checkSession()
            val finalUrl = resolveRedirectedUrl(normalized, res.raw().request.url.toString())
            val hostLabel = finalUrl.toHttpUrlOrNull()?.host ?: normalized
            when {
                res.isSuccessful -> {
                    val body = res.body()
                    val user = body?.username.orEmpty().ifBlank { "本机工作区" }
                    ServerDiagnostic(
                        ok = true,
                        title = "服务可达 · 本机直连模式",
                        detail = "候选地址可连通拾念服务（检测到本机直连工作区：$user），尚未改写现有绑定配置。",
                        resolvedUrl = finalUrl,
                        suggestion = "确认无误后点击下方「登录并连接工作区」即可切换绑定。",
                    )
                }
                res.code() == 401 -> ServerDiagnostic(
                    ok = true,
                    title = "服务可达 · 受保护工作区",
                    detail = "已安全探测该拾念服务（未发送任何旧凭据），该实例已开启账号密码保护。",
                    resolvedUrl = finalUrl,
                    suggestion = "确认地址无误后，填写管理员用户名与密码（至少 12 位）点击登录。",
                )
                res.code() == 403 -> {
                    val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                    if (err?.error == "host rejected" || err?.error?.contains("host", true) == true) {
                        ServerDiagnostic(
                            ok = false,
                            title = "被服务端 Host 白名单拦截（HTTP 403）",
                            detail = "拾念服务端拒绝了当前访问主机：$hostLabel",
                            resolvedUrl = finalUrl,
                            suggestion = "在电脑/服务器启动拾念时设置环境变量：\nSHINIAN_ALLOWED_HOSTS=127.0.0.1,localhost,$hostLabel",
                        )
                    } else {
                        ServerDiagnostic(
                            ok = false,
                            title = "服务端拒绝访问（HTTP 403）",
                            detail = err?.message ?: err?.error ?: "请检查服务端反代或 Origin/Host 配置",
                            resolvedUrl = finalUrl,
                        )
                    }
                }
                res.code() == 404 -> ServerDiagnostic(
                    ok = false,
                    title = "未找到拾念 API（HTTP 404）",
                    detail = "该地址能连通，但 /api/session/check 返回 404，可能填写了错误端口或多余路径。",
                    resolvedUrl = finalUrl,
                    suggestion = "请确认填的是拾念后端/反代根地址（如 http://192.168.1.10:3000），勿保留 /login 等页面后缀。",
                )
                else -> {
                    val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                    ServerDiagnostic(
                        ok = false,
                        title = "服务端返回异常（HTTP ${res.code()}）",
                        detail = err?.message ?: err?.error ?: "请检查拾念服务运行日志",
                        resolvedUrl = finalUrl,
                    )
                }
            }
        } catch (e: Exception) {
            diagnoseNetworkException(normalized, e)
        }
    }

    /**
     * 登录并连接工作区：
     * - 先用无凭据隔离客户端探测新地址可达性与 HTTPS 重定向，探测失败或输入校验未通过时绝不破坏旧配置；
     * - 仅当确认切换服务器或登录账号发生变化时，先停止后台同步、递增 bindingEpoch、
     *   将旧工作空间本地数据与待上传草稿打包隔离归档（可一键取回），再完成新绑定。
     */
    suspend fun login(rawUrl: String, username: String, password: String): Pair<Result<SessionResponse>, ServerDiagnostic> {
        val normalized = AppPreferences.normalizeServerUrl(rawUrl)
        if (normalized.isBlank() || normalized.toHttpUrlOrNull() == null) {
            val diag = ServerDiagnostic(
                ok = false,
                title = "服务器地址格式无效",
                detail = "请先填写有效的服务器地址，例如 http://192.168.1.10:3000",
                resolvedUrl = normalized,
            )
            return Result.failure<SessionResponse>(IllegalArgumentException(diag.detail)) to diag
        }

        val oldSettings = preferences.getSettingsSnapshot()
        val probeApi = ApiClientFactory.createIsolatedService(normalized)

        // 1. 无凭据探测目标地址：处理 HTTP->HTTPS 重定向、识别免密本机模式及 403 拦截（不修改现有配置）
        val targetUrl: String
        val directFreeSession: SessionResponse?
        try {
            val probe = probeApi.checkSession()
            targetUrl = resolveRedirectedUrl(normalized, probe.raw().request.url.toString())
            if (probe.isSuccessful && probe.body()?.accountId?.isNotBlank() == true) {
                directFreeSession = probe.body()
            } else if (probe.code() == 403) {
                val err = ApiClientFactory.parseErrorBody(probe.errorBody()?.string())
                val hostLabel = targetUrl.toHttpUrlOrNull()?.host ?: targetUrl
                val diag = ServerDiagnostic(
                    ok = false,
                    title = "Host 白名单拦截（HTTP 403）",
                    detail = err?.message ?: "服务端拒绝主机 $hostLabel 的请求（${err?.error ?: "host rejected"}）",
                    resolvedUrl = targetUrl,
                    suggestion = "请在服务端环境变量加入：SHINIAN_ALLOWED_HOSTS=127.0.0.1,localhost,$hostLabel 后重启服务。",
                )
                return Result.failure<SessionResponse>(IllegalStateException(diag.title)) to diag
            } else {
                directFreeSession = null
            }
        } catch (e: Exception) {
            val diag = diagnoseNetworkException(normalized, e)
            return Result.failure<SessionResponse>(IllegalStateException(diag.detail)) to diag
        }

        // 2. 免密本机模式分支
        if (directFreeSession != null) {
            val serverChanged = oldSettings.serverUrl.isNotBlank() && oldSettings.serverUrl != targetUrl
            val accountChanged = oldSettings.accountId.isNotBlank() && oldSettings.accountId != directFreeSession.accountId
            var archiveNote = ""
            if (serverChanged || accountChanged) {
                val archive = isolatePreviousWorkspace(
                    oldSettings = oldSettings,
                    reason = if (serverChanged) "切换服务器前自动隔离" else "切换账号前自动隔离",
                )
                if (archive != null) {
                    archiveNote = "（已将旧工作空间 ${archive.recordCount} 条记录隔离归档，可在页面底部随时取回）"
                }
            }
            preferences.setServerUrl(targetUrl)
            cookieJar.clearMemoryCache()
            preferences.saveSession(
                directFreeSession.accountId,
                directFreeSession.username.ifBlank { "本机工作区" },
                null,
            )
            val diag = ServerDiagnostic(
                ok = true,
                title = "免密工作区连接成功",
                detail = "该拾念实例处于本机直连模式，已自动登录：${directFreeSession.username}$archiveNote",
                resolvedUrl = targetUrl,
            )
            return Result.success(directFreeSession) to diag
        }

        // 3. 校验用户输入（用户名去空白，密码严禁 trim）
        val cleanUser = username.trim()
        if (cleanUser.isEmpty()) {
            val diag = ServerDiagnostic(
                ok = false,
                title = "请填写工作区管理员用户名",
                detail = "需与电脑/服务端环境变量 SHINIAN_OWNER_USERNAME 保持一致。",
                resolvedUrl = targetUrl,
            )
            return Result.failure<SessionResponse>(IllegalArgumentException(diag.title)) to diag
        }
        if (password.length < 12) {
            val diag = ServerDiagnostic(
                ok = false,
                title = "密码长度不足 12 位",
                detail = "拾念受保护工作区要求管理员密码不少于 12 个字符（与 SHINIAN_OWNER_PASSWORD 一致）。",
                resolvedUrl = targetUrl,
            )
            return Result.failure<SessionResponse>(IllegalArgumentException(diag.title)) to diag
        }

        // 4. 若准备切换到新服务器，先对旧工作空间停止同步并隔离归档草稿
        val serverChanged = oldSettings.serverUrl.isNotBlank() && oldSettings.serverUrl != targetUrl
        var archivedRecordCount = 0
        if (serverChanged) {
            val archive = isolatePreviousWorkspace(oldSettings, reason = "切换服务器前自动隔离")
            archivedRecordCount = archive?.recordCount ?: 0
        }

        preferences.setServerUrl(targetUrl)
        preferences.setAppMode(AppMode.LINKED)
        cookieJar.clearMemoryCache()

        // 5. 正式调用 POST /api/session/create
        return try {
            val res = api.createSession(SessionCreateRequest(cleanUser, password))
            val rawErrStr = if (!res.isSuccessful) res.errorBody()?.string() else null
            if (!res.isSuccessful) {
                val err = ApiClientFactory.parseErrorBody(rawErrStr)
                val diag = buildLoginFailureDiagnostic(res.code(), err, targetUrl)
                return Result.failure<SessionResponse>(IllegalStateException(diag.detail)) to diag
            }

            val body = res.body()
            if (body == null) {
                val diag = ServerDiagnostic(
                    ok = false,
                    title = "服务端响应为空",
                    detail = "返回了 200 但正文无法解析为拾念会话，请确认该地址确实是拾念服务而非其他网页。",
                    resolvedUrl = targetUrl,
                )
                return Result.failure<SessionResponse>(IllegalStateException(diag.detail)) to diag
            }

            // 若同服切换了不同账号，隔离旧账号本地草稿与同步绑定
            if (!serverChanged && oldSettings.accountId.isNotBlank() && oldSettings.accountId != body.accountId) {
                val archive = isolatePreviousWorkspace(oldSettings, reason = "切换登录账号前自动隔离")
                archivedRecordCount = archive?.recordCount ?: 0
                preferences.clearSyncBindingOnly()
            }

            val token = cookieJar.currentSessionToken()
            preferences.saveSession(body.accountId, body.username, token)

            // 立刻用刚保存的会话校验一次 /api/session/check，确保 Cookie 100% 生效
            val verify = runCatching { api.checkSession() }.getOrNull()
            if (verify != null && verify.code() == 401) {
                val diag = ServerDiagnostic(
                    ok = false,
                    title = "登录成功但会话 Cookie 未生效",
                    detail = "服务端已签发会话，但后续请求未通过认证。",
                    resolvedUrl = targetUrl,
                    suggestion = "若服务端设置了 SHINIAN_SECURE_COOKIE=1，请务必使用 https:// 地址登录；局域网 HTTP 部署请取消 SHINIAN_SECURE_COOKIE=1。",
                )
                preferences.clearSession()
                cookieJar.clearMemoryCache()
                return Result.failure<SessionResponse>(IllegalStateException(diag.detail)) to diag
            }

            val archiveSuffix = if (archivedRecordCount > 0) {
                "；已将旧工作空间 $archivedRecordCount 条记录安全隔离归档，随时可取回"
            } else {
                ""
            }
            val diag = ServerDiagnostic(
                ok = true,
                title = "登录成功 · 已联动工作区",
                detail = "欢迎回来，${body.username}（会话已通过 Android Keystore 加密持久化$archiveSuffix）",
                resolvedUrl = targetUrl,
            )
            Result.success(body) to diag
        } catch (e: Exception) {
            val diag = diagnoseNetworkException(targetUrl, e)
            Result.failure<SessionResponse>(IllegalStateException(diag.detail)) to diag
        }
    }

    suspend fun checkSession(): Result<SessionResponse> {
        return runCatching {
            val res = api.checkSession()
            if (!res.isSuccessful) {
                if (res.code() == 401) {
                    preferences.clearSession()
                    cookieJar.clearMemoryCache()
                }
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "会话未登录或已过期（HTTP ${res.code()}）")
            }
            val body = res.body() ?: throw IllegalStateException("会话信息为空")
            preferences.saveSession(body.accountId, body.username, cookieJar.currentSessionToken())
            body
        }
    }

    suspend fun logout(): Result<Unit> {
        return runCatching {
            runCatching { api.destroySession() }
            preferences.clearSession()
            cookieJar.clearMemoryCache()
        }
    }

    /**
     * 0.1.6 一次性设备配对码兑换绑定：
     * - 仅对用户已确认并登录主人会话的服务器发起兑换（配对码不写 URL/日志/磁盘）；
     * - 兑换后以独立无 Cookie 客户端二次核验 `/api/agent/v1/sync/status`（头体一致 + `canPush=true`）；
     * - 通过后通过 Keystore 加密保存并绑定，绝不自动开启同步或上传离线存量！
     */
    suspend fun redeemPairingCode(
        rawPairingCode: String,
        deviceNameInput: String,
    ): Result<VerifiedDeviceBinding> {
        val settings = preferences.getSettingsSnapshot()
        if (settings.serverUrl.isBlank() || !settings.isLoggedIn) {
            return Result.failure(IllegalStateException("请先登录确认好的拾念工作区管理员账号，再输入一次性设备配对码。"))
        }

        val resolvedDeviceName = deviceNameInput.trim().ifBlank {
            settings.deviceName.ifBlank { AppPreferences.defaultDeviceName() }
        }
        val verified = pairingCoordinator.redeemAndVerify(
            confirmedServerUrl = settings.serverUrl,
            rawPairingCode = rawPairingCode,
            deviceName = resolvedDeviceName,
            sessionApi = api,
        ).getOrElse { return Result.failure(it) }

        applyVerifiedBinding(oldSettings = settings, verified = verified)
        return Result.success(verified)
    }

    /**
     * 保留旧版手工设备令牌入口，但同样执行 0.1.6 独立无 Cookie `status` 核验与工作空间绑定。
     */
    suspend fun saveSyncToken(rawToken: String): Result<String> {
        val trimmed = rawToken.trim()
        if (trimmed.isEmpty()) {
            SyncEngine.schedulePeriodicSync(context, enabled = false)
            preferences.clearSyncBindingOnly()
            return Result.success("已清除设备同步令牌并解除绑定（本地数据已完整保留）")
        }

        val settings = preferences.getSettingsSnapshot()
        if (settings.serverUrl.isBlank()) {
            return Result.failure(IllegalStateException("请先填写并确认拾念服务器地址，再验证保存设备令牌。"))
        }

        val verified = pairingCoordinator.verifyTokenAgainstStatus(
            confirmedServerUrl = settings.serverUrl,
            rawToken = trimmed,
            expectedWorkspaceId = null,
            tokenId = "",
            tokenName = settings.deviceName.ifBlank { AppPreferences.defaultDeviceName() },
        ).getOrElse { return Result.failure(it) }

        applyVerifiedBinding(oldSettings = settings, verified = verified)
        return Result.success("设备令牌核验通过并已绑定工作空间 ${verified.workspaceId}（同步开关保持关闭，请确认同步范围后开启）")
    }

    private suspend fun applyVerifiedBinding(
        oldSettings: com.shinian.app.core.preferences.UserSettings,
        verified: VerifiedDeviceBinding,
    ) {
        val switchedWorkspace = (oldSettings.boundWorkspaceId.isNotBlank() && oldSettings.boundWorkspaceId != verified.workspaceId) ||
            (oldSettings.boundServerUrl.isNotBlank() && oldSettings.boundServerUrl != verified.serverUrl)

        if (switchedWorkspace) {
            isolatePreviousWorkspace(oldSettings, reason = "切换绑定工作空间前自动隔离")
        } else {
            SyncEngine.schedulePeriodicSync(context, enabled = false)
        }

        preferences.bindVerifiedSyncDevice(
            serverUrl = verified.serverUrl,
            workspaceId = verified.workspaceId,
            accountId = oldSettings.accountId,
            rawToken = verified.secretToken,
            tokenId = verified.tokenId,
            tokenName = verified.tokenName,
            resetCursor = switchedWorkspace,
        )
        // 配对/保存令牌本身绝不自动开启同步，首次需经用户明确确认同步范围
        if (switchedWorkspace || !oldSettings.syncEnabled) {
            preferences.setSyncEnabled(false)
        }
    }

    private suspend fun isolatePreviousWorkspace(
        oldSettings: com.shinian.app.core.preferences.UserSettings,
        reason: String,
    ) = run {
        SyncEngine.schedulePeriodicSync(context, enabled = false)
        preferences.bumpBindingEpoch()
        syncEngine.archiveAndResetWorkspaceIfNeeded(
            oldServerUrl = oldSettings.boundServerUrl.ifBlank { oldSettings.serverUrl },
            oldAccountId = oldSettings.boundAccountId.ifBlank { oldSettings.accountId },
            oldWorkspaceId = oldSettings.boundWorkspaceId,
            reason = reason,
        )
    }

    suspend fun inspectOfflineMergeScope(): OfflineMergeScope = syncEngine.inspectOfflineMergeScope()

    suspend fun setSyncEnabled(enabled: Boolean, confirmedFirstSync: Boolean = false): Result<Unit> {
        val settings = preferences.getSettingsSnapshot()
        if (enabled) {
            if (settings.serverUrl.isBlank() || !settings.hasSyncToken) {
                return Result.failure(IllegalStateException("开启多端同步前，请先配对设备或保存已核验的同步设备令牌。"))
            }
            if (!settings.syncFirstConfirmDone && !confirmedFirstSync) {
                return Result.failure(IllegalStateException("首次开启同步前，请先确认离线数据合并与双向删除传播范围。"))
            }
            if (confirmedFirstSync) {
                preferences.markFirstSyncConfirmed()
            }
            preferences.clearSyncPausedReason()
        }
        preferences.setSyncEnabled(enabled)
        SyncEngine.schedulePeriodicSync(context, enabled = enabled)
        return Result.success(Unit)
    }

    suspend fun testSyncToken() = syncEngine.testSyncToken()

    suspend fun runSyncNow(confirmedFirstSync: Boolean = false): SyncExecutionResult {
        val settings = preferences.getSettingsSnapshot()
        if (!settings.syncFirstConfirmDone && !confirmedFirstSync) {
            return SyncExecutionResult(
                ok = false,
                message = "首次执行同步前，请先确认本地离线数据的合并范围。",
            )
        }
        if (confirmedFirstSync) {
            preferences.markFirstSyncConfirmed()
        }
        return syncEngine.runIncrementalSync(requireEnabledFlag = false)
    }

    suspend fun retryFailedOutboxAndSync(): SyncExecutionResult = syncEngine.retryFailedOutboxAndSync()

    suspend fun restoreWorkspaceArchive(archiveId: String): Result<Int> =
        syncEngine.restoreWorkspaceArchive(archiveId)

    private fun resolveRedirectedUrl(originalBase: String, actualRequestUrl: String): String {
        val orig = originalBase.toHttpUrlOrNull() ?: return originalBase
        val actual = actualRequestUrl.toHttpUrlOrNull() ?: return originalBase
        if (orig.scheme == "http" && actual.scheme == "https" && orig.host.equals(actual.host, true)) {
            return originalBase.replaceFirst("http://", "https://", ignoreCase = true)
        }
        return originalBase
    }

    private fun buildLoginFailureDiagnostic(
        code: Int,
        err: com.shinian.app.data.remote.ApiErrorBody?,
        currentUrl: String,
    ): ServerDiagnostic = when {
        code == 401 -> ServerDiagnostic(
            ok = false,
            title = "用户名或密码不匹配（HTTP 401）",
            detail = err?.message ?: "服务端已连通，但账号密码校验未通过。",
            resolvedUrl = currentUrl,
            suggestion = "请核对电脑/服务端配置的 SHINIAN_OWNER_USERNAME 与 SHINIAN_OWNER_PASSWORD（注意大小写与输入法空格），可点密码框右侧眼睛图标核对。",
        )
        code == 503 || err?.error == "workspace_setup_required" -> ServerDiagnostic(
            ok = false,
            title = "服务端尚未初始化管理员（HTTP 503）",
            detail = err?.message ?: "拾念服务端未配置工作区管理员账号。",
            resolvedUrl = currentUrl,
            suggestion = "请先在服务端设置 SHINIAN_OWNER_USERNAME 与 SHINIAN_OWNER_PASSWORD（≥12位）并启动服务。",
        )
        code == 403 -> {
            val hostLabel = currentUrl.toHttpUrlOrNull()?.host ?: currentUrl
            ServerDiagnostic(
                ok = false,
                title = "服务端安全策略拒绝（HTTP 403）",
                detail = err?.message ?: err?.error ?: "Host 或 Origin 校验未通过",
                resolvedUrl = currentUrl,
                suggestion = "请确认服务端已设置 SHINIAN_ALLOWED_HOSTS 包含 $hostLabel；若经反代走 HTTPS，请使用 https:// 地址。",
            )
        }
        code == 429 -> ServerDiagnostic(
            ok = false,
            title = "登录尝试过于频繁（HTTP 429）",
            detail = err?.message ?: "服务端触发 1 分钟防爆破限流，请稍候约 60 秒后重试。",
            resolvedUrl = currentUrl,
        )
        code == 404 || code == 405 -> ServerDiagnostic(
            ok = false,
            title = "登录接口地址不匹配（HTTP $code）",
            detail = "请求的 /api/session/create 返回 $code，可能是反向代理将 POST 重定向或端口填错。",
            resolvedUrl = currentUrl,
            suggestion = "若域名启用了 HTTPS，请直接填 https:// 开头而非 http://。",
        )
        else -> ServerDiagnostic(
            ok = false,
            title = "登录失败（HTTP $code）",
            detail = err?.message ?: err?.error ?: "服务端返回未知响应",
            resolvedUrl = currentUrl,
        )
    }

    private fun diagnoseNetworkException(url: String, e: Exception): ServerDiagnostic {
        val host = url.toHttpUrlOrNull()?.host ?: url
        val isLoopback = host == "127.0.0.1" || host.equals("localhost", true)
        return when (e) {
            is ConnectException -> ServerDiagnostic(
                ok = false,
                title = "无法连接到服务器",
                detail = if (isLoopback) {
                    "手机端填写的 $host 指向手机本机，而不是你的电脑。"
                } else {
                    "目标地址 $url 拒绝连接（${e.message ?: "Connection refused"}）。"
                },
                resolvedUrl = url,
                suggestion = if (isLoopback) {
                    "真机请填电脑局域网 IP（如 http://192.168.1.x:3000）；Android 模拟器请填 http://10.0.2.2:3000。"
                } else {
                    "请检查：① 电脑端是否以 HOST=0.0.0.0 启动拾念 Web 服务（切勿填 Electron 桌面端随机内部端口）；② 手机与电脑是否在同一 Wi-Fi；③ Windows 防火墙是否放行该端口。"
                },
            )
            is SocketTimeoutException -> ServerDiagnostic(
                ok = false,
                title = "连接超时（12 秒无响应）",
                detail = "未能收到 $url 的响应。",
                resolvedUrl = url,
                suggestion = "常见原因：电脑防火墙拦截了入站端口、手机连了不同网段/隔离访客 Wi-Fi，或代理软件拦截了局域网流量。",
            )
            is UnknownHostException -> ServerDiagnostic(
                ok = false,
                title = "域名无法解析",
                detail = "找不到主机：$host",
                resolvedUrl = url,
                suggestion = "请检查域名拼写是否正确，以及手机当前网络 DNS 是否可达该域名。",
            )
            is SSLException -> ServerDiagnostic(
                ok = false,
                title = "HTTPS 证书校验失败",
                detail = e.message ?: "TLS 握手失败",
                resolvedUrl = url,
                suggestion = "请确认站点证书有效且未过期；若内网未配证书，请改用 http:// 协议。",
            )
            else -> ServerDiagnostic(
                ok = false,
                title = "网络连接异常",
                detail = e.message ?: e::class.java.simpleName,
                resolvedUrl = url,
                suggestion = "请核对服务器地址格式与网络状态后重试。",
            )
        }
    }
}
