package com.shinian.app.data.sync

import com.shinian.app.data.remote.PairingRedeemResponse
import com.shinian.app.data.remote.SyncPullResponse
import com.shinian.app.data.remote.SyncPushConflictDto
import com.shinian.app.data.remote.SyncPushItemResultDto
import com.shinian.app.data.remote.SyncPushRejectionDto
import com.shinian.app.data.remote.SyncPushResponse
import com.shinian.app.data.remote.SyncStatusResponse

/**
 * 拾念 0.1.6 同步协议纯核验策略（零 Android / Room 依赖，严格对齐 src/core/syncReceipts.ts、
 * src/core/syncQuarantinePolicy.ts 与 src/core/syncConnection.ts）。
 *
 * 硬边界：
 * 1. 保持 `shinian-sync-v1`，不扩大实体白名单范围；
 * 2. Push 必须基于 `itemResults[]` 逐条核对发送快照，缺项、重复、矛盾、未知状态、
 *    `skipped_dependency`、`rejected` 及缺少逐条凭证的旧服务一律不得误报成功或清队；
 * 3. `conflict` 必须与 `conflicts[]` 严格对照；
 * 4. Pull 拒绝空页跳号、游标回退、重复实体/序号、结构非法，保证游标只越过可靠提交数据；
 * 5. 工作空间校验要求请求头/响应头/响应体三方一致，409/缺失/不一致立即中止。
 */
object SyncProtocolPolicy {
    const val PROTOCOL_VERSION = "shinian-sync-v1"
    const val WORKSPACE_HEADER = "X-Shinian-Workspace-Id"
    const val MAX_PULL_PAGE_SIZE = 200
    const val MAX_PULL_PAGES_PER_RUN = 50
    const val MAX_PUSH_BATCH_SIZE = 200

    /** Android 客户端当前白名单实体与依赖拓扑排序（父 → 子）。 */
    val ALLOWED_ENTITIES: Set<String> = setOf("capture", "topic", "topic_member", "attempt", "schedule")

    /** 服务端可能返回的全量协议实体（Pull 校验时接受服务端协议白名单，仅落库 Android 支持的子集）。 */
    val PROTOCOL_ENTITY_TYPES: Set<String> = setOf(
        "capture",
        "experience_note",
        "topic",
        "topic_member",
        "attempt",
        "schedule",
        "diary",
        "memory",
    )

    val UPSERT_ORDER: Map<String, Int> = mapOf(
        "topic" to 0,
        "capture" to 1,
        "topic_member" to 2,
        "attempt" to 3,
        "schedule" to 4,
    )

    private val WORKSPACE_ID_REGEX = Regex("^[a-zA-Z0-9_-]{1,96}$")
    private val DEVICE_TOKEN_REGEX = Regex("^shn_[a-zA-Z0-9_-]{20,296}$")

    fun entityKey(entityType: String, entityId: String): String = "$entityType:$entityId"

    fun isValidWorkspaceId(raw: String?): Boolean =
        !raw.isNullOrBlank() && WORKSPACE_ID_REGEX.matches(raw.trim())

    fun isValidDeviceToken(raw: String?): Boolean =
        !raw.isNullOrBlank() && DEVICE_TOKEN_REGEX.matches(raw.trim())

    /**
     * 校验一次性配对码兑换响应：必须包含 `shn_` 令牌、`read+write+sync` 三项权限、
     * `workspaceId` 和 `shinian-sync-v1` 协议版本。
     */
    fun validatePairingRedeemResponse(body: PairingRedeemResponse?): Result<ValidatedPairingRedeem> {
        if (body == null) {
            return Result.failure(SyncProtocolUpgradeException("服务端未返回有效配对信息，请检查服务版本是否已升级至 0.1.6+。"))
        }
        if (body.protocolVersion != PROTOCOL_VERSION) {
            return Result.failure(
                SyncProtocolUpgradeException("不支持的同步协议版本「${body.protocolVersion.ifBlank { "未知" }}」，需要 $PROTOCOL_VERSION。")
            )
        }
        val workspaceId = body.workspaceId.trim()
        if (!isValidWorkspaceId(workspaceId)) {
            return Result.failure(SyncProtocolUpgradeException("配对响应缺少合法工作空间标识，请确认服务端已升级至 0.1.6+。"))
        }
        val secretToken = body.secretToken.trim()
        if (!isValidDeviceToken(secretToken)) {
            return Result.failure(SyncProtocolUpgradeException("配对响应中的设备令牌格式不合法，已取消保存。"))
        }
        val tokenInfo = body.token
            ?: return Result.failure(SyncProtocolUpgradeException("配对响应缺少设备令牌元数据（token）。"))
        if (tokenInfo.id.isBlank() || tokenInfo.name.isBlank()) {
            return Result.failure(SyncProtocolUpgradeException("配对响应缺少设备令牌编号或名称。"))
        }
        val requiredScopes = setOf("read", "write", "sync")
        if (!tokenInfo.scopes.containsAll(requiredScopes)) {
            return Result.failure(
                SyncAuthPausedException("配对签发的令牌权限不完整（当前：${tokenInfo.scopes.joinToString(",")}，需要 read, write, sync）。")
            )
        }
        return Result.success(
            ValidatedPairingRedeem(
                secretToken = secretToken,
                tokenId = tokenInfo.id,
                tokenName = tokenInfo.name,
                scopes = tokenInfo.scopes,
                workspaceId = workspaceId,
                protocolVersion = body.protocolVersion,
            )
        )
    }

