package com.shinian.app.ui.theme

import android.app.Activity
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import com.shinian.app.core.preferences.AccentColorPreset
import com.shinian.app.core.preferences.LiquidGlassStyle

enum class ThemeMode(val key: String, val label: String) {
    SYSTEM("system", "跟随系统"),
    LIGHT("light", "浅色"),
    DARK("dark", "深色");

    companion object {
        fun fromKey(raw: String?): ThemeMode = entries.firstOrNull { it.key == raw } ?: SYSTEM
    }
}

val LocalShinianColors = staticCompositionLocalOf { LightShinianColors }
val LocalLiquidGlassStyle = staticCompositionLocalOf { LiquidGlassStyle.CLEAR }

object ShinianTheme {
    val colors: ShinianColors
        @Composable get() = LocalShinianColors.current
}

private val LightMaterialColors = lightColorScheme(
    primary = ShinianPalette.LightAccent,
    onPrimary = ShinianPalette.LightOnAccent,
    primaryContainer = ShinianPalette.LightAccentSoft,
    onPrimaryContainer = ShinianPalette.LightAccent,
    secondary = ShinianPalette.LightInkSecondary,
    onSecondary = ShinianPalette.LightSurface,
    secondaryContainer = ShinianPalette.LightSurfaceSecondary,
    onSecondaryContainer = ShinianPalette.LightInk,
    background = ShinianPalette.LightBackground,
    onBackground = ShinianPalette.LightInk,
    surface = ShinianPalette.LightSurface,
    onSurface = ShinianPalette.LightInk,
    surfaceVariant = ShinianPalette.LightSurfaceSecondary,
    onSurfaceVariant = ShinianPalette.LightInkSecondary,
    outline = ShinianPalette.LightBorderStrong,
    outlineVariant = ShinianPalette.LightBorder,
    error = ShinianPalette.LightDanger,
    onError = ShinianPalette.LightSurface,
    errorContainer = ShinianPalette.LightDangerSoft,
    onErrorContainer = ShinianPalette.LightDanger,
)

private val DarkMaterialColors = darkColorScheme(
    primary = ShinianPalette.DarkAccent,
    onPrimary = ShinianPalette.DarkOnAccent,
    primaryContainer = ShinianPalette.DarkAccentSoft,
    onPrimaryContainer = ShinianPalette.DarkAccent,
    secondary = ShinianPalette.DarkInkSecondary,
    onSecondary = ShinianPalette.DarkBackground,
    secondaryContainer = ShinianPalette.DarkSurfaceSecondary,
    onSecondaryContainer = ShinianPalette.DarkInk,
    background = ShinianPalette.DarkBackground,
    onBackground = ShinianPalette.DarkInk,
    surface = ShinianPalette.DarkSurface,
    onSurface = ShinianPalette.DarkInk,
    surfaceVariant = ShinianPalette.DarkSurfaceSecondary,
    onSurfaceVariant = ShinianPalette.DarkInkSecondary,
    outline = ShinianPalette.DarkBorderStrong,
    outlineVariant = ShinianPalette.DarkBorder,
    error = ShinianPalette.DarkDanger,
    onError = ShinianPalette.DarkBackground,
    errorContainer = ShinianPalette.DarkDangerSoft,
    onErrorContainer = ShinianPalette.DarkDanger,
)

@Composable
fun ShinianAppTheme(
    themeMode: ThemeMode = ThemeMode.SYSTEM,
    accentPreset: AccentColorPreset = AccentColorPreset.SHINIAN_BLUE,
    liquidGlassStyle: LiquidGlassStyle = LiquidGlassStyle.CLEAR,
    content: @Composable () -> Unit,
) {
    val darkTheme = when (themeMode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }

    val baseShinian = if (darkTheme) DarkShinianColors else LightShinianColors
    val accent = if (darkTheme) accentPreset.darkAccent else accentPreset.lightAccent
    val accentSoft = if (darkTheme) accentPreset.darkAccentSoft else accentPreset.lightAccentSoft
    val onAccent = if (darkTheme) accentPreset.darkOnAccent else accentPreset.lightOnAccent

    val shinianColors = baseShinian.copy(
        accent = accent,
        accentSoft = accentSoft,
        onAccent = onAccent,
    )
    val baseMaterial = if (darkTheme) DarkMaterialColors else LightMaterialColors
    val materialColors = baseMaterial.copy(
        primary = accent,
        onPrimary = onAccent,
        primaryContainer = accentSoft,
        onPrimaryContainer = accent,
    )

    val view = LocalView.current
    if (!view.isInEditMode) {
        SideEffect {
            val window = (view.context as? Activity)?.window ?: return@SideEffect
            val insetsController = WindowCompat.getInsetsController(window, view)
            insetsController.isAppearanceLightStatusBars = !darkTheme
            insetsController.isAppearanceLightNavigationBars = !darkTheme
        }
    }

    CompositionLocalProvider(
        LocalShinianColors provides shinianColors,
        LocalLiquidGlassStyle provides liquidGlassStyle,
    ) {
        MaterialTheme(
            colorScheme = materialColors,
            typography = ShinianTypography,
            shapes = ShinianShapes,
            content = content,
        )
    }
}
