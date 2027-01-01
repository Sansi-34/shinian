package com.shinian.app.data.remote

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

// ==================== 会话与认证 ====================

@Serializable
data class SessionCreateRequest(
    val username: String,
    val password: String,
)

@Serializable
data class SessionResponse(
    val ok: Boolean = false,
    val accountId: String = "",
    val username: String = "",
)

@Serializable
data class OkResponse(
    val ok: Boolean = false,
)

@Serializable
data class ApiErrorBody(
    val error: String? = null,
    val message: String? = null,
    val field: String? = null,
    val currentRevision: Int? = null,
    val currentRawText: String? = null,
    val conflictToken: String? = null,
    val requiresConfirmation: Boolean? = null,
    val conflicts: List<JsonElement>? = null,
)

// ==================== 念头 ====================

@Serializable
data class CaptureDto(
    val id: String,
    val rawText: String,
    val revision: Int = 1,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val archivedAt: Long? = null,
    val kind: String = "thought",
)

@Serializable
data class CapturesListResponse(
    val captures: List<CaptureDto> = emptyList(),
)

@Serializable
data class CaptureSingleResponse(
    val capture: CaptureDto,
)

@Serializable
data class CreateCaptureRequest(
    val rawText: String,
)

@Serializable
data class UpdateCaptureRequest(
    val rawText: String,
    val revision: Int,
)

// ==================== 实践行动 ====================

@Serializable
data class AttemptDto(
    val id: String,
    val captureId: String? = null,
    val step: String,
    val state: String = "todo",
    val resultText: String? = null,
    val outcome: String? = null,
    val sourceUrl: String? = null,
    val observedAt: Long? = null,
    val revision: Int = 1,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val origin: String = "manual",
    val actionDescription: String? = null,
    val estimatedMinutes: Int? = null,
    val topicId: String? = null,
)

@Serializable
data class AttemptsListResponse(
    val attempts: List<AttemptDto> = emptyList(),
)

@Serializable
data class AttemptsPagedResponse(
    val items: List<AttemptDto> = emptyList(),
)

@Serializable
data class AttemptSingleResponse(
    val attempt: AttemptDto,
    val replayed: Boolean? = null,
)

@Serializable
data class CreateCaptureAttemptRequest(
    val step: String,
    val state: String? = null,
    val resultText: String? = null,
    val outcome: String? = null,
    val sourceUrl: String? = null,
    val operationId: String,
)

@Serializable
data class CreateStandalonePracticeRequest(
    val step: String,
    val state: String? = null,
    val resultText: String? = null,
    val outcome: String? = null,
    val topicId: String? = null,
    val operationId: String,
)

@Serializable
data class UpdateAttemptRequest(
    val state: String? = null,
    val step: String? = null,
    val resultText: String? = null,
    val outcome: String? = null,
    val sourceUrl: String? = null,
    val observedAt: Long? = null,
    val revision: Int,
)

// ==================== 今日实况与早晚报 ====================

@Serializable
data class TodayScheduleItemDto(
    val id: String,
    val attemptId: String? = null,
    val title: String = "",
    val startTime: String = "",
    val endTime: String = "",
    val startsAt: Long = 0L,
    val endsAt: Long = 0L,
    val bucket: String = "morning",
    val state: String = "todo",
    val note: String? = null,
)

