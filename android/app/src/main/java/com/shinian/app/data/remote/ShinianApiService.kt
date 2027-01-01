package com.shinian.app.data.remote

import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.HTTP
import retrofit2.http.Header
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Query

/**
 * 拾念 SHINIAN 真实服务端 HTTP 接口定义。
 * - 普通业务接口使用会话 Cookie（shinian_sid），严禁携带 Sync Bearer Token；
 * - 同步接口（`/api/agent/v1/sync/status|pull|push`）严格使用独立设备令牌（Authorization: Bearer shn_...）。
 */
interface ShinianApiService {
    // ---------- 会话认证 ----------
    @POST("/api/session/create")
    suspend fun createSession(@Body body: SessionCreateRequest): Response<SessionResponse>

    @GET("/api/session/check")
    suspend fun checkSession(): Response<SessionResponse>

    @POST("/api/session/destroy")
    suspend fun destroySession(): Response<OkResponse>

    // ---------- 今日与早晚报 ----------
    @GET("/api/today/overview")
    suspend fun getTodayOverview(@Query("timezone") timezone: String): Response<TodayOverviewResponse>

    @GET("/api/briefing/morning")
    suspend fun getMorningBrief(@Query("timezone") timezone: String): Response<MorningBriefResponse>

    @POST("/api/briefing/evening-draft")
    suspend fun generateEveningDraft(@Body body: EveningDraftRequest): Response<EveningDraftResponse>

    // ---------- 念头 ----------
    @GET("/api/captures")
    suspend fun listCaptures(
        @Query("archived") archived: String? = null,
        @Query("q") q: String? = null,
    ): Response<CapturesListResponse>

    @POST("/api/captures")
    suspend fun createCapture(@Body body: CreateCaptureRequest): Response<CaptureSingleResponse>

    @GET("/api/captures/{id}")
    suspend fun getCapture(@Path("id") id: String): Response<CaptureSingleResponse>

    @PATCH("/api/captures/{id}")
    suspend fun updateCapture(
        @Path("id") id: String,
        @Body body: UpdateCaptureRequest,
    ): Response<CaptureSingleResponse>

    @POST("/api/captures/{id}/archive")
    suspend fun archiveCapture(@Path("id") id: String): Response<CaptureSingleResponse>

    @POST("/api/captures/{id}/restore")
    suspend fun restoreCapture(@Path("id") id: String): Response<CaptureSingleResponse>

    @DELETE("/api/captures/{id}")
    suspend fun deleteCapture(@Path("id") id: String): Response<OkResponse>

    // ---------- 实践行动 ----------
    @GET("/api/attempts")
    suspend fun listAttempts(@Query("limit") limit: Int = 50): Response<AttemptsPagedResponse>

    @POST("/api/attempts")
    suspend fun createStandaloneAttempt(@Body body: CreateStandalonePracticeRequest): Response<AttemptSingleResponse>

    @GET("/api/captures/{captureId}/attempts")
    suspend fun listCaptureAttempts(@Path("captureId") captureId: String): Response<AttemptsListResponse>

    @POST("/api/captures/{captureId}/attempts")
    suspend fun createCaptureAttempt(
        @Path("captureId") captureId: String,
        @Body body: CreateCaptureAttemptRequest,
    ): Response<AttemptSingleResponse>

    @PATCH("/api/attempts/{id}")
    suspend fun updateAttempt(
        @Path("id") id: String,
        @Body body: UpdateAttemptRequest,
    ): Response<AttemptSingleResponse>

    @DELETE("/api/attempts/{id}")
    suspend fun deleteAttempt(@Path("id") id: String): Response<OkResponse>

    // ---------- 日程 ----------
    @GET("/api/schedules")
    suspend fun listSchedules(
        @Query("from") from: String,
        @Query("to") to: String,
        @Query("timezone") timezone: String,
        @Query("expand") expand: String = "1",
    ): Response<ScheduleRangeResponse>

    @POST("/api/schedules")
    suspend fun createStandaloneSchedule(
        @Body body: CreateStandaloneScheduleRequest,
    ): Response<ScheduleMutationResponse>

    @POST("/api/captures/{captureId}/schedules")
    suspend fun createCaptureSchedule(
        @Path("captureId") captureId: String,
        @Body body: CreateCaptureScheduleRequest,
    ): Response<ScheduleMutationResponse>

    @PATCH("/api/schedules/{id}")
    suspend fun updateSchedule(
        @Path("id") id: String,
        @Body body: UpdateScheduleRequest,
    ): Response<ScheduleMutationResponse>

    @POST("/api/schedules/{id}/cancel")
    suspend fun cancelSchedule(
        @Path("id") id: String,
        @Body body: CancelScheduleRequest,
    ): Response<ScheduleMutationResponse>

    // ---------- 主题 ----------
    @GET("/api/topics")
    suspend fun listTopics(): Response<TopicsListResponse>

    @POST("/api/topics")
    suspend fun createTopic(@Body body: CreateTopicRequest): Response<TopicSingleResponse>

    // ---------- 服务端 AI 模型配置 ----------
    @GET("/api/settings/ai")
    suspend fun getServerAiSettings(): Response<ServerAiSettingsResponse>