    /**
     * 校验 `GET /api/agent/v1/sync/status` 响应：
     * - 校验 HTTP 状态码（401/403 暂停授权，409 工作空间不匹配，404 提示升级）；
     * - 核对 `protocolVersion == shinian-sync-v1`；
     * - 核对响应体 `workspaceId` 与响应头 `X-Shinian-Workspace-Id` 严格一致；
     * - 若传入 `expectedWorkspaceId`，三方必须严格匹配；
     * - 若要求双向写入（`requireCanPush = true`），必须明确 `canPush == true`（旧服务缺失时绝不默认推断允许）。
     */
    fun validateSyncStatusResponse(
        httpCode: Int,
        body: SyncStatusResponse?,
        headerWorkspaceId: String?,
        expectedWorkspaceId: String?,
        requireCanPush: Boolean,
        errorMessage: String? = null,
    ): Result<ValidatedSyncStatus> {
        when (httpCode) {
            401 -> return Result.failure(SyncAuthPausedException(errorMessage ?: "设备令牌已失效或已撤销，请重新配对。"))
            403 -> return Result.failure(SyncAuthPausedException(errorMessage ?: "设备权限不足，请在云端核对 read / write / sync 授权。"))
            409 -> return Result.failure(SyncWorkspaceMismatchException(errorMessage ?: "云端工作空间与原绑定不一致，已暂停同步，请核对目标。"))
            404 -> return Result.failure(SyncProtocolUpgradeException("当前服务端缺少 0.1.6 同步状态接口，请先升级拾念服务端。"))
        }
        if (httpCode !in 200..299 || body == null) {
            return Result.failure(IllegalStateException(errorMessage ?: "同步状态校验失败（HTTP $httpCode）。"))
        }
        if (body.protocolVersion != PROTOCOL_VERSION) {
            return Result.failure(
                SyncProtocolUpgradeException("同步协议不匹配（远端：${body.protocolVersion.ifBlank { "未知" }}，需要 $PROTOCOL_VERSION），请升级服务端。")
            )
        }
        val bodyWs = body.workspaceId?.trim().orEmpty()
        val headerWs = headerWorkspaceId?.trim().orEmpty()
        if (!isValidWorkspaceId(bodyWs) || !isValidWorkspaceId(headerWs)) {
            return Result.failure(
                SyncProtocolUpgradeException("服务端响应缺少工作空间标识（workspaceId / $WORKSPACE_HEADER），请升级至拾念 0.1.6+ 后再绑定。")
            )
        }
        if (bodyWs != headerWs) {
            return Result.failure(
                SyncWorkspaceMismatchException("服务端响应体与响应头的工作空间标识不一致（$bodyWs vs $headerWs），已拒绝绑定。")
            )
        }
        if (!expectedWorkspaceId.isNullOrBlank() && bodyWs != expectedWorkspaceId.trim()) {
            return Result.failure(
                SyncWorkspaceMismatchException("目标工作空间与预期不符（预期：$expectedWorkspaceId，实际：$bodyWs），已暂停同步。")
            )
        }
        if (body.latestSeq < 0L) {
            return Result.failure(SyncProtocolUpgradeException("服务端返回的序列号非法（${body.latestSeq}）。"))
        }
        val canPush = body.canPush
        if (requireCanPush && canPush != true) {
            return Result.failure(
                if (canPush == null) {
                    SyncProtocolUpgradeException("服务端未声明写入授权（canPush 缺失），请升级服务端，不会默认推断可推送。")
                } else {
                    SyncAuthPausedException("当前设备令牌缺少写入（write）权限，仅支持只读，无法开启双向同步。")
                }
            )
        }
        return Result.success(
            ValidatedSyncStatus(
                workspaceId = bodyWs,
                protocolVersion = body.protocolVersion,
                canPush = canPush == true,
                latestSeq = body.latestSeq,
            )
        )
    }

