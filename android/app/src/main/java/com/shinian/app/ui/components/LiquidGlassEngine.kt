package com.shinian.app.ui.components

import android.graphics.RenderEffect as AndroidRenderEffect
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.interaction.InteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RenderEffect
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import com.shinian.app.core.preferences.LiquidGlassStyle
import com.shinian.app.ui.theme.LocalLiquidGlassStyle
import com.shinian.app.ui.theme.ShinianTheme
import kotlin.math.roundToInt

/**
 * 拾念 SHINIAN · Apple iOS 26 风格原生 Liquid Glass 光学渲染引擎
 *
 * 设计原则（严格遵循 Apple HIG Liquid Glass）：
 * 1. 严格分层：仅用于悬浮导航与控制层（悬浮底栏、顶部胶囊、分段滑块、浮层按钮），绝不污染正文卡片与列表内容。
 * 2. 真实光学折射：Android 13+（API 33+）使用 GraphicsLayer 实时采集底层内容纹理，经 GPU 链式
 *    RenderEffect（Gaussian Blur → AGSL SDF 法线边缘透镜折射 + 微弱色散 + 提鲜 + 斜向双焦点镜面高光刃）渲染。
 * 3. 老机型无损降级：Android 8–12（API 26–32）或关闭折射模式时，自动降级为通透半透明面 + 多层斜向镜面高光刃 + 内微光。
 * 4. 同心圆角几何（Concentricity）：嵌套圆角严格按 outerRadius - padding 计算，保证光学边缘贴合。
 */

data class LiquidGlassSpec(
    val blurDp: Float,
    val refractionHeightDp: Float,
    val refractionAmountDp: Float,
    val dispersionRatio: Float,
    val vibrancy: Float,
    val tintAlpha: Float,
    val specularStrength: Float,
    val fallbackAlpha: Float,
) {
    companion object {
        fun forStyle(
            style: LiquidGlassStyle,
            isDark: Boolean,
            emphasized: Boolean = false,
        ): LiquidGlassSpec = when (style) {
            LiquidGlassStyle.CLEAR -> {
                if (isDark) {
                    LiquidGlassSpec(
                        blurDp = if (emphasized) 8f else 7f,
                        refractionHeightDp = 24f,
                        refractionAmountDp = if (emphasized) 22f else 26f,
                        dispersionRatio = 0.10f,
                        vibrancy = 1.28f,
                        tintAlpha = if (emphasized) 0.58f else 0.22f,
                        specularStrength = 0.85f,
                        fallbackAlpha = if (emphasized) 0.88f else 0.72f,
                    )
                } else {
                    LiquidGlassSpec(
                        blurDp = if (emphasized) 8f else 6.5f,
                        refractionHeightDp = 24f,
                        refractionAmountDp = if (emphasized) 22f else 26f,
                        dispersionRatio = 0.085f,
                        vibrancy = 1.22f,
                        tintAlpha = if (emphasized) 0.62f else 0.30f,
                        specularStrength = 0.88f,
                        fallbackAlpha = if (emphasized) 0.90f else 0.78f,
                    )
                }
            }
            LiquidGlassStyle.FROSTED -> {
                if (isDark) {
                    LiquidGlassSpec(
                        blurDp = 20f,
                        refractionHeightDp = 18f,
                        refractionAmountDp = 13f,
                        dispersionRatio = 0.04f,
                        vibrancy = 1.14f,
                        tintAlpha = if (emphasized) 0.72f else 0.56f,
                        specularStrength = 0.56f,
                        fallbackAlpha = if (emphasized) 0.92f else 0.88f,
                    )
                } else {
                    LiquidGlassSpec(
                        blurDp = 20f,
                        refractionHeightDp = 18f,
                        refractionAmountDp = 13f,
                        dispersionRatio = 0.035f,
                        vibrancy = 1.10f,
                        tintAlpha = if (emphasized) 0.76f else 0.64f,
                        specularStrength = 0.60f,
                        fallbackAlpha = if (emphasized) 0.94f else 0.90f,
                    )
                }
            }
            LiquidGlassStyle.PURE -> {
                LiquidGlassSpec(
                    blurDp = 0f,
                    refractionHeightDp = 0f,
                    refractionAmountDp = 0f,
                    dispersionRatio = 0f,
                    vibrancy = 1.0f,
                    tintAlpha = if (emphasized) 0.94f else 0.92f,
                    specularStrength = 0.34f,
                    fallbackAlpha = if (emphasized) 0.96f else 0.95f,
                )
            }
        }
    }
}