    @retrofit2.http.PUT("/api/settings/ai")
    suspend fun saveServerAiSettings(@Body body: SaveServerAiSettingsRequest): Response<ServerAiSettingsResponse>

    // ---------- 持久化多会话（/api/conversations*） ----------
    @GET("/api/conversations")
    suspend fun listConversations(
        @Query("status") status: String = "active",
        @Query("limit") limit: Int = 30,
    ): Response<ConversationListResponseDto>

    @POST("/api/conversations")
    suspend fun createConversation(
        @Body body: CreateConversationRequestDto,
    ): Response<ConversationSingleResponseDto>

    @GET("/api/conversations/{id}")
    suspend fun getConversation(
        @Path("id") id: String,
        @Query("limit") limit: Int = 60,
    ): Response<ConversationDetailResponseDto>

    @PATCH("/api/conversations/{id}")
    suspend fun updateConversation(
        @Path("id") id: String,
        @Body body: UpdateConversationRequestDto,
    ): Response<ConversationSingleResponseDto>

    @HTTP(method = "DELETE", path = "/api/conversations/{id}", hasBody = true)
    suspend fun deleteConversation(
        @Path("id") id: String,
        @Body body: RevisionBodyRequestDto,
    ): Response<OkResponse>

    // ---------- 自然语言日程规划（/api/ai/daily-plan/propose & /api/daily-plan/commit） ----------
    @POST("/api/ai/daily-plan/propose")
    suspend fun proposeDailyPlan(
        @Body body: ProposeDailyPlanRequestDto,
    ): Response<DailyPlanProposalDto>

    @POST("/api/daily-plan/commit")
    suspend fun commitDailyPlan(
        @Body body: CommitDailyPlanRequestDto,
    ): Response<CommitDailyPlanResultDto>

    // ---------- 个人长期记忆与记忆总开关（/api/memories* & /api/settings/memory） ----------
    @GET("/api/settings/memory")
    suspend fun getMemorySettings(): Response<MemorySettingsDto>

    @retrofit2.http.PUT("/api/settings/memory")
    suspend fun updateMemorySettings(
        @Body body: UpdateMemorySettingsRequestDto,
    ): Response<MemorySettingsDto>

    @GET("/api/memories")
    suspend fun listMemories(
        @Query("limit") limit: Int = 100,
    ): Response<MemoryListResponseDto>

    @POST("/api/memories")
    suspend fun createMemory(
        @Body body: CreateMemoryRequestDto,
    ): Response<MemorySingleResponseDto>

    @POST("/api/ai/memory-candidates")
    suspend fun createMemoryCandidate(
        @Body body: CreateMemoryCandidateRequestDto,
    ): Response<MemoryCandidateOutcomeDto>

    @POST("/api/memories/{id}/confirm")
    suspend fun confirmMemoryCandidate(
        @Path("id") id: String,
        @Body body: ConfirmMemoryCandidateRequestDto,
    ): Response<MemorySingleResponseDto>

    @POST("/api/memories/{id}/reject")
    suspend fun rejectMemoryCandidate(
        @Path("id") id: String,
        @Body body: RevisionBodyRequestDto,
    ): Response<OkResponse>

    @POST("/api/memories/{id}/enable")
    suspend fun enableMemory(
        @Path("id") id: String,
        @Body body: RevisionBodyRequestDto,
    ): Response<MemorySingleResponseDto>

    @POST("/api/memories/{id}/disable")
    suspend fun disableMemory(
        @Path("id") id: String,
        @Body body: RevisionBodyRequestDto,
    ): Response<MemorySingleResponseDto>

    @HTTP(method = "DELETE", path = "/api/memories/{id}", hasBody = true)
    suspend fun deleteMemory(
        @Path("id") id: String,
        @Body body: RevisionBodyRequestDto,
    ): Response<OkResponse>

    // ---------- 一次性设备配对（仅主人会话 Cookie，严禁带 Agent Bearer） ----------
    @POST("/api/settings/sync/pairings/redeem")
    suspend fun redeemPairingCode(
        @Body body: PairingRedeemRequest,
    ): Response<PairingRedeemResponse>

    // ---------- 多端增量同步（独立设备令牌 Bearer + X-Shinian-Workspace-Id 鉴权，不携带会话 Cookie） ----------
    @GET("/api/agent/v1/sync/status")
    suspend fun getSyncStatus(
        @Header("Authorization") bearerAuth: String,
        @Header("X-Shinian-Workspace-Id") workspaceId: String? = null,
    ): Response<SyncStatusResponse>

    @GET("/api/agent/v1/sync/pull")
    suspend fun pullSyncChanges(
        @Header("Authorization") bearerAuth: String,
        @Query("cursor") cursor: Long,
        @Query("limit") limit: Int = 200,
        @Header("X-Shinian-Workspace-Id") workspaceId: String? = null,
    ): Response<SyncPullResponse>

    @POST("/api/agent/v1/sync/push")
    suspend fun pushSyncChanges(
        @Header("Authorization") bearerAuth: String,
        @Body body: SyncPushRequest,
        @Header("X-Shinian-Workspace-Id") workspaceId: String? = null,
    ): Response<SyncPushResponse>
}