    /**
     * 校验已绑定同步通道的任意 `/api/agent/v1/sync/status|pull|push` 响应头与状态码。
     */
    fun validateBoundSyncHttpResponse(
        httpCode: Int,
        headerWorkspaceId: String?,
        expectedWorkspaceId: String,
        errorMessage: String? = null,
    ): Result<Unit> {
        return when (httpCode) {
            401 -> Result.failure(SyncAuthPausedException(errorMessage ?: "设备令牌已失效或已撤销，已暂停自动同步并保留待上传数据。"))
            403 -> Result.failure(SyncAuthPausedException(errorMessage ?: "设备权限不足（HTTP 403），已暂停自动同步并保留待上传数据。"))
            409 -> Result.failure(SyncWorkspaceMismatchException(errorMessage ?: "工作空间不匹配（HTTP 409），已立即暂停并保留本地进度。"))
            404 -> Result.failure(SyncProtocolUpgradeException("服务端缺少 0.1.6 同步端点（HTTP 404），请先升级服务端。"))
            in 200..299 -> {
                val actual = headerWorkspaceId?.trim().orEmpty()
                if (actual.isEmpty()) {
                    Result.failure(SyncWorkspaceMismatchException("同步响应缺少 $WORKSPACE_HEADER 响应头，拒绝落库并已暂停，请检查反代配置或升级服务端。"))
                } else if (actual != expectedWorkspaceId.trim()) {
                    Result.failure(SyncWorkspaceMismatchException("同步响应工作空间头与当前绑定不一致（预期：$expectedWorkspaceId，实际：$actual），拒绝落库并已暂停。"))
                } else {
                    Result.success(Unit)
                }
            }
            else -> Result.failure(IllegalStateException(errorMessage ?: "同步请求失败（HTTP $httpCode）。"))
        }
    }

    /**
     * 校验单页 Pull 响应合法性（对齐 src/core/syncReceipts.ts `assertPullPage`）：
     * 拒绝空页跳号、游标回退、重复序号/重复实体、越界 seq 及不合法 op/data。
     */
    fun validatePullPage(page: SyncPullResponse?, currentCursor: Long): Result<SyncPullResponse> {
        if (page == null) {
            return Result.failure(SyncProtocolUpgradeException("拉取响应为空，本页未应用。"))
        }
        val invalidMsg = "远端同步分页不完整或游标异常，本页未应用，已保留最后成功提交的游标。"
        if (page.changes.size > MAX_PULL_PAGE_SIZE ||
            page.nextCursor < 0L ||
            page.latestSeq < 0L ||
            page.nextCursor < currentCursor ||
            page.latestSeq < page.nextCursor ||
            page.hasMore != (page.nextCursor < page.latestSeq) ||
            (page.hasMore && page.nextCursor == currentCursor)
        ) {
            return Result.failure(SyncProtocolUpgradeException(invalidMsg))
        }

        val seenKeys = HashSet<String>(page.changes.size)
        val seenSeqs = HashSet<Long>(page.changes.size)
        var maxSeq = currentCursor
        for (row in page.changes) {
            if (row.entityType !in PROTOCOL_ENTITY_TYPES || row.entityId.isBlank()) {
                return Result.failure(SyncProtocolUpgradeException(invalidMsg))
            }
            if (row.seq <= currentCursor || row.seq > page.nextCursor) {
                return Result.failure(SyncProtocolUpgradeException(invalidMsg))
            }
            val cov = row.coveredSeq
            if (cov != null && (cov < row.seq || cov > page.latestSeq)) {
                return Result.failure(SyncProtocolUpgradeException(invalidMsg))
            }
            val key = entityKey(row.entityType, row.entityId)
            if (!seenKeys.add(key) || !seenSeqs.add(row.seq)) {
                return Result.failure(SyncProtocolUpgradeException(invalidMsg))
            }
            if (row.op == "delete") {
                if (row.data != null) return Result.failure(SyncProtocolUpgradeException(invalidMsg))
            } else if (row.op == "upsert") {
                if (row.data == null) return Result.failure(SyncProtocolUpgradeException(invalidMsg))
            } else {
                return Result.failure(SyncProtocolUpgradeException(invalidMsg))
            }
            if (row.seq > maxSeq) maxSeq = row.seq
        }
        if (maxSeq != page.nextCursor) {
            return Result.failure(SyncProtocolUpgradeException(invalidMsg))
        }
        return Result.success(page)
    }