@Serializable
data class TodayTodoItemDto(
    val id: String,
    val captureId: String? = null,
    val step: String = "",
    val cleanTitle: String = "",
    val bucket: String = "later",
    val priority: String = "P1",
    val state: String? = "todo",
    val completed: Boolean? = false,
    val revision: Int? = 1,
    val scheduledStartTime: String? = null,
    val scheduledEndTime: String? = null,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class TodayOverviewCountsDto(
    val schedules: Int = 0,
    val todos: Int = 0,
    val p0Todos: Int = 0,
    val completedToday: Int? = 0,
)

@Serializable
data class TodayOverviewResponse(
    val dateKey: String = "",
    val weekday: String = "",
    val localTime: String = "",
    val currentBucket: String = "morning",
    val timezone: String = "Asia/Shanghai",
    val schedules: List<TodayScheduleItemDto> = emptyList(),
    val todos: List<TodayTodoItemDto> = emptyList(),
    val counts: TodayOverviewCountsDto = TodayOverviewCountsDto(),
)

@Serializable
data class MorningBriefCaptureItemDto(
    val id: String,
    val kind: String = "thought",
    val excerpt: String = "",
    val createdAt: Long = 0L,
)

@Serializable
data class MorningBriefResponse(
    val dateKey: String = "",
    val weekday: String = "",
    val localTime: String = "",
    val greeting: String = "",
    val focusHeadline: String = "",
    val topPriorities: List<TodayTodoItemDto> = emptyList(),
    val schedules: List<TodayScheduleItemDto> = emptyList(),
    val recentCaptures: List<MorningBriefCaptureItemDto> = emptyList(),
    val yesterdayOpenCount: Int = 0,
    val todayDiaryStatus: String = "none",
)

@Serializable
data class EveningDraftRequest(
    val dateKey: String? = null,
    val timezone: String? = null,
    val useAi: Boolean? = false,
    val useMemory: Boolean? = false,
)

@Serializable
data class EveningDraftResponse(
    val dateKey: String = "",
    val timezone: String = "",
    val generatedBy: String = "local_deterministic",
    val aiModelLabel: String? = null,
    val aiFallbackReason: String? = null,
    val bodyMarkdown: String = "",
)

// ==================== 日程管理 ====================

@Serializable
data class RecurrenceRuleDto(
    val freq: String, // daily | weekly
    val interval: Int = 1,
    val byWeekday: List<Int>? = null,
    val until: Long? = null,
)

@Serializable
data class ScheduleAttemptRefDto(
    val id: String,
    val step: String = "",
    val state: String = "todo",
    val captureId: String = "",
)

@Serializable
data class ScheduleCaptureRefDto(
    val id: String,
    val rawText: String = "",
)

@Serializable
data class ScheduleBlockDto(
    val id: String,
    val attemptId: String? = null,
    val title: String? = null,
    val category: String? = null,
    val allDay: Boolean? = null,
    val location: String? = null,
    val source: String? = null,
    val topicId: String? = null,
    @SerialName("protected") val isProtected: Boolean? = null,
    val recurrence: RecurrenceRuleDto? = null,
    val startsAt: Long = 0L,
    val endsAt: Long = 0L,
    val timezone: String = "Asia/Shanghai",
    val note: String? = null,
    val status: String = "active",
    val revision: Int = 1,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val cancelledAt: Long? = null,
    val attempt: ScheduleAttemptRefDto? = null,
    val capture: ScheduleCaptureRefDto? = null,
)

@Serializable
data class ScheduleRangeResponse(
    val schedules: List<ScheduleBlockDto> = emptyList(),
    val standalone: List<ScheduleBlockDto> = emptyList(),
    val generatedAt: Long = 0L,
)

@Serializable
data class CreateStandaloneScheduleRequest(
    val title: String,
    val category: String = "personal",
    val allDay: Boolean = false,
    val date: String,
    val endDate: String? = null,
    val startTime: String? = null,
    val endTime: String? = null,
    val timezone: String,
    val location: String? = null,
    val topicId: String? = null,
    val recurrence: RecurrenceRuleDto? = null,
    val note: String? = null,
    @SerialName("protected") val isProtected: Boolean? = null,
    val operationId: String,
    val confirmOverlap: Boolean? = null,
)

@Serializable
data class CreateCaptureScheduleRequest(
    val step: String,
    val date: String,
    val endDate: String? = null,
    val startTime: String,
    val endTime: String,
    val timezone: String,
    val note: String? = null,
    val operationId: String,
    val confirmOverlap: Boolean? = null,
    val conflictToken: String? = null,
    val expectedConflictIds: List<String>? = null,
)

@Serializable
data class UpdateScheduleRequest(
    val date: String,
    val endDate: String? = null,
    val startTime: String,
    val endTime: String,
    val timezone: String,
    val note: String? = null,
    val revision: Int,
    val confirmOverlap: Boolean? = null,
    val conflictToken: String? = null,
    val expectedConflictIds: List<String>? = null,
)

@Serializable
data class CancelScheduleRequest(
    val revision: Int,
)

@Serializable
data class ScheduleMutationResponse(
    val schedule: ScheduleBlockDto,
    val replayed: Boolean? = null,
)

// ==================== 主题 ====================

@Serializable
data class TopicDto(
    val id: String,
    val title: String? = null,
    val name: String? = null,
    val description: String? = null,
    val category: String? = null,
    val exploringQuestion: String? = null,
    val continueNote: String? = null,
    val revision: Int = 1,
    val archivedAt: Long? = null,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class TopicsListResponse(
    val topics: List<TopicDto> = emptyList(),
)

@Serializable
data class CreateTopicRequest(
    val title: String,
    val description: String? = null,
    val category: String? = null,
    val operationId: String,
)

@Serializable
data class TopicSingleResponse(
    val topic: TopicDto,
)

// ==================== 一次性设备配对（/api/settings/sync/pairings/redeem） ====================

@Serializable
data class PairingRedeemRequest(
    val code: String,
    val deviceName: String,
)

@Serializable
data class PairingTokenInfoDto(
    val id: String = "",
    val name: String = "",
    val tokenPrefix: String? = null,
    val scopes: List<String> = emptyList(),
    val enabled: Boolean = true,
    val note: String? = null,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val lastUsedAt: Long? = null,
    val revokedAt: Long? = null,
)

@Serializable
data class PairingRedeemResponse(
    val secretToken: String = "",
    val token: PairingTokenInfoDto? = null,
    val workspaceId: String = "",
    val protocolVersion: String = "",
)

// ==================== 多端增量同步（/api/agent/v1/sync/*） ====================

@Serializable
data class SyncStatusResponse(
    val workspaceId: String? = null,
    val protocolVersion: String = "",
    val canPush: Boolean? = null,
    val latestSeq: Long = 0L,
    val entityTypes: List<String> = emptyList(),
    val counts: Map<String, Int> = emptyMap(),
    val serverTime: Long = 0L,
)

@Serializable
data class SyncChangeItemDto(
    val seq: Long = 0L,
    val coveredSeq: Long? = null,
    val entityType: String,
    val entityId: String,
    val op: String, // upsert | delete
    val revision: Int = 1,
    val updatedAt: Long = 0L,
    val data: JsonObject? = null,
)

@Serializable
data class SyncPullResponse(
    val changes: List<SyncChangeItemDto> = emptyList(),
    val nextCursor: Long = 0L,
    val latestSeq: Long = 0L,
    val hasMore: Boolean = false,
)

@Serializable
data class SyncPushChangeDto(
    val entityType: String,
    val entityId: String,
    val op: String, // upsert | delete
    val baseRevision: Int? = null,
    val baseHash: String? = null,
    val revision: Int? = null,
    val updatedAt: Long? = null,
    val data: JsonObject? = null,
)

@Serializable
data class SyncPushRequest(
    val deviceId: String? = null,
    val deviceName: String? = null,
    val changes: List<SyncPushChangeDto>,
)

@Serializable
data class SyncPushConflictDto(
    val entityType: String,
    val entityId: String,
    val localRevision: Int = 1,
    val remoteRevision: Int = 1,
    val remoteData: JsonObject? = null,
    val reason: String = "",
    val kind: String? = null,
)

@Serializable
data class SyncPushRejectionDto(
    val entityType: String,
    val entityId: String,
    val code: String = "",
    val field: String? = null,
    val message: String = "",
    val transitionCode: String? = null,
    val remoteState: String? = null,
    val remoteRevision: Int? = null,
)

@Serializable
data class SyncPushItemResultDto(
    val entityType: String,
    val entityId: String,
    val status: String = "",
    val code: String? = null,
    val reason: String? = null,
    val remoteRevision: Int? = null,
    val remoteState: String? = null,
)

@Serializable
data class SyncPushResponse(
    val applied: Int = 0,
    val skipped: Int = 0,
    val conflicts: List<SyncPushConflictDto> = emptyList(),
    val rejected: List<SyncPushRejectionDto>? = null,
    val itemResults: List<SyncPushItemResultDto>? = null,
    val latestSeq: Long = 0L,
)

// ==================== AI 伙伴流式协助 ====================

@Serializable
data class AssistHistoryEntryDto(
    val role: String,
    val text: String,
    val provenance: String? = null,
)

@Serializable
data class AssistCaptureRequest(
    val message: String,
    val history: List<AssistHistoryEntryDto> = emptyList(),
    val useMemory: Boolean = false,
)

@Serializable
data class AssistDraftAttemptDto(
    val step: String = "",
    val state: String = "todo",
    val resultText: String? = null,
    val outcome: String? = null,
)

@Serializable
data class AssistDraftDto(
    val captureText: String = "",
    val attempts: List<AssistDraftAttemptDto> = emptyList(),
)

@Serializable
data class AssistCaptureDoneDto(
    val reply: String = "",
    val draft: AssistDraftDto? = null,
    val modelId: String = "",
    val configName: String = "",
    val durationMs: Long = 0L,
)

// ==================== 服务端 AI 模型设置（/api/settings/ai） ====================

@Serializable
data class ServerAiSettingsResponse(
    val configured: Boolean = false,
    val enabled: Boolean = false,
    val name: String? = null,
    val baseUrl: String? = null,
    val modelId: String? = null,
    val allowLocal: Boolean = false,
    val hasApiKey: Boolean = false,
)

@Serializable
data class SaveServerAiSettingsRequest(
    val name: String,
    val baseUrl: String,
    val modelId: String,
    val apiKey: String? = null,
    val enabled: Boolean = true,
    val allowLocal: Boolean = false,
)

// ==================== 持久化多会话（/api/conversations*） ====================

@Serializable
data class ConversationDto(
    val id: String,
    val title: String = "新对话",
    val titleSource: String = "auto",
    val status: String = "active",
    val topicId: String? = null,
    val partnerMode: String = "companion",
    val modelId: String? = null,
    val messageCount: Int = 0,
    val lastMessageAt: Long? = null,
    val archivedAt: Long? = null,
    val revision: Int = 1,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class ConversationMessageDto(
    val id: String,
    val conversationId: String = "",
    val seq: Int = 0,
    val role: String = "assistant", // user | assistant
    val content: String = "",
    val status: String = "complete",
    val modelId: String? = null,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class ConversationListResponseDto(
    val items: List<ConversationDto> = emptyList(),
    val limit: Int = 30,
    val offset: Int = 0,
    val nextOffset: Int? = null,
)

@Serializable
data class ConversationSingleResponseDto(
    val conversation: ConversationDto,
)

@Serializable
data class ConversationMessagePageDto(
    val items: List<ConversationMessageDto> = emptyList(),
    val limit: Int = 60,
    val offset: Int = 0,
    val nextOffset: Int? = null,
    val nextBeforeSeq: Int? = null,
)

@Serializable
data class ConversationDetailResponseDto(
    val conversation: ConversationDto,
    val messages: ConversationMessagePageDto = ConversationMessagePageDto(),
)

@Serializable
data class CreateConversationRequestDto(
    val title: String? = null,
    val topicId: String? = null,
    val setActive: Boolean = true,
    val operationId: String? = null,
)

@Serializable
data class UpdateConversationRequestDto(
    val revision: Int,
    val title: String? = null,
    val status: String? = null,
)

@Serializable
data class RevisionBodyRequestDto(
    val revision: Int,
)

@Serializable
data class SendConversationMessageRequestDto(
    val input: String,
    val useMemory: Boolean = true,
    val page: String = "mobile_companion",
    val timezone: String? = null,
    val operationId: String? = null,
)

// ==================== 自然语言日程规划（/api/ai/daily-plan/propose & /api/daily-plan/commit） ====================

@Serializable
data class DailyPlanRequirementDto(
    val id: String = "",
    val title: String = "",
    val detail: String = "",
    val priority: String = "P1", // P0 | P1 | P2
)

@Serializable
data class DailyPlanItemDto(
    val id: String = "",
    val title: String = "",
    val bucket: String = "morning", // morning | afternoon | evening | later
    val priority: String = "P1",
    val estimatedMinutes: Int? = null,
    val why: String = "",
    val suggestedStartTime: String? = null,
    val suggestedEndTime: String? = null,
    val scheduleByDefault: Boolean = true,
)

@Serializable
data class DailyPlanProposalDto(
    val dateKey: String = "",
    val weekday: String = "",
    val timezone: String = "Asia/Shanghai",
    val summary: String = "",
    val requirements: List<DailyPlanRequirementDto> = emptyList(),
    val items: List<DailyPlanItemDto> = emptyList(),
    val modelId: String = "",
    val durationMs: Long = 0L,
)

@Serializable
data class ProposeDailyPlanRequestDto(
    val conversationId: String? = null,
    val text: String? = null,
    val userPrompt: String? = null,
    val assistantReply: String? = null,
    val timezone: String? = null,
    val useMemory: Boolean = true,
)

@Serializable
data class CommitDailyPlanRequirementDto(
    val title: String,
    val detail: String? = null,
    val priority: String = "P1",
)

@Serializable
data class CommitDailyPlanItemDto(
    val title: String,
    val bucket: String = "morning",
    val priority: String = "P1",
    val estimatedMinutes: Int? = null,
    val why: String? = null,
    val addToSchedule: Boolean = true,
    val startTime: String? = null,
    val endTime: String? = null,
)

@Serializable
data class CommitDailyPlanRequestDto(
    val operationId: String,
    val dateKey: String,
    val timezone: String? = null,
    val summary: String? = null,
    val requirements: List<CommitDailyPlanRequirementDto> = emptyList(),
    val items: List<CommitDailyPlanItemDto> = emptyList(),
)

@Serializable
data class CommitDailyPlanSkippedDto(
    val title: String = "",
    val reason: String = "",
)

@Serializable
data class CommitDailyPlanResultDto(
    val captureId: String = "",
    val scheduledCount: Int = 0,
    val skippedSchedules: List<CommitDailyPlanSkippedDto> = emptyList(),
    val replayed: Boolean? = null,
)

// ==================== 个人长期记忆（/api/memories* & /api/settings/memory） ====================

@Serializable
data class MemorySettingsDto(
    val longTermMemoryEnabled: Boolean = true,
    val source: String = "server",
)

@Serializable
data class UpdateMemorySettingsRequestDto(
    val longTermMemoryEnabled: Boolean,
)

@Serializable
data class PersonalMemoryDto(
    val id: String,
    val kind: String = "preference",
    val title: String? = null,
    val content: String = "",
    val status: String = "active", // candidate | active | disabled | superseded
    val scope: String = "global",
    val sourceRef: String = "",
    val enabled: Boolean = true,
    val revision: Int = 1,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class MemoryListResponseDto(
    val items: List<PersonalMemoryDto> = emptyList(),
)

@Serializable
data class MemorySingleResponseDto(
    val memory: PersonalMemoryDto,
)

@Serializable
data class CreateMemoryRequestDto(
    val kind: String,
    val content: String,
    val sourceRef: String = "mobile:manual",
    val title: String? = null,
)

@Serializable
data class CreateMemoryCandidateRequestDto(
    val kind: String,
    val content: String,
    val sourceRef: String,
    val title: String? = null,
    val userStated: Boolean = true,
)

@Serializable
data class MemoryCandidateOutcomeDto(
    val memory: PersonalMemoryDto? = null,
    val duplicateOf: String? = null,
)

@Serializable
data class ConfirmMemoryCandidateRequestDto(
    val revision: Int,
)