/**
 * 同心圆角计算器：严格遵循 Apple HIG Concentricity，确保嵌套容器圆角自然贴合。
 */
fun concentricInnerRadius(outerRadiusDp: Float, paddingDp: Float, minRadiusDp: Float = 6f): Float =
    (outerRadiusDp - paddingDp).coerceAtLeast(minRadiusDp)

/**
 * 将底部导航栏或分段控件上的横向拖拽坐标映射为目标索引，防止越界。
 */
fun mapDragXToIndex(dragX: Float, totalWidth: Float, itemCount: Int): Int {
    if (itemCount <= 1 || totalWidth <= 0f) return 0
    val normalized = (dragX / totalWidth).coerceIn(0f, 0.9999f)
    return (normalized * itemCount).toInt().coerceIn(0, itemCount - 1)
}

/**
 * 共享背景采集状态：底层内容树只写、顶层悬浮玻璃只读，彻底杜绝递归绘制与静止功耗。
 */
@Stable
class LiquidBackdropState(
    val sourceLayer: GraphicsLayer,
) {
    var sourcePositionInWindow: Offset = Offset.Zero
        internal set

    var sourceSize: IntSize = IntSize.Zero
        internal set

    internal val contentVersionState = mutableLongStateOf(0L)

    fun notifySourceDrawn() {
        contentVersionState.longValue = contentVersionState.longValue + 1L
    }
}

@Composable
fun rememberLiquidBackdropState(): LiquidBackdropState {
    val layer = rememberGraphicsLayer()
    return remember(layer) { LiquidBackdropState(layer) }
}

val LocalLiquidBackdrop = compositionLocalOf<LiquidBackdropState?> { null }

/**
 * 挂载在页面主体内容容器（例如 Scaffold / LazyColumn）上，实时把内容记录到共享 GraphicsLayer。
 */
fun Modifier.liquidBackdropSource(state: LiquidBackdropState): Modifier = this
    .onGloballyPositioned { coords ->
        state.sourcePositionInWindow = coords.positionInWindow()
        state.sourceSize = coords.size
    }
    .drawWithContent {
        val w = size.width.roundToInt()
        val h = size.height.roundToInt()
        if (w > 0 && h > 0) {
            state.sourceLayer.record(
                density = this,
                layoutDirection = layoutDirection,
                size = IntSize(w, h),
            ) {
                this@drawWithContent.drawContent()
            }
            drawLayer(state.sourceLayer)
            state.notifySourceDrawn()
        } else {
            drawContent()
        }
    }

/**
 * 真正的实时背景采样液态玻璃 Modifier（用于悬浮于 backdropSource 上方的导航栏、浮空按钮、顶栏胶囊）。
 *
 * - Android 13+ (API 33+) 且未关闭折射时：启用 GPU 链式 Blur + AGSL 光学透镜折射 + 微弱色散 + 镜面高光刃。
 * - Android 8–12 或选择「经典纯净」时：自动优雅降级为通透半透明体 + 双焦点斜向镜面高光刃。
 */
