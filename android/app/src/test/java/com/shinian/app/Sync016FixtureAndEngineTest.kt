package com.shinian.app

import com.shinian.app.core.preferences.AppMode
import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.CaptureEntity
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.local.SyncConflictEntity
import com.shinian.app.data.local.SyncOutboxEntity
import com.shinian.app.data.local.SyncPendingRemoteEntity
import com.shinian.app.data.local.SyncRemoteExtraEntity
import com.shinian.app.data.local.TopicEntity
import com.shinian.app.data.local.TopicMemberEntity
import com.shinian.app.data.local.WorkspaceArchiveEntity
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.PairingRedeemRequest
import com.shinian.app.data.remote.PairingRedeemResponse
import com.shinian.app.data.remote.SyncPushRequest
import com.shinian.app.data.remote.SyncPushResponse
import com.shinian.app.data.remote.SyncStatusResponse
import com.shinian.app.data.sync.PairingCoordinator
import com.shinian.app.data.sync.SyncEngine
import com.shinian.app.data.sync.SyncProtocolPolicy
import com.shinian.app.data.sync.SyncRuntimePrefs
import com.shinian.app.data.sync.SyncRuntimeState
import com.shinian.app.data.sync.SyncStore
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

@Serializable
private data class Android016Fixture(
    val redeemRequest: PairingRedeemRequest,
    val redeemResponse: PairingRedeemResponse,
    val statusResponse: SyncStatusResponse,
    val pushRequest: SyncPushRequest,
    val pushResponse: SyncPushResponse,
    val expectedPendingKeys: List<String>,
)

/**
 * 严格对齐 Room SQL 语义的内存事务存储：用于端到端实测 SyncEngine 全套 0.1.6 协议保护。
 */
internal class InMemorySyncStore : SyncStore {
    private var captures = linkedMapOf<String, CaptureEntity>()
    private var topics = linkedMapOf<String, TopicEntity>()
    private var topicMembers = linkedMapOf<String, TopicMemberEntity>()
    private var attempts = linkedMapOf<String, AttemptEntity>()
    private var schedules = linkedMapOf<String, ScheduleEntity>()
    private var outbox = linkedMapOf<String, SyncOutboxEntity>() // key = entityType:entityId
    private var conflicts = linkedMapOf<String, SyncConflictEntity>()
    private var remoteExtras = linkedMapOf<String, SyncRemoteExtraEntity>()
    private var pendingRemote = linkedMapOf<String, SyncPendingRemoteEntity>()
    private var workspaceArchives = linkedMapOf<String, WorkspaceArchiveEntity>()
    private var seqGen = 0L

    override suspend fun <T> withTransaction(block: suspend () -> T): T {
        val snapCaptures = LinkedHashMap(captures)
        val snapTopics = LinkedHashMap(topics)
        val snapMembers = LinkedHashMap(topicMembers)
        val snapAttempts = LinkedHashMap(attempts)
        val snapSchedules = LinkedHashMap(schedules)
        val snapOutbox = LinkedHashMap(outbox)
        val snapConflicts = LinkedHashMap(conflicts)
        val snapExtras = LinkedHashMap(remoteExtras)
        val snapPending = LinkedHashMap(pendingRemote)
        val snapArchives = LinkedHashMap(workspaceArchives)
        val snapSeq = seqGen
        return try {
            block()
        } catch (t: Throwable) {
            captures = snapCaptures
            topics = snapTopics
            topicMembers = snapMembers
            attempts = snapAttempts
            schedules = snapSchedules
            outbox = snapOutbox
            conflicts = snapConflicts
            remoteExtras = snapExtras
            pendingRemote = snapPending
            workspaceArchives = snapArchives
            seqGen = snapSeq
            throw t
        }
    }

    override suspend fun getCapture(id: String): CaptureEntity? = captures[id]
    override suspend fun getAllCaptures(): List<CaptureEntity> = captures.values.toList()
    override suspend fun upsertCapture(entity: CaptureEntity) { captures[entity.id] = entity }
    override suspend fun deleteCapture(id: String) { captures.remove(id) }

    override suspend fun getTopic(id: String): TopicEntity? = topics[id]
    override suspend fun getAllTopics(): List<TopicEntity> = topics.values.toList()
    override suspend fun upsertTopic(entity: TopicEntity) { topics[entity.id] = entity }
    override suspend fun deleteTopic(id: String) { topics.remove(id) }

    override suspend fun getTopicMember(id: String): TopicMemberEntity? = topicMembers[id]
    override suspend fun getAllTopicMembers(): List<TopicMemberEntity> = topicMembers.values.toList()
    override suspend fun upsertTopicMember(entity: TopicMemberEntity) { topicMembers[entity.id] = entity }
    override suspend fun deleteTopicMember(id: String) { topicMembers.remove(id) }

    override suspend fun getAttempt(id: String): AttemptEntity? = attempts[id]
    override suspend fun getAllAttempts(): List<AttemptEntity> = attempts.values.toList()
    override suspend fun upsertAttempt(entity: AttemptEntity) { attempts[entity.id] = entity }
    override suspend fun deleteAttempt(id: String) { attempts.remove(id) }

    override suspend fun getSchedule(id: String): ScheduleEntity? = schedules[id]
    override suspend fun getAllSchedules(): List<ScheduleEntity> = schedules.values.toList()
    override suspend fun upsertSchedule(entity: ScheduleEntity) { schedules[entity.id] = entity }
    override suspend fun deleteSchedule(id: String) { schedules.remove(id) }

    override suspend fun getActionableOutbox(limit: Int): List<SyncOutboxEntity> =
        outbox.values
            .filter { it.status in setOf("pending", "retryable", "dependency_wait") }
            .sortedWith(
                compareBy<SyncOutboxEntity> {
                    when (it.status) {
                        "pending" -> 0
                        "retryable" -> 1
                        else -> 2
                    }
                }.thenBy { it.seq }
            )
            .take(limit)

    override suspend fun getAllOutbox(): List<SyncOutboxEntity> = outbox.values.sortedBy { it.seq }
    override suspend fun getOutboxEntry(entityType: String, entityId: String): SyncOutboxEntity? =
        outbox["$entityType:$entityId"]

    override suspend fun enqueueOutbox(item: SyncOutboxEntity) {
        seqGen += 1
        val assigned = item.copy(seq = if (item.seq > 0L) item.seq else seqGen)
        if (assigned.seq > seqGen) seqGen = assigned.seq
        outbox["${assigned.entityType}:${assigned.entityId}"] = assigned
    }

    override suspend fun removeOutbox(entityType: String, entityId: String) {
        outbox.remove("$entityType:$entityId")
    }

