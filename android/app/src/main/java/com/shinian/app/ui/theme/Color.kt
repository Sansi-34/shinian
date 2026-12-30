package com.shinian.app.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color

/**
 * 拾念 SHINIAN · Ink × 液态毛玻璃双主题色板
 * - 深色模式：OLED 纯黑画布 (#000000) + 无边框微抬升深灰卡 (#121212) + 拾念蓝 (#3898FF) + 莫兰迪日程色
 * - 浅色模式：温润纸白画布 (#F3F2EE) + 纯白无框大圆角卡 (#FFFFFF) + 拾念蓝 (#007AFF) + 柔和墨色排版
 */
object ShinianPalette {
    // ---------- 浅色主题（温润纸白） ----------
    val LightBackground = Color(0xFFF3F2EE)
    val LightBackgroundElevated = Color(0xFFECEAE4)
    val LightSurface = Color(0xFFFFFFFF)
    val LightSurfaceGlass = Color(0xF5FFFFFF)
    val LightSurfaceSecondary = Color(0xFFECEAE4)
    val LightSurfaceSunk = Color(0xFFE5E2DB)
    val LightInk = Color(0xF0181818)
    val LightInkSecondary = Color(0xB8181818)
    val LightInkTertiary = Color(0x8F181818)
    val LightBorder = Color(0x11000000)
    val LightBorderStrong = Color(0x1F000000)
    val LightSolid = Color(0xFF181818)
    val LightOnSolid = Color(0xFFFFFFFF)
    val LightAccent = Color(0xFF007AFF)
    val LightAccentSoft = Color(0x16007AFF)
    val LightOnAccent = Color(0xFFFFFFFF)

    // 浅色语义色
    val LightSuccess = Color(0xFF2B7A4B)
    val LightSuccessSoft = Color(0x162B7A4B)
    val LightInfo = Color(0xFF2B6CB0)
    val LightInfoSoft = Color(0x162B6CB0)
    val LightWarning = Color(0xFFB46914)
    val LightWarningSoft = Color(0x18B46914)
    val LightDanger = Color(0xFFC53B3B)
    val LightDangerSoft = Color(0x16C53B3B)
    val LightPurple = Color(0xFF6B4FA8)
    val LightPurpleSoft = Color(0x166B4FA8)

    // ---------- 深色主题（OLED Ink 纯黑） ----------
    val DarkBackground = Color(0xFF000000)
    val DarkBackgroundElevated = Color(0xFF0B0B0B)
    val DarkSurface = Color(0xFF121212)
    val DarkSurfaceGlass = Color(0xF2181818)
    val DarkSurfaceSecondary = Color(0xFF1E1E1E)
    val DarkSurfaceSunk = Color(0xFF262626)
    val DarkInk = Color(0xF0FFFFFF)
    val DarkInkSecondary = Color(0x94FFFFFF)
    val DarkInkTertiary = Color(0x70FFFFFF)
    val DarkBorder = Color(0x14FFFFFF)
    val DarkBorderStrong = Color(0x1FFFFFFF)
    val DarkSolid = Color(0xF0FFFFFF)
    val DarkOnSolid = Color(0xFF000000)
    val DarkAccent = Color(0xFF3898FF)
    val DarkAccentSoft = Color(0x263898FF)
    val DarkOnAccent = Color(0xFFFFFFFF)

    // 深色语义色
    val DarkSuccess = Color(0xFF4DDB87)
    val DarkSuccessSoft = Color(0x1F4DDB87)
    val DarkInfo = Color(0xFF7DD3FC)
    val DarkInfoSoft = Color(0x1F7DD3FC)
    val DarkWarning = Color(0xFFF7BA4D)
    val DarkWarningSoft = Color(0x1FF7BA4D)
    val DarkDanger = Color(0xFFFF6E6E)
    val DarkDangerSoft = Color(0x1FFF6E6E)
    val DarkPurple = Color(0xFFC4B5FD)
    val DarkPurpleSoft = Color(0x1FC4B5FD)

    // 莫兰迪低饱和日程四色（耐看克制，双主题通用）
    val ToneSlate = Color(0xFF7C93AD)
    val ToneSage = Color(0xFF769C84)
    val ToneAmber = Color(0xFFC29457)
    val ToneRose = Color(0xFFB87985)
}

