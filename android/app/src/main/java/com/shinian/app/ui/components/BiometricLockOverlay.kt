package com.shinian.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.shinian.app.ui.theme.ShinianTheme

/**
 * 拾念全屏隐私锁遮罩：
 * - 彻底遮盖底层念头、日程与日记内容，防止旁人窥视；
 * - 进入后自动唤起系统指纹 / 面容 / 锁屏密码验证，失败时支持一键重试。
 */
@Composable
fun BiometricLockOverlay(
    errorText: String?,
    onRequestUnlock: () -> Unit,
) {
    val colors = ShinianTheme.colors

    LaunchedEffect(Unit) {
        onRequestUnlock()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .clickable(enabled = false) {}, // 阻断穿透点击到底层内容
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 32.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Box(
                modifier = Modifier
                    .size(88.dp)
                    .liquidGlassSurface(
                        cornerRadius = 44.dp,
                        tintColor = colors.accentSoft,
                        emphasized = false,
                        lightShift = -0.25f,
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Outlined.Lock,
                    contentDescription = "已锁定",
                    tint = colors.accent,
                    modifier = Modifier.size(34.dp),
                )
            }
            Spacer(Modifier.height(22.dp))
            Text(
                text = "拾念 SHINIAN",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.Bold,
                color = colors.ink,
            )
            Spacer(Modifier.height(6.dp))
            Text(
                text = "已开启生物识别隐私锁，验证后查看你的个人记录",
                style = MaterialTheme.typography.bodySmall,
                color = colors.inkSecondary,
                textAlign = TextAlign.Center,
            )
            if (!errorText.isNullOrBlank()) {
                Spacer(Modifier.height(14.dp))
                Text(
                    text = errorText,
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.danger,
                    textAlign = TextAlign.Center,
                )
            }
            Spacer(Modifier.height(28.dp))
            Button(
                onClick = onRequestUnlock,
                shape = RoundedCornerShape(16.dp),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                modifier = Modifier.height(50.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.Fingerprint,
                    contentDescription = null,
                    tint = colors.onAccent,
                    modifier = Modifier.size(20.dp),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    text = "指纹 / 面容解锁",
                    style = MaterialTheme.typography.titleSmall,
                    color = colors.onAccent,
                )
            }
        }
    }
}
