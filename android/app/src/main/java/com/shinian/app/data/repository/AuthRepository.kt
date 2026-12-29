package com.shinian.app.data.repository

import android.content.Context
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.PersistentSessionCookieJar
import com.shinian.app.data.remote.SessionCreateRequest
import com.shinian.app.data.remote.SessionResponse
import com.shinian.app.data.remote.ShinianApiService
import com.shinian.app.data.sync.SyncEngine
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

    suspend fun saveServerUrl(rawUrl: String): String {
        val (normalized, changed) = preferences.setServerUrl(rawUrl)
        if (changed) {
            // 地址变更时立即清空内存中的旧会话 Cookie，防止跨实例串用导致登录失败
            cookieJar.clearMemoryCache()
        }
        return normalized
    }

    /**
     * 测试服务器地址连通性并给出结构化诊断报告。
     * - 自动处理 HTTP -> HTTPS 重定向并同步升级保存地址；
     * - 精确区分：已免密连通、已登录、需要账号登录(401)、Host 白名单拦截(403)、网络不可达、证书异常。
     */
    suspend fun testServerConnection(rawUrl: String): ServerDiagnostic {
        val normalized = saveServerUrl(rawUrl)
        if (normalized.isBlank() || normalized.toHttpUrlOrNull() == null) {
            return ServerDiagnostic(
                ok = false,
                title = "服务器地址格式无效",
                detail = "请输入完整的地址，例如 http://192.168.1.10:3000 或 https://shinian.example.com",
                resolvedUrl = normalized,
            )
        }
        preferences.setAppMode(AppMode.LINKED)

        return try {
            val res = api.checkSession()
            val finalUrl = upgradeUrlIfRedirected(normalized, res.raw().request.url.toString())
            val hostLabel = finalUrl.toHttpUrlOrNull()?.host ?: normalized
            when {
                res.isSuccessful -> {
                    val body = res.body()
                    val user = body?.username.orEmpty().ifBlank { "本机工作区" }
                    val accountId = body?.accountId.orEmpty().ifBlank { "local-workspace" }
                    preferences.saveSession(accountId, user, cookieJar.currentSessionToken())
                    ServerDiagnostic(
                        ok = true,
                        title = "连接成功 · 已就绪",
                        detail = "已直连拾念服务（当前工作区账号：$user）",
                        resolvedUrl = finalUrl,
                    )
                }
                res.code() == 401 -> ServerDiagnostic(
                    ok = true,
                    title = "服务可达 · 请登录工作区",
                    detail = "已成功访问拾念服务端，该实例已开启账号密码保护。",
                    resolvedUrl = finalUrl,
                    suggestion = "请在下方填写管理员用户名与密码（至少 12 位）点击登录。",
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
     * 登录工作区（含自动 URL 标准化、HTTPS 重定向探测、免密工作区兼容与精准失败诊断）。
     */
    suspend fun login(rawUrl: String, username: String, password: String): Pair<Result<SessionResponse>, ServerDiagnostic> {
        val normalized = saveServerUrl(rawUrl)
        if (normalized.isBlank() || normalized.toHttpUrlOrNull() == null) {
            val diag = ServerDiagnostic(
                ok = false,
                title = "服务器地址格式无效",
                detail = "请先填写有效的服务器地址，例如 http://192.168.1.10:3000",
                resolvedUrl = normalized,
            )
            return Result.failure<SessionResponse>(IllegalArgumentException(diag.detail)) to diag
        }
        preferences.setAppMode(AppMode.LINKED)

        val cleanUser = username.trim()
        // 清理旧会话 Cookie，确保使用全新凭据发起登录
        cookieJar.clearMemoryCache()

        // 1. 先轻量探测一次 /api/session/check：自动处理 HTTP->HTTPS 重定向，并兼容免密本机工作区
        try {
            val probe = api.checkSession()
            val upgraded = upgradeUrlIfRedirected(normalized, probe.raw().request.url.toString())
            if (probe.isSuccessful && probe.body()?.accountId?.isNotBlank() == true) {
                val body = probe.body()!!
                preferences.saveSession(body.accountId, body.username.ifBlank { "本机工作区" }, cookieJar.currentSessionToken())
                val diag = ServerDiagnostic(
                    ok = true,
                    title = "免密工作区连接成功",
                    detail = "该拾念实例处于本机直连模式，已自动登录：${body.username}",
                    resolvedUrl = upgraded,
                )
                return Result.success(body) to diag
            }
            if (probe.code() == 403) {
                val err = ApiClientFactory.parseErrorBody(probe.errorBody()?.string())
                val hostLabel = upgraded.toHttpUrlOrNull()?.host ?: upgraded
                val diag = ServerDiagnostic(
                    ok = false,
                    title = "Host 白名单拦截（HTTP 403）",
                    detail = err?.message ?: "服务端拒绝主机 $hostLabel 的请求（${err?.error ?: "host rejected"}）",
                    resolvedUrl = upgraded,
                    suggestion = "请在服务端环境变量加入：SHINIAN_ALLOWED_HOSTS=127.0.0.1,localhost,$hostLabel 后重启服务。",
                )
                return Result.failure<SessionResponse>(IllegalStateException(diag.title)) to diag
            }
        } catch (e: Exception) {
            val diag = diagnoseNetworkException(normalized, e)
            return Result.failure<SessionResponse>(IllegalStateException(diag.detail)) to diag
        }

        // 2. 校验用户输入（用户名去空白，密码严禁 trim 防止误删用户真实密码空格）
        if (cleanUser.isEmpty()) {
            val diag = ServerDiagnostic(
                ok = false,
                title = "请填写工作区管理员用户名",
                detail = "需与电脑/服务端环境变量 SHINIAN_OWNER_USERNAME 保持一致。",
                resolvedUrl = preferences.getLatestServerUrlSync(),
            )
            return Result.failure<SessionResponse>(IllegalArgumentException(diag.title)) to diag
        }
        if (password.length < 12) {
            val diag = ServerDiagnostic(
                ok = false,
                title = "密码长度不足 12 位",
                detail = "拾念受保护工作区要求管理员密码不少于 12 个字符（与 SHINIAN_OWNER_PASSWORD 一致）。",
                resolvedUrl = preferences.getLatestServerUrlSync(),
            )
            return Result.failure<SessionResponse>(IllegalArgumentException(diag.title)) to diag
        }

        // 3. 正式调用 POST /api/session/create
        val currentUrl = preferences.getLatestServerUrlSync()
        return try {
            val res = api.createSession(SessionCreateRequest(cleanUser, password))
            val rawErrStr = if (!res.isSuccessful) res.errorBody()?.string() else null
            if (!res.isSuccessful) {
                val err = ApiClientFactory.parseErrorBody(rawErrStr)
                val diag = when {
                    res.code() == 401 -> ServerDiagnostic(
                        ok = false,
                        title = "用户名或密码不匹配（HTTP 401）",
                        detail = err?.message ?: "服务端已连通，但账号密码校验未通过。",
                        resolvedUrl = currentUrl,
                        suggestion = "请核对电脑/服务端配置的 SHINIAN_OWNER_USERNAME 与 SHINIAN_OWNER_PASSWORD（注意大小写与输入法空格），可点密码框右侧眼睛图标核对。",
                    )
                    res.code() == 503 || err?.error == "workspace_setup_required" -> ServerDiagnostic(
                        ok = false,
                        title = "服务端尚未初始化管理员（HTTP 503）",
                        detail = err?.message ?: "拾念服务端未配置工作区管理员账号。",
                        resolvedUrl = currentUrl,
                        suggestion = "请先在服务端设置 SHINIAN_OWNER_USERNAME 与 SHINIAN_OWNER_PASSWORD（≥12位）并启动服务。",
                    )
                    res.code() == 403 -> {
                        val hostLabel = currentUrl.toHttpUrlOrNull()?.host ?: currentUrl
                        ServerDiagnostic(
                            ok = false,
                            title = "服务端安全策略拒绝（HTTP 403）",
                            detail = err?.message ?: err?.error ?: "Host 或 Origin 校验未通过",
                            resolvedUrl = currentUrl,
                            suggestion = "请确认服务端已设置 SHINIAN_ALLOWED_HOSTS 包含 $hostLabel；若经反代走 HTTPS，请使用 https:// 地址。",
                        )
                    }
                    res.code() == 429 -> ServerDiagnostic(
                        ok = false,
                        title = "登录尝试过于频繁（HTTP 429）",
                        detail = err?.message ?: "服务端触发 1 分钟防爆破限流，请稍候约 60 秒后重试。",
                        resolvedUrl = currentUrl,
                    )
                    res.code() == 404 || res.code() == 405 -> ServerDiagnostic(
                        ok = false,
                        title = "登录接口地址不匹配（HTTP ${res.code()}）",
                        detail = "请求的 /api/session/create 返回 ${res.code()}，可能是反向代理将 POST 重定向或端口填错。",
                        resolvedUrl = currentUrl,
                        suggestion = "若域名启用了 HTTPS，请直接填 https:// 开头而非 http://。",
                    )
                    else -> ServerDiagnostic(
                        ok = false,
                        title = "登录失败（HTTP ${res.code()}）",
                        detail = err?.message ?: err?.error ?: "服务端返回未知响应",
                        resolvedUrl = currentUrl,
                    )
                }
                return Result.failure<SessionResponse>(IllegalStateException(diag.detail)) to diag
            }

            val body = res.body()
            if (body == null) {
                val diag = ServerDiagnostic(
                    ok = false,
                    title = "服务端响应为空",
                    detail = "返回了 200 但正文无法解析为拾念会话，请确认该地址确实是拾念服务而非其他网页。",
                    resolvedUrl = currentUrl,
                )
                return Result.failure<SessionResponse>(IllegalStateException(diag.detail)) to diag
            }

            // 兜底检查 Cookie 是否成功签发（如未签发但在本机免密下依然合法）
            val token = cookieJar.currentSessionToken()
            preferences.saveSession(body.accountId, body.username, token)

            // 立刻用刚保存的会话校验一次 /api/session/check，确保后续接口 100% 带得上会话
            val verify = runCatching { api.checkSession() }.getOrNull()
            if (verify != null && verify.code() == 401) {
                val diag = ServerDiagnostic(
                    ok = false,
                    title = "登录成功但会话 Cookie 未生效",
                    detail = "服务端已签发会话，但后续请求未通过认证。",
                    resolvedUrl = currentUrl,
                    suggestion = "若服务端设置了 SHINIAN_SECURE_COOKIE=1，请务必使用 https:// 地址登录；局域网 HTTP 部署请取消 SHINIAN_SECURE_COOKIE=1。",
                )
                preferences.clearSession()
                cookieJar.clearMemoryCache()
                return Result.failure<SessionResponse>(IllegalStateException(diag.detail)) to diag
            }

            val diag = ServerDiagnostic(
                ok = true,
                title = "登录成功 · 已联动工作区",
                detail = "欢迎回来，${body.username}（会话已通过 Android Keystore 加密持久化）",
                resolvedUrl = currentUrl,
            )
            Result.success(body) to diag
        } catch (e: Exception) {
            val diag = diagnoseNetworkException(currentUrl, e)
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

    suspend fun saveSyncToken(rawToken: String): Result<Unit> {
        val trimmed = rawToken.trim()
        if (trimmed.isNotEmpty() && (!trimmed.startsWith("shn_") || trimmed.length < 24)) {
            return Result.failure(IllegalArgumentException("同步设备令牌格式应为拾念签发的 shn_... 令牌"))
        }
        preferences.saveSyncToken(trimmed)
        if (trimmed.isEmpty()) {
            SyncEngine.schedulePeriodicSync(context, enabled = false)
        }
        return Result.success(Unit)
    }

    suspend fun setSyncEnabled(enabled: Boolean): Result<Unit> {
        if (enabled) {
            val settings = preferences.getSettingsSnapshot()
            if (settings.serverUrl.isBlank() || !settings.hasSyncToken) {
                return Result.failure(IllegalStateException("开启多端同步前，请先配置服务器地址并保存具有 sync 权限的设备令牌"))
            }
        }
        preferences.setSyncEnabled(enabled)
        SyncEngine.schedulePeriodicSync(context, enabled = enabled)
        return Result.success(Unit)
    }

    suspend fun testSyncToken() = syncEngine.testSyncToken()

    suspend fun runSyncNow() = syncEngine.runIncrementalSync(requireEnabledFlag = false)

    private suspend fun upgradeUrlIfRedirected(originalBase: String, actualRequestUrl: String): String {
        val orig = originalBase.toHttpUrlOrNull() ?: return originalBase
        val actual = actualRequestUrl.toHttpUrlOrNull() ?: return originalBase
        if (orig.scheme == "http" && actual.scheme == "https" && orig.host.equals(actual.host, true)) {
            val upgraded = originalBase.replaceFirst("http://", "https://", ignoreCase = true)
            preferences.setServerUrl(upgraded)
            return upgraded
        }
        return originalBase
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
