package `in`.goldencares.caregiver.ui

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowForward
import androidx.compose.material.icons.rounded.Call
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.EditLocationAlt
import androidx.compose.material.icons.rounded.EventAvailable
import androidx.compose.material.icons.rounded.GpsFixed
import androidx.compose.material.icons.rounded.HourglassTop
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.LocationOn
import androidx.compose.material.icons.rounded.MyLocation
import androidx.compose.material.icons.rounded.Person
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.VolunteerActivism
import androidx.compose.material.icons.rounded.Wifi
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `in`.goldencares.caregiver.data.CaregiverBooking
import `in`.goldencares.caregiver.data.CaregiverProfile
import `in`.goldencares.caregiver.data.PendingConfirmation
import `in`.goldencares.caregiver.data.PickOrder
import `in`.goldencares.caregiver.data.PlacePrediction
import `in`.goldencares.caregiver.data.SavedLocation
import kotlinx.coroutines.delay
import `in`.goldencares.caregiver.theme.BrandAmber
import `in`.goldencares.caregiver.theme.BrandAmberSoft
import `in`.goldencares.caregiver.theme.BrandBlue
import `in`.goldencares.caregiver.theme.BrandBlueSoft
import `in`.goldencares.caregiver.theme.BrandBorder
import `in`.goldencares.caregiver.theme.BrandEmerald
import `in`.goldencares.caregiver.theme.BrandEmeraldSoft
import `in`.goldencares.caregiver.theme.BrandMuted
import `in`.goldencares.caregiver.theme.BrandPrimarySoft