@Immutable
data class ShinianColors(
    val isDark: Boolean,
    val background: Color,
    val backgroundElevated: Color,
    val surface: Color,
    val surfaceGlass: Color,
    val surfaceSecondary: Color,
    val surfaceSunk: Color,
    val ink: Color,
    val inkSecondary: Color,
    val inkTertiary: Color,
    val border: Color,
    val borderStrong: Color,
    val solid: Color,
    val onSolid: Color,
    val accent: Color,
    val accentSoft: Color,
    val onAccent: Color,
    val success: Color,
    val successSoft: Color,
    val info: Color,
    val infoSoft: Color,
    val warning: Color,
    val warningSoft: Color,
    val danger: Color,
    val dangerSoft: Color,
    val purple: Color,
    val purpleSoft: Color,
    val toneSlate: Color = ShinianPalette.ToneSlate,
    val toneSage: Color = ShinianPalette.ToneSage,
    val toneAmber: Color = ShinianPalette.ToneAmber,
    val toneRose: Color = ShinianPalette.ToneRose,
)

val LightShinianColors = ShinianColors(
    isDark = false,
    background = ShinianPalette.LightBackground,
    backgroundElevated = ShinianPalette.LightBackgroundElevated,
    surface = ShinianPalette.LightSurface,
    surfaceGlass = ShinianPalette.LightSurfaceGlass,
    surfaceSecondary = ShinianPalette.LightSurfaceSecondary,
    surfaceSunk = ShinianPalette.LightSurfaceSunk,
    ink = ShinianPalette.LightInk,
    inkSecondary = ShinianPalette.LightInkSecondary,
    inkTertiary = ShinianPalette.LightInkTertiary,
    border = ShinianPalette.LightBorder,
    borderStrong = ShinianPalette.LightBorderStrong,
    solid = ShinianPalette.LightSolid,
    onSolid = ShinianPalette.LightOnSolid,
    accent = ShinianPalette.LightAccent,
    accentSoft = ShinianPalette.LightAccentSoft,
    onAccent = ShinianPalette.LightOnAccent,
    success = ShinianPalette.LightSuccess,
    successSoft = ShinianPalette.LightSuccessSoft,
    info = ShinianPalette.LightInfo,
    infoSoft = ShinianPalette.LightInfoSoft,
    warning = ShinianPalette.LightWarning,
    warningSoft = ShinianPalette.LightWarningSoft,
    danger = ShinianPalette.LightDanger,
    dangerSoft = ShinianPalette.LightDangerSoft,
    purple = ShinianPalette.LightPurple,
    purpleSoft = ShinianPalette.LightPurpleSoft,
)

val DarkShinianColors = ShinianColors(
    isDark = true,
    background = ShinianPalette.DarkBackground,
    backgroundElevated = ShinianPalette.DarkBackgroundElevated,
    surface = ShinianPalette.DarkSurface,
    surfaceGlass = ShinianPalette.DarkSurfaceGlass,
    surfaceSecondary = ShinianPalette.DarkSurfaceSecondary,
    surfaceSunk = ShinianPalette.DarkSurfaceSunk,
    ink = ShinianPalette.DarkInk,
    inkSecondary = ShinianPalette.DarkInkSecondary,
    inkTertiary = ShinianPalette.DarkInkTertiary,
    border = ShinianPalette.DarkBorder,
    borderStrong = ShinianPalette.DarkBorderStrong,
    solid = ShinianPalette.DarkSolid,
    onSolid = ShinianPalette.DarkOnSolid,
    accent = ShinianPalette.DarkAccent,
    accentSoft = ShinianPalette.DarkAccentSoft,
    onAccent = ShinianPalette.DarkOnAccent,
    success = ShinianPalette.DarkSuccess,
    successSoft = ShinianPalette.DarkSuccessSoft,
    info = ShinianPalette.DarkInfo,
    infoSoft = ShinianPalette.DarkInfoSoft,
    warning = ShinianPalette.DarkWarning,
    warningSoft = ShinianPalette.DarkWarningSoft,
    danger = ShinianPalette.DarkDanger,
    dangerSoft = ShinianPalette.DarkDangerSoft,
    purple = ShinianPalette.DarkPurple,
    purpleSoft = ShinianPalette.DarkPurpleSoft,
)
