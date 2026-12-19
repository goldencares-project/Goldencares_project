package `in`.goldencares.caregiver.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.material.icons.rounded.AdminPanelSettings
import androidx.compose.material.icons.rounded.CameraAlt
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.LocationCity
import androidx.compose.material.icons.rounded.NotificationsActive
import androidx.compose.material.icons.rounded.NotificationsNone
import androidx.compose.material.icons.rounded.Person
import androidx.compose.material.icons.rounded.Restore
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Translate
import androidx.compose.material.icons.rounded.Verified
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material.icons.rounded.WorkHistory
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ColorMatrix
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import `in`.goldencares.caregiver.data.CaregiverNotification
import `in`.goldencares.caregiver.data.CaregiverProfile
import `in`.goldencares.caregiver.theme.BrandAmber
import `in`.goldencares.caregiver.theme.BrandAmberSoft
import `in`.goldencares.caregiver.theme.BrandBlue
import `in`.goldencares.caregiver.theme.BrandBlueSoft
import `in`.goldencares.caregiver.theme.BrandBorder
import `in`.goldencares.caregiver.theme.BrandEmerald
import `in`.goldencares.caregiver.theme.BrandEmeraldSoft
import `in`.goldencares.caregiver.theme.BrandMuted
import `in`.goldencares.caregiver.theme.BrandPrimarySoft

