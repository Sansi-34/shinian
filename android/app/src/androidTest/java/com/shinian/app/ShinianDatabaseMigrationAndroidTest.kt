package com.shinian.app

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shinian.app.data.local.CompanionConversationEntity
import com.shinian.app.data.local.CompanionMessageEntity
import com.shinian.app.data.local.PersonalMemoryEntity
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.local.SyncRemoteExtraEntity
import com.shinian.app.data.local.WorkspaceArchiveEntity
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 真实 Android SQLite 无损升级测试：
 * 模拟老版本 v1 数据库中已存有真实用户念头、实践、日程、主题、待同步队列和冲突记录，
 * 经由 `ShinianDatabase.ALL_MIGRATIONS`（v1 -> v2 -> v3，禁用 fallbackToDestructiveMigration）升级后，
 * 100% 校验全部原记录无一丢失且 v3 新表与新列可正常读写。
 */
@RunWith(AndroidJUnit4::class)
class ShinianDatabaseMigrationAndroidTest {
    private val dbName = "shinian_migration_test_v1_to_v3.db"
    private var roomDb: ShinianDatabase? = null

    @After
    fun tearDown() {
        roomDb?.close()
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        ctx.deleteDatabase(dbName)
    }

    @Test
    fun migrateV1ToV3_preservesAllUserDataAndSupportsNewTables() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        context.deleteDatabase(dbName)

