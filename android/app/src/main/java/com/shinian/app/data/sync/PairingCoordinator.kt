package com.shinian.app.data.sync

import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.PairingRedeemRequest
import com.shinian.app.data.remote.ShinianApiService
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

data class VerifiedDeviceBinding(
    val serverUrl: String,
    val workspaceId: String,
    val secretToken: String,
    val tokenId: String,
    val tokenName: String,
    val protocolVersion: String,
    val latestSeq: Long,
)

/**
 * 拾念 0.1.6 一次性设备配对与令牌绑定校验协调器（零 Android 依赖，支持 MockWebServer 端到端单测）。
 *
 * 严格遵循 docs/sync-0.1.6.md 认证隔离与失败保全原则：
 * 1. 配对码仅放入 POST /api/settings/sync/pairings/redeem 请求体，绝不写入 URL、日志、错误文本或任何持久化存储；
 * 2. 兑换请求仅走已登录主人会话（无 Agent Bearer），失败后绝不自动循环重试；
 * 3. 兑换成功后，必须通过完全独立的无 Cookie 客户端向同一已确认服务器调用
 *    GET /api/agent/v1/sync/status（仅携带新 Bearer + X-Shinian-Workspace-Id），
 *    核对工作空间头/体一致、protocolVersion=shinian-sync-v1、canPush=true 后才返回可落盘凭据；
 * 4. 任何一步失败都不改动已有绑定配置。
 */
class PairingCoordinator(
    private val isolatedApiFactory: (serverUrl: String) -> ShinianApiService = { url ->
        ApiClientFactory.createIsolatedService(url)
    },
) {
    /**
     * 执行一次性设备配对码兑换与二次独立状态校验。
     * 注意：调用方必须确保 `sessionApi` 已指向 `confirmedServerUrl` 且拥有有效主人 Web 会话 Cookie（不带 Bearer）。
     */
    suspend fun redeemAndVerify(
        confirmedServerUrl: String,
        rawPairingCode: String,
        deviceName: String,
        sessionApi: ShinianApiService,
    ): Result<VerifiedDeviceBinding> {
        val cleanCode = rawPairingCode.trim().uppercase()
        if (cleanCode.length < 6) {
            return Result.failure(IllegalArgumentException("请输入完整的一次性设备配对码。"))
        }
        val cleanDeviceName = deviceName.trim().ifBlank { "拾念 Android 手机" }.take(64)

        // 1. 通过主人 Web 会话一次性兑换配对码（绝不重试循环、绝不把配对码写入日志或报错）
        val redeemRes = try {
            sessionApi.redeemPairingCode(
                PairingRedeemRequest(
                    code = cleanCode,
                    deviceName = cleanDeviceName,
                )
            )
        } catch (e: Exception) {
            return Result.failure(IllegalStateException(describeRedeemNetworkError(e)))
        }

        if (!redeemRes.isSuccessful) {
            val err = ApiClientFactory.parseErrorBody(redeemRes.errorBody()?.string())
            val msg = when (redeemRes.code()) {
                400 -> err?.message ?: "配对码无效、已过期或已被使用，请在电脑端重新生成一次性配对码。"
                401 -> err?.message ?: "当前工作区登录会话已失效，请先重新登录管理员账号后再配对。"
                403 -> when (err?.error) {
                    "mixed_credentials" -> "检测到凭据混用，配对码只能通过管理员登录会话兑换，已中止操作。"
                    else -> err?.message ?: "当前连接模式不允许兑换配对码，请使用受保护工作区管理员会话重试。"
                }
                404 -> "当前拾念服务端不支持 0.1.6 一次性配对码（HTTP 404），请先升级服务端，或使用下方旧版设备令牌入口。"
                429 -> err?.message ?: "配对码尝试过于频繁已被临时锁定，请稍后再试或重新生成配对码。"
                else -> err?.message ?: "兑换配对码失败（HTTP ${redeemRes.code()}），原有同步配置未作任何改动。"
            }
            return Result.failure(IllegalStateException(msg))
        }

        val redeemed = SyncProtocolPolicy.validatePairingRedeemResponse(redeemRes.body())
            .getOrElse { return Result.failure(it) }

        // 2. 强制用无 Cookie 的独立客户端，仅向用户已确认的同一服务发起 status 校验
        return verifyTokenAgainstStatus(
            confirmedServerUrl = confirmedServerUrl,
            rawToken = redeemed.secretToken,
            expectedWorkspaceId = redeemed.workspaceId,
            tokenId = redeemed.tokenId,
            tokenName = redeemed.tokenName,
        )
    }

    /**
     * 校验手工输入的旧版设备令牌或刚兑换出的新令牌：
     * 仅使用独立无 Cookie 客户端向 `confirmedServerUrl` 发送 `GET /api/agent/v1/sync/status`，
     * 核对工作空间响应体与 `X-Shinian-Workspace-Id` 响应头一致性以及 `canPush == true`。
     */
    suspend fun verifyTokenAgainstStatus(
        confirmedServerUrl: String,
        rawToken: String,
        expectedWorkspaceId: String? = null,
        tokenId: String = "",
        tokenName: String = "",
    ): Result<VerifiedDeviceBinding> {
        val cleanToken = rawToken.trim()
        if (!SyncProtocolPolicy.isValidDeviceToken(cleanToken)) {
            return Result.failure(IllegalArgumentException("设备令牌格式无效，应为拾念签发的 shn_... 令牌。"))
        }

        val isolatedApi = isolatedApiFactory(confirmedServerUrl)
        val statusRes = try {
            isolatedApi.getSyncStatus(
                bearerAuth = "Bearer $cleanToken",
                workspaceId = expectedWorkspaceId?.trim()?.ifBlank { null },
            )
        } catch (e: Exception) {
            return Result.failure(
                IllegalStateException("设备令牌状态核验遇到网络异常：${e.message ?: "请检查网络后重试"}（原有同步配置未改动）")
            )
        }

        val err = if (!statusRes.isSuccessful) ApiClientFactory.parseErrorBody(statusRes.errorBody()?.string()) else null
        val validated = SyncProtocolPolicy.validateSyncStatusResponse(
            httpCode = statusRes.code(),
            body = statusRes.body(),
            headerWorkspaceId = statusRes.headers()[SyncProtocolPolicy.WORKSPACE_HEADER],
            expectedWorkspaceId = expectedWorkspaceId,
            requireCanPush = true,
            errorMessage = err?.message ?: err?.error,
        ).getOrElse { return Result.failure(it) }

        return Result.success(
            VerifiedDeviceBinding(
                serverUrl = confirmedServerUrl,
                workspaceId = validated.workspaceId,
                secretToken = cleanToken,
                tokenId = tokenId,
                tokenName = tokenName.ifBlank { "拾念 Android 设备" },
                protocolVersion = validated.protocolVersion,
                latestSeq = validated.latestSeq,
            )
        )
    }

    private fun describeRedeemNetworkError(e: Exception): String = when (e) {
        is SocketTimeoutException -> "兑换配对码请求超时，原有配置未改动。如电脑端提示配对码已消耗，请重新生成新的配对码。"
        is ConnectException -> "无法连接到拾念服务器，未修改现有同步绑定。"
        is UnknownHostException -> "服务器域名无法解析，未修改现有同步绑定。"
        is SSLException -> "HTTPS 证书校验失败，未修改现有同步绑定。"
        else -> "兑换配对码时发生网络异常（${e.message ?: e::class.java.simpleName}），原有配置未改动。"
    }
}
