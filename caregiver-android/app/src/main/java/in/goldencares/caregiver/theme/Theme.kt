package `in`.goldencares.caregiver.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

val BrandPrimary = Color(0xFF443322)
val BrandPrimaryDark = Color(0xFF2E2216)
val BrandPrimarySoft = Color(0xFFE9DFD3)
val BrandBackground = Color(0xFFF2EBE1)
val BrandSurface = Color(0xFFFFFFFF)
val BrandSurfaceMuted = Color(0xFFEAE1D5)
val BrandBorder = Color(0xFFDCD1C2)
val BrandText = Color(0xFF1F1914)
val BrandMuted = Color(0xFF6B5E52)

val BrandEmerald = Color(0xFF15803D)
val BrandEmeraldSoft = Color(0xFFDCFCE7)
val BrandAmber = Color(0xFFB45309)
val BrandAmberSoft = Color(0xFFFEF3C7)
val BrandBlue = Color(0xFF1D4ED8)
val BrandBlueSoft = Color(0xFFDBEAFE)
val BrandDanger = Color(0xFFB91C1C)
val BrandDangerSoft = Color(0xFFFEE2E2)

private val GoldenCaresLightColors = lightColorScheme(
    primary = BrandPrimary,
    onPrimary = Color.White,
    primaryContainer = BrandPrimarySoft,
    onPrimaryContainer = BrandPrimaryDark,
    secondary = BrandEmerald,
    onSecondary = Color.White,
    secondaryContainer = BrandEmeraldSoft,
    onSecondaryContainer = BrandEmerald,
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
