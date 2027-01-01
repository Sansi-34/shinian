package com.shinian.app.data.local

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [
        CaptureEntity::class,
        AttemptEntity::class,
        ScheduleEntity::class,
        TopicEntity::class,
        TopicMemberEntity::class,
        SyncOutboxEntity::class,
        SyncConflictEntity::class,
        KnowledgeLinkEntity::class,
        SyncRemoteExtraEntity::class,
        SyncPendingRemoteEntity::class,
        WorkspaceArchiveEntity::class,
        CompanionConversationEntity::class,
        CompanionMessageEntity::class,
        PersonalMemoryEntity::class,
    ],
    version = 4,
    exportSchema = true,
)
abstract class ShinianDatabase : RoomDatabase() {
    abstract fun captureDao(): CaptureDao
    abstract fun attemptDao(): AttemptDao
    abstract fun scheduleDao(): ScheduleDao
    abstract fun topicDao(): TopicDao
    abstract fun syncDao(): SyncDao
    abstract fun knowledgeLinkDao(): KnowledgeLinkDao
    abstract fun companionDao(): CompanionDao
    abstract fun memoryDao(): MemoryDao

    companion object {
        @Volatile
        private var INSTANCE: ShinianDatabase? = null

        /**
         * 无损增量迁移 1 -> 2：新增 knowledge_links 星图显式连线表，完整保留用户现有本地数据。
         */
        val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `knowledge_links` (
                        `id` TEXT NOT NULL,
                        `sourceId` TEXT NOT NULL,
                        `targetId` TEXT NOT NULL,
                        `label` TEXT NOT NULL,
                        `createdAt` INTEGER NOT NULL,
                        PRIMARY KEY(`id`)
                    )
                    """.trimIndent()
                )
                db.execSQL(
                    "CREATE UNIQUE INDEX IF NOT EXISTS `index_knowledge_links_sourceId_targetId` ON `knowledge_links` (`sourceId`, `targetId`)"
                )
                db.execSQL(
                    "CREATE INDEX IF NOT EXISTS `index_knowledge_links_targetId` ON `knowledge_links` (`targetId`)"
                )
            }
        }

        /**
         * 无损增量迁移 2 -> 3（拾念 0.1.6 同步保护）：
         * - 为 sync_outbox 增加逐条状态/原因/重试计数/快照字段；
         * - 为 sync_conflicts 增加冲突类型与本地/云端差异快照字段；
         * - 新增 sync_remote_extras（防空值覆盖云端）、sync_pending_remote（缺父暂存）与 workspace_archives（切换工作空间隔离保全）。
         * 严禁破坏性重建：所有旧表数据 100% 原样保留。
         */
        val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE `sync_outbox` ADD COLUMN `status` TEXT NOT NULL DEFAULT 'pending'")
                db.execSQL("ALTER TABLE `sync_outbox` ADD COLUMN `failureCode` TEXT")
                db.execSQL("ALTER TABLE `sync_outbox` ADD COLUMN `failureMessage` TEXT")
                db.execSQL("ALTER TABLE `sync_outbox` ADD COLUMN `attemptCount` INTEGER NOT NULL DEFAULT 0")
                db.execSQL("ALTER TABLE `sync_outbox` ADD COLUMN `lastAttemptAt` INTEGER")
                db.execSQL("ALTER TABLE `sync_outbox` ADD COLUMN `payloadSnapshot` TEXT")
                db.execSQL(
                    "CREATE INDEX IF NOT EXISTS `index_sync_outbox_status_seq` ON `sync_outbox` (`status`, `seq`)"
                )

                db.execSQL("ALTER TABLE `sync_conflicts` ADD COLUMN `conflictKind` TEXT NOT NULL DEFAULT 'content'")
                db.execSQL("ALTER TABLE `sync_conflicts` ADD COLUMN `localSnapshot` TEXT")
                db.execSQL("ALTER TABLE `sync_conflicts` ADD COLUMN `remoteSnapshot` TEXT")
                db.execSQL("ALTER TABLE `sync_conflicts` ADD COLUMN `relatedInfo` TEXT")

                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `sync_remote_extras` (
                        `entityKey` TEXT NOT NULL,
                        `rawJson` TEXT NOT NULL,
                        `updatedAt` INTEGER NOT NULL,
                        PRIMARY KEY(`entityKey`)
                    )
                    """.trimIndent()
                )
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `sync_pending_remote` (
                        `entityKey` TEXT NOT NULL,
                        `entityType` TEXT NOT NULL,
                        `entityId` TEXT NOT NULL,
                        `seq` INTEGER NOT NULL,
                        `op` TEXT NOT NULL,
                        `dataJson` TEXT NOT NULL,
                        `reason` TEXT NOT NULL,
                        `createdAt` INTEGER NOT NULL,
                        PRIMARY KEY(`entityKey`)
                    )
                    """.trimIndent()
                )
                db.execSQL(
                    "CREATE INDEX IF NOT EXISTS `index_sync_pending_remote_entityType_seq` ON `sync_pending_remote` (`entityType`, `seq`)"
                )
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `workspace_archives` (
                        `id` TEXT NOT NULL,
                        `workspaceKey` TEXT NOT NULL,
                        `serverUrl` TEXT NOT NULL,
                        `accountId` TEXT NOT NULL,
                        `workspaceId` TEXT NOT NULL,
                        `summary` TEXT NOT NULL,
                        `recordCount` INTEGER NOT NULL,
                        `payloadJson` TEXT NOT NULL,
                        `restored` INTEGER NOT NULL,
                        `archivedAt` INTEGER NOT NULL,
                        PRIMARY KEY(`id`)
                    )
                    """.trimIndent()
                )
            }
        }

        /**
         * 无损增量迁移 3 -> 4（AI 成长伙伴进阶）：
         * - 新增 companion_conversations 与 companion_messages 持久化多会话表；
         * - 新增 personal_memories 个人长期记忆与待确认候选表。
         * 严禁修改或清理既有业务表与同步表。
         */
        val MIGRATION_3_4 = object : Migration(3, 4) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `companion_conversations` (
                        `id` TEXT NOT NULL,
                        `title` TEXT NOT NULL,
                        `source` TEXT NOT NULL,
                        `serverRevision` INTEGER NOT NULL,
                        `modelLabel` TEXT,
                        `messageCount` INTEGER NOT NULL,
                        `lastMessagePreview` TEXT NOT NULL,
                        `createdAt` INTEGER NOT NULL,
                        `updatedAt` INTEGER NOT NULL,
                        PRIMARY KEY(`id`)
                    )
                    """.trimIndent()
                )
                db.execSQL(
                    "CREATE INDEX IF NOT EXISTS `index_companion_conversations_updatedAt` ON `companion_conversations` (`updatedAt`)"
                )

                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `companion_messages` (
                        `id` TEXT NOT NULL,
                        `conversationId` TEXT NOT NULL,
                        `seq` INTEGER NOT NULL,
                        `role` TEXT NOT NULL,
                        `content` TEXT NOT NULL,
                        `modelInfo` TEXT,
                        `status` TEXT NOT NULL,
                        `createdAt` INTEGER NOT NULL,
                        PRIMARY KEY(`id`)
                    )
                    """.trimIndent()
                )
                db.execSQL(
                    "CREATE INDEX IF NOT EXISTS `index_companion_messages_conversationId_seq` ON `companion_messages` (`conversationId`, `seq`)"
                )

                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `personal_memories` (
                        `id` TEXT NOT NULL,
                        `kind` TEXT NOT NULL,
                        `title` TEXT,
                        `content` TEXT NOT NULL,
                        `status` TEXT NOT NULL,
                        `source` TEXT NOT NULL,
                        `sourceRef` TEXT NOT NULL,
                        `enabled` INTEGER NOT NULL,
                        `revision` INTEGER NOT NULL,
                        `createdAt` INTEGER NOT NULL,
                        `updatedAt` INTEGER NOT NULL,
                        PRIMARY KEY(`id`)
                    )
                    """.trimIndent()
                )
                db.execSQL(
                    "CREATE INDEX IF NOT EXISTS `index_personal_memories_status_updatedAt` ON `personal_memories` (`status`, `updatedAt`)"
                )
                db.execSQL(
                    "CREATE INDEX IF NOT EXISTS `index_personal_memories_kind` ON `personal_memories` (`kind`)"
                )
            }
        }

        val ALL_MIGRATIONS: Array<Migration> = arrayOf(MIGRATION_1_2, MIGRATION_2_3, MIGRATION_3_4)

        fun getInstance(context: Context): ShinianDatabase {
            return INSTANCE ?: synchronized(this) {
                INSTANCE ?: Room.databaseBuilder(
                    context.applicationContext,
                    ShinianDatabase::class.java,
                    "shinian_local.db",
                )
                    .addMigrations(*ALL_MIGRATIONS)
                    // 严格禁止 fallbackToDestructiveMigration()，杜绝升级时清空用户离线数据
                    .build()
                    .also { INSTANCE = it }
            }
        }
    }
}