    /**
     * 逐条核对 Push 发送快照与服务端回执（对齐 `android-0.1.6.json` 与 `syncReceipts.ts` / `syncQuarantinePolicy.ts`）。
     *
     * 重要安全保证：
     * - 空响应或缺少 `itemResults[]`（旧服务）：**全部归入 unconfirmed**，绝不清队、不误报成功；
     * - 重复回包、状态矛盾、未知状态、缺项：保留对应项（或整批异常时全部保留）；
     * - 只有 `applied`、`op=upsert` 对应的 `skipped_identical`、`op=delete` 对应的 `skipped_deleted` 归入 `confirmed`；
     * - `conflict` 必须与 `conflicts[]` 一一对应且数据结构合法；
     * - `rejected` 必须与 `rejected[]` 匹配且保留待处理原文；
     * - `skipped_dependency` 保留待处理原文，不阻塞同批其他合法记录的确认！
     */
    fun reconcilePushResponse(
        sentSnapshots: List<SentPushSnapshot>,
        response: SyncPushResponse?,
    ): PushReconciliationResult {
        val sentByKey = linkedMapOf<String, SentPushSnapshot>()
        for (snap in sentSnapshots) {
            sentByKey[snap.key] = snap
        }

        if (response == null) {
            return PushReconciliationResult(
                confirmed = emptyList(),
                conflicts = emptyList(),
                dependencyWaits = emptyList(),
                rejections = emptyList(),
                unconfirmed = sentSnapshots.map { UnconfirmedPushItem(it, "服务端返回空响应，待上传记录已保留。") },
                legacyServerMissingItemResults = false,
                protocolWarning = "推送响应为空，未清除任何本地待同步记录。",
            )
        }

        val itemResults = response.itemResults
        if (itemResults == null) {
            return PushReconciliationResult(
                confirmed = emptyList(),
                conflicts = emptyList(),
                dependencyWaits = emptyList(),
                rejections = emptyList(),
                unconfirmed = sentSnapshots.map {
                    UnconfirmedPushItem(it, "服务端未返回逐条确认凭证（itemResults），请升级服务端至 0.1.6+ 后重试。")
                },
                legacyServerMissingItemResults = true,
                protocolWarning = "检测到旧版服务端（缺少 itemResults[] 逐条回执），已保留全部待同步原文，请升级服务端。",
            )
        }

        // 检查 conflicts[] 是否有重复键
        val conflictByKey = linkedMapOf<String, SyncPushConflictDto>()
        val duplicateConflictKeys = mutableSetOf<String>()
        for (c in response.conflicts) {
            val k = entityKey(c.entityType, c.entityId)
            if (conflictByKey.containsKey(k)) {
                duplicateConflictKeys.add(k)
            } else {
                conflictByKey[k] = c
            }
        }

        // 检查 rejected[] 是否有重复键
        val rejectionByKey = linkedMapOf<String, SyncPushRejectionDto>()
        val duplicateRejectionKeys = mutableSetOf<String>()
        for (r in response.rejected.orEmpty()) {
            val k = entityKey(r.entityType, r.entityId)
            if (rejectionByKey.containsKey(k)) {
                duplicateRejectionKeys.add(k)
            } else {
                rejectionByKey[k] = r
            }
        }

        // 检查 itemResults[] 的重复键、矛盾回执与未知发送项
        val outcomeByKey = linkedMapOf<String, SyncPushItemResultDto>()
        val duplicateOutcomeKeys = mutableSetOf<String>()
        val unexpectedResultKeys = mutableListOf<String>()
        for (item in itemResults) {
            val k = entityKey(item.entityType, item.entityId)
            if (!sentByKey.containsKey(k)) {
                unexpectedResultKeys.add(k)
                continue
            }
            if (outcomeByKey.containsKey(k)) {
                duplicateOutcomeKeys.add(k)
            } else {
                outcomeByKey[k] = item
            }
        }

        val confirmed = mutableListOf<ConfirmedPushItem>()
        val conflicts = mutableListOf<ConflictPushItem>()
        val dependencyWaits = mutableListOf<DependencyWaitPushItem>()
        val rejections = mutableListOf<RejectedPushItem>()
        val unconfirmed = mutableListOf<UnconfirmedPushItem>()

        for ((key, snap) in sentByKey) {
            if (key in duplicateOutcomeKeys || key in duplicateConflictKeys || key in duplicateRejectionKeys) {
                unconfirmed.add(UnconfirmedPushItem(snap, "服务端对该记录返回了重复或矛盾回执，已保留待上传原文。"))
                continue
            }
            val outcome = outcomeByKey[key]
            if (outcome == null) {
                unconfirmed.add(UnconfirmedPushItem(snap, "服务端逐条回执中缺少该记录，已保留待上传原文。"))
                continue
            }

            val matchedConflict = conflictByKey[key]
            val matchedRejection = rejectionByKey[key]

            // 状态交叉矛盾校验：非 conflict 不得出现在 conflicts[]，非 rejected 不得出现在 rejected[]
            if ((matchedConflict != null) != (outcome.status == "conflict")) {
                unconfirmed.add(UnconfirmedPushItem(snap, "回执状态（${outcome.status}）与 conflicts[] 不一致，已保留待处理。"))
                continue
            }
            if ((matchedRejection != null) != (outcome.status == "rejected")) {
                unconfirmed.add(UnconfirmedPushItem(snap, "回执状态（${outcome.status}）与 rejected[] 不一致，已保留待处理。"))
                continue
            }

            when (outcome.status) {
                "applied" -> {
                    confirmed.add(ConfirmedPushItem(snap, outcome.status))
                }
                "skipped_identical" -> {
                    if (snap.op == "upsert") {
                        confirmed.add(ConfirmedPushItem(snap, outcome.status))
                    } else {
                        unconfirmed.add(UnconfirmedPushItem(snap, "删除操作收到了矛盾的 skipped_identical 回执，已保留待确认。"))
                    }
                }
                "skipped_deleted" -> {
                    if (snap.op == "delete") {
                        confirmed.add(ConfirmedPushItem(snap, outcome.status))
                    } else {
                        unconfirmed.add(UnconfirmedPushItem(snap, "写入操作收到了矛盾的 skipped_deleted 回执，已保留原文。"))
                    }
                }
                "skipped_dependency" -> {
                    dependencyWaits.add(
                        DependencyWaitPushItem(
                            snapshot = snap,
                            reason = outcome.reason?.takeIf { it.isNotBlank() } ?: "必填父依赖尚未满足，待父记录同步后重试。",
                        )
                    )
                }
                "rejected" -> {
                    val detail = matchedRejection
                    if (detail == null || detail.code.isBlank() || (outcome.code != null && outcome.code != detail.code)) {
                        unconfirmed.add(UnconfirmedPushItem(snap, "拒绝回执缺少或矛盾错误码，已保留原文。"))
                    } else {
                        rejections.add(
                            RejectedPushItem(
                                snapshot = snap,
                                code = detail.code,
                                message = detail.message.ifBlank { outcome.reason ?: "服务端拒绝该条变更（${detail.code}）。" },
                                detail = detail,
                            )
                        )
                    }
                }
                "conflict" -> {
                    val conflict = matchedConflict
                    if (conflict == null) {
                        unconfirmed.add(UnconfirmedPushItem(snap, "冲突回执缺少 conflicts[] 明细，已保留原文。"))
                    } else {
                        val kind = conflict.kind ?: "content"
                        val dataValid = when (kind) {
                            "remote-deleted", "remote-missing" -> conflict.remoteData == null
                            "content", "business-key" -> conflict.remoteData != null
                            else -> false
                        }
                        if (!dataValid) {
                            unconfirmed.add(UnconfirmedPushItem(snap, "冲突回执载荷（kind=$kind）与远端快照不匹配，已保留原文。"))
                        } else {
                            conflicts.add(ConflictPushItem(snap, conflict))
                        }
                    }
                }
                else -> {
                    unconfirmed.add(
                        UnconfirmedPushItem(snap, "收到未知的逐条同步状态「${outcome.status.ifBlank { "空" }}」，已保留待处理原文。")
                    )
                }
            }
        }

        // 汇总计数一致性保护：若存在异常未发送项或计数明显矛盾，给出警示但不影响已被逐条严格核验并无异常的场景；
        // 若出现意外额外项或 applied/skipped 计数严重不符，保守地将 confirmed 全部降级为 unconfirmed 防止脏回包误清队！
        val expectedApplied = confirmed.count { it.status == "applied" }
        val expectedSkipped = confirmed.count { it.status == "skipped_identical" || it.status == "skipped_deleted" } +
            dependencyWaits.size +
            rejections.size +
            conflicts.count { it.conflict.kind == "business-key" }

        val countsConsistent = unexpectedResultKeys.isEmpty() &&
            duplicateOutcomeKeys.isEmpty() &&
            duplicateConflictKeys.isEmpty() &&
            duplicateRejectionKeys.isEmpty() &&
            unconfirmed.isEmpty() &&
            (response.applied == expectedApplied && response.skipped == expectedSkipped)

        val warning = buildList {
            if (unexpectedResultKeys.isNotEmpty()) add("回执包含未发送实体（${unexpectedResultKeys.joinToString()}）")
            if (duplicateOutcomeKeys.isNotEmpty()) add("回执包含重复项（${duplicateOutcomeKeys.joinToString()}）")
            if (unconfirmed.isEmpty() && (response.applied != expectedApplied || response.skipped != expectedSkipped)) {
                add("回执汇总计数与逐条明细不一致（applied=${response.applied}/$expectedApplied, skipped=${response.skipped}/$expectedSkipped）")
            }
        }.joinToString("；").ifBlank { null }

        if (warning != null && (unexpectedResultKeys.isNotEmpty() || (unconfirmed.isEmpty() && (response.applied != expectedApplied || response.skipped != expectedSkipped)))) {
            // 整批存在严重协议计数矛盾时，将本批未出错确认项保守降级为 unconfirmed，确保零误清队
            val downgraded = confirmed.map { UnconfirmedPushItem(it.snapshot, "推送回执计数存在矛盾（$warning），已保守保留待确认。") }
            return PushReconciliationResult(
                confirmed = emptyList(),
                conflicts = conflicts,
                dependencyWaits = dependencyWaits,
                rejections = rejections,
                unconfirmed = unconfirmed + downgraded,
                legacyServerMissingItemResults = false,
                protocolWarning = warning,
            )
        }

        return PushReconciliationResult(
            confirmed = confirmed,
            conflicts = conflicts,
            dependencyWaits = dependencyWaits,
            rejections = rejections,
            unconfirmed = unconfirmed,
            legacyServerMissingItemResults = false,
            protocolWarning = if (!countsConsistent && warning != null) warning else null,
        )
    }
}

