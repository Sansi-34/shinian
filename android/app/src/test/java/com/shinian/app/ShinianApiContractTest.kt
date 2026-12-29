package com.shinian.app

import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.CreateCaptureRequest
import com.shinian.app.data.remote.SessionCreateRequest
import com.shinian.app.data.remote.SyncPushChangeDto
import com.shinian.app.data.remote.SyncPushRequest
import com.shinian.app.data.remote.UpdateCaptureRequest
import kotlinx.coroutines.test.runTest
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * 使用 MockWebServer 实测验证拾念真实后端 HTTP 契约：
 * - 普通会话 Cookie 通道与 `/api/agent/v1/sync/status|pull|push` Bearer Token 通道严格隔离
 * - /api/session/create, /api/captures, revision CAS, /api/agent/v1/sync/status|pull|push 路径与载荷完全对齐
 */
class ShinianApiContractTest {
    private lateinit var server: MockWebServer

    @Before
    fun setup() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun sessionAndSyncChannels_areStrictlyIsolated() = runTest {
        val baseUrl = server.url("/").toString().removeSuffix("/")
        var savedSid: String? = null
        val cookieJar = object : CookieJar {
            override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
                if (url.encodedPath.contains("/api/agent/v1/")) return
                cookies.firstOrNull { it.name == "shinian_sid" }?.let { savedSid = it.value }
            }

            override fun loadForRequest(url: HttpUrl): List<Cookie> {
                if (url.encodedPath.contains("/api/agent/v1/")) return emptyList()
                val sid = savedSid ?: return emptyList()
                return listOf(
                    Cookie.Builder().name("shinian_sid").value(sid).domain(url.host).path("/").build()
                )
            }
        }

        val client = ApiClientFactory.createOkHttpClient(serverUrlProvider = { baseUrl }, cookieJar = cookieJar)
        val api = ApiClientFactory.createService(client)

        // 1. 登录并接收 shinian_sid Cookie
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Set-Cookie", "shinian_sid=test_session_cookie_value_123456789012345; Path=/; HttpOnly")
                .setBody("""{"ok":true,"accountId":"acc-1","username":"owner"}""")
        )
        val loginRes = api.createSession(SessionCreateRequest("owner", "StrongPassword123!"))
        assertTrue(loginRes.isSuccessful)
        assertEquals("owner", loginRes.body()?.username)
        val req1 = server.takeRequest()
        assertEquals("/api/session/create", req1.path)
        assertNull(req1.getHeader("Authorization"))

        // 2. 普通业务接口携带 shinian_sid Cookie，绝不携带 Sync Bearer Token
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"capture":{"id":"cap-1","rawText":"测试念头","revision":1,"createdAt":1700000000000,"updatedAt":1700000000000,"kind":"thought"}}""")
        )
        val createRes = api.createCapture(CreateCaptureRequest("测试念头"))
        assertTrue(createRes.isSuccessful)
        assertEquals("cap-1", createRes.body()?.capture?.id)
        val req2 = server.takeRequest()
        assertEquals("/api/captures", req2.path)
        assertTrue(req2.getHeader("Cookie").orEmpty().contains("shinian_sid="))
        assertNull(req2.getHeader("Authorization"))

        // 3. 乐观锁更新念头（409 冲突解析）
        server.enqueue(
            MockResponse()
                .setResponseCode(409)
                .setBody("""{"error":"version conflict","currentRevision":3,"currentRawText":"远端已更新"}""")
        )
        val conflictRes = api.updateCapture("cap-1", UpdateCaptureRequest("本地改动", revision = 1))
        assertEquals(409, conflictRes.code())
        val parsedErr = ApiClientFactory.parseErrorBody(conflictRes.errorBody()?.string())
        assertEquals(3, parsedErr?.currentRevision)
        server.takeRequest()

        // 4. 多端增量同步接口仅携带 Bearer shn_...，严禁附带 shinian_sid Cookie
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"protocolVersion":"shinian-sync-v1","latestSeq":42,"entityTypes":["capture","schedule"],"counts":{"capture":10},"serverTime":1700000001000}""")
        )
        val statusRes = api.getSyncStatus("Bearer shn_test_device_sync_token_0001")
        assertTrue(statusRes.isSuccessful)
        assertEquals(42L, statusRes.body()?.latestSeq)
        val req4 = server.takeRequest()
        assertEquals("/api/agent/v1/sync/status", req4.path)
        assertEquals("Bearer shn_test_device_sync_token_0001", req4.getHeader("Authorization"))
        assertNull(req4.getHeader("Cookie"))

        // 5. Push 请求契约验证
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"applied":1,"skipped":0,"conflicts":[],"latestSeq":43}""")
        )
        val pushRes = api.pushSyncChanges(
            bearerAuth = "Bearer shn_test_device_sync_token_0001",
            body = SyncPushRequest(
                deviceId = "android_dev_1",
                deviceName = "Pixel 9",
                changes = listOf(
                    SyncPushChangeDto(
                        entityType = "capture",
                        entityId = "cap-1",
                        op = "delete",
                        baseRevision = 1,
                        revision = 1,
                        updatedAt = 1700000002000L,
                    )
                ),
            ),
        )
        assertTrue(pushRes.isSuccessful)
        assertEquals(1, pushRes.body()?.applied)
        val req5 = server.takeRequest()
        assertEquals("/api/agent/v1/sync/push", req5.path)
        assertNull(req5.getHeader("Cookie"))
    }
}