private val CITIES = listOf("Chandigarh", "Mohali", "Panchkula")
private val EXPERIENCE_OPTIONS = listOf(
    "Less than a year" to 0,
    "1–3 years" to 2,
    "3–5 years" to 4,
    "More than 5 years" to 6,
)
private val DELETION_REASONS = listOf(
    "Taking a break",
    "Too few orders",
    "Found another job",
    "App or payment issue",
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ProfileScreen(
    profile: CaregiverProfile,
    notifications: List<CaregiverNotification>,
    busy: Boolean,
    onUploadPhoto: (Uri) -> Unit,
    onUpdateProfile: (name: String, city: String, experience: String, experienceYears: Int, languages: String, availability: String) -> Unit,
    onScheduleDeletion: (feedback: String) -> Unit,
    onCancelDeletion: () -> Unit,
    onSignOut: () -> Unit,
) {
    var showEditDialog by remember { mutableStateOf(false) }
    var showDeactivateDialog by remember { mutableStateOf(false) }

    val photoPickerLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.PickVisualMedia()
    ) { uri ->
        if (uri != null) onUploadPhoto(uri)
    }

    val isDeactivated = profile.deletionStatus == "scheduled"
    val kycVerified = profile.kycStatus == "verified"

    val initials = profile.name
        .split(" ")
        .filter { it.isNotBlank() }
        .take(2)
        .joinToString("") { it.first().uppercaseChar().toString() }
        .ifBlank { "GC" }

    val grayscaleFilter = remember {
        ColorFilter.colorMatrix(ColorMatrix().apply { setToSaturation(0f) })
    }

    Box(modifier = Modifier.fillMaxSize()) {
        Column(modifier = Modifier.fillMaxSize()) {
            // Main profile & alerts content (frozen & grayscale when deactivated)
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
            ) {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxSize()
                        .then(if (isDeactivated) Modifier.alpha(0.55f) else Modifier),
                    contentPadding = PaddingValues(16.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                    userScrollEnabled = !isDeactivated
                ) {
                    item {
                        Column {
                            Text("Profile & Alerts", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                            Spacer(Modifier.height(2.dp))
                            Text(
                                if (isDeactivated) "Account deactivated — reactivate below to restore access"
                                else "Manage your caregiver details and notifications",
                                style = MaterialTheme.typography.bodySmall,
                                color = BrandMuted
                            )
                        }
                    }

                    item {
                        Card(
                            modifier = Modifier.animateContentSize(spring(dampingRatio = Spring.DampingRatioMediumBouncy)),
                            shape = RoundedCornerShape(22.dp),
                            colors = CardDefaults.cardColors(
                                containerColor = if (isDeactivated) Color(0xFFE5E5E5) else MaterialTheme.colorScheme.surface
                            ),
                            border = BorderStroke(1.dp, if (isDeactivated) Color(0xFFBDBDBD) else BrandBorder)
                        ) {
                            Column(modifier = Modifier.padding(18.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween
                                ) {
                                    Row(
                                        modifier = Modifier.weight(1f),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .size(66.dp)
                                                .clickable(enabled = !busy && !isDeactivated) {
                                                    photoPickerLauncher.launch(
                                                        PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
                                                    )
                                                }
                                        ) {
                                            Surface(
                                                modifier = Modifier.size(62.dp).align(Alignment.Center),
                                                shape = CircleShape,
                                                color = if (isDeactivated) Color(0xFF737373) else MaterialTheme.colorScheme.primary
                                            ) {
                                                if (profile.photoUrl.isNotBlank()) {
                                                    AsyncImage(
                                                        model = profile.photoUrl,
                                                        contentDescription = "Profile photo",
                                                        contentScale = ContentScale.Crop,
                                                        colorFilter = if (isDeactivated) grayscaleFilter else null,
                                                        modifier = Modifier.fillMaxSize().clip(CircleShape)
                                                    )
                                                } else {
                                                    Box(contentAlignment = Alignment.Center) {
                                                        Text(
                                                            initials,
                                                            style = MaterialTheme.typography.titleMedium,
                                                            fontWeight = FontWeight.Bold,
                                                            color = Color.White
                                                        )
                                                    }
                                                }
                                            }

                                            // Meta-style green verified badge when KYC is verified
                                            if (kycVerified && !isDeactivated) {
                                                Box(
                                                    modifier = Modifier
                                                        .size(24.dp)
                                                        .align(Alignment.BottomEnd)
                                                        .clip(CircleShape)
                                                        .background(Color.White)
                                                        .padding(2.dp),
                                                    contentAlignment = Alignment.Center
                                                ) {
                                                    Icon(
                                                        imageVector = Icons.Rounded.Verified,
                                                        contentDescription = "Verified caregiver",
                                                        tint = Color(0xFF16A34A),
                                                        modifier = Modifier.fillMaxSize()
                                                    )
                                                }
                                            } else if (!isDeactivated) {
                                                Box(
                                                    modifier = Modifier
                                                        .size(22.dp)
                                                        .align(Alignment.BottomEnd)
                                                        .clip(CircleShape)
                                                        .background(Color.White)
                                                        .border(1.dp, BrandBorder, CircleShape),
                                                    contentAlignment = Alignment.Center
                                                ) {
                                                    Icon(
                                                        imageVector = Icons.Rounded.CameraAlt,
                                                        contentDescription = "Change photo",
                                                        tint = MaterialTheme.colorScheme.primary,
                                                        modifier = Modifier.size(13.dp)
                                                    )
                                                }
                                            }
                                        }

                                        Spacer(Modifier.width(14.dp))
                                        Column {
                                            Row(verticalAlignment = Alignment.CenterVertically) {
                                                Text(
                                                    profile.name.ifBlank { "Caregiver" },
                                                    style = MaterialTheme.typography.titleMedium,
                                                    fontWeight = FontWeight.Bold
                                                )
                                                if (kycVerified && !isDeactivated) {
                                                    Spacer(Modifier.width(5.dp))
                                                    Icon(
                                                        imageVector = Icons.Rounded.Verified,
                                                        contentDescription = "Verified",
                                                        tint = Color(0xFF16A34A),
                                                        modifier = Modifier.size(18.dp)
                                                    )
                                                }
                                            }
                                            if (profile.email.isNotBlank()) {
                                                Text(profile.email, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                                            }
                                            if (profile.phone.isNotBlank()) {
                                                Text(profile.phone, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                                            }
                                            if (!isDeactivated) {
                                                Text(
                                                    "Tap photo to change",
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = MaterialTheme.colorScheme.primary
                                                )
                                            }
                                        }
                                    }

                                    IconButton(
                                        onClick = { showEditDialog = true },
                                        enabled = !busy && !isDeactivated,
                                        colors = IconButtonDefaults.iconButtonColors(
                                            containerColor = if (isDeactivated) Color(0xFFD4D4D4) else BrandPrimarySoft,
                                            contentColor = if (isDeactivated) Color(0xFF737373) else MaterialTheme.colorScheme.primary
                                        )
                                    ) {
                                        Icon(Icons.Rounded.Edit, contentDescription = "Edit profile")
                                    }
                                }

                                Spacer(Modifier.height(14.dp))
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    StatusPill(
                                        icon = Icons.Rounded.VerifiedUser,
                                        label = "KYC: ${profile.kycStatus.replace("_", " ")}",
                                        tint = if (isDeactivated) Color(0xFF525252) else if (kycVerified) BrandEmerald else BrandAmber,
                                        bg = if (isDeactivated) Color(0xFFD4D4D4) else if (kycVerified) BrandEmeraldSoft else BrandAmberSoft
                                    )
                                    StatusPill(
                                        icon = Icons.Rounded.AdminPanelSettings,
                                        label = if (isDeactivated) "Deactivated" else if (profile.isApproved) "Approved" else "Pending approval",
                                        tint = if (isDeactivated) Color(0xFF525252) else if (profile.isApproved) BrandEmerald else BrandAmber,
                                        bg = if (isDeactivated) Color(0xFFD4D4D4) else if (profile.isApproved) BrandEmeraldSoft else BrandAmberSoft
                                    )
                                }

                                Spacer(Modifier.height(16.dp))
                                HorizontalDivider(color = if (isDeactivated) Color(0xFFBDBDBD) else BrandBorder)
                                Spacer(Modifier.height(14.dp))

                                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    ProfileDetailRow(
                                        icon = Icons.Rounded.LocationCity,
                                        iconTint = if (isDeactivated) Color(0xFF525252) else BrandAmber,
                                        iconBg = if (isDeactivated) Color(0xFFD4D4D4) else BrandAmberSoft,
                                        label = "City",
                                        value = profile.city.ifBlank { "Not set" }
                                    )
                                    ProfileDetailRow(
                                        icon = Icons.Rounded.WorkHistory,
                                        iconTint = if (isDeactivated) Color(0xFF525252) else BrandBlue,
                                        iconBg = if (isDeactivated) Color(0xFFD4D4D4) else BrandBlueSoft,
                                        label = "Experience",
                                        value = profile.experience.ifBlank { "Not set" }
                                    )
                                    ProfileDetailRow(
                                        icon = Icons.Rounded.Translate,
                                        iconTint = if (isDeactivated) Color(0xFF525252) else BrandEmerald,
                                        iconBg = if (isDeactivated) Color(0xFFD4D4D4) else BrandEmeraldSoft,
                                        label = "Languages",
                                        value = profile.languages.ifBlank { "Not set" }
                                    )
                                    ProfileDetailRow(
                                        icon = Icons.Rounded.Schedule,
                                        iconTint = if (isDeactivated) Color(0xFF525252) else MaterialTheme.colorScheme.primary,
                                        iconBg = if (isDeactivated) Color(0xFFD4D4D4) else BrandPrimarySoft,
                                        label = "Availability",
                                        value = profile.availability.ifBlank { "Not set" }
                                    )
                                }
                            }
                        }
                    }

                    item {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Text("Notifications", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                            Surface(
                                shape = RoundedCornerShape(50),
                                color = if (isDeactivated) Color(0xFFD4D4D4) else BrandPrimarySoft
                            ) {
                                Text(
                                    "${notifications.size}",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.Bold,
                                    color = if (isDeactivated) Color(0xFF525252) else MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 3.dp)
                                )
                            }
                        }
                    }

                    if (notifications.isEmpty()) {
                        item {
                            Card(
                                shape = RoundedCornerShape(18.dp),
                                colors = CardDefaults.cardColors(
                                    containerColor = if (isDeactivated) Color(0xFFE5E5E5) else MaterialTheme.colorScheme.surface
                                ),
                                border = BorderStroke(1.dp, if (isDeactivated) Color(0xFFBDBDBD) else BrandBorder)
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(16.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Surface(
                                        modifier = Modifier.size(38.dp),
                                        shape = CircleShape,
                                        color = if (isDeactivated) Color(0xFFD4D4D4) else BrandPrimarySoft
                                    ) {
                                        Box(contentAlignment = Alignment.Center) {
                                            Icon(Icons.Rounded.NotificationsNone, contentDescription = null, tint = BrandMuted, modifier = Modifier.size(20.dp))
                                        }
                                    }
                                    Spacer(Modifier.width(12.dp))
                                    Text("No notifications right now.", color = BrandMuted, style = MaterialTheme.typography.bodyMedium)
                                }
                            }
                        }
                    } else {
                        items(notifications, key = { it.id }) { n ->
                            Card(
                                shape = RoundedCornerShape(18.dp),
                                colors = CardDefaults.cardColors(
                                    containerColor = if (isDeactivated) Color(0xFFE5E5E5) else MaterialTheme.colorScheme.surface
                                ),
                                border = BorderStroke(1.dp, if (isDeactivated) Color(0xFFBDBDBD) else BrandBorder)
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(14.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Surface(
                                        modifier = Modifier.size(38.dp),
                                        shape = CircleShape,
                                        color = if (isDeactivated) Color(0xFFD4D4D4) else BrandPrimarySoft
                                    ) {
                                        Box(contentAlignment = Alignment.Center) {
                                            Icon(
                                                Icons.Rounded.NotificationsActive,
                                                contentDescription = null,
                                                tint = if (isDeactivated) Color(0xFF525252) else MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.size(19.dp)
                                            )
                                        }
                                    }
                                    Spacer(Modifier.width(12.dp))
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(n.title, fontWeight = FontWeight.SemiBold)
                                        if (n.body.isNotBlank()) {
                                            Spacer(Modifier.height(3.dp))
                                            Text(n.body, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // When deactivated: consume all touch events above the bottom buttons + draw broken tear marks
                if (isDeactivated) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(Color(0x669E9E9E))
                            .pointerInput(Unit) {
                                awaitEachGesture {
                                    while (true) {
                                        val event = awaitPointerEvent()
                                        event.changes.forEach { it.consume() }
                                    }
                                }
                            }
                    ) {
                        BrokenTearOverlay(modifier = Modifier.fillMaxSize())

                        Surface(
                            modifier = Modifier
                                .align(Alignment.Center)
                                .padding(horizontal = 24.dp),
                            shape = RoundedCornerShape(18.dp),
                            color = Color(0xFF262626),
                            shadowElevation = 8.dp
                        ) {
                            Column(
                                modifier = Modifier.padding(20.dp),
                                horizontalAlignment = Alignment.CenterHorizontally
                            ) {
                                Icon(
                                    Icons.Rounded.WarningAmber,
                                    contentDescription = null,
                                    tint = Color(0xFFE5E5E5),
                                    modifier = Modifier.size(32.dp)
                                )
                                Spacer(Modifier.height(8.dp))
                                Text(
                                    "Account Deactivated",
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.Bold,
                                    color = Color.White
                                )
                                Spacer(Modifier.height(6.dp))
                                Text(
                                    "Your account is scheduled for complete deletion in 2–3 weeks (audit logs are retained). Reactivate anytime below to restore access.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Color(0xFFD4D4D4)
                                )
                            }
                        }
                    }
                }
            }

            // Bottom action buttons — ALWAYS active (even when deactivated!)
            Surface(
                color = if (isDeactivated) Color(0xFFE0E0E0) else MaterialTheme.colorScheme.background,
                tonalElevation = 2.dp
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    if (isDeactivated) {
                        Button(
                            onClick = onCancelDeletion,
                            enabled = !busy,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = BrandEmerald,
                                contentColor = Color.White
                            ),
                            modifier = Modifier.fillMaxWidth().height(48.dp),
                            shape = RoundedCornerShape(50)
                        ) {
                            Icon(Icons.Rounded.Restore, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("Reactivate Account")
                        }
                    } else {
                        OutlinedButton(
                            onClick = { showDeactivateDialog = true },
                            enabled = !busy,
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                            modifier = Modifier.fillMaxWidth().height(48.dp),
                            shape = RoundedCornerShape(50)
                        ) {
                            Icon(Icons.Rounded.DeleteOutline, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("Deactivate / Delete account")
                        }
                    }

                    OutlinedButton(
                        onClick = onSignOut,
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth().height(48.dp),
                        shape = RoundedCornerShape(50)
                    ) {
                        Icon(Icons.AutoMirrored.Rounded.Logout, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Sign out")
                    }
                }
            }
        }
    }

    if (showEditDialog) {
        EditProfileDialog(
            profile = profile,
            onDismiss = { showEditDialog = false },
            onSave = { name, city, exp, expYears, langs, avail ->
                showEditDialog = false
                onUpdateProfile(name, city, exp, expYears, langs, avail)
            }
        )
    }

    if (showDeactivateDialog) {
        DeactivateFeedbackDialog(
            onDismiss = { showDeactivateDialog = false },
            onConfirm = { feedback ->
                showDeactivateDialog = false
                onScheduleDeletion(feedback)
            }
        )
    }
}

@Composable
private fun BrokenTearOverlay(modifier: Modifier = Modifier) {
    Canvas(modifier = modifier) {
        val w = size.width
        val h = size.height
        val stroke = Stroke(width = 3.5f, cap = StrokeCap.Round, join = StrokeJoin.Round)
        val tearColor = Color(0xFF404040)
        val highlightColor = Color(0xFFD4D4D4)

        // Diagonal crack / tear from top-left toward center
        val tear1 = Path().apply {
            moveTo(0f, h * 0.14f)
            lineTo(w * 0.18f, h * 0.20f)
            lineTo(w * 0.27f, h * 0.17f)
            lineTo(w * 0.44f, h * 0.29f)
            lineTo(w * 0.56f, h * 0.26f)
            lineTo(w * 0.72f, h * 0.37f)
        }
        drawPath(tear1, color = highlightColor, style = Stroke(width = 6f))
        drawPath(tear1, color = tearColor, style = stroke)

        // Secondary crack from right edge
        val tear2 = Path().apply {
            moveTo(w, h * 0.58f)
            lineTo(w * 0.78f, h * 0.64f)
            lineTo(w * 0.65f, h * 0.60f)
            lineTo(w * 0.48f, h * 0.73f)
            lineTo(w * 0.32f, h * 0.70f)
            lineTo(w * 0.15f, h * 0.82f)
        }
        drawPath(tear2, color = highlightColor, style = Stroke(width = 6f))
        drawPath(tear2, color = tearColor, style = stroke)

        // Jagged corner rip
        drawLine(tearColor, Offset(w * 0.82f, 0f), Offset(w * 0.74f, h * 0.09f), strokeWidth = 3f)
        drawLine(tearColor, Offset(w * 0.74f, h * 0.09f), Offset(w * 0.88f, h * 0.14f), strokeWidth = 3f)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DeactivateFeedbackDialog(
    onDismiss: () -> Unit,
    onConfirm: (feedback: String) -> Unit,
) {
    var selectedReason by remember { mutableStateOf("") }
    var extraFeedback by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        icon = { Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = MaterialTheme.colorScheme.error) },
        title = { Text("Deactivate account?") },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text(
                    "Complete deletion takes 2 to 3 weeks (15+ days). During this period your account is deactivated, and you can reactivate anytime if you change your mind. After deletion, your personal data is removed while compliance logs remain.",
                    style = MaterialTheme.typography.bodySmall,
                    color = BrandMuted
                )

                Text("Why are you leaving? (optional)", style = MaterialTheme.typography.labelMedium)
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    DELETION_REASONS.forEach { reason ->
                        FilterChip(
                            selected = selectedReason == reason,
                            onClick = { selectedReason = if (selectedReason == reason) "" else reason },
                            label = { Text(reason) }
                        )
                    }
                }

                OutlinedTextField(
                    value = extraFeedback,
                    onValueChange = { extraFeedback = it },
                    label = { Text("Additional feedback") },
                    placeholder = { Text("Tell us how we can improve...") },
                    minLines = 2,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth()
                )
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    val combined = listOf(selectedReason, extraFeedback.trim())
                        .filter { it.isNotBlank() }
                        .joinToString(" — ")
                    onConfirm(combined)
                },
                colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error)
            ) {
                Text("Deactivate")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel")
            }
        }
    )
}

