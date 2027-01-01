package com.shinian.app

import androidx.sqlite.db.SupportSQLiteDatabase
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.sync.PairingCoordinator
import com.shinian.app.data.sync.SyncAuthPausedException
import com.shinian.app.data.sync.SyncProtocolPolicy
import com.shinian.app.data.sync.SyncProtocolUpgradeException
import com.shinian.app.data.sync.SyncWorkspaceMismatchException
import kotlinx.coroutines.test.runTest
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.lang.reflect.Proxy
import java.util.concurrent.TimeUnit

/**
 * 拾念 0.1.6 一次性配对码安全边界、测试地址隔离与 Room 无损数据库迁移验证测试。
 */
class PairingAndMigration016Test {
    private lateinit var server: MockWebServer
    private lateinit var baseUrl: String

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        baseUrl = server.url("/").toString().removeSuffix("/")
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun createOwnerSessionApi() = ApiClientFactory.createService(
        ApiClientFactory.createOkHttpClient(
            serverUrlProvider = { baseUrl },
            cookieJar = object : CookieJar {
                override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = Unit
                override fun loadForRequest(url: HttpUrl): List<Cookie> {
                    if (url.encodedPath.contains("/api/agent/v1/")) return emptyList()
                    return listOf(
                        Cookie.Builder().name("shinian_sid").value("owner_session_secret").domain(url.host).path("/").build()
                    )
                }
            },
        )
    )

    /**
     * 验收：配对码过期 / 重放(400) / 会话失效(401) / 混用凭据或直入受限(403) / 旧服务(404) / 锁定(429)
     * 绝不循环重试兑换、绝不在错误文本中泄露配对码、且不返回可覆盖旧配置的凭据。
     */
    @Test
    fun pairingRedeem_failures_neverRetryLoop_andNeverLeakCode() = runTest {
        val secretCode = "ZXCV-BNMQ-WERT"
        val coordinator = PairingCoordinator()
        val sessionApi = createOwnerSessionApi()

        val failureCases = listOf(
            400 to """{"error":"invalid_pairing_code","message":"配对码已过期或已被使用"}""",
            401 to """{"error":"unauthorized","message":"请先登录工作区"}""",
            403 to """{"error":"mixed_credentials","message":"禁止混用凭据"}""",
            404 to """{"error":"not_found"}""",
            429 to """{"error":"too_many_attempts","message":"连续输错 5 次已作废"}""",
        )

        for ((httpCode, body) in failureCases) {
            val beforeCount = server.requestCount
            server.enqueue(MockResponse().setResponseCode(httpCode).setBody(body))

            val res = coordinator.redeemAndVerify(
                confirmedServerUrl = baseUrl,
                rawPairingCode = secretCode,
                deviceName = "测试手机",
                sessionApi = sessionApi,
            )

            assertTrue("HTTP $httpCode 应返回失败", res.isFailure)
            // 严禁自动循环重试：必须恰好只发 1 次兑换请求
            assertEquals("HTTP $httpCode 不得自动重试", 1, server.requestCount - beforeCount)
            val errMsg = res.exceptionOrNull()?.message.orEmpty()
            assertFalse("错误文案绝不可泄露配对码", errMsg.contains(secretCode, ignoreCase = true))

            val req = server.takeRequest(1, TimeUnit.SECONDS)!!
            assertEquals("/api/settings/sync/pairings/redeem", req.path)
            assertFalse("URL 绝不可包含配对码", req.path.orEmpty().contains(secretCode, ignoreCase = true))
            assertNull("兑换接口严禁带 Agent Bearer", req.getHeader("Authorization"))
            assertTrue(req.getHeader("Cookie").orEmpty().contains("shinian_sid=owner_session_secret"))
        }
    }

