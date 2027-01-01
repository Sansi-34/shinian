# ================= 拾念 SHINIAN Release R8 / ProGuard 规则 =================

# 保留注解、内部类与泛型签名（Retrofit / Kotlinx Serialization / Room 依赖）
-keepattributes *Annotation*, InnerClasses, Signature, EnclosingMethod
-keepattributes RuntimeVisibleAnnotations, RuntimeVisibleParameterAnnotations

# ---------- Kotlinx Serialization ----------
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class com.shinian.app.data.remote.**$$serializer { *; }
-keepclassmembers class com.shinian.app.data.remote.** {
    *** Companion;
}
-keep class com.shinian.app.data.remote.** { *; }
-keep,includedescriptorclasses class com.shinian.app.ui.mine.**$$serializer { *; }
-keepclassmembers class com.shinian.app.ui.mine.** {
    *** Companion;
}

# ---------- Retrofit & OkHttp ----------
-keep,allowobfuscation,allowshrinking interface retrofit2.Call
-keep,allowobfuscation,allowshrinking class retrofit2.Response
-keep,allowobfuscation,allowshrinking class kotlin.coroutines.Continuation
-keep class com.shinian.app.data.remote.ShinianApiService { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-dontwarn org.codehaus.mojo.animal_sniffer.**

# ---------- Room & WorkManager ----------
-keep class * extends androidx.room.RoomDatabase
-keep @androidx.room.Entity class * { *; }
-keep @androidx.room.Dao interface * { *; }
-keep class * extends androidx.work.Worker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}
-keep class * extends androidx.work.CoroutineWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}

# ---------- 组件、小组件、磁贴与前台服务 ----------
-keep class com.shinian.app.widget.** { *; }
-keep class com.shinian.app.core.tile.** { *; }
-keep class com.shinian.app.core.focus.FocusTimerService { *; }
-keep class com.shinian.app.core.notification.ScheduleReminderWorker { *; }
-keep class com.shinian.app.data.sync.SyncWorker { *; }

# ---------- 清理 Release 调试日志 ----------
-assumenosideeffects class android.util.Log {
    public static int v(...);
    public static int d(...);
}
