package `in`.goldencares.caregiver.ui

import androidx.compose.foundation.BorderStroke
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
import androidx.compose.material.icons.rounded.AccountBalance
import androidx.compose.material.icons.rounded.AccountBalanceWallet
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.HourglassTop
import androidx.compose.material.icons.rounded.Person
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.Save
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Tag
import androidx.compose.material.icons.rounded.TrendingUp
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `in`.goldencares.caregiver.data.CaregiverProfile
import `in`.goldencares.caregiver.data.PayoutRecord
import `in`.goldencares.caregiver.theme.BrandAmber
import `in`.goldencares.caregiver.theme.BrandAmberSoft
import `in`.goldencares.caregiver.theme.BrandBorder
import `in`.goldencares.caregiver.theme.BrandDanger
import `in`.goldencares.caregiver.theme.BrandDangerSoft
import `in`.goldencares.caregiver.theme.BrandEmerald
import `in`.goldencares.caregiver.theme.BrandEmeraldSoft
import `in`.goldencares.caregiver.theme.BrandMuted
import `in`.goldencares.caregiver.theme.BrandPrimarySoft

@Composable
fun EarningsScreen(
    profile: CaregiverProfile,
    payouts: List<PayoutRecord>,
    busy: Boolean,
    onSavePayoutDetails: (String, String, String, String) -> Unit,
    onRequestPayout: () -> Unit,
) {
    var upiId by remember(profile.payoutUpiId) { mutableStateOf(profile.payoutUpiId) }
    var holderName by remember(profile.payoutHolderName) { mutableStateOf(profile.payoutHolderName) }
    var accountNumber by remember(profile.payoutAccountNumber) { mutableStateOf(profile.payoutAccountNumber) }
    var ifsc by remember(profile.payoutIfsc) { mutableStateOf(profile.payoutIfsc) }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        item {
            Text("Earnings & Payouts", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
        }

        item {
            Card(
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                border = BorderStroke(1.dp, BrandBorder)
            ) {
                Column(modifier = Modifier.padding(16.dp)) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        BalanceMetric(
                            icon = Icons.Rounded.AccountBalanceWallet,
                            iconTint = BrandEmerald,
                            iconBg = BrandEmeraldSoft,
                            label = "Available",
                            value = "₹${profile.availablePaise / 100}",
                            valueColor = BrandEmerald
                        )
                        BalanceMetric(
                            icon = Icons.Rounded.HourglassTop,
                            iconTint = BrandAmber,
                            iconBg = BrandAmberSoft,
                            label = "Held",
                            value = "₹${profile.heldPaise / 100}",
                            valueColor = MaterialTheme.colorScheme.onSurface
                        )
                        BalanceMetric(
                            icon = Icons.Rounded.TrendingUp,
                            iconTint = MaterialTheme.colorScheme.primary,
                            iconBg = BrandPrimarySoft,
                            label = "Lifetime",
                            value = "₹${profile.lifetimeEarnedPaise / 100}",
                            valueColor = MaterialTheme.colorScheme.onSurface
                        )
                    }
                    Spacer(Modifier.height(16.dp))
                    Button(
                        onClick = onRequestPayout,
                        enabled = !busy && profile.availablePaise > 0,
                        modifier = Modifier.fillMaxWidth().height(48.dp),
                        shape = RoundedCornerShape(50)
                    ) {
                        Icon(Icons.Rounded.AccountBalanceWallet, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text(
                            if (profile.availablePaise > 0)
                                "Withdraw ₹${profile.availablePaise / 100}"
                            else
                                "No available balance to withdraw"
                        )
                    }
                }
            }
        }

        item {
            Card(
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                border = BorderStroke(1.dp, BrandBorder)
            ) {
                Column(modifier = Modifier.padding(16.dp)) {
                    Text("Payout Destination (UPI or Bank)", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = upiId,
                        onValueChange = { upiId = it },
                        label = { Text("UPI ID (e.g. name@oksbi)") },
                        leadingIcon = { Icon(Icons.Rounded.QrCode2, contentDescription = null, tint = BrandMuted) },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = holderName,
                        onValueChange = { holderName = it },
                        label = { Text("Account holder name") },
                        leadingIcon = { Icon(Icons.Rounded.Person, contentDescription = null, tint = BrandMuted) },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = accountNumber,
                        onValueChange = { accountNumber = it },
                        label = { Text("Bank account number (optional if UPI set)") },
                        leadingIcon = { Icon(Icons.Rounded.AccountBalance, contentDescription = null, tint = BrandMuted) },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = ifsc,
                        onValueChange = { ifsc = it },
                        label = { Text("IFSC code") },
                        leadingIcon = { Icon(Icons.Rounded.Tag, contentDescription = null, tint = BrandMuted) },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(14.dp))
                    OutlinedButton(
                        onClick = { onSavePayoutDetails(upiId, accountNumber, ifsc, holderName) },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth().height(46.dp),
                        shape = RoundedCornerShape(50)
                    ) {
                        Icon(Icons.Rounded.Save, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Save payout details")
                    }
                }
            }
        }

        item {
            Text("Payout History", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
        }

        if (payouts.isEmpty()) {
            item {
                Card(
                    shape = RoundedCornerShape(16.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Text("No payout requests yet.", color = BrandMuted, modifier = Modifier.padding(16.dp))
                }
            }
        } else {
            items(payouts, key = { it.id }) { p ->
                val (icon, tint, bg) = when (p.status) {
                    "paid" -> Triple(Icons.Rounded.CheckCircle, BrandEmerald, BrandEmeraldSoft)
                    "failed", "reversed" -> Triple(Icons.Rounded.ErrorOutline, BrandDanger, BrandDangerSoft)
                    else -> Triple(Icons.Rounded.Schedule, BrandAmber, BrandAmberSoft)
                }
                Card(
                    shape = RoundedCornerShape(16.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(14.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column {
                            Text("₹${p.amountPaise / 100}", fontWeight = FontWeight.Bold)
                            if (p.createdAtLabel.isNotBlank()) {
                                Text(p.createdAtLabel, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                            }
                            if (p.failureReason.isNotBlank()) {
                                Text(p.failureReason, style = MaterialTheme.typography.bodySmall, color = BrandDanger)
                            }
                        }
                        Surface(shape = RoundedCornerShape(50), color = bg) {
                            Row(
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(14.dp))
                                Spacer(Modifier.width(4.dp))
                                Text(
                                    text = p.status.uppercase(),
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = tint
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BalanceMetric(
    icon: ImageVector,
    iconTint: Color,
    iconBg: Color,
    label: String,
    value: String,
    valueColor: Color,
) {
    Column(horizontalAlignment = Alignment.Start) {
        Surface(modifier = Modifier.size(34.dp), shape = CircleShape, color = iconBg) {
            Box(contentAlignment = Alignment.Center) {
                Icon(icon, contentDescription = null, tint = iconTint, modifier = Modifier.size(18.dp))
            }
        }
        Spacer(Modifier.height(6.dp))
        Text(label, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
        Text(
            value,
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.Bold,
            color = valueColor
        )
    }
}