@Composable
private fun StatusPill(icon: ImageVector, label: String, tint: Color, bg: Color) {
    Surface(shape = RoundedCornerShape(50), color = bg) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(14.dp))
            Spacer(Modifier.width(5.dp))
            Text(label, style = MaterialTheme.typography.labelSmall, color = tint, fontWeight = FontWeight.SemiBold)
        }
    }
}

@Composable
private fun ProfileDetailRow(
    icon: ImageVector,
    iconTint: Color,
    iconBg: Color,
    label: String,
    value: String,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Surface(modifier = Modifier.size(34.dp), shape = CircleShape, color = iconBg) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(icon, contentDescription = null, tint = iconTint, modifier = Modifier.size(18.dp))
                }
            }
            Spacer(Modifier.width(10.dp))
            Text(label, style = MaterialTheme.typography.bodyMedium, color = BrandMuted)
        }
        Text(value, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun EditProfileDialog(
    profile: CaregiverProfile,
    onDismiss: () -> Unit,
    onSave: (name: String, city: String, experience: String, experienceYears: Int, languages: String, availability: String) -> Unit,
) {
    var name by remember { mutableStateOf(profile.name) }
    var city by remember { mutableStateOf(profile.city.ifBlank { CITIES.first() }) }
    var experience by remember { mutableStateOf(profile.experience.ifBlank { EXPERIENCE_OPTIONS[1].first }) }
    var languages by remember { mutableStateOf(profile.languages) }
    var availability by remember { mutableStateOf(profile.availability) }

    AlertDialog(
        onDismissRequest = onDismiss,
        icon = { Icon(Icons.Rounded.Edit, contentDescription = null, tint = MaterialTheme.colorScheme.primary) },
        title = { Text("Edit profile") },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("Full name") },
                    leadingIcon = { Icon(Icons.Rounded.Person, contentDescription = null) },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth()
                )

                Text("City", style = MaterialTheme.typography.labelMedium, color = BrandMuted)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    CITIES.forEach { option ->
                        FilterChip(
                            selected = city == option,
                            onClick = { city = option },
                            label = { Text(option) }
                        )
                    }
                }

                Text("Experience", style = MaterialTheme.typography.labelMedium, color = BrandMuted)
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    EXPERIENCE_OPTIONS.forEach { (label, _) ->
                        FilterChip(
                            selected = experience == label,
                            onClick = { experience = label },
                            label = { Text(label) }
                        )
                    }
                }

                OutlinedTextField(
                    value = languages,
                    onValueChange = { languages = it },
                    label = { Text("Languages (e.g. Hindi, English)") },
                    leadingIcon = { Icon(Icons.Rounded.Translate, contentDescription = null) },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth()
                )

                OutlinedTextField(
                    value = availability,
                    onValueChange = { availability = it },
                    label = { Text("Availability (e.g. Full-time, mornings)") },
                    leadingIcon = { Icon(Icons.Rounded.Schedule, contentDescription = null) },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth()
                )
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    val expYears = EXPERIENCE_OPTIONS.firstOrNull { it.first == experience }?.second ?: 2
                    onSave(name, city, experience, expYears, languages, availability)
                },
                enabled = name.isNotBlank()
            ) {
                Text("Save")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel")
            }
        }
    )
}