fun Modifier.liquidGlassBackdrop(
    cornerRadius: Dp,
    backdropState: LiquidBackdropState? = null,
    tintColor: Color? = null,
    emphasized: Boolean = false,
    lightShift: Float = 0f,
    pressBoost: Float = 0f,
): Modifier = composed {
    val colors = ShinianTheme.colors
    val style = LocalLiquidGlassStyle.current
    val resolvedBackdrop = backdropState ?: LocalLiquidBackdrop.current
    val density = LocalDensity.current
    val shape: Shape = RoundedCornerShape(cornerRadius)
    val spec = remember(style, colors.isDark, emphasized) {
        LiquidGlassSpec.forStyle(style = style, isDark = colors.isDark, emphasized = emphasized)
    }

    val effectiveTint = tintColor ?: if (colors.isDark) {
        Color(0xFF1A1C20)
    } else {
        Color(0xFFFFFFFF)
    }

    val canUseRealtimeAgsl = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        resolvedBackdrop != null &&
        style != LiquidGlassStyle.PURE

    val glassLayer = if (canUseRealtimeAgsl) rememberGraphicsLayer() else null
    val shaderHolder = remember(canUseRealtimeAgsl) {
        if (canUseRealtimeAgsl && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            runCatching { RuntimeShader(LIQUID_GLASS_AGSL) }.getOrNull()
        } else null
    }

    val glassPosHolder = remember { PositionHolder() }
    val cornerRadiusPx = with(density) { cornerRadius.toPx() }
    val blurPx = with(density) { spec.blurDp.dp.toPx() }
    val refractionHeightPx = with(density) { spec.refractionHeightDp.dp.toPx() }
    val refractionAmountPx = with(density) { spec.refractionAmountDp.dp.toPx() }
    val canvasFallbackBg = colors.background

    this
        .onGloballyPositioned { coords ->
            glassPosHolder.positionInWindow = coords.positionInWindow()
        }
        .clip(shape)
        .drawWithContent {
            val w = size.width
            val h = size.height
            if (w <= 1f || h <= 1f) {
                drawContent()
                return@drawWithContent
            }

            if (canUseRealtimeAgsl &&
                glassLayer != null &&
                shaderHolder != null &&
                resolvedBackdrop!!.sourceSize.width > 0 &&
                resolvedBackdrop.sourceSize.height > 0 &&
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            ) {
                // 订阅底层内容重绘版本：仅在底层滚动/更新时触发本节点 GPU Draw，静止 0 功耗
                @Suppress("UNUSED_VARIABLE")
                val tick = resolvedBackdrop.contentVersionState.longValue

                val intSize = IntSize(w.roundToInt().coerceAtLeast(1), h.roundToInt().coerceAtLeast(1))
                val dx = resolvedBackdrop.sourcePositionInWindow.x - glassPosHolder.positionInWindow.x
                val dy = resolvedBackdrop.sourcePositionInWindow.y - glassPosHolder.positionInWindow.y

                glassLayer.record(
                    density = this,
                    layoutDirection = layoutDirection,
                    size = intSize,
                ) {
                    drawRect(color = canvasFallbackBg)
                    translate(left = dx, top = dy) {
                        drawLayer(resolvedBackdrop.sourceLayer)
                    }
                }

                glassLayer.renderEffect = buildLiquidGlassRenderEffect(
                    shader = shaderHolder,
                    width = w,
                    height = h,
                    cornerRadiusPx = cornerRadiusPx,
                    blurPx = blurPx,
                    refractionHeightPx = refractionHeightPx,
                    refractionAmountPx = refractionAmountPx * (1f + pressBoost * 0.25f),
                    dispersionRatio = spec.dispersionRatio,
                    vibrancy = spec.vibrancy,
                    tintColor = effectiveTint,
                    tintAlpha = (spec.tintAlpha + pressBoost * 0.06f).coerceIn(0f, 0.96f),
                    specularStrength = (spec.specularStrength + pressBoost * 0.28f).coerceIn(0f, 1.25f),
                    isDark = colors.isDark,
                    lightShift = lightShift,
                )
                drawLayer(glassLayer)

                // 补一层超细抗锯齿镜面外刃，确保在各类高刷屏幕与浅色纸白下轮廓依然晶莹利落
                drawLiquidSpecularRim(
                    size = size,
                    cornerRadiusPx = cornerRadiusPx,
                    isDark = colors.isDark,
                    intensity = (0.82f + pressBoost * 0.3f).coerceAtMost(1.1f),
                    emphasized = emphasized,
                    lightShift = lightShift,
                )
            } else {
                // Android 8–12 或「经典纯净」优雅降级层：多层物理高光渐变玻璃体
                drawFallbackLiquidGlass(
                    size = size,
                    cornerRadiusPx = cornerRadiusPx,
                    baseTint = effectiveTint,
                    fillAlpha = spec.fallbackAlpha,
                    isDark = colors.isDark,
                    emphasized = emphasized,
                    lightShift = lightShift,
                    pressBoost = pressBoost,
                )
            }

            drawContent()
        }
}

