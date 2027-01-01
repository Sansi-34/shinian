package com.shinian.app

import com.shinian.app.core.preferences.AppMode
import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.CaptureEntity
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.local.SyncOutboxEntity
import com.shinian.app.data.local.TopicEntity
import com.shinian.app.data.local.TopicMemberEntity
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.CreateCaptureRequest
import com.shinian.app.data.remote.SessionCreateRequest
import com.shinian.app.data.sync.PairingCoordinator
import com.shinian.app.data.sync.SyncEngine
import com.shinian.app.data.sync.SyncRuntimeState
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume
import org.junit.Test

/**
 * 真实拾念 0.1.6 后端隔离联调验证（仅在显式提供 SHINIAN_LIVE_TEST_URL 时激活，日常离线单测自动跳过）。
 * 严禁指向生产服务或真实用户工作空间，仅用于本地隔离临时目录起服联调。
 */
class LiveServer016IntegrationTest {
    @Test
    fun liveServer_endToEnd_pairing_push_201Pagination_409_and_401Revoke() = runTest {
        val baseUrl = System.getenv("SHINIAN_LIVE_TEST_URL")?.trim()?.removeSuffix("/").orEmpty()
        val username = System.getenv("SHINIAN_LIVE_TEST_USER")?.trim().orEmpty()
        val password = System.getenv("SHINIAN_LIVE_TEST_PASS").orEmpty()
        Assume.assumeTrue("未配置隔离联调环境变量，跳过真实服务端联调", baseUrl.isNotBlank() && username.isNotBlank() && password.length >= 12)

        var sessionCookie: String? = null
        val cookieJar = object : CookieJar {
            override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
                if (url.encodedPath.contains("/api/agent/v1/")) return
                cookies.firstOrNull { it.name == "shinian_sid" }?.let { sessionCookie = it.value }
            }

            override fun loadForRequest(url: HttpUrl): List<Cookie> {
                if (url.encodedPath.contains("/api/agent/v1/")) return emptyList()
                val sid = sessionCookie ?: return emptyList()
                return listOf(Cookie.Builder().name("shinian_sid").value(sid).domain(url.host).path("/").build())
            }
        }
        val sessionClient = ApiClientFactory.createOkHttpClient(serverUrlProvider = { baseUrl }, cookieJar = cookieJar)
        val sessionApi = ApiClientFactory.createService(sessionClient)

        // 1. 真实主人登录
        val loginRes = sessionApi.createSession(SessionCreateRequest(username, password))
        assertTrue("登录失败 HTTP ${loginRes.code()}: ${loginRes.errorBody()?.string()}", loginRes.isSuccessful)
        val accountId = loginRes.body()!!.accountId

        // 2. 通过真实主人会话签发一次性配对码 POST /api/settings/sync/pairings
        val issueReq = Request.Builder()
            .url("$baseUrl/api/settings/sync/pairings")
            .post("{}".toRequestBody("application/json".toMediaType()))
            .build()
        val issueBodyStr = sessionClient.newCall(issueReq).execute().use { resp ->
            assertTrue("签发配对码失败 HTTP ${resp.code}", resp.isSuccessful)
            resp.body!!.string()
        }
        val issueJson = ApiClientFactory.json.parseToJsonElement(issueBodyStr).jsonObject
        val pairingCode = issueJson["code"]!!.jsonPrimitive.content

        // 3. 用 Android 真实 PairingCoordinator 兑换配对码 + 无 Cookie 二次 /api/agent/v1/sync/status 校验
        val coordinator = PairingCoordinator()
        val binding = coordinator.redeemAndVerify(
            confirmedServerUrl = baseUrl,
            rawPairingCode = pairingCode,
            deviceName = "Android 0.1.6 隔离联调设备",
            sessionApi = sessionApi,
        ).getOrThrow()
        assertTrue(binding.workspaceId.isNotBlank())
        assertTrue(binding.secretToken.startsWith("shn_"))

        // 4. 真实重放同一配对码 -> 服务端必须拒绝（400）且错误不含原始码
        val replayRes = coordinator.redeemAndVerify(
            confirmedServerUrl = baseUrl,
            rawPairingCode = pairingCode,
            deviceName = "重放设备",
            sessionApi = sessionApi,
        )
        assertTrue("重放已用配对码必须失败", replayRes.isFailure)
        assertFalse(replayRes.exceptionOrNull()?.message.orEmpty().contains(pairingCode))

