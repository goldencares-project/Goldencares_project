package `in`.goldencares.caregiver.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `in`.goldencares.caregiver.data.CaregiverBooking
import `in`.goldencares.caregiver.data.CaregiverProfile
import `in`.goldencares.caregiver.data.PickOrder
import `in`.goldencares.caregiver.theme.BrandAmber
import `in`.goldencares.caregiver.theme.BrandBorder
import `in`.goldencares.caregiver.theme.BrandEmerald
import `in`.goldencares.caregiver.theme.BrandMuted

@Composable
fun HomeOrdersScreen(
    profile: CaregiverProfile,
    activeBooking: CaregiverBooking?,
    pickOrders: List<PickOrder>,
    busy: Boolean,
    onRefresh: () -> Unit,
    onToggleAvailability: (Boolean) -> Unit,
    onPickOrder: (String) -> Unit,
    onUpdateProgress: (String, String) -> Unit,
    onVerifyStartOtp: (String, String) -> Unit,
    onVerifyCompletionOtp: (String, String) -> Unit,
    onCallFamily: (String, (String) -> Unit) -> Unit,
) {
    val context = LocalContext.current
    var otpTargetBooking by remember { mutableStateOf<Pair<CaregiverBooking, Boolean>?>(null) }
    var otpInput by remember { mutableStateOf("") }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        item {
            Card(
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                border = BorderStroke(1.dp, BrandBorder)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "Hi, ${profile.name.split(" ").firstOrNull().orEmpty().ifBlank { "Caregiver" }}",
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.Bold
                        )
                        Text(
                            text = if (profile.isAvailable) "Online · Accepting visits" else "Offline · Not receiving visits",
                            style = MaterialTheme.typography.bodySmall,
                            color = if (profile.isAvailable) BrandEmerald else BrandMuted
                        )
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        IconButton(onClick = onRefresh, enabled = !busy) {
                            Icon(Icons.Default.Refresh, contentDescription = "Refresh")
                        }
                        Switch(
                            checked = profile.isAvailable,
                            onCheckedChange = onToggleAvailability,
                            enabled = !busy
                        )
                    }
                }
            }
        }

        if (!profile.isApproved) {
            item {
                Card(
                    shape = RoundedCornerShape(16.dp),
                    colors = CardDefaults.cardColors(containerColor = BrandAmber.copy(alpha = 0.1f)),
                    border = BorderStroke(1.dp, BrandAmber.copy(alpha = 0.4f))
                ) {
                    Column(modifier = Modifier.padding(14.dp)) {
                        Text(
                            text = "Awaiting team approval",
                            fontWeight = FontWeight.SemiBold,
                            color = BrandAmber
                        )
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = "Your KYC is verified. You can set up your payout details now; order picking unlocks once an admin approves your profile.",
                            style = MaterialTheme.typography.bodySmall
                        )
                    }
                }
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
            Text(
                text = "Available orders (${pickOrders.size})",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold
            )
        }

        if (pickOrders.isEmpty()) {
            item {
                Card(
                    shape = RoundedCornerShape(16.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Text(
                        text = "No open orders nearby right now. Pull or tap refresh to check again.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = BrandMuted,
                        modifier = Modifier.padding(18.dp)
                    )
                }
            }
        } else {
            items(pickOrders, key = { it.id }) { order ->
                Card(
                    shape = RoundedCornerShape(16.dp),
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
                                fontWeight = FontWeight.SemiBold
                            )
                            if (order.payoutPaise > 0) {
                                Text(
                                    text = "₹${order.payoutPaise / 100}",
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.Bold,
                                    color = BrandEmerald
                                )
                            }
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = listOf(order.date, order.timeSlot, order.duration).filter { it.isNotBlank() }.joinToString(" · "),
                            style = MaterialTheme.typography.bodySmall,
                            color = BrandMuted
                        )
                        val locText = buildString {
                            append(listOf(order.area, order.city).filter { it.isNotBlank() }.joinToString(", "))
                            if (order.distanceKm != null) {
                                if (isNotEmpty()) append(" · ")
                                append("${"%.1f".format(order.distanceKm)} km away")
                            }
                        }
                        if (locText.isNotBlank()) {
                            Spacer(Modifier.height(4.dp))
                            Text(locText, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                        }
                        Spacer(Modifier.height(12.dp))
                        Button(
                            onClick = { onPickOrder(order.id) },
                            enabled = !busy && profile.isApproved,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(50)
                        ) {
                            Text("Pick order")
                        }
                    }
                }
            }
        }
    }

    otpTargetBooking?.let { (booking, isStart) ->
        AlertDialog(
            onDismissRequest = { otpTargetBooking = null },
            title = { Text(if (isStart) "Enter Start OTP" else "Enter Completion OTP") },
            text = {
                Column {
                    Text("Ask the family for the 4-digit ${if (isStart) "start" else "completion"} OTP.")
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = otpInput,
                        onValueChange = { otpInput = it },
                        label = { Text("OTP") },
                        singleLine = true,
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
    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.5.dp, MaterialTheme.colorScheme.primary)
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Text(
                text = "ACTIVE VISIT · ${booking.status.uppercase()}",
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Bold,
                color = MaterialTheme.colorScheme.primary
            )
            Spacer(Modifier.height(6.dp))
            Text(
                text = booking.serviceName,
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.Bold
            )
            if (booking.elderName.isNotBlank() || booking.familyName.isNotBlank()) {
                Text(
                    text = listOf(booking.elderName, booking.familyName).filter { it.isNotBlank() }.joinToString(" · "),
                    style = MaterialTheme.typography.bodyMedium
                )
            }
            Text(
                text = listOf(booking.date, booking.timeSlot, booking.duration).filter { it.isNotBlank() }.joinToString(" · "),
                style = MaterialTheme.typography.bodySmall,
                color = BrandMuted
            )
            if (booking.address.isNotBlank()) {
                Spacer(Modifier.height(4.dp))
                Text(booking.address, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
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
                    modifier = Modifier.weight(1f),
                    shape = RoundedCornerShape(50)
                ) {
                    Icon(Icons.Default.Call, contentDescription = null)
                    Text("  Call")
                }

                when {
                    !booking.startOtpVerified -> {
                        Button(
                            onClick = onEnterStartOtp,
                            enabled = !busy,
                            modifier = Modifier.weight(1.4f),
                            shape = RoundedCornerShape(50)
                        ) {
                            Text("Verify Start OTP")
                        }
                    }
                    booking.status == "confirmed" || booking.status == "upcoming" -> {
                        Button(
                            onClick = onStartVisit,
                            enabled = !busy,
                            modifier = Modifier.weight(1.4f),
                            shape = RoundedCornerShape(50)
                        ) {
                            Text("Start Visit")
                        }
                    }
                    else -> {
                        Button(
                            onClick = onEnterCompletionOtp,
                            enabled = !busy,
                            modifier = Modifier.weight(1.4f),
                            shape = RoundedCornerShape(50)
                        ) {
                            Text("Complete (OTP)")
                        }
                    }
                }
            }
        }
    }
}