    override suspend fun removeOutboxIfSnapshotMatches(
        entityType: String,
        entityId: String,
        expectedSeq: Long,
        expectedOp: String,
        expectedRevision: Int,
    ): Int {
        val key = "$entityType:$entityId"
        val cur = outbox[key] ?: return 0
        if (cur.seq == expectedSeq && cur.op == expectedOp && cur.revision == expectedRevision) {
            outbox.remove(key)
            return 1
        }
        return 0
    }

    override suspend fun markOutboxOutcomeIfSnapshotMatches(
        entityType: String,
        entityId: String,
        expectedSeq: Long,
        expectedOp: String,
        expectedRevision: Int,
        status: String,
        failureCode: String?,
        failureMessage: String?,
        attemptedAt: Long,
    ): Int {
        val key = "$entityType:$entityId"
        val cur = outbox[key] ?: return 0
        if (cur.seq == expectedSeq && cur.op == expectedOp && cur.revision == expectedRevision) {
            outbox[key] = cur.copy(
                status = status,
                failureCode = failureCode,
                failureMessage = failureMessage,
                attemptCount = cur.attemptCount + 1,
                lastAttemptAt = attemptedAt,
            )
            return 1
        }
        return 0
    }

    override suspend fun resetFailedOutboxForRetry(): Int {
        var count = 0
        for ((k, v) in outbox.entries.toList()) {
            if (v.status in setOf("rejected", "dependency_wait", "retryable")) {
                outbox[k] = v.copy(status = "pending", failureCode = null, failureMessage = null)
                count += 1
            }
        }
        return count
    }

    override suspend fun getAllConflicts(): List<SyncConflictEntity> = conflicts.values.toList()
    override suspend fun insertConflict(conflict: SyncConflictEntity) { conflicts[conflict.id] = conflict }

    override suspend fun getRemoteExtra(entityKey: String): SyncRemoteExtraEntity? = remoteExtras[entityKey]
    override suspend fun upsertRemoteExtra(entity: SyncRemoteExtraEntity) { remoteExtras[entity.entityKey] = entity }
    override suspend fun deleteRemoteExtra(entityKey: String) { remoteExtras.remove(entityKey) }

    override suspend fun getAllPendingRemote(): List<SyncPendingRemoteEntity> =
        pendingRemote.values.sortedBy { it.seq }
    override suspend fun upsertPendingRemote(entity: SyncPendingRemoteEntity) { pendingRemote[entity.entityKey] = entity }
    override suspend fun deletePendingRemote(entityKey: String) { pendingRemote.remove(entityKey) }

    override suspend fun insertWorkspaceArchive(archive: WorkspaceArchiveEntity) { workspaceArchives[archive.id] = archive }
    override suspend fun getWorkspaceArchiveById(id: String): WorkspaceArchiveEntity? = workspaceArchives[id]
    override suspend fun getAllWorkspaceArchives(): List<WorkspaceArchiveEntity> = workspaceArchives.values.toList()
    override suspend fun markWorkspaceArchiveRestored(id: String) {
        workspaceArchives[id]?.let { workspaceArchives[id] = it.copy(restored = true) }
    }

    override suspend fun clearActiveWorkspaceTables() {
        schedules.clear()
        attempts.clear()
        topicMembers.clear()
        topics.clear()
        captures.clear()
        outbox.clear()
        remoteExtras.clear()
        pendingRemote.clear()
    }
}

internal class FakeSyncRuntimePrefs(
    var state: SyncRuntimeState,
    var token: String? = "shn_test_device_sync_token_0123456789abcdef",
    val deviceId: String = "android-test-device",
    val deviceName: String = "联调手机",
) : SyncRuntimePrefs {
    var pauseCount: Int = 0
    var lastStatus: String = "idle"
    var lastMessage: String = ""

    override suspend fun getStateSnapshot(): SyncRuntimeState = state
    override suspend fun getDecryptedSyncToken(): String? = token
    override suspend fun ensureDeviceIdentity(): Pair<String, String> = deviceId to deviceName

    override suspend fun updateSyncProgress(lastPulledSeq: Long?, status: String, message: String) {
        if (lastPulledSeq != null) {
            state = state.copy(lastPulledSeq = lastPulledSeq)
        }
        lastStatus = status
        lastMessage = message
    }

    override suspend fun pauseSyncWithReason(reason: String, lastPulledSeq: Long?) {
        pauseCount += 1
        state = state.copy(
            syncEnabled = false,
            syncPausedReason = reason,
            lastPulledSeq = lastPulledSeq ?: state.lastPulledSeq,
        )
        lastStatus = "paused"
        lastMessage = reason
    }

    override suspend fun clearSyncPausedReason() {
        state = state.copy(syncPausedReason = "")
    }

    override suspend fun bindWorkspaceOnExistingToken(
        serverUrl: String,
        workspaceId: String,
        accountId: String,
        rawToken: String,
        tokenId: String,
        tokenName: String,
    ) {
        token = rawToken
        state = state.copy(
            serverUrl = serverUrl,
            boundServerUrl = serverUrl,
            boundWorkspaceId = workspaceId,
            boundAccountId = accountId,
            boundTokenId = tokenId,
            boundTokenName = tokenName,
            syncPausedReason = "",
        )
    }
}

/**
 * 拾念 Android 0.1.6 同步保护、联调样例、离线保全、冲突幂等与工作空间隔离端到端单元测试。
 */
class Sync016FixtureAndEngineTest {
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

    private fun loadOfficialFixture(): Android016Fixture {
        val raw = javaClass.classLoader!!.getResourceAsStream("fixtures/android-0.1.6.json")!!
            .bufferedReader()
            .use { it.readText() }
        return ApiClientFactory.json.decodeFromString(raw)
    }

    private fun boundRuntime(wsId: String = "ws_mock", token: String = "shn_mock_only_no_server_accepts_this_example") =
        FakeSyncRuntimePrefs(
            state = SyncRuntimeState(
                appMode = AppMode.LINKED,
                serverUrl = baseUrl,
                accountId = "acc-owner",
                syncEnabled = true,
                boundServerUrl = baseUrl,
                boundWorkspaceId = wsId,
                boundAccountId = "acc-owner",
                bindingEpoch = 1L,
                lastPulledSeq = 0L,
                syncFirstConfirmDone = true,
            ),
            token = token,
        )

    private fun wsJsonResponse(body: String, wsId: String = "ws_mock", code: Int = 200): MockResponse =
        MockResponse()
            .setResponseCode(code)
            .addHeader("Content-Type", "application/json")
            .addHeader(SyncProtocolPolicy.WORKSPACE_HEADER, wsId)
            .setBody(body)