/**
 * 页面内部控制层的光学液态玻璃表面（不依赖外层 Backdrop，零递归风险）：
 * 适用于分段控制器滑块、快速记录面板胶囊、隐私锁水晶徽章等。
 */
fun Modifier.liquidGlassSurface(
    cornerRadius: Dp,
    tintColor: Color? = null,
    emphasized: Boolean = false,
    lightShift: Float = 0f,
    pressBoost: Float = 0f,
): Modifier = composed {
    val colors = ShinianTheme.colors
    val style = LocalLiquidGlassStyle.current
    val density = LocalDensity.current
    val cornerRadiusPx = with(density) { cornerRadius.toPx() }
    val shape = RoundedCornerShape(cornerRadius)
    val baseTint = tintColor ?: if (colors.isDark) Color(0xFF282B31) else Color(0xFFFFFFFF)
    val fillAlpha = when (style) {
        LiquidGlassStyle.CLEAR -> if (emphasized) 0.88f else if (colors.isDark) 0.62f else 0.84f
        LiquidGlassStyle.FROSTED -> if (emphasized) 0.92f else if (colors.isDark) 0.78f else 0.92f
        LiquidGlassStyle.PURE -> if (emphasized) 0.96f else if (colors.isDark) 0.88f else 0.96f
    }

    this
        .clip(shape)
        .drawWithContent {
            if (size.width > 1f && size.height > 1f) {
                drawFallbackLiquidGlass(
                    size = size,
                    cornerRadiusPx = cornerRadiusPx,
                    baseTint = baseTint,
                    fillAlpha = fillAlpha,
                    isDark = colors.isDark,
                    emphasized = emphasized,
                    lightShift = lightShift,
                    pressBoost = pressBoost,
                )
            }
            drawContent()
        }
}

/**
 * Apple 液态按压弹性反馈：按下时微幅柔软缩放并在松手时以物理弹簧回弹。
 */
@Composable
fun rememberLiquidPressScale(
    interactionSource: InteractionSource,
    pressedScale: Float = 0.93f,
): Pair<Float, Float> {
    val isPressed by interactionSource.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (isPressed) pressedScale else 1f,
        animationSpec = spring(dampingRatio = 0.60f, stiffness = 460f),
        label = "liquid_press_scale",
    )
    val pressBoost by animateFloatAsState(
        targetValue = if (isPressed) 1f else 0f,
        animationSpec = spring(dampingRatio = 0.78f, stiffness = 420f),
        label = "liquid_press_boost",
    )
    return scale to pressBoost
}

/**
 * Modifier 便捷版液态弹性形变。
 */
fun Modifier.liquidPressMotion(
    scale: Float,
): Modifier = this.graphicsLayer {
    scaleX = scale
    scaleY = scale
}

private class PositionHolder {
    var positionInWindow: Offset = Offset.Zero
}

