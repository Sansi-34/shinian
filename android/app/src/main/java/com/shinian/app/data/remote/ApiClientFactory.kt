package com.shinian.app.data.remote

import com.shinian.app.core.preferences.AppPreferences
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Response
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * 动态服务器基址拦截器：支持用户在运行期切换拾念 Web 服务地址。
 */
class DynamicBaseUrlInterceptor(
    private val serverUrlProvider: () -> String,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val rawBase = serverUrlProvider().trim()
        if (rawBase.isEmpty()) {
            throw IOException("尚未配置拾念服务器地址，请先在「我的 → 服务器连接」中填写。")
        }
        val baseUrl = rawBase.toHttpUrlOrNull()
            ?: throw IOException("服务器地址格式无效：$rawBase")

        val original = chain.request()
        val originalUrl = original.url
        val baseSegments = baseUrl.pathSegments.filter { it.isNotEmpty() }
        val requestSegments = originalUrl.pathSegments.filter { it.isNotEmpty() }

        val newUrlBuilder = originalUrl.newBuilder()
            .scheme(baseUrl.scheme)
            .host(baseUrl.host)
            .port(baseUrl.port)

        // 清空旧路径后拼接 base 路径 + API 路径（兼容反向代理子路径）
        for (i in originalUrl.pathSegments.indices.reversed()) {
            newUrlBuilder.removePathSegment(i)
        }
        baseSegments.forEach { newUrlBuilder.addPathSegment(it) }
        requestSegments.forEach { newUrlBuilder.addPathSegment(it) }

        val newRequest = original.newBuilder()
            .url(newUrlBuilder.build())
            .build()
        return chain.proceed(newRequest)
    }
}

/**
 * 基于 Android Keystore 加密持久化的会话 CookieJar。
 * 严格隔离认证通道：/api/agent/v1/ 路径绝不附带普通登录会话 Cookie。
 */
class PersistentSessionCookieJar(
    private val preferences: AppPreferences,
) : CookieJar {
    private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var cachedSessionToken: String? = null

    @Volatile
    private var initialized: Boolean = false

    private fun ensureLoaded() {
        if (initialized) return
        synchronized(this) {
            if (!initialized) {
                cachedSessionToken = runBlocking { preferences.getDecryptedSessionCookie() }
                initialized = true
            }
        }
    }

    fun clearMemoryCache() {
        cachedSessionToken = null
        initialized = true
    }

    fun currentSessionToken(): String? {
        ensureLoaded()
        return cachedSessionToken
    }

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        // 同步/Agent 路径绝不覆盖或写入普通会话 Cookie
        if (url.encodedPath.contains("/api/agent/v1/")) return
        val allowedHost = preferences.getLatestServerUrlSync().toHttpUrlOrNull()?.host
        if (allowedHost != null && !url.host.equals(allowedHost, ignoreCase = true)) return
        val sessionCookie = cookies.firstOrNull { it.name == SESSION_COOKIE_NAME } ?: return
        if (sessionCookie.value.isBlank() || sessionCookie.expiresAt <= System.currentTimeMillis()) {
            cachedSessionToken = null
            ioScope.launch { preferences.clearSession() }
            return
        }
        cachedSessionToken = sessionCookie.value
        initialized = true
        val valueToSave = sessionCookie.value
        ioScope.launch { preferences.saveRawSessionCookie(valueToSave) }
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        if (url.encodedPath.contains("/api/agent/v1/")) {
            return emptyList()
        }
        val allowedHost = preferences.getLatestServerUrlSync().toHttpUrlOrNull()?.host
        if (allowedHost != null && !url.host.equals(allowedHost, ignoreCase = true)) {
            return emptyList()
        }
        ensureLoaded()
        val token = cachedSessionToken ?: return emptyList()
        val cookie = Cookie.Builder()
            .name(SESSION_COOKIE_NAME)
            .value(token)
            .domain(url.host)
            .path("/")
            .httpOnly()
            .build()
        return listOf(cookie)
    }

    companion object {
        const val SESSION_COOKIE_NAME = "shinian_sid"
    }
}

object ApiClientFactory {
    val json: Json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
        isLenient = true
    }

    fun createOkHttpClient(
        serverUrlProvider: () -> String,
        cookieJar: CookieJar,
    ): OkHttpClient {
        return OkHttpClient.Builder()
            .addInterceptor(DynamicBaseUrlInterceptor(serverUrlProvider))
            .cookieJar(cookieJar)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS)
            .writeTimeout(25, TimeUnit.SECONDS)
            .build()
    }

    /**
     * 创建完全隔离的临时 OkHttpClient：
     * - 绑定固定目标 serverUrl，不读取/修改全局 AppPreferences；
     * - 使用 CookieJar.NO_COOKIES，严禁携带或保存旧会话 Cookie；
     * - 适用于：候选新地址连通性探测、配对后单独校验 /api/agent/v1/sync/status、以及绑定工作空间定向同步通道。
     */
    fun createIsolatedClient(serverUrl: String): OkHttpClient {
        return OkHttpClient.Builder()
            .addInterceptor(DynamicBaseUrlInterceptor { serverUrl })
            .cookieJar(CookieJar.NO_COOKIES)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS)
            .writeTimeout(25, TimeUnit.SECONDS)
            .build()
    }

    fun createIsolatedService(serverUrl: String): ShinianApiService {
        return createService(createIsolatedClient(serverUrl))
    }

    fun createService(okHttpClient: OkHttpClient, placeholderBaseUrl: String = "http://localhost/"): ShinianApiService {
        val contentType = "application/json".toMediaType()
        return Retrofit.Builder()
            .baseUrl(placeholderBaseUrl)
            .client(okHttpClient)
            .addConverterFactory(json.asConverterFactory(contentType))
            .build()
            .create(ShinianApiService::class.java)
    }

    fun parseErrorBody(rawBody: String?): ApiErrorBody? {
        if (rawBody.isNullOrBlank()) return null
        return runCatching { json.decodeFromString<ApiErrorBody>(rawBody) }.getOrNull()
    }
}
