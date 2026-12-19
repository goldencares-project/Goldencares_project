package `in`.goldencares.caregiver.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

val BrandPrimary = Color(0xFF443322)
val BrandPrimaryDark = Color(0xFF2E2216)
val BrandBackground = Color(0xFFFAF8F5)
val BrandSurface = Color(0xFFFFFFFF)
val BrandSurfaceMuted = Color(0xFFF3EFE9)
val BrandBorder = Color(0xFFE6DFD5)
val BrandText = Color(0xFF1F1914)
val BrandMuted = Color(0xFF6B5E52)
val BrandEmerald = Color(0xFF15803D)
val BrandAmber = Color(0xFFB45309)
val BrandDanger = Color(0xFFB91C1C)

private val GoldenCaresLightColors = lightColorScheme(
    primary = BrandPrimary,
    onPrimary = Color.White,
    primaryContainer = BrandSurfaceMuted,
    onPrimaryContainer = BrandPrimaryDark,
    secondary = BrandEmerald,
    onSecondary = Color.White,
    background = BrandBackground,
    onBackground = BrandText,
    surface = BrandSurface,
    onSurface = BrandText,
    surfaceVariant = BrandSurfaceMuted,
    onSurfaceVariant = BrandMuted,
    outline = BrandBorder,
    error = BrandDanger,
    onError = Color.White,
)

@Composable
fun GoldenCaresTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = GoldenCaresLightColors,
        content = content
    )
}