@RequiresApi(Build.VERSION_CODES.TIRAMISU)
private fun buildLiquidGlassRenderEffect(
    shader: RuntimeShader,
    width: Float,
    height: Float,
    cornerRadiusPx: Float,
    blurPx: Float,
    refractionHeightPx: Float,
    refractionAmountPx: Float,
    dispersionRatio: Float,
    vibrancy: Float,
    tintColor: Color,
    tintAlpha: Float,
    specularStrength: Float,
    isDark: Boolean,
    lightShift: Float,
): RenderEffect {
    shader.setFloatUniform("size", width, height)
    shader.setFloatUniform("cornerRadius", cornerRadiusPx.coerceAtMost(minOf(width, height) * 0.5f))
    shader.setFloatUniform("refractionHeight", refractionHeightPx.coerceAtLeast(1f))
    shader.setFloatUniform("refractionAmount", refractionAmountPx.coerceAtLeast(0f))
    shader.setFloatUniform("dispersionRatio", dispersionRatio.coerceIn(0f, 0.2f))
    shader.setFloatUniform("vibrancy", vibrancy.coerceIn(0.8f, 1.5f))
    shader.setFloatUniform("tintColor", tintColor.red, tintColor.green, tintColor.blue, tintAlpha)
    shader.setFloatUniform("specularStrength", specularStrength)
    shader.setFloatUniform("isDark", if (isDark) 1f else 0f)
    shader.setFloatUniform("lightShift", lightShift.coerceIn(-1f, 1f))

    val shaderEffect = AndroidRenderEffect.createRuntimeShaderEffect(shader, "contents")
    val chained = if (blurPx >= 0.8f) {
        val blurEffect = AndroidRenderEffect.createBlurEffect(blurPx, blurPx, Shader.TileMode.CLAMP)
        AndroidRenderEffect.createChainEffect(shaderEffect, blurEffect)
    } else {
        shaderEffect
    }
    return chained.asComposeRenderEffect()
}

private fun androidx.compose.ui.graphics.drawscope.DrawScope.drawFallbackLiquidGlass(
    size: Size,
    cornerRadiusPx: Float,
    baseTint: Color,
    fillAlpha: Float,
    isDark: Boolean,
    emphasized: Boolean,
    lightShift: Float,
    pressBoost: Float,
) {
    val radius = CornerRadius(
        cornerRadiusPx.coerceAtMost(size.minDimension * 0.5f),
        cornerRadiusPx.coerceAtMost(size.minDimension * 0.5f),
    )

    // 1. 主体柔和透光底色（尊重传入 tintColor 自身的 alpha 乘数，避免透明水晶被覆写成硬实色）
    val effectiveAlpha = (baseTint.alpha * fillAlpha + pressBoost * 0.05f).coerceIn(0f, 0.98f)
    drawRoundRect(
        color = baseTint.copy(alpha = effectiveAlpha),
        cornerRadius = radius,
    )

    // 2. 顶部曲面环境受光（模拟玻璃凸面顶部光泽）
    val domeAlpha = when {
        emphasized -> 0.24f + pressBoost * 0.10f
        isDark -> 0.09f + pressBoost * 0.08f
        else -> 0.36f + pressBoost * 0.12f
    }
    drawRoundRect(
        brush = Brush.verticalGradient(
            0.0f to Color.White.copy(alpha = domeAlpha),
            0.48f to Color.White.copy(alpha = domeAlpha * 0.14f),
            1.0f to Color.Transparent,
        ),
        cornerRadius = radius,
    )

    // 3. 底部柔和漫反射微光（玻璃折射底边反光）
    drawRoundRect(
        brush = Brush.verticalGradient(
            0.0f to Color.Transparent,
            0.78f to Color.Transparent,
            1.0f to if (isDark || emphasized) Color.White.copy(alpha = 0.06f) else Color.Black.copy(alpha = 0.035f),
        ),
        cornerRadius = radius,
    )

    // 4. 双焦点斜向镜面高光刃
    drawLiquidSpecularRim(
        size = size,
        cornerRadiusPx = cornerRadiusPx,
        isDark = isDark,
        intensity = (0.95f + pressBoost * 0.25f).coerceAtMost(1.2f),
        emphasized = emphasized,
        lightShift = lightShift,
    )
}

