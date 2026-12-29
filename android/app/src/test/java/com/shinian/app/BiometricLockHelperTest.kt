package com.shinian.app

import com.shinian.app.core.security.BiometricLockHelper
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BiometricLockHelperTest {

    @Test
    fun shouldRelock_returnsFalseWhenLockDisabled() {
        assertFalse(
            BiometricLockHelper.shouldRelock(
                lockEnabled = false,
                lastBackgroundAtMs = 1_000L,
                nowMs = 999_000L,
                timeoutSeconds = 0,
            )
        )
    }

    @Test
    fun shouldRelock_locksImmediatelyWhenTimeoutZero() {
        assertTrue(
            BiometricLockHelper.shouldRelock(
                lockEnabled = true,
                lastBackgroundAtMs = 10_000L,
                nowMs = 10_000L,
                timeoutSeconds = 0,
            )
        )
    }

    @Test
    fun shouldRelock_respects60sGraceWindow() {
        val bgAt = 100_000L
        assertFalse(
            BiometricLockHelper.shouldRelock(
                lockEnabled = true,
                lastBackgroundAtMs = bgAt,
                nowMs = bgAt + 45_000L,
                timeoutSeconds = 60,
            )
        )
        assertTrue(
            BiometricLockHelper.shouldRelock(
                lockEnabled = true,
                lastBackgroundAtMs = bgAt,
                nowMs = bgAt + 60_000L,
                timeoutSeconds = 60,
            )
        )
    }
}