        // 5. 推送 12 条离线记录（含 topic / capture / topic_member / attempt / schedule + 1 条故意缺父的 attempt）
        val store = InMemorySyncStore()
        val runtime = FakeSyncRuntimePrefs(
            state = SyncRuntimeState(
                appMode = AppMode.LINKED,
                serverUrl = baseUrl,
                accountId = accountId,
                syncEnabled = true,
                boundServerUrl = baseUrl,
                boundWorkspaceId = binding.workspaceId,
                boundAccountId = accountId,
                boundTokenId = binding.tokenId,
                boundTokenName = binding.tokenName,
                bindingEpoch = 1L,
                lastPulledSeq = 0L,
                syncFirstConfirmDone = true,
            ),
            token = binding.secretToken,
            deviceId = "android_live_e2e_1",
            deviceName = "Android 0.1.6 隔离联调设备",
        )
        val now = System.currentTimeMillis()
        store.upsertTopic(TopicEntity(id = "live-top-1", title = "0.1.6 联调主题", revision = 1, createdAt = now, updatedAt = now, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "topic", entityId = "live-top-1", op = "upsert", revision = 1, updatedAt = now))
        for (i in 1..7) {
            store.upsertCapture(CaptureEntity(id = "live-cap-$i", rawText = "真实联调离线念头 #$i", revision = 1, createdAt = now + i, updatedAt = now + i, syncPending = true))
            store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "live-cap-$i", op = "upsert", revision = 1, updatedAt = now + i))
        }
        store.upsertTopicMember(TopicMemberEntity(id = "live-tm-1", topicId = "live-top-1", captureId = "live-cap-1", memberKind = "thought", createdAt = now + 8, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "topic_member", entityId = "live-tm-1", op = "upsert", revision = 1, updatedAt = now + 8))
        store.upsertAttempt(AttemptEntity(id = "live-att-1", captureId = "live-cap-1", step = "真实联调行动", state = "todo", revision = 1, createdAt = now + 9, updatedAt = now + 9, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "attempt", entityId = "live-att-1", op = "upsert", revision = 1, updatedAt = now + 9))
        store.upsertSchedule(ScheduleEntity(id = "live-sch-1", attemptId = "live-att-1", title = "真实联调日程", startsAt = now + 3600_000, endsAt = now + 7200_000, timezone = "Asia/Shanghai", revision = 1, createdAt = now + 10, updatedAt = now + 10, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "schedule", entityId = "live-sch-1", op = "upsert", revision = 1, updatedAt = now + 10))
        // 故意缺父依赖的 attempt：真实服务端应返回 skipped_dependency，客户端必须保留原文与队列
        store.upsertAttempt(AttemptEntity(id = "live-att-missing-parent", captureId = "nonexistent-parent-999", step = "缺少父念头的行动", state = "todo", revision = 1, createdAt = now + 11, updatedAt = now + 11, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "attempt", entityId = "live-att-missing-parent", op = "upsert", revision = 1, updatedAt = now + 11))

        val engine = SyncEngine(store, runtime)
        val pushOutcome = engine.runIncrementalSync(requireEnabledFlag = true)
        assertTrue("真实推送应成功，实际：${pushOutcome.message}", pushOutcome.ok)
        assertEquals(11, pushOutcome.pushed)
        assertEquals(1, pushOutcome.dependencyWaits)
        assertEquals(listOf("attempt:live-att-missing-parent"), store.getAllOutbox().map { "${it.entityType}:${it.entityId}" })
        assertEquals("dependency_wait", store.getOutboxEntry("attempt", "live-att-missing-parent")?.status)

        // 6. 在真实服务端再新增 205 条念头，用全新客户端 store 实测 201+ 分页 Pull 完整拉回
        for (i in 1..205) {
            val cRes = sessionApi.createCapture(CreateCaptureRequest("服务端分页样本 #$i"))
            assertTrue("创建样本 #$i 失败 HTTP ${cRes.code()}", cRes.isSuccessful)
        }
        val pullStore = InMemorySyncStore()
        val pullRuntime = FakeSyncRuntimePrefs(
            state = runtime.state.copy(lastPulledSeq = 0L),
            token = binding.secretToken,
            deviceId = "android_live_e2e_pull",
            deviceName = "Android 分页拉取验证",
        )
        val pullEngine = SyncEngine(pullStore, pullRuntime)
        val pullOutcome = pullEngine.runIncrementalSync(requireEnabledFlag = true)
        assertTrue("真实 201+ 分页拉取应成功，实际：${pullOutcome.message}", pullOutcome.ok)
        assertTrue("应拉回至少 212 条念头，实际 ${pullStore.getAllCaptures().size}", pullStore.getAllCaptures().size >= 212)
        assertTrue("topic_member 应已往返拉回", pullStore.getTopicMember("live-tm-1") != null)
        assertTrue("游标应可靠推进超过 200", pullRuntime.state.lastPulledSeq > 200L)

        // 7. 模拟错误工作空间头 -> 真实服务端返回 409，Android 立即暂停且保留数据
        val wrongWsRuntime = FakeSyncRuntimePrefs(
            state = runtime.state.copy(boundWorkspaceId = "ws_wrong_for_409_test", syncEnabled = true),
            token = binding.secretToken,
        )
        val wrongWsRes = SyncEngine(store, wrongWsRuntime).runIncrementalSync(requireEnabledFlag = true)
        assertFalse(wrongWsRes.ok)
        assertTrue("409 必须触发暂停，实际：${wrongWsRes.message}", wrongWsRes.paused)
        assertFalse(wrongWsRuntime.state.syncEnabled)
        assertEquals(1, store.getAllOutbox().size)

        // 8. 真实撤销该设备令牌 -> 服务端返回 401，Android 立即暂停且保留本地待上传队列
        val revokeReq = Request.Builder()
            .url("$baseUrl/api/settings/agent-tokens/${binding.tokenId}/revoke")
            .post("{}".toRequestBody("application/json".toMediaType()))
            .build()
        sessionClient.newCall(revokeReq).execute().use { resp ->
            assertTrue("撤销令牌失败 HTTP ${resp.code}", resp.isSuccessful)
        }
        val revokedRes = engine.runIncrementalSync(requireEnabledFlag = true)
        assertFalse(revokedRes.ok)
        assertTrue("撤销令牌 401 必须触发暂停，实际：${revokedRes.message}", revokedRes.paused)
        assertFalse(runtime.state.syncEnabled)
        assertEquals(1, store.getAllOutbox().size)
    }
}
