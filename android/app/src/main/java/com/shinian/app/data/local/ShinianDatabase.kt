package com.shinian.app.data.local

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase

@Database(
    entities = [
        CaptureEntity::class,
        AttemptEntity::class,
        ScheduleEntity::class,
        TopicEntity::class,
        TopicMemberEntity::class,
        SyncOutboxEntity::class,
        SyncConflictEntity::class,
    ],
    version = 1,
    exportSchema = true,
)
abstract class ShinianDatabase : RoomDatabase() {
    abstract fun captureDao(): CaptureDao
    abstract fun attemptDao(): AttemptDao
    abstract fun scheduleDao(): ScheduleDao
    abstract fun topicDao(): TopicDao
    abstract fun syncDao(): SyncDao

    companion object {
        @Volatile
        private var INSTANCE: ShinianDatabase? = null

        fun getInstance(context: Context): ShinianDatabase {
            return INSTANCE ?: synchronized(this) {
                INSTANCE ?: Room.databaseBuilder(
                    context.applicationContext,
                    ShinianDatabase::class.java,
                    "shinian_local.db",
                )
                    .fallbackToDestructiveMigration()
                    .build()
                    .also { INSTANCE = it }
            }
        }
    }
}
