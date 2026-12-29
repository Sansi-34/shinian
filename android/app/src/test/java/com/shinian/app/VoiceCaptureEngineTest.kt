package com.shinian.app

import com.shinian.app.core.voice.VoiceCaptureEngine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class VoiceCaptureEngineTest {

    @Test
    fun encodePcmToWav_writesValidRiffWaveHeader() {
        val pcm = ByteArray(3200) { (it % 127).toByte() } // 0.1s 16kHz mono 16-bit
        val wav = VoiceCaptureEngine.encodePcmToWav(pcm, sampleRate = 16000, channels = 1, bitsPerSample = 16)

        assertEquals(44 + pcm.size, wav.size)
        assertEquals("RIFF", String(wav, 0, 4, Charsets.US_ASCII))
        assertEquals("WAVE", String(wav, 8, 4, Charsets.US_ASCII))
        assertEquals("fmt ", String(wav, 12, 4, Charsets.US_ASCII))
        assertEquals("data", String(wav, 36, 4, Charsets.US_ASCII))
        val dataSize = ByteBuffer.wrap(wav, 40, 4).order(ByteOrder.LITTLE_ENDIAN).int
        assertEquals(pcm.size, dataSize)
    }

    @Test
    fun computeNormalizedRms_scalesQuietAndLoudAudioInBounds() {
        val silent = ShortArray(256) { 0 }
        val loud = ShortArray(256) { 12000 }
        val qAmp = VoiceCaptureEngine.computeNormalizedRms(silent, silent.size)
        val lAmp = VoiceCaptureEngine.computeNormalizedRms(loud, loud.size)
        assertTrue(qAmp in 0.05f..0.15f)
        assertTrue(lAmp >= 0.9f && lAmp <= 1.0f)
    }

    @Test
    fun parseTranscriptionResponse_extractsJsonTextAndStripsSenseVoiceTags() {
        val json = """{"text":"<|zh|><|NEUTRAL|><|Speech|>今天下午三点复习操作系统红黑树。"}"""
        assertEquals(
            "今天下午三点复习操作系统红黑树。",
            VoiceCaptureEngine.parseTranscriptionResponse(json),
        )
        assertEquals(
            "直接返回纯文本也能解析",
            VoiceCaptureEngine.parseTranscriptionResponse("  直接返回纯文本也能解析  "),
        )
    }
}