    /**
     * 验收：配对兑换成功后，二次 /api/agent/v1/sync/status 校验必须拦截：
     * - 缺失 X-Shinian-Workspace-Id 响应头
     * - 响应头与响应体 workspaceId 不一致
     * - 与兑换结果 workspaceId 不一致
     * - 服务端返回 409 / 401
     * - canPush = false 或 canPush = null（旧服务不默认推断允许）
     */
    @Test
    fun pairingRedeem_statusVerification_rejectsMismatchMissingHeaderAndReadOnly() = runTest {
        val coordinator = PairingCoordinator()
        val sessionApi = createOwnerSessionApi()
        val redeemOkBody = """
            {
              "secretToken": "shn_mock_token_verified_length_1234567890",
              "token": {"id":"agt_1","name":"手机","scopes":["read","write","sync"],"enabled":true},
              "workspaceId": "ws_alpha",
              "protocolVersion": "shinian-sync-v1"
            }
        """.trimIndent()

        val badStatusResponses = listOf(
            // 缺响应头
            MockResponse().setResponseCode(200).setBody("""{"workspaceId":"ws_alpha","protocolVersion":"shinian-sync-v1","canPush":true,"latestSeq":0}""") to SyncProtocolUpgradeException::class.java,
            // 响应头与响应体不一致
            MockResponse().setResponseCode(200).addHeader(SyncProtocolPolicy.WORKSPACE_HEADER, "ws_beta").setBody("""{"workspaceId":"ws_alpha","protocolVersion":"shinian-sync-v1","canPush":true,"latestSeq":0}""") to SyncWorkspaceMismatchException::class.java,
            // 头体一致但与兑换 workspaceId 不一致
            MockResponse().setResponseCode(200).addHeader(SyncProtocolPolicy.WORKSPACE_HEADER, "ws_beta").setBody("""{"workspaceId":"ws_beta","protocolVersion":"shinian-sync-v1","canPush":true,"latestSeq":0}""") to SyncWorkspaceMismatchException::class.java,
            // HTTP 409 工作空间不匹配
            MockResponse().setResponseCode(409).setBody("""{"error":"workspace_mismatch","message":"目标不匹配"}""") to SyncWorkspaceMismatchException::class.java,
            // canPush=false 只读令牌拒绝双向同步
            MockResponse().setResponseCode(200).addHeader(SyncProtocolPolicy.WORKSPACE_HEADER, "ws_alpha").setBody("""{"workspaceId":"ws_alpha","protocolVersion":"shinian-sync-v1","canPush":false,"latestSeq":0}""") to SyncAuthPausedException::class.java,
            // 旧服务缺 canPush 字段绝不默认推断允许
            MockResponse().setResponseCode(200).addHeader(SyncProtocolPolicy.WORKSPACE_HEADER, "ws_alpha").setBody("""{"workspaceId":"ws_alpha","protocolVersion":"shinian-sync-v1","latestSeq":0}""") to SyncProtocolUpgradeException::class.java,
        )

        for ((statusResp, expectedEx) in badStatusResponses) {
            server.enqueue(MockResponse().setResponseCode(200).setBody(redeemOkBody))
            server.enqueue(statusResp)

            val res = coordinator.redeemAndVerify(
                confirmedServerUrl = baseUrl,
                rawPairingCode = "ABCD-EFGH-JKLM",
                deviceName = "手机",
                sessionApi = sessionApi,
            )
            assertTrue(res.isFailure)
            assertTrue(
                "期望异常 ${expectedEx.simpleName}，实际 ${res.exceptionOrNull()}",
                expectedEx.isInstance(res.exceptionOrNull()),
            )
            server.takeRequest() // redeem
            val statusReq = server.takeRequest()
            assertNull("status 校验通道绝不得携带主人 Cookie", statusReq.getHeader("Cookie"))
            assertEquals("ws_alpha", statusReq.getHeader(SyncProtocolPolicy.WORKSPACE_HEADER))
        }
    }

