# 拾念 0.1.6 同步协议与验收

本页面向桌面、Web 和 Android 的开发与联调。用户操作见[设备连接指南](deploy-docker-mcp.md#独立桌面工作空间与云端交换记录)。Android 的任务单与验收范围见[并行开发说明](ANTIGRAVITY-0.1.6-ANDROID.md)。

## 设备与工作空间

浏览器登录同一台服务就能查看共享记录。独立设备的本地库通过 `shinian-sync-v1` 交换增量。每台设备应使用单独的令牌。绑定只建立授权，首次数据合并仍需确认。

| 主人操作 | 请求 | 结果 |
| --- | --- | --- |
| 查看本工作空间的授权 | `GET /api/settings/sync/devices` | `workspaceId`、`canPair`、`pending` 和设备列表。列表只包含具备 sync 权限的令牌，最近访问时间包括该令牌的其他访问 |
| 签发手机配对码 | `POST /api/settings/sync/pairings`，提交 `{}` | 只在此返回 `pairingId`、`code`、`expiresAt`，到期时间为 Unix 毫秒 |
| 作废当前码 | `DELETE /api/settings/sync/pairings/{pairingId}` | `cancelled` 表示是否成功。旧页面作废旧码不会影响新码 |
| 兑换设备令牌 | `POST /api/settings/sync/pairings/redeem`，提交 `code` 和 `deviceName` | 单次返回 `secretToken`、公开令牌信息 `token`、`workspaceId` 和 `protocolVersion` |
| 添加独立电脑 | `POST /api/settings/agent-tokens` | 用独立名称和 `read, write, sync` 三项权限创建专用令牌 |
| 重新授权既有设备 | `POST /api/settings/agent-tokens/{id}/pair-sync` | 显式增加 sync 权限，保留该令牌现有的内容权限 |
| 撤销指定设备 | `POST /api/settings/agent-tokens/{id}/revoke` | 该令牌后续请求失效。已复制的数据及独立的主人登录会话仍保留 |

手机配对码的签发、兑换和作废都要求同一工作空间的有效 Web 主人会话。只带会话 Cookie，不附带 Agent Bearer。桌面回环服务和本机免登录直入不签发手机配对码。配对成功会授予读取、写入和同步权限，双向同步包括传播删除。不要给普通 Agent 增加整库同步权限。

配对码存于单个服务进程的内存，5 分钟内有效。新码替换旧码，进程重启后失效。单个有效码连续输错 5 次作废。多实例部署时，签发与兑换要落在同一个进程。若兑换请求超时，先检查设备列表，撤销无法确认归属的授权，再生成新码。

## 同步请求

1. 先向已确认的地址请求 `GET /api/agent/v1/sync/status`。同步通道只用设备 Bearer，避免携带主人 Cookie。已知工作空间时同时发送 `X-Shinian-Workspace-Id`。响应的同名头和 `workspaceId` 必须与兑换结果一致。双向同步还需要 `canPush` 为 true。
2. 已绑定设备每次调用 `/api/agent/v1/sync/` 下的 `status`、`pull`、`push`、`events` 都携带预期工作空间头。服务端收到不匹配的标识会在读写前返回 409。客户端还要在应用记录或确认进度前验证成功响应的同名头。反向代理需转发这个头。
3. 拉取采用 `GET /api/agent/v1/sync/pull?cursor=0&limit=200`。按页提交数据和游标。依赖排序和同实体多次编辑会改变顺序，不能依靠数组最后一项推算游标。遇到空页跳号、游标回退或不再前进时，保留最后成功提交的进度。本轮超过 50 页时桌面端会等待下轮继续拉取，暂缓上传。
4. 推送采用 `POST /api/agent/v1/sync/push`。同一页内按实体归并，最多发送 500 项。保存发出时的快照，按 `entityType + entityId` 匹配回执。绑定后的桌面端必须收到完整逐项凭证。请求期间的新编辑留待下次上传。
5. 撤销或权限不足时暂停自动同步。因地址、账号或工作空间变化而中断的请求，不得把旧响应结算到新工作空间。

| 逐项结果 | 如何处理 |
| --- | --- |
| `applied` | 确认发出时的版本 |
| `skipped_identical` | 仅对应内容相同的 upsert |
| `skipped_deleted` | 仅对应已删除的 delete |
| `skipped_dependency` | 保留原文，补齐必需父记录后再试 |
| `rejected` | 匹配 `rejected[]`。只在已可靠隔离时越过该记录，其他拒绝保留待处理状态 |
| `conflict` | 匹配 `conflicts[]`。先保全冲突内容，按冲突类型处理，失败时回滚 |
| 缺项、重复、矛盾、未知状态 | 保留未确认的发送窗口，不能仅凭 HTTP 200 或成功总数清队 |

## 桌面端升级与恢复

- 先升级云端，在独立桌面版测试并保存。测试接口 `POST /api/settings/sync/test` 接收候选地址、令牌和是否允许内网。换地址时必须重新提供令牌。测试不替换已有配置，不触发数据合并。
- 配置保存使用 `PATCH /api/settings/sync`。切换目标时传入测试得到的 `confirmWorkspaceId`，保存时再次校验。已核对过的服务地址与原工作空间绑定。若同一地址改指另一个工作空间，请核对部署或恢复原服务，避免直接覆盖。
- `GET /api/settings/sync` 返回的 `bindingId` 是当前配置版本。新版界面在保存、立即同步和隔离处置时提交 `expectedBindingId`。若其他窗口已更改配置，操作会返回 409，请刷新后重新核对。
- 未核验的旧连接暂停自动同步。切换目标或重置进度时保留原服务的隔离资料。清除设备令牌后，仍可在原目标下选择「保全原文副本」。副本保留在本地记录中，后续合并时可能参与同步。
- 备份保留工作空间身份。首次连接前分别备份两端，避免把恢复出来的同一工作空间当作另一个同步目标。详见[备份与恢复](backup-restore.md)。

## 联调检查

[合成 JSON 样例](../tests/sync001/fixtures/android-0.1.6.json) 可用于 Android MockWebServer。所有凭据和编号仅为示例。混合批次中的 `fixture-new` 和 `fixture-removed` 可以确认，`fixture-attempt` 和 `fixture-invalid` 必须保留。

在隔离测试环境执行 `npm run test:sync`。双实例测试覆盖真实会话、兑换、撤销、201 条离线记录、重发、跨目标保护和样例校验。最后再用支持此协议的 Android 测试包进行跨网络和离线重启验证，检查手机本地原文、设备授权与桌面记录。模拟请求不能代替手机验收。