private fun androidx.compose.ui.graphics.drawscope.DrawScope.drawLiquidSpecularRim(
    size: Size,
    cornerRadiusPx: Float,
    isDark: Boolean,
    intensity: Float,
    emphasized: Boolean,
    lightShift: Float,
) {
    val clampedRadius = cornerRadiusPx.coerceAtMost(size.minDimension * 0.5f)
    val radius = CornerRadius(clampedRadius, clampedRadius)
    val strokePx = 1.05.dp.toPx()
    val shiftX = size.width * 0.18f * lightShift.coerceIn(-1f, 1f)

    val topLeftHighlight = when {
        emphasized -> Color.White.copy(alpha = (0.58f * intensity).coerceAtMost(0.85f))
        isDark -> Color.White.copy(alpha = (0.42f * intensity).coerceAtMost(0.70f))
        else -> Color.White.copy(alpha = (0.86f * intensity).coerceAtMost(0.95f))
    }
    val midEdge = when {
        emphasized -> Color.White.copy(alpha = 0.14f)
        isDark -> Color.White.copy(alpha = 0.08f)
        else -> Color.Black.copy(alpha = 0.08f)
    }
    val bottomRightBounce = when {
        emphasized -> Color.White.copy(alpha = (0.30f * intensity).coerceAtMost(0.55f))
        isDark -> Color.White.copy(alpha = (0.20f * intensity).coerceAtMost(0.40f))
        else -> Color.White.copy(alpha = (0.52f * intensity).coerceAtMost(0.75f))
    }

    drawRoundRect(
        brush = Brush.linearGradient(
            0.0f to topLeftHighlight,
            0.38f to midEdge,
            0.66f to midEdge,
            1.0f to bottomRightBounce,
            start = Offset(shiftX, 0f),
            end = Offset(size.width + shiftX, size.height),
        ),
        topLeft = Offset(strokePx * 0.5f, strokePx * 0.5f),
        size = Size((size.width - strokePx).coerceAtLeast(1f), (size.height - strokePx).coerceAtLeast(1f)),
        cornerRadius = CornerRadius((clampedRadius - strokePx * 0.5f).coerceAtLeast(0f)),
        style = Stroke(width = strokePx),
    )

    // 浅色主题外侧追加 0.5dp 极细压边，避免白卡上白亮玻璃轮廓融化
    if (!isDark && !emphasized) {
        val outerHairline = 0.5.dp.toPx()
        drawRoundRect(
            color = Color.Black.copy(alpha = 0.09f),
            topLeft = Offset(outerHairline * 0.5f, outerHairline * 0.5f),
            size = Size((size.width - outerHairline).coerceAtLeast(1f), (size.height - outerHairline).coerceAtLeast(1f)),
            cornerRadius = radius,
            style = Stroke(width = outerHairline),
        )
    }
}

/**
 * AGSL 光学液态玻璃片元着色器（Android 13+ Skia RuntimeShader）
 *
 * 物理管线：
 * 1. 计算圆角矩形有向距离场（SDF）与边缘外向法线；
 * 2. 在边缘弯曲倒角带内按球面斜率弯曲采样坐标（真实凸透镜光学折射）；
 * 3. 对 R/G/B 通道施加极克制的偏移模拟水晶棱镜微色散；
 * 4. 提升穿透色饱和度（Vibrancy）并混合轻盈玻璃色调；
 * 5. 叠加顶部曲面环境受光与双焦点动态镜面高光刃（Specular Rim）。
 */