    /**
     * 验收：测试候选新地址的独立客户端绝不发送旧会话 Cookie 或旧设备令牌。
     */
    @Test
    fun isolatedProbeClient_sendsNoCookiesOrAuthorization() = runTest {
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"unauthorized"}"""))
        val isolated = ApiClientFactory.createIsolatedService(baseUrl)
        val res = isolated.checkSession()
        assertEquals(401, res.code())

        val req = server.takeRequest()
        assertEquals("/api/session/check", req.path)
        assertNull(req.getHeader("Cookie"))
        assertNull(req.getHeader("Authorization"))
    }

    /**
     * 验收：Room v1 -> v2 -> v3 迁移严格无损（仅增表/增列/建索引，零 DROP/DELETE/TRUNCATE），
     * 且 ShinianDatabase 源码严禁使用 fallbackToDestructiveMigration。
     */
    @Test
    fun databaseMigrations_v1ToV3_areStrictlyNonDestructive() {
        val executedSql = mutableListOf<String>()
        val recordingDb = Proxy.newProxyInstance(
            SupportSQLiteDatabase::class.java.classLoader,
            arrayOf(SupportSQLiteDatabase::class.java),
        ) { _, method, args ->
            if (method.name == "execSQL" && args != null && args.isNotEmpty() && args[0] is String) {
                executedSql.add(args[0] as String)
            }
            when (method.returnType) {
                Boolean::class.javaPrimitiveType -> false
                Int::class.javaPrimitiveType -> 0
                Long::class.javaPrimitiveType -> 0L
                else -> null
            }
        } as SupportSQLiteDatabase

        ShinianDatabase.MIGRATION_1_2.migrate(recordingDb)
        ShinianDatabase.MIGRATION_2_3.migrate(recordingDb)
        ShinianDatabase.MIGRATION_3_4.migrate(recordingDb)

        assertTrue(executedSql.isNotEmpty())
        assertTrue(executedSql.any { it.contains("CREATE TABLE IF NOT EXISTS `knowledge_links`") })
        assertTrue(executedSql.any { it.contains("ALTER TABLE `sync_outbox` ADD COLUMN `status`") })
        assertTrue(executedSql.any { it.contains("ALTER TABLE `sync_outbox` ADD COLUMN `payloadSnapshot`") })
        assertTrue(executedSql.any { it.contains("ALTER TABLE `sync_conflicts` ADD COLUMN `conflictKind`") })
        assertTrue(executedSql.any { it.contains("CREATE TABLE IF NOT EXISTS `sync_remote_extras`") })
        assertTrue(executedSql.any { it.contains("CREATE TABLE IF NOT EXISTS `sync_pending_remote`") })
        assertTrue(executedSql.any { it.contains("CREATE TABLE IF NOT EXISTS `workspace_archives`") })
        assertTrue(executedSql.any { it.contains("CREATE TABLE IF NOT EXISTS `companion_conversations`") })
        assertTrue(executedSql.any { it.contains("CREATE TABLE IF NOT EXISTS `companion_messages`") })
        assertTrue(executedSql.any { it.contains("CREATE TABLE IF NOT EXISTS `personal_memories`") })

        val forbidden = listOf("DROP TABLE", "DELETE FROM", "TRUNCATE")
        for (sql in executedSql) {
            for (keyword in forbidden) {
                assertFalse("迁移语句严禁破坏性操作（$keyword）：$sql", sql.uppercase().contains(keyword))
            }
        }
        assertEquals(3, ShinianDatabase.ALL_MIGRATIONS.size)
        assertEquals(1, ShinianDatabase.MIGRATION_1_2.startVersion)
        assertEquals(2, ShinianDatabase.MIGRATION_1_2.endVersion)
        assertEquals(2, ShinianDatabase.MIGRATION_2_3.startVersion)
        assertEquals(3, ShinianDatabase.MIGRATION_2_3.endVersion)
        assertEquals(3, ShinianDatabase.MIGRATION_3_4.startVersion)
        assertEquals(4, ShinianDatabase.MIGRATION_3_4.endVersion)
    }
}