    /**
     * 验收 1：读取官方联调样例 `android-0.1.6.json`，完整走通配对码兑换 + 无 Cookie status 校验 +
     * 回包顺序与发包不同的混合批次推送，核对最终待同步键集合严格等于 expectedPendingKeys。
     */
    @Test
    fun fixture_android_0_1_6_redeem_status_and_out_of_order_push_matches_expectedPendingKeys() = runTest {
        val fixture = loadOfficialFixture()

        // 1. 配对码兑换（主人会话 Cookie，无 Bearer）+ 二次 status（仅新 Bearer + X-Shinian-Workspace-Id，无 Cookie）
        server.enqueue(
            wsJsonResponse(ApiClientFactory.json.encodeToString(fixture.redeemResponse), fixture.redeemResponse.workspaceId)
        )
        server.enqueue(
            wsJsonResponse(ApiClientFactory.json.encodeToString(fixture.statusResponse), fixture.statusResponse.workspaceId!!)
        )

        val ownerCookieJar = object : CookieJar {
            override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = Unit
            override fun loadForRequest(url: HttpUrl): List<Cookie> {
                if (url.encodedPath.contains("/api/agent/v1/")) return emptyList()
                return listOf(
                    Cookie.Builder().name("shinian_sid").value("owner_cookie_12345").domain(url.host).path("/").build()
                )
            }
        }
        val sessionApi = ApiClientFactory.createService(
            ApiClientFactory.createOkHttpClient(serverUrlProvider = { baseUrl }, cookieJar = ownerCookieJar)
        )
        val coordinator = PairingCoordinator()
        val binding = coordinator.redeemAndVerify(
            confirmedServerUrl = baseUrl,
            rawPairingCode = fixture.redeemRequest.code,
            deviceName = fixture.redeemRequest.deviceName,
            sessionApi = sessionApi,
        ).getOrThrow()

        assertEquals("ws_mock", binding.workspaceId)
        assertEquals(fixture.redeemResponse.secretToken, binding.secretToken)

        val redeemReq = server.takeRequest()
        assertEquals("/api/settings/sync/pairings/redeem", redeemReq.path)
        assertTrue(redeemReq.getHeader("Cookie").orEmpty().contains("shinian_sid=owner_cookie_12345"))
        assertNull(redeemReq.getHeader("Authorization"))
        assertFalse(redeemReq.path.orEmpty().contains(fixture.redeemRequest.code))

        val statusReq = server.takeRequest()
        assertEquals("/api/agent/v1/sync/status", statusReq.path)
        assertEquals("Bearer ${fixture.redeemResponse.secretToken}", statusReq.getHeader("Authorization"))
        assertEquals("ws_mock", statusReq.getHeader(SyncProtocolPolicy.WORKSPACE_HEADER))
        assertNull(statusReq.getHeader("Cookie"))

        // 2. 预置样例的 4 条变更到本地存储与队列，并执行 SyncEngine 推送（回包顺序与发包顺序不同）
        val store = InMemorySyncStore()
        val runtime = boundRuntime(wsId = binding.workspaceId, token = binding.secretToken)
        // capture:fixture-removed (delete)
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "fixture-removed", op = "delete", baseRevision = 2, revision = 2, updatedAt = 10))
        // attempt:fixture-attempt (upsert, 缺父依赖)
        store.upsertAttempt(AttemptEntity(id = "fixture-attempt", captureId = "fixture-absent-parent", step = "先找回父记录", state = "todo", revision = 1, createdAt = 10, updatedAt = 10, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "attempt", entityId = "fixture-attempt", op = "upsert", baseRevision = null, revision = 1, updatedAt = 10, payloadSnapshot = "先找回父记录"))
        // capture:fixture-new (upsert, 应确认)
        store.upsertCapture(CaptureEntity(id = "fixture-new", rawText = "这条应被确认", revision = 1, createdAt = 10, updatedAt = 10, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "fixture-new", op = "upsert", baseRevision = null, revision = 1, updatedAt = 10, payloadSnapshot = "这条应被确认"))
        // capture:fixture-invalid (upsert, 服务端将返回 rejected)
        store.upsertCapture(CaptureEntity(id = "fixture-invalid", rawText = "非法载荷样例原文", revision = 1, createdAt = 10, updatedAt = 10, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "fixture-invalid", op = "upsert", baseRevision = null, revision = 1, updatedAt = 10, payloadSnapshot = "非法载荷样例原文"))

        // Pull 返回空页 + Push 返回官方样例 pushResponse（乱序 itemResults）
        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}"""))
        server.enqueue(wsJsonResponse(ApiClientFactory.json.encodeToString(fixture.pushResponse)))

        val engine = SyncEngine(store, runtime)
        val result = engine.runIncrementalSync(requireEnabledFlag = true)

        assertTrue(result.ok)
        assertEquals(2, result.pushed) // fixture-new (applied) + fixture-removed (skipped_deleted)
        assertEquals(1, result.dependencyWaits)
        assertEquals(1, result.rejected)

        val remainingKeys = store.getAllOutbox().map { "${it.entityType}:${it.entityId}" }.sorted()
        assertEquals(fixture.expectedPendingKeys.sorted(), remainingKeys)
        assertEquals(false, store.getCapture("fixture-new")?.syncPending)
        assertEquals("先找回父记录", store.getAttempt("fixture-attempt")?.step)
        assertEquals("dependency_wait", store.getOutboxEntry("attempt", "fixture-attempt")?.status)
        assertEquals("非法载荷样例原文", store.getCapture("fixture-invalid")?.rawText)
        assertEquals("rejected", store.getOutboxEntry("capture", "fixture-invalid")?.status)
        assertEquals("sync_row_not_object", store.getOutboxEntry("capture", "fixture-invalid")?.failureCode)
    }

    /**
     * 验收 2：请求发出后、回执尚未返回前本地再编辑同一记录，旧回执不得清除新编辑！
     */
    @Test
    fun push_inFlightEdit_isNotClearedOrOverwrittenByOldReceipt() = runTest {
        val store = InMemorySyncStore()
        val runtime = boundRuntime()
        store.upsertCapture(CaptureEntity(id = "cap-inflight", rawText = "第一版文字", revision = 1, createdAt = 100, updatedAt = 100, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-inflight", op = "upsert", baseRevision = null, revision = 1, updatedAt = 100))

        val pushCallCount = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when {
                    request.path.orEmpty().startsWith("/api/agent/v1/sync/pull") ->
                        wsJsonResponse("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}""")
                    request.path.orEmpty().startsWith("/api/agent/v1/sync/push") -> {
                        val call = pushCallCount.incrementAndGet()
                        if (call == 1) {
                            // 模拟请求在途期间用户在手机上又编辑了同一条念头（写入 v2 和新 seq）
                            kotlinx.coroutines.runBlocking {
                                store.upsertCapture(
                                    CaptureEntity(id = "cap-inflight", rawText = "第二版在途新增文字", revision = 2, createdAt = 100, updatedAt = 200, syncPending = true)
                                )
                                store.enqueueOutbox(
                                    SyncOutboxEntity(entityType = "capture", entityId = "cap-inflight", op = "upsert", baseRevision = null, revision = 2, updatedAt = 200)
                                )
                            }
                        }
                        wsJsonResponse(
                            """{"applied":1,"skipped":0,"latestSeq":$call,"conflicts":[],"rejected":[],"itemResults":[{"entityType":"capture","entityId":"cap-inflight","status":"applied"}]}"""
                        )
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        val engine = SyncEngine(store, runtime)
        engine.runIncrementalSync(requireEnabledFlag = true)

        // 第一轮结束后：由于发送的是 v1 而本地已是 v2，绝不能清除 v2 队列，且 syncPending 仍为 true！
        val capAfterFirst = store.getCapture("cap-inflight")!!
        assertEquals("第二版在途新增文字", capAfterFirst.rawText)
        assertTrue(capAfterFirst.syncPending)
        val outboxAfterFirst = store.getOutboxEntry("capture", "cap-inflight")
        assertNotNull(outboxAfterFirst)
        assertEquals(2, outboxAfterFirst?.revision)

        // 第二轮再同步：v2 正常送出并清队
        val secondRes = engine.runIncrementalSync(requireEnabledFlag = true)
        assertTrue(secondRes.ok)
        assertEquals(1, secondRes.pushed)
        assertNull(store.getOutboxEntry("capture", "cap-inflight"))
        assertFalse(store.getCapture("cap-inflight")!!.syncPending)
    }

    /**
     * 验收 3：旧服务端缺少 itemResults[]、空响应、缺项、重复回包、状态矛盾、未知状态一律不误清队。
     */
    @Test
    fun push_legacyMissingItemResults_andAbnormalReceipts_neverMisclearOutbox() = runTest {
        val store = InMemorySyncStore()
        val runtime = boundRuntime()
        store.upsertCapture(CaptureEntity(id = "cap-a", rawText = "原文A", revision = 1, createdAt = 1, updatedAt = 1, syncPending = true))
        store.upsertCapture(CaptureEntity(id = "cap-b", rawText = "原文B", revision = 1, createdAt = 2, updatedAt = 2, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-a", op = "upsert", revision = 1, updatedAt = 1))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-b", op = "upsert", revision = 1, updatedAt = 2))

        // 场景 A：旧服务端不返回 itemResults[]，仅返回 applied=2
        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}"""))
        server.enqueue(wsJsonResponse("""{"applied":2,"skipped":0,"conflicts":[],"latestSeq":2}"""))

        val engine = SyncEngine(store, runtime)
        val legacyRes = engine.runIncrementalSync(requireEnabledFlag = true)
        assertFalse(legacyRes.ok)
        assertTrue(legacyRes.needsServerUpgrade)
        assertEquals(2, store.getAllOutbox().size)
        assertEquals("legacy_server_no_receipts", store.getOutboxEntry("capture", "cap-a")?.failureCode)
        assertTrue(store.getCapture("cap-a")!!.syncPending)

        // 场景 B：重复回包 + 缺项 + 未知状态 + 矛盾状态（upsert 收到 skipped_deleted）
        store.upsertCapture(CaptureEntity(id = "cap-c", rawText = "原文C", revision = 1, createdAt = 3, updatedAt = 3, syncPending = true))
        store.upsertCapture(CaptureEntity(id = "cap-d", rawText = "原文D", revision = 1, createdAt = 4, updatedAt = 4, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-c", op = "upsert", revision = 1, updatedAt = 3))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-d", op = "upsert", revision = 1, updatedAt = 4))

        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}"""))
        server.enqueue(
            wsJsonResponse(
                """
                {
                  "applied": 0,
                  "skipped": 0,
                  "latestSeq": 2,
                  "conflicts": [],
                  "rejected": [],
                  "itemResults": [
                    {"entityType":"capture","entityId":"cap-a","status":"applied"},
                    {"entityType":"capture","entityId":"cap-a","status":"applied"},
                    {"entityType":"capture","entityId":"cap-c","status":"skipped_deleted"},
                    {"entityType":"capture","entityId":"cap-d","status":"future_unknown_state"}
                  ]
                }
                """.trimIndent()
            )
        )
        val abnormalRes = engine.runIncrementalSync(requireEnabledFlag = true)
        assertFalse(abnormalRes.ok)
        assertEquals(4, abnormalRes.unconfirmed)
        assertEquals(4, store.getAllOutbox().size) // cap-a 重复、cap-b 缺项、cap-c 矛盾、cap-d 未知，全部保留！
    }

    /**
     * 验收 4：至少 10+ 离线记录（含 topic_member 不静默丢弃），被拒项不堵住后续合法记录，支持失败后重试。
     */
    @Test
    fun push_12OfflineRecordsIncludingTopicMember_failedItemDoesNotBlockAndCanRetry() = runTest {
        val store = InMemorySyncStore()
        val runtime = boundRuntime()

        // 12 条离线记录：1 topic + 8 captures (含 1 条将被拒绝) + 1 topic_member + 1 attempt + 1 schedule
        store.upsertTopic(TopicEntity(id = "top-1", title = "嵌入式学习", revision = 1, createdAt = 1, updatedAt = 1, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "topic", entityId = "top-1", op = "upsert", revision = 1, updatedAt = 1))

        for (i in 1..7) {
            store.upsertCapture(CaptureEntity(id = "cap-$i", rawText = "离线念头 #$i", revision = 1, createdAt = i.toLong(), updatedAt = i.toLong(), syncPending = true))
            store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-$i", op = "upsert", revision = 1, updatedAt = i.toLong()))
        }
        store.upsertCapture(CaptureEntity(id = "cap-bad", rawText = "会被拒的草稿原文", revision = 1, createdAt = 8, updatedAt = 8, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-bad", op = "upsert", revision = 1, updatedAt = 8))

        store.upsertTopicMember(TopicMemberEntity(id = "tm-1", topicId = "top-1", captureId = "cap-1", memberKind = "thought", createdAt = 9, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "topic_member", entityId = "tm-1", op = "upsert", revision = 1, updatedAt = 9))

        store.upsertAttempt(AttemptEntity(id = "att-1", captureId = "cap-1", step = "跑通逻辑分析仪", state = "todo", revision = 1, createdAt = 10, updatedAt = 10, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "attempt", entityId = "att-1", op = "upsert", revision = 1, updatedAt = 10))

        store.upsertSchedule(ScheduleEntity(id = "sch-1", attemptId = "att-1", title = "调试 STM32", startsAt = 1000, endsAt = 2000, timezone = "Asia/Shanghai", revision = 1, createdAt = 11, updatedAt = 11, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "schedule", entityId = "sch-1", op = "upsert", revision = 1, updatedAt = 11))

        val validResultsJson = listOf(
            "topic" to "top-1",
            "capture" to "cap-1", "capture" to "cap-2", "capture" to "cap-3", "capture" to "cap-4",
            "capture" to "cap-5", "capture" to "cap-6", "capture" to "cap-7",
            "topic_member" to "tm-1",
            "attempt" to "att-1",
            "schedule" to "sch-1",
        ).joinToString(",") { (t, id) -> """{"entityType":"$t","entityId":"$id","status":"applied"}""" }

        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}"""))
        server.enqueue(
            wsJsonResponse(
                """
                {
                  "applied": 11,
                  "skipped": 1,
                  "latestSeq": 11,
                  "conflicts": [],
                  "rejected": [{"entityType":"capture","entityId":"cap-bad","code":"validation_failed","message":"内容校验未通过"}],
                  "itemResults": [
                    $validResultsJson,
                    {"entityType":"capture","entityId":"cap-bad","status":"rejected","code":"validation_failed"}
                  ]
                }
                """.trimIndent()
            )
        )

        val engine = SyncEngine(store, runtime)
        val res1 = engine.runIncrementalSync(requireEnabledFlag = true)
        assertTrue(res1.ok)
        assertEquals(11, res1.pushed)
        assertEquals(1, res1.rejected)

        server.takeRequest() // pull
        val pushReq1 = server.takeRequest()
        val sentBody1 = ApiClientFactory.json.parseToJsonElement(pushReq1.body.readUtf8()).jsonObject
        val sentTypes = sentBody1["changes"]!!.jsonArray.map {
            "${it.jsonObject["entityType"]!!.jsonPrimitive.content}:${it.jsonObject["entityId"]!!.jsonPrimitive.content}"
        }
        // 验证 topic_member 已被真实推送且按父->子顺序排在 topic 和 capture 之后！
        assertTrue("topic_member:tm-1" in sentTypes)
        assertTrue(sentTypes.indexOf("topic:top-1") < sentTypes.indexOf("topic_member:tm-1"))
        assertTrue(sentTypes.indexOf("capture:cap-1") < sentTypes.indexOf("topic_member:tm-1"))
        assertTrue(sentTypes.indexOf("attempt:att-1") < sentTypes.indexOf("schedule:sch-1"))
        assertFalse(store.getTopicMember("tm-1")!!.syncPending)

        // 队列仅剩被拒项，随后新增 cap-next 不被堵死
        assertEquals(listOf("capture:cap-bad"), store.getAllOutbox().map { "${it.entityType}:${it.entityId}" })
        store.upsertCapture(CaptureEntity(id = "cap-next", rawText = "后续新念头", revision = 1, createdAt = 20, updatedAt = 20, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-next", op = "upsert", revision = 1, updatedAt = 20))

        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}"""))
        server.enqueue(wsJsonResponse("""{"applied":1,"skipped":0,"latestSeq":12,"conflicts":[],"rejected":[],"itemResults":[{"entityType":"capture","entityId":"cap-next","status":"applied"}]}"""))
        val res2 = engine.runIncrementalSync(requireEnabledFlag = true)
        assertTrue("期望第 2 轮同步成功，实际：${res2.message}", res2.ok)
        assertEquals(1, res2.pushed)
        server.takeRequest()
        val pushReq2 = server.takeRequest()
        assertFalse(pushReq2.body.readUtf8().contains("cap-bad")) // 已被拒绝的项不会堵住下一轮正常提交

        // 用户手动点击重试失败项后，cap-bad 重新发送并成功确认
        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}"""))
        server.enqueue(wsJsonResponse("""{"applied":1,"skipped":0,"latestSeq":13,"conflicts":[],"rejected":[],"itemResults":[{"entityType":"capture","entityId":"cap-bad","status":"applied"}]}"""))
        val retryRes = engine.retryFailedOutboxAndSync()
        assertTrue("期望重试失败项成功，实际：${retryRes.message}", retryRes.ok)
        assertEquals(1, retryRes.pushed)
        assertTrue(store.getAllOutbox().isEmpty())
    }

    /**
     * 验收 5：未建模云端字段透传，手机修改后 Push 绝不以 null 覆盖云端字段！
     */
    @Test
    fun push_preservesUnmodeledRemoteFields_noNullOverwrite() = runTest {
        val store = InMemorySyncStore()
        val runtime = boundRuntime()

        // 1. Pull 云端带扩展字段的 topic（next_attempt_id）与 schedule（description / plan_id / plan_step_id）
        val pullJson = """
            {
              "changes": [
                {
                  "seq": 1, "entityType": "topic", "entityId": "top-ext", "op": "upsert", "revision": 3, "updatedAt": 1000,
                  "data": {
                    "id": "top-ext", "title": "云端主题", "exploring_question": "Q1", "continue_note": null,
                    "next_attempt_id": "att_cloud_99", "next_attempt_cleared_reason": "manual_pin",
                    "revision": 3, "archived_at": null, "created_at": 500, "updated_at": 1000, "description": "简介", "category": "tech"
                  }
                },
                {
                  "seq": 2, "entityType": "schedule", "entityId": "sch-ext", "op": "upsert", "revision": 2, "updatedAt": 1001,
                  "data": {
                    "id": "sch-ext", "attempt_id": null, "title": "云端日程", "description": "云端详细计划说明",
                    "category": "study", "all_day": 0, "location": "图书馆", "source": "plan", "topic_id": "top-ext",
                    "plan_id": "plan_77", "plan_step_id": "step_3", "protected": 1, "recurrence_json": null,
                    "starts_at": 5000, "ends_at": 8000, "timezone": "Asia/Shanghai", "note": "旧备注", "status": "active",
                    "revision": 2, "created_at": 600, "updated_at": 1001, "cancelled_at": null
                  }
                }
              ],
              "nextCursor": 2, "latestSeq": 2, "hasMore": false
            }
        """.trimIndent()
        server.enqueue(wsJsonResponse(pullJson))

        val engine = SyncEngine(store, runtime)
        assertTrue(engine.runIncrementalSync(requireEnabledFlag = true).ok)
        server.takeRequest()

        // 2. 手机修改 topic.title 与 schedule.note 后再 Push
        val t = store.getTopic("top-ext")!!
        store.upsertTopic(t.copy(title = "手机改过的主题", revision = 4, updatedAt = 2000, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "topic", entityId = "top-ext", op = "upsert", baseRevision = 3, revision = 4, updatedAt = 2000))

        val s = store.getSchedule("sch-ext")!!
        store.upsertSchedule(s.copy(note = "手机改过的备注", revision = 3, updatedAt = 2001, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "schedule", entityId = "sch-ext", op = "upsert", baseRevision = 2, revision = 3, updatedAt = 2001))

        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":2,"latestSeq":2,"hasMore":false}"""))
        server.enqueue(
            wsJsonResponse(
                """{"applied":2,"skipped":0,"latestSeq":4,"conflicts":[],"rejected":[],"itemResults":[{"entityType":"topic","entityId":"top-ext","status":"applied"},{"entityType":"schedule","entityId":"sch-ext","status":"applied"}]}"""
            )
        )
        assertTrue(engine.runIncrementalSync(requireEnabledFlag = true).ok)
        server.takeRequest() // pull
        val pushBody = ApiClientFactory.json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        val changes = pushBody["changes"]!!.jsonArray
        val topicData = changes.first { it.jsonObject["entityType"]!!.jsonPrimitive.content == "topic" }.jsonObject["data"]!!.jsonObject
        val schedData = changes.first { it.jsonObject["entityType"]!!.jsonPrimitive.content == "schedule" }.jsonObject["data"]!!.jsonObject

        assertEquals("手机改过的主题", topicData["title"]!!.jsonPrimitive.content)
        assertEquals("att_cloud_99", topicData["next_attempt_id"]!!.jsonPrimitive.content)
        assertEquals("manual_pin", topicData["next_attempt_cleared_reason"]!!.jsonPrimitive.content)

        assertEquals("手机改过的备注", schedData["note"]!!.jsonPrimitive.content)
        assertEquals("云端详细计划说明", schedData["description"]!!.jsonPrimitive.content)
        assertEquals("plan_77", schedData["plan_id"]!!.jsonPrimitive.content)
        assertEquals("step_3", schedData["plan_step_id"]!!.jsonPrimitive.content)
    }

    /**
     * 验收 6：201+ 条分页拉取、空页跳号拦截、已提交游标断点续传、缺父暂存待父到达后自动补写。
     */
    @Test
    fun pull_250Items_paginatesAtomically_blocksCursorJump_andReplaysPendingParent() = runTest {
        val store = InMemorySyncStore()
        val runtime = boundRuntime()

        // 第 1 页：200 条（其中第 1 条是父尚未到达的 attempt，测试缺父暂存；后 199 条是 capture）
        val page1Items = buildString {
            append(
                """{"seq":1,"entityType":"attempt","entityId":"att-deferred","op":"upsert","revision":1,"updatedAt":1,"data":{"id":"att-deferred","capture_id":"cap-page2-parent","step":"等第2页父念头到达","state":"todo","revision":1,"created_at":1,"updated_at":1}}"""
            )
            for (seq in 2..200) {
                append(",")
                append(
                    """{"seq":$seq,"entityType":"capture","entityId":"cap-p-$seq","op":"upsert","revision":1,"updatedAt":$seq,"data":{"id":"cap-p-$seq","raw_text":"分页念头 #$seq","kind":"thought","revision":1,"created_at":$seq,"updated_at":$seq}}"""
                )
            }
        }
        // 第 2 页先模拟恶意/异常空页跳号（changes=[] 却 nextCursor=250），必须被拦截！
        server.enqueue(wsJsonResponse("""{"changes":[$page1Items],"nextCursor":200,"latestSeq":250,"hasMore":true}"""))
        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":250,"latestSeq":250,"hasMore":false}"""))

        val engine = SyncEngine(store, runtime)
        val firstRes = engine.runIncrementalSync(requireEnabledFlag = true)
        assertFalse(firstRes.ok)
        assertTrue(firstRes.needsServerUpgrade)
        // 第 1 页已原子提交，游标可靠停在 200，绝不跳到 250！
        assertEquals(200L, runtime.state.lastPulledSeq)
        assertEquals(199, store.getAllCaptures().size)
        assertEquals(1, store.getAllPendingRemote().size)
        assertNull(store.getAttempt("att-deferred"))

        // 恢复正常第 2 页（seq 201..250，含父念头 cap-page2-parent），从 cursor=200 断点续传
        val page2Items = buildString {
            append(
                """{"seq":201,"entityType":"capture","entityId":"cap-page2-parent","op":"upsert","revision":1,"updatedAt":201,"data":{"id":"cap-page2-parent","raw_text":"第2页到达的父念头","kind":"thought","revision":1,"created_at":201,"updated_at":201}}"""
            )
            for (seq in 202..250) {
                append(",")
                append(
                    """{"seq":$seq,"entityType":"capture","entityId":"cap-p-$seq","op":"upsert","revision":1,"updatedAt":$seq,"data":{"id":"cap-p-$seq","raw_text":"分页念头 #$seq","kind":"thought","revision":1,"created_at":$seq,"updated_at":$seq}}"""
                )
            }
        }
        server.enqueue(wsJsonResponse("""{"changes":[$page2Items],"nextCursor":250,"latestSeq":250,"hasMore":false}"""))

        val resumeRes = engine.runIncrementalSync(requireEnabledFlag = true)
        assertTrue(resumeRes.ok)
        assertEquals(250L, runtime.state.lastPulledSeq)
        assertEquals(249, store.getAllCaptures().size) // 199 + 50
        assertEquals("等第2页父念头到达", store.getAttempt("att-deferred")?.step) // 缺父暂存自动补写！
        assertTrue(store.getAllPendingRemote().isEmpty())
    }

    /**
     * 验收 7：Push 冲突（content / remote-deleted）、Pull 更新冲突与 Pull 远端删除冲突全实体保全，且重复同步不产生重复副本。
     */
    @Test
    fun conflicts_preservedOnPushPullAndRemoteDelete_andIdempotentOnRepeat() = runTest {
        val store = InMemorySyncStore()
        val runtime = boundRuntime()

        // 1. 本地有待同步修改的 capture（遇到远端删除）与 schedule（遇到远端更新）
        store.upsertCapture(CaptureEntity(id = "cap-rdel", rawText = "本机辛辛苦苦写的长文", revision = 2, createdAt = 10, updatedAt = 20, baseRevision = 1, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-rdel", op = "upsert", baseRevision = 1, revision = 2, updatedAt = 20))

        store.upsertSchedule(ScheduleEntity(id = "sch-conf", title = "本机改的日程", startsAt = 1000, endsAt = 2000, timezone = "Asia/Shanghai", note = "本机备注", revision = 2, createdAt = 10, updatedAt = 20, baseRevision = 1, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "schedule", entityId = "sch-conf", op = "upsert", baseRevision = 1, revision = 2, updatedAt = 20))

        // Pull 返回：cap-rdel 被云端删除，sch-conf 被云端更新至 v3
        val pullConflictJson = """
            {
              "changes": [
                {"seq":1,"entityType":"capture","entityId":"cap-rdel","op":"delete","revision":2,"updatedAt":30,"data":null},
                {"seq":2,"entityType":"schedule","entityId":"sch-conf","op":"upsert","revision":3,"updatedAt":30,"data":{"id":"sch-conf","title":"云端新版日程","starts_at":3000,"ends_at":4000,"timezone":"Asia/Shanghai","note":"云端备注","status":"active","revision":3,"created_at":10,"updated_at":30}}
              ],
              "nextCursor":2,"latestSeq":2,"hasMore":false
            }
        """.trimIndent()
        server.enqueue(wsJsonResponse(pullConflictJson))

        val engine = SyncEngine(store, runtime)
        val res1 = engine.runIncrementalSync(requireEnabledFlag = true)
        assertTrue(res1.ok)
        assertEquals(2, res1.conflicts)

        // 核对两项本地原文均已完整保存在冲突记录和独立冲突副本中
        val conflicts = store.getAllConflicts()
        assertEquals(2, conflicts.size)
        val delConf = conflicts.first { it.entityId == "cap-rdel" }
        assertEquals("pull-remote-delete", delConf.conflictKind)
        assertEquals("本机辛辛苦苦写的长文", delConf.localSnapshot)
        assertNotNull(store.getCapture(delConf.conflictCopyId!!))

        val schConf = conflicts.first { it.entityId == "sch-conf" }
        assertEquals("pull-conflict", schConf.conflictKind)
        assertTrue(schConf.localSnapshot.orEmpty().contains("本机改的日程"))
        assertTrue(schConf.remoteSnapshot.orEmpty().contains("云端新版日程"))
        assertEquals("云端新版日程", store.getSchedule("sch-conf")?.title)

        // 2. Push content + remote-deleted 冲突，并重复触发验证幂等不重复生副本
        store.upsertCapture(CaptureEntity(id = "cap-push-c", rawText = "本机推送版本", revision = 2, createdAt = 10, updatedAt = 40, baseRevision = 1, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-push-c", op = "upsert", baseRevision = 1, revision = 2, updatedAt = 40))

        val pushConfResp = """
            {
              "applied": 0, "skipped": 0, "latestSeq": 5, "rejected": [],
              "conflicts": [{
                "entityType": "capture", "entityId": "cap-push-c", "localRevision": 2, "remoteRevision": 4, "kind": "content",
                "reason": "云端已更新至 v4",
                "remoteData": {"id":"cap-push-c","raw_text":"云端v4内容","kind":"thought","revision":4,"created_at":10,"updated_at":50}
              }],
              "itemResults": [{"entityType":"capture","entityId":"cap-push-c","status":"conflict"}]
            }
        """.trimIndent()
        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":2,"latestSeq":2,"hasMore":false}"""))
        server.enqueue(wsJsonResponse(pushConfResp))
        assertTrue(engine.runIncrementalSync(requireEnabledFlag = true).ok)
        val countAfterFirst = store.getAllConflicts().size
        val copyCountAfterFirst = store.getAllCaptures().count { it.id.startsWith("cap-conflict-") }
        assertEquals(3, countAfterFirst)
        assertEquals(3, copyCountAfterFirst)

        // 模拟重复推送同样修订冲突，绝不生成重复冲突副本
        store.upsertCapture(CaptureEntity(id = "cap-push-c", rawText = "本机推送版本", revision = 2, createdAt = 10, updatedAt = 40, baseRevision = 1, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-push-c", op = "upsert", baseRevision = 1, revision = 2, updatedAt = 40))
        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":2,"latestSeq":2,"hasMore":false}"""))
        server.enqueue(wsJsonResponse(pushConfResp))
        assertTrue(engine.runIncrementalSync(requireEnabledFlag = true).ok)
        assertEquals(countAfterFirst, store.getAllConflicts().size)
        assertEquals(copyCountAfterFirst, store.getAllCaptures().count { it.id.startsWith("cap-conflict-") })

        // 3. Push remote-deleted 冲突（云端已删且 remoteData=null，必须完整保全本地未上传原文与冲突副本）
        store.upsertCapture(CaptureEntity(id = "cap-push-rdel", rawText = "推送时云端已删除但本机改过的原文", revision = 3, createdAt = 10, updatedAt = 60, baseRevision = 1, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-push-rdel", op = "upsert", baseRevision = 1, revision = 3, updatedAt = 60))
        val pushRemoteDelResp = """
            {
              "applied": 0, "skipped": 0, "latestSeq": 6, "rejected": [],
              "conflicts": [{
                "entityType": "capture", "entityId": "cap-push-rdel", "localRevision": 3, "remoteRevision": 4, "kind": "remote-deleted",
                "reason": "云端已删除该记录",
                "remoteData": null
              }],
              "itemResults": [{"entityType":"capture","entityId":"cap-push-rdel","status":"conflict"}]
            }
        """.trimIndent()
        server.enqueue(wsJsonResponse("""{"changes":[],"nextCursor":2,"latestSeq":2,"hasMore":false}"""))
        server.enqueue(wsJsonResponse(pushRemoteDelResp))
        val rdelRes = engine.runIncrementalSync(requireEnabledFlag = true)
        assertTrue(rdelRes.ok)
        assertEquals(1, rdelRes.conflicts)
        val rdelConf = store.getAllConflicts().first { it.entityId == "cap-push-rdel" }
        assertEquals("remote-deleted", rdelConf.conflictKind)
        assertEquals("推送时云端已删除但本机改过的原文", rdelConf.localSnapshot)
        val rdelCopy = store.getCapture(rdelConf.conflictCopyId!!)
        assertNotNull(rdelCopy)
        assertTrue(rdelCopy!!.rawText.contains("推送时云端已删除但本机改过的原文"))
        assertNull(store.getOutboxEntry("capture", "cap-push-rdel"))
    }

    /**
     * 验收 8：401（撤销）、403（权限不足）、409（工作空间不匹配）、缺响应头或工作空间头不匹配均立即暂停自动同步并保留全部数据与队列。
     */
    @Test
    fun authAndWorkspaceErrors_pauseSyncImmediatelyAndPreserveLocalData() = runTest {
        val scenarios = listOf(
            MockResponse().setResponseCode(401).setBody("""{"error":"revoked","message":"令牌已撤销"}"""),
            MockResponse().setResponseCode(403).setBody("""{"error":"forbidden","message":"缺少写权限"}"""),
            MockResponse().setResponseCode(409).setBody("""{"error":"workspace_mismatch","message":"工作空间标识不匹配"}"""),
            // 200 但缺失 X-Shinian-Workspace-Id 响应头
            MockResponse().setResponseCode(200).setBody("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}"""),
            // 200 但返回了别的工作空间头
            wsJsonResponse("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}""", wsId = "ws_evil_other"),
        )

        for (resp in scenarios) {
            val store = InMemorySyncStore()
            val runtime = boundRuntime(wsId = "ws_expected")
            runtime.state = runtime.state.copy(lastPulledSeq = 18L)
            store.upsertCapture(CaptureEntity(id = "cap-keep", rawText = "绝不能丢的离线稿", revision = 1, createdAt = 1, updatedAt = 1, syncPending = true))
            store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-keep", op = "upsert", revision = 1, updatedAt = 1))

            server.enqueue(resp)
            val res = SyncEngine(store, runtime).runIncrementalSync(requireEnabledFlag = true)

            assertFalse(res.ok)
            assertTrue("应立即暂停：$res", res.paused)
            assertFalse(runtime.state.syncEnabled)
            assertTrue(runtime.state.syncPausedReason.isNotBlank())
            assertEquals(1, runtime.pauseCount)
            assertEquals(18L, runtime.state.lastPulledSeq)
            assertEquals("绝不能丢的离线稿", store.getCapture("cap-keep")?.rawText)
            assertEquals(1, store.getAllOutbox().size)
        }
    }

    /**
     * 验收 9：切换工作空间归档旧草稿、阻止旧 bindingEpoch 响应落库、且旧草稿可完整取回。
     */
    @Test
    fun workspaceSwitch_rejectsStaleEpoch_archivesOldDrafts_andRestoresCleanly() = runTest {
        val store = InMemorySyncStore()
        val runtime = boundRuntime(wsId = "ws_old")
        store.upsertTopic(TopicEntity(id = "top-old", title = "旧工作空间主题", revision = 1, createdAt = 1, updatedAt = 1, syncPending = true))
        store.upsertCapture(CaptureEntity(id = "cap-old", rawText = "旧工作空间珍贵草稿", revision = 1, createdAt = 2, updatedAt = 2, syncPending = true))
        store.upsertTopicMember(TopicMemberEntity(id = "tm-old", topicId = "top-old", captureId = "cap-old", memberKind = "thought", createdAt = 3, syncPending = true))
        store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "cap-old", op = "upsert", revision = 1, updatedAt = 2))

        // 1. 模拟在途拉取期间发生了切换（bindingEpoch 递增），旧响应严禁落库！
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                runtime.state = runtime.state.copy(bindingEpoch = runtime.state.bindingEpoch + 1L, boundWorkspaceId = "ws_new")
                return wsJsonResponse(
                    """{"changes":[{"seq":1,"entityType":"capture","entityId":"cap-from-old-server","op":"upsert","revision":1,"updatedAt":9,"data":{"id":"cap-from-old-server","raw_text":"旧服幽灵数据","kind":"thought","revision":1,"created_at":9,"updated_at":9}}],"nextCursor":1,"latestSeq":1,"hasMore":false}""",
                    wsId = "ws_old",
                )
            }
        }
        val engine = SyncEngine(store, runtime)
        val staleRes = engine.runIncrementalSync(requireEnabledFlag = true)
        assertFalse(staleRes.ok)
        assertNull(store.getCapture("cap-from-old-server"))
        assertEquals(0L, runtime.state.lastPulledSeq)

        // 2. 切换隔离归档旧工作空间草稿
        val archive = engine.archiveAndResetWorkspaceIfNeeded(
            oldServerUrl = baseUrl,
            oldAccountId = "acc-old",
            oldWorkspaceId = "ws_old",
            reason = "切换服务器前自动隔离",
        )
        assertNotNull(archive)
        assertEquals(3, archive!!.recordCount)
        assertTrue(store.getAllCaptures().isEmpty())
        assertTrue(store.getAllTopics().isEmpty())
        assertTrue(store.getAllOutbox().isEmpty())

        // 3. 在新工作空间一键取回旧草稿（且即使存在同 ID 记录也安全不冲突）
        store.upsertCapture(CaptureEntity(id = "cap-old", rawText = "新工作空间同名 ID 记录", revision = 1, createdAt = 100, updatedAt = 100, syncPending = false))
        val restoredCount = engine.restoreWorkspaceArchive(archive.id).getOrThrow()
        assertEquals(3, restoredCount)
        val allCaptures = store.getAllCaptures()
        assertEquals(2, allCaptures.size)
        assertTrue(allCaptures.any { it.rawText == "旧工作空间珍贵草稿" && it.syncPending })
        assertTrue(allCaptures.any { it.rawText == "新工作空间同名 ID 记录" })
        assertEquals(3, store.getAllOutbox().size)
    }

    /**
     * 验收 10：无网重启保留全部队列与原文，恢复网络后完整补传；同时验证进程内互斥防重入。
     */
    @Test
    fun offlineRestart_preservesQueue_andMutexPreventsConcurrentReentry() = runTest {
        val store = InMemorySyncStore()
        // 先指向不可达端口模拟断网
        val runtime = FakeSyncRuntimePrefs(
            state = SyncRuntimeState(
                appMode = AppMode.LINKED,
                serverUrl = "http://127.0.0.1:1",
                boundServerUrl = "http://127.0.0.1:1",
                boundWorkspaceId = "ws_mock",
                syncEnabled = true,
                bindingEpoch = 1L,
                syncFirstConfirmDone = true,
            )
        )
        for (i in 1..10) {
            store.upsertCapture(CaptureEntity(id = "off-$i", rawText = "断网日记 #$i", revision = 1, createdAt = i.toLong(), updatedAt = i.toLong(), syncPending = true))
            store.enqueueOutbox(SyncOutboxEntity(entityType = "capture", entityId = "off-$i", op = "upsert", revision = 1, updatedAt = i.toLong()))
        }

        val offlineEngine = SyncEngine(store, runtime)
        val failRes = offlineEngine.runIncrementalSync(requireEnabledFlag = true)
        assertFalse(failRes.ok)
        assertFalse(failRes.paused) // 普通网络断网不永久暂停
        assertEquals(10, store.getAllOutbox().size)

        // 模拟 App 重启（全新 SyncEngine 实例挂载同一持久化 store，网络恢复）
        runtime.state = runtime.state.copy(serverUrl = baseUrl, boundServerUrl = baseUrl)
        val restartedEngine = SyncEngine(store, runtime)

        val itemResults = (1..10).joinToString(",") { i -> """{"entityType":"capture","entityId":"off-$i","status":"applied"}""" }
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path.orEmpty().startsWith("/api/agent/v1/sync/pull")) {
                    Thread.sleep(150)
                    return wsJsonResponse("""{"changes":[],"nextCursor":0,"latestSeq":0,"hasMore":false}""")
                }
                return wsJsonResponse("""{"applied":10,"skipped":0,"latestSeq":10,"conflicts":[],"rejected":[],"itemResults":[$itemResults]}""")
            }
        }

        // 并发发起两次同步：第二次必须被 Mutex 拒绝（busy = true），第一次顺利送完 10 条
        val firstJob = async { restartedEngine.runIncrementalSync(requireEnabledFlag = true) }
        delay(35)
        val secondRes = restartedEngine.runIncrementalSync(requireEnabledFlag = true)
        val firstRes = firstJob.await()

        assertTrue(secondRes.busy)
        assertTrue(firstRes.ok)
        assertEquals(10, firstRes.pushed)
        assertTrue(store.getAllOutbox().isEmpty())
    }
}