internal val LIQUID_GLASS_AGSL = """
    uniform shader contents;
    uniform float2 size;
    uniform float cornerRadius;
    uniform float refractionHeight;
    uniform float refractionAmount;
    uniform float dispersionRatio;
    uniform float vibrancy;
    uniform float4 tintColor;
    uniform float specularStrength;
    uniform float isDark;
    uniform float lightShift;

    float sdRoundedBox(float2 p, float2 b, float r) {
        float2 q = abs(p) - b + float2(r);
        return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
    }

    float2 calcNormal(float2 p, float2 b, float r) {
        float eps = 1.0;
        float dx = sdRoundedBox(p + float2(eps, 0.0), b, r) - sdRoundedBox(p - float2(eps, 0.0), b, r);
        float dy = sdRoundedBox(p + float2(0.0, eps), b, r) - sdRoundedBox(p - float2(0.0, eps), b, r);
        float2 g = float2(dx, dy);
        float len = length(g);
        return len > 0.0001 ? g / len : float2(0.0, -1.0);
    }

    half4 main(float2 fragCoord) {
        float2 halfSize = max(size * 0.5, float2(1.0));
        float r = min(cornerRadius, min(halfSize.x, halfSize.y));
        float2 p = fragCoord - halfSize;

        float d = sdRoundedBox(p, halfSize, r);
        float inset = max(0.0, -d);

        // 边缘光学透镜弯曲权重（中心平坦清晰、边缘陡峭折射）
        float t = clamp(1.0 - inset / max(refractionHeight, 1.0), 0.0, 1.0);
        float bend = t * t * (0.30 + 0.70 * t);

        float2 n = calcNormal(p, halfSize, r);
        float2 offset = -n * bend * refractionAmount;

        float2 minCoord = float2(1.0);
        float2 maxCoord = max(size - float2(1.0), float2(1.0));

        float2 coordG = clamp(fragCoord + offset, minCoord, maxCoord);
        float2 coordR = clamp(fragCoord + offset * (1.0 + dispersionRatio), minCoord, maxCoord);
        float2 coordB = clamp(fragCoord + offset * (1.0 - dispersionRatio), minCoord, maxCoord);

        half4 sampleR = contents.eval(coordR);
        half4 sampleG = contents.eval(coordG);
        half4 sampleB = contents.eval(coordB);

        half3 refracted = half3(sampleR.r, sampleG.g, sampleB.b);

        // 提鲜（Vibrancy）：避免模糊后背景色彩发灰
        half luma = dot(refracted, half3(0.299, 0.587, 0.114));
        refracted = clamp(mix(half3(luma), refracted, half(vibrancy)), half3(0.0), half3(1.0));

        // 玻璃轻染色融合
        half3 body = mix(refracted, half3(tintColor.rgb), half(tintColor.a));

        // 顶部柔和曲面环境反光
        float topFactor = smoothstep(0.45, -0.95, p.y / max(halfSize.y, 1.0));
        float domeGlow = topFactor * (isDark > 0.5 ? 0.055 : 0.16);
        body += half3(domeGlow);

        // 动态双焦点镜面高光刃（左上主光 + 右下环境回光，随 lightShift 微移）
        float2 lightPrimary = normalize(float2(-0.68 + lightShift * 0.36, -0.73));
        float2 lightSecondary = normalize(float2(0.58 - lightShift * 0.24, 0.81));
        float spec1 = pow(max(0.0, dot(n, lightPrimary)), 2.3);
        float spec2 = pow(max(0.0, dot(n, lightSecondary)), 3.0) * 0.48;

        float rimBand = smoothstep(3.0, 0.35, inset);
        float innerBevel = smoothstep(refractionHeight * 0.75, 0.0, inset) * 0.11;
        float rimBase = isDark > 0.5 ? 0.10 : 0.18;
        float rimLight = (rimBase + (spec1 + spec2) * specularStrength) * rimBand;

        body += half3(rimLight + innerBevel * (spec1 * 0.65 + 0.18));

        return half4(clamp(body, half3(0.0), half3(1.0)), 1.0);
    }
""".trimIndent()