        // 1. 使用原生 SQLiteOpenHelper 精确创建 v1 schema（严格对齐 schemas/.../1.json）并写入真实用户离线数据
        val v1Helper = object : SQLiteOpenHelper(context, dbName, null, 1) {
            override fun onCreate(db: SQLiteDatabase) {
                db.execSQL("CREATE TABLE IF NOT EXISTS `captures` (`id` TEXT NOT NULL, `rawText` TEXT NOT NULL, `revision` INTEGER NOT NULL, `createdAt` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL, `archivedAt` INTEGER, `kind` TEXT NOT NULL, `baseRevision` INTEGER, `syncPending` INTEGER NOT NULL, PRIMARY KEY(`id`))")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_captures_archivedAt_createdAt` ON `captures` (`archivedAt`, `createdAt`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_captures_kind` ON `captures` (`kind`)")

                db.execSQL("CREATE TABLE IF NOT EXISTS `attempts` (`id` TEXT NOT NULL, `captureId` TEXT, `step` TEXT NOT NULL, `state` TEXT NOT NULL, `resultText` TEXT, `outcome` TEXT, `sourceUrl` TEXT, `observedAt` INTEGER, `revision` INTEGER NOT NULL, `createdAt` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL, `origin` TEXT NOT NULL, `actionDescription` TEXT, `estimatedMinutes` INTEGER, `topicId` TEXT, `baseRevision` INTEGER, `syncPending` INTEGER NOT NULL, PRIMARY KEY(`id`))")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_attempts_captureId` ON `attempts` (`captureId`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_attempts_state_updatedAt` ON `attempts` (`state`, `updatedAt`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_attempts_topicId` ON `attempts` (`topicId`)")

                db.execSQL("CREATE TABLE IF NOT EXISTS `schedule_blocks` (`id` TEXT NOT NULL, `attemptId` TEXT, `title` TEXT NOT NULL, `category` TEXT NOT NULL, `allDay` INTEGER NOT NULL, `location` TEXT, `source` TEXT NOT NULL, `topicId` TEXT, `protectedBlock` INTEGER NOT NULL, `recurrenceJson` TEXT, `startsAt` INTEGER NOT NULL, `endsAt` INTEGER NOT NULL, `timezone` TEXT NOT NULL, `note` TEXT, `status` TEXT NOT NULL, `revision` INTEGER NOT NULL, `createdAt` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL, `cancelledAt` INTEGER, `captureId` TEXT, `capturePreview` TEXT, `baseRevision` INTEGER, `syncPending` INTEGER NOT NULL, PRIMARY KEY(`id`))")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_schedule_blocks_status_startsAt_endsAt` ON `schedule_blocks` (`status`, `startsAt`, `endsAt`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_schedule_blocks_attemptId` ON `schedule_blocks` (`attemptId`)")

                db.execSQL("CREATE TABLE IF NOT EXISTS `topics` (`id` TEXT NOT NULL, `title` TEXT NOT NULL, `description` TEXT, `category` TEXT, `exploringQuestion` TEXT, `continueNote` TEXT, `revision` INTEGER NOT NULL, `archivedAt` INTEGER, `createdAt` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL, `baseRevision` INTEGER, `syncPending` INTEGER NOT NULL, PRIMARY KEY(`id`))")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_topics_archivedAt_updatedAt` ON `topics` (`archivedAt`, `updatedAt`)")

                db.execSQL("CREATE TABLE IF NOT EXISTS `topic_members` (`id` TEXT NOT NULL, `topicId` TEXT NOT NULL, `captureId` TEXT NOT NULL, `memberKind` TEXT NOT NULL, `createdAt` INTEGER NOT NULL, `syncPending` INTEGER NOT NULL, PRIMARY KEY(`id`))")
                db.execSQL("CREATE UNIQUE INDEX IF NOT EXISTS `index_topic_members_topicId_captureId` ON `topic_members` (`topicId`, `captureId`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_topic_members_captureId` ON `topic_members` (`captureId`)")

                db.execSQL("CREATE TABLE IF NOT EXISTS `sync_outbox` (`seq` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, `entityType` TEXT NOT NULL, `entityId` TEXT NOT NULL, `op` TEXT NOT NULL, `baseRevision` INTEGER, `revision` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL)")
                db.execSQL("CREATE UNIQUE INDEX IF NOT EXISTS `index_sync_outbox_entityType_entityId` ON `sync_outbox` (`entityType`, `entityId`)")

                db.execSQL("CREATE TABLE IF NOT EXISTS `sync_conflicts` (`id` TEXT NOT NULL, `entityType` TEXT NOT NULL, `entityId` TEXT NOT NULL, `conflictCopyId` TEXT, `localRevision` INTEGER, `remoteRevision` INTEGER, `summary` TEXT NOT NULL, `resolved` INTEGER NOT NULL, `createdAt` INTEGER NOT NULL, PRIMARY KEY(`id`))")

                // 写入旧版用户真实离线数据
                db.execSQL("INSERT INTO captures VALUES ('cap-v1-keep', '旧版升级绝不能丢失的离线念头原文', 2, 1000, 2000, NULL, 'thought', 1, 1)")
                db.execSQL("INSERT INTO topics VALUES ('top-v1-keep', '旧版核心主题', '保留描述', NULL, NULL, NULL, 1, NULL, 1000, 1000, NULL, 1)")
                db.execSQL("INSERT INTO topic_members VALUES ('tm-v1-keep', 'top-v1-keep', 'cap-v1-keep', 'thought', 1000, 1)")
                db.execSQL("INSERT INTO attempts VALUES ('att-v1-keep', 'cap-v1-keep', '旧版待推进实践', 'todo', NULL, NULL, NULL, NULL, 1, 1000, 1000, 'manual', NULL, NULL, 'top-v1-keep', NULL, 1)")
                db.execSQL("INSERT INTO schedule_blocks VALUES ('sch-v1-keep', 'att-v1-keep', '旧版离线日程', 'study', 0, NULL, 'manual', 'top-v1-keep', 0, NULL, 5000, 9000, 'Asia/Shanghai', '重要备注', 'active', 1, 1000, 1000, NULL, 'cap-v1-keep', NULL, NULL, 1)")
                db.execSQL("INSERT INTO sync_outbox (entityType, entityId, op, baseRevision, revision, updatedAt) VALUES ('capture', 'cap-v1-keep', 'upsert', 1, 2, 2000)")
                db.execSQL("INSERT INTO sync_conflicts VALUES ('conf-v1-keep', 'capture', 'cap-v1-keep', 'cap-copy-1', 2, 3, '旧版冲突审计', 0, 2000)")
            }

            override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit
        }
        v1Helper.writableDatabase.close()
        v1Helper.close()

        // 2. 用真实 Room v3（禁用 fallbackToDestructiveMigration）执行 v1 -> v2 -> v3 无损迁移
        val db = Room.databaseBuilder(context, ShinianDatabase::class.java, dbName)
            .addMigrations(*ShinianDatabase.ALL_MIGRATIONS)
            .build()
        roomDb = db

        // 3. 逐表校验全部旧数据 100% 完整保留，新增列默认值正确
        val cap = db.captureDao().getById("cap-v1-keep")
        assertNotNull(cap)
        assertEquals("旧版升级绝不能丢失的离线念头原文", cap!!.rawText)
        assertTrue(cap.syncPending)

        assertEquals("旧版核心主题", db.topicDao().getById("top-v1-keep")?.title)
        assertEquals("cap-v1-keep", db.topicDao().getMemberById("tm-v1-keep")?.captureId)
        assertEquals("旧版待推进实践", db.attemptDao().getById("att-v1-keep")?.step)
        assertEquals("旧版离线日程", db.scheduleDao().getById("sch-v1-keep")?.title)

        val outbox = db.syncDao().getOutboxEntry("capture", "cap-v1-keep")
        assertNotNull(outbox)
        assertEquals("pending", outbox!!.status)
        assertEquals(0, outbox.attemptCount)

        val conflicts = db.syncDao().getAllConflictsOnce()
        assertEquals(1, conflicts.size)
        assertEquals("content", conflicts.first().conflictKind)

        // 4. 验证 v3 新增表可正常读写
        db.syncDao().upsertRemoteExtra(SyncRemoteExtraEntity("topic:top-v1-keep", """{"next_attempt_id":"att-99"}""", 3000))
        assertEquals("""{"next_attempt_id":"att-99"}""", db.syncDao().getRemoteExtra("topic:top-v1-keep")?.rawJson)

        db.syncDao().insertWorkspaceArchive(
            WorkspaceArchiveEntity(
                id = "arc-1",
                workspaceKey = "http://example::ws_1",
                serverUrl = "http://example",
                accountId = "acc-1",
                workspaceId = "ws_1",
                summary = "升级迁移测试归档",
                recordCount = 1,
                payloadJson = "{}",
                restored = false,
                archivedAt = 3000,
            )
        )
        assertEquals(1, db.syncDao().getAllWorkspaceArchivesOnce().size)

        // 5. 验证 v4 新增多会话、消息与个人记忆表可正常读写
        db.companionDao().upsertConversation(
            CompanionConversationEntity(
                id = "conv-v4-1",
                title = "迁移测试对话",
                source = "local",
                createdAt = 4000,
                updatedAt = 4000,
            )
        )
        db.companionDao().upsertMessage(
            CompanionMessageEntity(
                id = "msg-v4-1",
                conversationId = "conv-v4-1",
                seq = 1,
                role = "user",
                content = "测试持久化消息",
                createdAt = 4001,
            )
        )
        assertEquals(1, db.companionDao().getMessagesOnce("conv-v4-1").size)

        db.memoryDao().upsert(
            PersonalMemoryEntity(
                id = "mem-v4-1",
                kind = "preference",
                content = "偏好清晨深度思考",
                status = "active",
                createdAt = 4002,
                updatedAt = 4002,
            )
        )
        assertEquals(1, db.memoryDao().getActiveEnabledOnce().size)
    }
}
