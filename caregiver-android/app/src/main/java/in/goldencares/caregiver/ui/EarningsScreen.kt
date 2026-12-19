package `in`.goldencares.caregiver.ui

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
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `in`.goldencares.caregiver.data.CaregiverProfile
import `in`.goldencares.caregiver.data.PayoutRecord
import `in`.goldencares.caregiver.theme.BrandBorder
import `in`.goldencares.caregiver.theme.BrandEmerald
import `in`.goldencares.caregiver.theme.BrandMuted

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
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                border = BorderStroke(1.dp, BrandBorder)
            ) {
                Column(modifier = Modifier.padding(16.dp)) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        BalanceMetric("Available", "₹${profile.availablePaise / 100}", highlight = true)
                        BalanceMetric("Held", "₹${profile.heldPaise / 100}")
                        BalanceMetric("Lifetime", "₹${profile.lifetimeEarnedPaise / 100}")
                    }
                    Spacer(Modifier.height(14.dp))
                    Button(
                        onClick = onRequestPayout,
                        enabled = !busy && profile.availablePaise > 0,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(50)
                    ) {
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
                shape = RoundedCornerShape(18.dp),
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
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = holderName,
                        onValueChange = { holderName = it },
                        label = { Text("Account holder name") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = accountNumber,
                        onValueChange = { accountNumber = it },
                        label = { Text("Bank account number (optional if UPI set)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = ifsc,
                        onValueChange = { ifsc = it },
                        label = { Text("IFSC code") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(12.dp))
                    OutlinedButton(
                        onClick = { onSavePayoutDetails(upiId, accountNumber, ifsc, holderName) },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(50)
                    ) {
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
                Card(
                    shape = RoundedCornerShape(14.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(14.dp),
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Column {
                            Text("₹${p.amountPaise / 100}", fontWeight = FontWeight.Bold)
                            if (p.createdAtLabel.isNotBlank()) {
                                Text(p.createdAtLabel, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                            }
                            if (p.failureReason.isNotBlank()) {
                                Text(p.failureReason, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                            }
                        }
                        Text(
                            text = p.status.uppercase(),
                            style = MaterialTheme.typography.labelSmall,
                            color = if (p.status == "paid") BrandEmerald else BrandMuted
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun BalanceMetric(label: String, value: String, highlight: Boolean = false) {
    Column {
        Text(label, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
        Text(
            value,
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.Bold,
            color = if (highlight) BrandEmerald else MaterialTheme.colorScheme.onSurface
        )
    }
}