@Composable
fun HomeOrdersScreen(
    profile: CaregiverProfile,
    activeBooking: CaregiverBooking?,
    pendingConfirmation: PendingConfirmation?,
    canPickOrders: Boolean,
    pickOrders: List<PickOrder>,
    savedLocation: SavedLocation?,
    hasGpsCoords: Boolean,
    busy: Boolean,
    onRefresh: () -> Unit,
    onOpenLocationDialog: () -> Unit,
    onToggleAvailability: (Boolean) -> Unit,
    onPickOrder: (String) -> Unit,
    onCancelPendingConfirmation: (String) -> Unit,
    onUpdateProgress: (String, String) -> Unit,
    onVerifyStartOtp: (String, String) -> Unit,
    onVerifyCompletionOtp: (String, String) -> Unit,
    onCallFamily: (String, (String) -> Unit) -> Unit,
) {
    val context = LocalContext.current
    var otpTargetBooking by remember { mutableStateOf<Pair<CaregiverBooking, Boolean>?>(null) }
    var otpInput by remember { mutableStateOf("") }
    var refreshSpinTarget by remember { mutableFloatStateOf(0f) }
    val refreshSpin by animateFloatAsState(
        targetValue = refreshSpinTarget,
        animationSpec = tween(durationMillis = 500),
        label = "homeRefreshSpin"
    )

    val statusCardBg by animateColorAsState(
        targetValue = if (profile.isAvailable) BrandEmeraldSoft else MaterialTheme.colorScheme.surface,
        animationSpec = spring(stiffness = Spring.StiffnessMediumLow),
        label = "statusCardBg"
    )
    val statusBorder by animateColorAsState(
        targetValue = if (profile.isAvailable) BrandEmerald.copy(alpha = 0.45f) else BrandBorder,
        animationSpec = spring(stiffness = Spring.StiffnessMediumLow),
        label = "statusBorder"
    )
    val pulse = rememberInfiniteTransition(label = "onlinePulse")
    val dotAlpha by pulse.animateFloat(
        initialValue = 0.35f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(900), RepeatMode.Reverse),
        label = "dotAlpha"
    )

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        item {
            Card(
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = statusCardBg),
                border = BorderStroke(1.dp, statusBorder)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Surface(
                            modifier = Modifier.size(44.dp),
                            shape = CircleShape,
                            color = if (profile.isAvailable) BrandEmerald.copy(alpha = 0.16f) else BrandPrimarySoft
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    imageVector = if (profile.isAvailable) Icons.Rounded.Wifi else Icons.Rounded.WifiOff,
                                    contentDescription = null,
                                    tint = if (profile.isAvailable) BrandEmerald else BrandMuted,
                                    modifier = Modifier.size(22.dp)
                                )
                            }
                        }
                        Spacer(Modifier.width(12.dp))
                        Column {
                            Text(
                                text = "Hi, ${profile.name.split(" ").firstOrNull().orEmpty().ifBlank { "Caregiver" }}",
                                style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.Bold
                            )
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                if (profile.isAvailable) {
                                    Box(
                                        modifier = Modifier
                                            .size(8.dp)
                                            .clip(CircleShape)
                                            .alpha(dotAlpha)
                                            .background(BrandEmerald)
                                    )
                                    Spacer(Modifier.width(6.dp))
                                }
                                Text(
                                    text = if (profile.isAvailable) "Online · Accepting visits" else "Offline · Tap switch to go online",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = if (profile.isAvailable) BrandEmerald else BrandMuted,
                                    fontWeight = if (profile.isAvailable) FontWeight.SemiBold else FontWeight.Normal
                                )
                            }
                        }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        IconButton(
                            onClick = {
                                refreshSpinTarget += 360f
                                onRefresh()
                            },
                            enabled = !busy
                        ) {
                            Icon(
                                Icons.Rounded.Refresh,
                                contentDescription = "Refresh",
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.rotate(refreshSpin)
                            )
                        }
                        Switch(
                            checked = profile.isAvailable,
                            onCheckedChange = onToggleAvailability,
                            enabled = !busy,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = MaterialTheme.colorScheme.onSecondary,
                                checkedTrackColor = BrandEmerald
                            )
                        )
                    }
                }
            }
        }

        item {
            val locLabel = when {
                savedLocation != null && savedLocation.address.isNotBlank() -> savedLocation.address
                hasGpsCoords -> "GPS location active"
                else -> "Turn on GPS or enter your current location for nearest orders"
            }
            val needsLoc = savedLocation == null && !hasGpsCoords
            Card(
                onClick = onOpenLocationDialog,
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(
                    containerColor = if (needsLoc) BrandAmberSoft else MaterialTheme.colorScheme.surface
                ),
                border = BorderStroke(1.dp, if (needsLoc) BrandAmber.copy(alpha = 0.5f) else BrandBorder)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Row(modifier = Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            imageVector = if (hasGpsCoords) Icons.Rounded.GpsFixed else Icons.Rounded.MyLocation,
                            contentDescription = null,
                            tint = if (needsLoc) BrandAmber else BrandBlue,
                            modifier = Modifier.size(18.dp)
                        )
                        Spacer(Modifier.width(8.dp))
                        Column {
                            Text(
                                text = if (needsLoc) "Location needed" else "Your location (for nearest orders)",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (needsLoc) BrandAmber else BrandMuted,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                text = locLabel,
                                style = MaterialTheme.typography.bodySmall,
                                maxLines = 1
                            )
                        }
                    }
                    Spacer(Modifier.width(8.dp))
                    Icon(
                        imageVector = Icons.Rounded.EditLocationAlt,
                        contentDescription = "Change location",
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(18.dp)
                    )
                }
            }
        }

        if (!profile.isApproved) {
            item {
                Card(
                    shape = RoundedCornerShape(18.dp),
                    colors = CardDefaults.cardColors(containerColor = BrandAmberSoft),
                    border = BorderStroke(1.dp, BrandAmber.copy(alpha = 0.45f))
                ) {
                    Row(
                        modifier = Modifier.padding(14.dp),
                        verticalAlignment = Alignment.Top
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.HourglassTop,
                            contentDescription = null,
                            tint = BrandAmber,
                            modifier = Modifier.size(22.dp)
                        )
                        Spacer(Modifier.width(10.dp))
                        Column {
                            Text(
                                text = "Awaiting team approval",
                                fontWeight = FontWeight.SemiBold,
                                color = BrandAmber
                            )
                            Spacer(Modifier.height(3.dp))
                            Text(
                                text = "Your KYC is verified. Set up your payout details now; order picking unlocks once an admin approves your profile.",
                                style = MaterialTheme.typography.bodySmall
                            )
                        }
                    }
                }
            }
        }

        if (pendingConfirmation != null) {
            item {
                PendingConfirmationCard(
                    pending = pendingConfirmation,
                    busy = busy,
                    onCancel = { onCancelPendingConfirmation(pendingConfirmation.bookingId) },
                    onExpired = onRefresh
                )
            }
        }

        if (activeBooking != null) {
            item {
                ActiveVisitCard(
                    booking = activeBooking,
                    busy = busy,
                    onStartVisit = { onUpdateProgress(activeBooking.id, "start") },
                    onEnterStartOtp = {
                        otpInput = ""
                        otpTargetBooking = activeBooking to true
                    },
                    onEnterCompletionOtp = {
                        otpInput = ""
                        otpTargetBooking = activeBooking to false
                    },
                    onCallFamily = {
                        onCallFamily(activeBooking.id) { phone ->
                            if (phone.isNotBlank()) {
                                context.startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:$phone")))
                            }
                        }
                    }
                )
            }
        }

        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.VolunteerActivism,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(20.dp)
                    )
                    Text(
                        text = "Available orders (${pickOrders.size})",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold
                    )
                }
                Surface(shape = RoundedCornerShape(50), color = BrandEmeraldSoft) {
                    Row(
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .alpha(dotAlpha)
                                .background(BrandEmerald)
                        )
                        Spacer(Modifier.width(5.dp))
                        Text(
                            text = "LIVE · Closest first",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = BrandEmerald
                        )
                    }
                }
            }
        }

        if (pickOrders.isEmpty()) {
            item {
                Card(
                    shape = RoundedCornerShape(18.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(18.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Surface(
                            modifier = Modifier.size(42.dp),
                            shape = CircleShape,
                            color = BrandPrimarySoft
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    imageVector = Icons.Rounded.EventAvailable,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.size(22.dp)
                                )
                            }
                        }
                        Spacer(Modifier.width(12.dp))
                        Text(
                            text = "No open orders nearby right now. Tap refresh to check again.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = BrandMuted
                        )
                    }
                }
            }
        } else {
            items(pickOrders, key = { it.id }) { order ->
                Card(
                    modifier = Modifier.animateContentSize(spring(dampingRatio = Spring.DampingRatioMediumBouncy)),
                    shape = RoundedCornerShape(18.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Column(modifier = Modifier.padding(16.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text(
                                text = order.serviceName,
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.weight(1f)
                            )
                            if (order.payoutPaise > 0) {
                                Surface(
                                    shape = RoundedCornerShape(50),
                                    color = BrandEmeraldSoft
                                ) {
                                    Text(
                                        text = "₹${order.payoutPaise / 100}",
                                        style = MaterialTheme.typography.labelLarge,
                                        fontWeight = FontWeight.Bold,
                                        color = BrandEmerald,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                                    )
                                }
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Icon(Icons.Rounded.Schedule, contentDescription = null, tint = BrandBlue, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(
                                text = listOf(order.date, order.timeSlot, order.duration).filter { it.isNotBlank() }.joinToString(" · "),
                                style = MaterialTheme.typography.bodySmall,
                                color = BrandMuted
                            )
                        }
                        val locText = buildString {
                            append(listOf(order.area, order.city).filter { it.isNotBlank() }.joinToString(", "))
                            if (order.distanceKm != null) {
                                if (isNotEmpty()) append(" · ")
                                append("${"%.1f".format(order.distanceKm)} km away")
                            }
                        }
                        if (locText.isNotBlank()) {
                            Spacer(Modifier.height(4.dp))
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Icon(Icons.Rounded.LocationOn, contentDescription = null, tint = BrandAmber, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text(locText, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                            }
                        }
                        Spacer(Modifier.height(14.dp))
                        Button(
                            onClick = { onPickOrder(order.id) },
                            enabled = !busy && profile.isApproved && canPickOrders,
                            modifier = Modifier.fillMaxWidth().height(46.dp),
                            shape = RoundedCornerShape(50)
                        ) {
                            Text(
                                when {
                                    pendingConfirmation != null -> "Waiting for user confirmation"
                                    activeBooking != null -> "Complete active visit first"
                                    else -> "Pick order"
                                }
                            )
                            if (canPickOrders) {
                                Spacer(Modifier.width(8.dp))
                                Icon(Icons.AutoMirrored.Rounded.ArrowForward, contentDescription = null, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }
            }
        }
    }

    otpTargetBooking?.let { (booking, isStart) ->
        AlertDialog(
            onDismissRequest = { otpTargetBooking = null },
            icon = {
                Icon(
                    imageVector = Icons.Rounded.Key,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary
                )
            },
            title = { Text(if (isStart) "Enter Start OTP" else "Enter Completion OTP") },
            text = {
                Column {
                    Text("Ask the family for the 4-digit ${if (isStart) "start" else "completion"} OTP.")
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = otpInput,
                        onValueChange = { otpInput = it },
                        label = { Text("OTP") },
                        leadingIcon = { Icon(Icons.Rounded.Key, contentDescription = null) },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        if (isStart) onVerifyStartOtp(booking.id, otpInput) else onVerifyCompletionOtp(booking.id, otpInput)
                        otpTargetBooking = null
                    },
                    enabled = otpInput.trim().length >= 4
                ) {
                    Text("Verify")
                }
            },
            dismissButton = {
                TextButton(onClick = { otpTargetBooking = null }) {
                    Text("Cancel")
                }
            }
        )
    }
}

@Composable
private fun ActiveVisitCard(
    booking: CaregiverBooking,
    busy: Boolean,
    onStartVisit: () -> Unit,
    onEnterStartOtp: () -> Unit,
    onEnterCompletionOtp: () -> Unit,
    onCallFamily: () -> Unit,
) {
    val isInProgress = booking.status == "in_progress"
    val badgeBg = if (isInProgress) BrandEmeraldSoft else BrandBlueSoft
    val badgeTint = if (isInProgress) BrandEmerald else BrandBlue

    Card(
        modifier = Modifier.animateContentSize(spring(dampingRatio = Spring.DampingRatioMediumBouncy)),
        shape = RoundedCornerShape(20.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.5.dp, MaterialTheme.colorScheme.primary)
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Surface(
                shape = RoundedCornerShape(50),
                color = badgeBg
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        imageVector = if (isInProgress) Icons.Rounded.PlayArrow else Icons.Rounded.Schedule,
                        contentDescription = null,
                        tint = badgeTint,
                        modifier = Modifier.size(14.dp)
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = "ACTIVE VISIT · ${booking.status.replace("_", " ").uppercase()}",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Bold,
                        color = badgeTint
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
            Text(
                text = booking.serviceName,
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.Bold
            )
            if (booking.elderName.isNotBlank() || booking.familyName.isNotBlank()) {
                Spacer(Modifier.height(4.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Rounded.Person, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = listOf(booking.elderName, booking.familyName).filter { it.isNotBlank() }.joinToString(" · "),
                        style = MaterialTheme.typography.bodyMedium
                    )
                }
            }
            Spacer(Modifier.height(4.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Rounded.Schedule, contentDescription = null, tint = BrandBlue, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text(
                    text = listOf(booking.date, booking.timeSlot, booking.duration).filter { it.isNotBlank() }.joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall,
                    color = BrandMuted
                )
            }
            if (booking.address.isNotBlank()) {
                Spacer(Modifier.height(4.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Rounded.LocationOn, contentDescription = null, tint = BrandAmber, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(booking.address, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                }
            }

            Spacer(Modifier.height(12.dp))
            VisitMapCard(
                lat = booking.lat,
                lng = booking.lng,
                title = booking.elderName.ifBlank { booking.serviceName },
                address = listOf(booking.address, booking.city).filter { it.isNotBlank() }.joinToString(", ")
            )

            Spacer(Modifier.height(10.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                OutlinedButton(
                    onClick = onCallFamily,
                    enabled = !busy,
                    modifier = Modifier.weight(1f).height(46.dp),
                    shape = RoundedCornerShape(50)
                ) {
                    Icon(Icons.Rounded.Call, contentDescription = null, tint = BrandEmerald, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Call")
                }

                when {
                    !booking.startOtpVerified -> {
                        Button(
                            onClick = onEnterStartOtp,
                            enabled = !busy,
                            modifier = Modifier.weight(1.4f).height(46.dp),
                            shape = RoundedCornerShape(50)
                        ) {
                            Icon(Icons.Rounded.Key, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Verify Start OTP")
                        }
                    }
                    booking.status == "confirmed" || booking.status == "upcoming" -> {
                        Button(
                            onClick = onStartVisit,
                            enabled = !busy,
                            modifier = Modifier.weight(1.4f).height(46.dp),
                            shape = RoundedCornerShape(50)
                        ) {
                            Icon(Icons.Rounded.PlayArrow, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Start Visit")
                        }
                    }
                    else -> {
                        Button(
                            onClick = onEnterCompletionOtp,
                            enabled = !busy,
                            modifier = Modifier.weight(1.4f).height(46.dp),
                            shape = RoundedCornerShape(50)
                        ) {
                            Icon(Icons.Rounded.CheckCircle, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Complete (OTP)")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PendingConfirmationCard(
    pending: PendingConfirmation,
    busy: Boolean,
    onCancel: () -> Unit,
    onExpired: () -> Unit,
) {
    var remainingMs by remember(pending.bookingId, pending.expiresAtMs) {
        mutableLongStateOf((pending.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L))
    }
    var expiredTriggered by remember(pending.bookingId, pending.expiresAtMs) {
        mutableStateOf(false)
    }

    LaunchedEffect(pending.bookingId, pending.expiresAtMs) {
        while (true) {
            val left = (pending.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L)
            remainingMs = left
            if (left <= 0L) {
                if (!expiredTriggered) {
                    expiredTriggered = true
                    onExpired()
                }
                break
            }
            delay(1_000)
        }
    }

    val totalSeconds = (remainingMs / 1000L).toInt()
    val minutes = totalSeconds / 60
    val seconds = totalSeconds % 60
    val timeLabel = "%02d:%02d".format(minutes, seconds)
    val progress = (remainingMs.toFloat() / 420_000f).coerceIn(0f, 1f)

    Card(
        modifier = Modifier.animateContentSize(spring(dampingRatio = Spring.DampingRatioMediumBouncy)),
        shape = RoundedCornerShape(20.dp),
        colors = CardDefaults.cardColors(containerColor = BrandAmberSoft),
        border = BorderStroke(1.5.dp, BrandAmber.copy(alpha = 0.55f))
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Surface(
                        modifier = Modifier.size(38.dp),
                        shape = CircleShape,
                        color = BrandAmber.copy(alpha = 0.18f)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                imageVector = Icons.Rounded.HourglassTop,
                                contentDescription = null,
                                tint = BrandAmber,
                                modifier = Modifier.size(20.dp)
                            )
                        }
                    }
                    Spacer(Modifier.width(10.dp))
                    Column {
                        Text(
                            text = "Waiting for user confirmation",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.Bold,
                            color = BrandAmber
                        )
                        Text(
                            text = pending.jobType,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
                Surface(
                    shape = RoundedCornerShape(50),
                    color = MaterialTheme.colorScheme.surface
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Schedule,
                            contentDescription = null,
                            tint = BrandAmber,
                            modifier = Modifier.size(16.dp)
                        )
                        Spacer(Modifier.width(5.dp))
                        Text(
                            text = timeLabel,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.Bold,
                            color = BrandAmber
                        )
                    }
                }
            }

            Spacer(Modifier.height(10.dp))
            LinearProgressIndicator(
                progress = { progress },
                modifier = Modifier.fillMaxWidth().height(7.dp).clip(RoundedCornerShape(50)),
                color = BrandAmber,
                trackColor = MaterialTheme.colorScheme.surface.copy(alpha = 0.7f)
            )

            Spacer(Modifier.height(10.dp))
            val scheduleText = listOf(pending.date, pending.time, pending.duration)
                .filter { it.isNotBlank() }
                .joinToString(" · ")
            if (scheduleText.isNotBlank()) {
                Text(
                    text = scheduleText,
                    style = MaterialTheme.typography.bodySmall,
                    color = BrandMuted
                )
            }
            val addressText = listOf(pending.area, pending.location, pending.city)
                .filter { it.isNotBlank() }
                .distinct()
                .joinToString(", ")
            if (addressText.isNotBlank()) {
                Spacer(Modifier.height(2.dp))
                Text(
                    text = addressText,
                    style = MaterialTheme.typography.bodySmall,
                    color = BrandMuted
                )
            }
            if (pending.priceInr > 0) {
                Spacer(Modifier.height(4.dp))
                Text(
                    text = "Order payout: ₹${pending.priceInr}",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = BrandEmerald
                )
            }

            Spacer(Modifier.height(8.dp))
            Text(
                text = "You cannot pick another order until the family confirms or this 7-minute timer expires.",
                style = MaterialTheme.typography.bodySmall,
                color = BrandMuted
            )

            Spacer(Modifier.height(12.dp))
            OutlinedButton(
                onClick = onCancel,
                enabled = !busy,
                modifier = Modifier.fillMaxWidth().height(42.dp),
                shape = RoundedCornerShape(50)
            ) {
                Icon(Icons.Rounded.Close, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Cancel request")
            }
        }
    }
}