data class SentPushSnapshot(
    val seq: Long,
    val entityType: String,
    val entityId: String,
    val op: String, // upsert | delete
    val revision: Int,
    val baseRevision: Int?,
    val updatedAt: Long,
) {
    val key: String get() = SyncProtocolPolicy.entityKey(entityType, entityId)
}

data class ConfirmedPushItem(
    val snapshot: SentPushSnapshot,
    val status: String,
)

data class ConflictPushItem(
    val snapshot: SentPushSnapshot,
    val conflict: SyncPushConflictDto,
)

data class DependencyWaitPushItem(
    val snapshot: SentPushSnapshot,
    val reason: String,
)

data class RejectedPushItem(
    val snapshot: SentPushSnapshot,
    val code: String,
    val message: String,
    val detail: SyncPushRejectionDto,
)

data class UnconfirmedPushItem(
    val snapshot: SentPushSnapshot,
    val reason: String,
)

data class PushReconciliationResult(
    val confirmed: List<ConfirmedPushItem>,
    val conflicts: List<ConflictPushItem>,
    val dependencyWaits: List<DependencyWaitPushItem>,
    val rejections: List<RejectedPushItem>,
    val unconfirmed: List<UnconfirmedPushItem>,
    val legacyServerMissingItemResults: Boolean,
    val protocolWarning: String?,
) {
    val pendingKeys: Set<String>
        get() = buildSet {
            dependencyWaits.forEach { add(it.snapshot.key) }
            rejections.forEach { add(it.snapshot.key) }
            unconfirmed.forEach { add(it.snapshot.key) }
        }
}

data class ValidatedPairingRedeem(
    val secretToken: String,
    val tokenId: String,
    val tokenName: String,
    val scopes: List<String>,
    val workspaceId: String,
    val protocolVersion: String,
)

data class ValidatedSyncStatus(
    val workspaceId: String,
    val protocolVersion: String,
    val canPush: Boolean,
    val latestSeq: Long,
)

class SyncAuthPausedException(message: String) : IllegalStateException(message)
class SyncWorkspaceMismatchException(message: String) : IllegalStateException(message)
class SyncProtocolUpgradeException(message: String) : IllegalStateException(message)
