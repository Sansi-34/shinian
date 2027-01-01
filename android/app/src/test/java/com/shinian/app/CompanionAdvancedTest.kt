package com.shinian.app

import com.shinian.app.data.local.PersonalMemoryEntity
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.CommitDailyPlanItemDto
import com.shinian.app.data.remote.CommitDailyPlanRequestDto
import com.shinian.app.data.remote.ConfirmMemoryCandidateRequestDto
import com.shinian.app.data.remote.CreateConversationRequestDto
import com.shinian.app.data.remote.ProposeDailyPlanRequestDto
import com.shinian.app.data.remote.RevisionBodyRequestDto
import com.shinian.app.data.remote.UpdateMemorySettingsRequestDto
import com.shinian.app.data.repository.CompanionRepository
import com.shinian.app.data.repository.MemoryKind
import com.shinian.app.data.repository.MemoryRepository
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class CompanionAdvancedTest {
    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun parseDailyPlanProposalJson_handlesMarkdownFenceAndNormalizesFields() {
        val raw = """
            好的，这是为你生成的规划：
            ```json
            {
              "summary": "先攻克核心架构，傍晚留出运动时间",
              "requirements": [
                {"title": "完成 Android AI 进阶", "detail": "多会话+排程+记忆", "priority": "high"}
              ],
              "items": [
                {
                  "title": "编写 CompanionViewModel 与界面",
                  "bucket": "上午",
                  "priority": "P0",
                  "estimatedMinutes": 60,
                  "why": "精力最充沛",
                  "suggestedStartTime": "09:30",
                  "suggestedEndTime": "10:30"
                },
                {
                  "title": "整理零散笔记",
                  "priority": "low",
                  "suggestedStartTime": "invalid",
                  "suggestedEndTime": ""
                }
              ]
            }
            ```
        """.trimIndent()

        val parsed = CompanionRepository.parseDailyPlanProposalJson(
            rawContent = raw,
            dateKey = "2026-12-31",
            weekday = "周四",
            timezone = "Asia/Shanghai",
            modelId = "deepseek-chat",
            durationMs = 420L,
            defaultFocusMinutes = 45,
        )

        assertEquals("先攻克核心架构，傍晚留出运动时间", parsed.summary)
        assertEquals(1, parsed.requirements.size)
        assertEquals("P0", parsed.requirements[0].priority)
        assertEquals(2, parsed.items.size)

        val first = parsed.items[0]
        assertEquals("morning", first.bucket)
        assertEquals("P0", first.priority)
        assertEquals("09:30", first.suggestedStartTime)
        assertEquals("10:30", first.suggestedEndTime)
        assertTrue(first.scheduleByDefault)

        val second = parsed.items[1]
        assertEquals("P2", second.priority)
        assertEquals(45, second.estimatedMinutes)
        assertNull(second.suggestedStartTime)
        assertFalse(second.scheduleByDefault)
    }

    @Test
    fun buildMemoryPromptBlock_onlyIncludesActiveEnabledMemories() {
        val list = listOf(
            PersonalMemoryEntity(
                id = "m1",
                kind = MemoryKind.PREFERENCE.key,
                title = "专注时段",
                content = "清晨 8 点到 10 点适合写底层代码",
                status = "active",
                enabled = true,
                createdAt = 1000,
                updatedAt = 1000,
            ),
            PersonalMemoryEntity(
                id = "m2",
                kind = MemoryKind.GOAL.key,
                content = "待确认候选：准备秋招算法",
                status = "candidate",
                enabled = false,
                createdAt = 2000,
                updatedAt = 2000,
            ),
            PersonalMemoryEntity(
                id = "m3",
                kind = MemoryKind.INTEREST.key,
                content = "已停用记忆：周末打羽毛球",
                status = "disabled",
                enabled = false,
                createdAt = 3000,
                updatedAt = 3000,
            ),
        )

        val prompt = MemoryRepository.buildMemoryPromptBlock(list)
        assertTrue(prompt.contains("清晨 8 点到 10 点适合写底层代码"))
        assertFalse("待确认候选绝不能注入模型提示词", prompt.contains("准备秋招算法"))
        assertFalse("已停用记忆绝不能注入模型提示词", prompt.contains("打羽毛球"))
    }

    @Test
    fun buildAutoConversationTitle_trimsMarkdownAndEllipsizes() {
        assertEquals("新对话", CompanionRepository.buildAutoConversationTitle("   "))
        assertEquals("帮我拆解今日学习任务", CompanionRepository.buildAutoConversationTitle("## 帮我拆解今日学习任务\n"))
        val longTitle = CompanionRepository.buildAutoConversationTitle("我想把拾念的手机端长期记忆和多会话同步全部打通并且保证零丢数据")
        assertTrue(longTitle.endsWith("…"))
        assertEquals(21, longTitle.length)
    }

    @Test
    fun serverContracts_conversationsDailyPlanAndMemories_matchApiRoutes() = runTest {
        val baseUrl = server.url("/").toString().removeSuffix("/")
        val client = OkHttpClient.Builder()
            .addInterceptor { chain ->
                val orig = chain.request()
                val target = "$baseUrl${orig.url.encodedPath}" +
                    (orig.url.encodedQuery?.let { "?$it" } ?: "")
                chain.proceed(orig.newBuilder().url(target).build())
            }
            .build()
        val api = ApiClientFactory.createService(client)

        // 1. 创建与删除会话（验证 DELETE 携带 revision JSON Body）
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"conversation":{"id":"conv_1","title":"测试会话","status":"active","revision":2,"messageCount":0,"createdAt":1000,"updatedAt":1000}}"""
            )
        )
        val created = api.createConversation(CreateConversationRequestDto(title = "测试会话")).body()
        assertEquals("conv_1", created?.conversation?.id)
        val req1 = server.takeRequest()
        assertEquals("POST", req1.method)
        assertEquals("/api/conversations", req1.path)

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        assertTrue(api.deleteConversation("conv_1", RevisionBodyRequestDto(revision = 2)).isSuccessful)
        val req2 = server.takeRequest()
        assertEquals("DELETE", req2.method)
        assertEquals("/api/conversations/conv_1", req2.path)
        assertTrue(req2.body.readUtf8().contains("\"revision\":2"))

        // 2. 日程规划 propose & commit
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"dateKey":"2026-12-31","weekday":"周四","timezone":"Asia/Shanghai","summary":"紧凑专注","requirements":[],"items":[{"id":"i1","title":"写单测","bucket":"afternoon","priority":"P0","estimatedMinutes":45,"why":"验证质量","suggestedStartTime":"15:00","suggestedEndTime":"15:45","scheduleByDefault":true}],"modelId":"deepseek-chat","durationMs":310}"""
            )
        )
        val proposal = api.proposeDailyPlan(ProposeDailyPlanRequestDto(text = "下午写单测")).body()
        assertEquals(1, proposal?.items?.size)
        assertEquals("15:00", proposal?.items?.first()?.suggestedStartTime)
        assertEquals("/api/ai/daily-plan/propose", server.takeRequest().path)

        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"captureId":"cap_9","scheduledCount":1,"skippedSchedules":[]}"""
            )
        )
        val committed = api.commitDailyPlan(
            CommitDailyPlanRequestDto(
                operationId = "op_1",
                dateKey = "2026-12-31",
                items = listOf(CommitDailyPlanItemDto(title = "写单测", startTime = "15:00", endTime = "15:45")),
            )
        ).body()
        assertEquals(1, committed?.scheduledCount)
        assertEquals("/api/daily-plan/commit", server.takeRequest().path)

        // 3. 长期记忆总开关与候选确认
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"longTermMemoryEnabled":false,"source":"server"}"""))
        val memSetting = api.updateMemorySettings(UpdateMemorySettingsRequestDto(longTermMemoryEnabled = false)).body()
        assertEquals(false, memSetting?.longTermMemoryEnabled)
        val req5 = server.takeRequest()
        assertEquals("PUT", req5.method)
        assertEquals("/api/settings/memory", req5.path)

        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"memory":{"id":"mem_7","kind":"preference","content":"偏好极简界面","status":"active","enabled":true,"revision":2,"createdAt":1000,"updatedAt":2000}}"""
            )
        )
        val confirmed = api.confirmMemoryCandidate("mem_7", ConfirmMemoryCandidateRequestDto(revision = 1)).body()
        assertEquals("active", confirmed?.memory?.status)
        assertEquals("/api/memories/mem_7/confirm", server.takeRequest().path)
    }
}
