package com.shinian.app

import com.shinian.app.core.preferences.LiquidGlassStyle
import com.shinian.app.ui.components.LIQUID_GLASS_AGSL
import com.shinian.app.ui.components.LiquidGlassSpec
import com.shinian.app.ui.components.concentricInnerRadius
import com.shinian.app.ui.components.mapDragXToIndex
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LiquidGlassMathTest {

    @Test
    fun liquidGlassStyleFromKeyResolvesAndFallsBackToClear() {
        assertEquals(LiquidGlassStyle.CLEAR, LiquidGlassStyle.fromKey("clear"))
        assertEquals(LiquidGlassStyle.FROSTED, LiquidGlassStyle.fromKey("frosted"))
        assertEquals(LiquidGlassStyle.PURE, LiquidGlassStyle.fromKey("pure"))
        assertEquals(LiquidGlassStyle.CLEAR, LiquidGlassStyle.fromKey(null))
        assertEquals(LiquidGlassStyle.CLEAR, LiquidGlassStyle.fromKey("unknown"))
    }

    @Test
    fun concentricInnerRadiusFollowsAppleConcentricityRule() {
        assertEquals(26f, concentricInnerRadius(outerRadiusDp = 31f, paddingDp = 5f), 0.001f)
        assertEquals(12f, concentricInnerRadius(outerRadiusDp = 16f, paddingDp = 4f), 0.001f)
        // 内边距过大时保护最小可用圆角
        assertEquals(6f, concentricInnerRadius(outerRadiusDp = 8f, paddingDp = 10f), 0.001f)
    }

    @Test
    fun liquidGlassSpecsMaintainOpticalHierarchyAcrossStylesAndThemes() {
        for (isDark in listOf(false, true)) {
            val clear = LiquidGlassSpec.forStyle(LiquidGlassStyle.CLEAR, isDark = isDark)
            val frosted = LiquidGlassSpec.forStyle(LiquidGlassStyle.FROSTED, isDark = isDark)
            val pure = LiquidGlassSpec.forStyle(LiquidGlassStyle.PURE, isDark = isDark)

            // Clear 比 Frosted 更通透且透镜折射更明显，Frosted 比 Clear 模糊更强、底色对比更高
            assertTrue(clear.tintAlpha < frosted.tintAlpha)
            assertTrue(clear.refractionAmountDp > frosted.refractionAmountDp)
            assertTrue(frosted.blurDp > clear.blurDp)
            assertTrue(clear.specularStrength > frosted.specularStrength)

            // Pure 模式关闭实时折射与模糊
            assertEquals(0f, pure.blurDp, 0.001f)
            assertEquals(0f, pure.refractionAmountDp, 0.001f)
            assertTrue(pure.fallbackAlpha >= 0.94f)
        }
    }

    @Test
    fun dragXMappingClampsAndSelectsExpectedTabSlot() {
        assertEquals(0, mapDragXToIndex(dragX = -20f, totalWidth = 400f, itemCount = 4))
        assertEquals(0, mapDragXToIndex(dragX = 50f, totalWidth = 400f, itemCount = 4))
        assertEquals(1, mapDragXToIndex(dragX = 150f, totalWidth = 400f, itemCount = 4))
        assertEquals(2, mapDragXToIndex(dragX = 250f, totalWidth = 400f, itemCount = 4))
        assertEquals(3, mapDragXToIndex(dragX = 399f, totalWidth = 400f, itemCount = 4))
        assertEquals(3, mapDragXToIndex(dragX = 900f, totalWidth = 400f, itemCount = 4))
        assertEquals(0, mapDragXToIndex(dragX = 100f, totalWidth = 0f, itemCount = 4))
    }

    @Test
    fun agslShaderContainsRequiredUniformsAndEntryPoint() {
        assertTrue(LIQUID_GLASS_AGSL.contains("uniform shader contents;"))
        assertTrue(LIQUID_GLASS_AGSL.contains("uniform float2 size;"))
        assertTrue(LIQUID_GLASS_AGSL.contains("uniform float refractionAmount;"))
        assertTrue(LIQUID_GLASS_AGSL.contains("uniform float lightShift;"))
        assertTrue(LIQUID_GLASS_AGSL.contains("half4 main(float2 fragCoord)"))
    }
}
