package `in`.goldencares.caregiver.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `in`.goldencares.caregiver.data.CaregiverNotification
import `in`.goldencares.caregiver.data.CaregiverProfile
import `in`.goldencares.caregiver.theme.BrandBorder
import `in`.goldencares.caregiver.theme.BrandMuted

@Composable
fun ProfileScreen(
    profile: CaregiverProfile,
    notifications: List<CaregiverNotification>,
    busy: Boolean,
    onScheduleDeletion: () -> Unit,
    onCancelDeletion: () -> Unit,
    onSignOut: () -> Unit,
) {
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        item {
            Text("Profile & Alerts", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
        }

        item {
            Card(
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                border = BorderStroke(1.dp, BrandBorder)
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(profile.name.ifBlank { "Caregiver" }, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    if (profile.email.isNotBlank()) Text(profile.email, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                    if (profile.phone.isNotBlank()) Text(profile.phone, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                    if (profile.city.isNotBlank()) Text("City: ${profile.city}", style = MaterialTheme.typography.bodySmall)
                    if (profile.experience.isNotBlank()) Text("Experience: ${profile.experience}", style = MaterialTheme.typography.bodySmall)
                    if (profile.languages.isNotBlank()) Text("Languages: ${profile.languages}", style = MaterialTheme.typography.bodySmall)
                    Text(
                        "KYC: ${profile.kycStatus} · Approval: ${if (profile.isApproved) "Approved" else "Pending"}",
                        style = MaterialTheme.typography.bodySmall,
                        color = BrandMuted
                    )
                }
            }
        }

        item {
            Text("Notifications (${notifications.size})", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
        }

        if (notifications.isEmpty()) {
            item {
                Card(
                    shape = RoundedCornerShape(16.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Text("No notifications right now.", color = BrandMuted, modifier = Modifier.padding(16.dp))
                }
            }
        } else {
            items(notifications, key = { it.id }) { n ->
                Card(
                    shape = RoundedCornerShape(14.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Column(modifier = Modifier.padding(14.dp)) {
                        Text(n.title, fontWeight = FontWeight.SemiBold)
                        if (n.body.isNotBlank()) {
                            Spacer(Modifier.height(4.dp))
                            Text(n.body, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                        }
                    }
                }
            }
        }

        item {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (profile.deletionStatus == "scheduled") {
                    OutlinedButton(
                        onClick = onCancelDeletion,
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(50)
                    ) {
                        Text("Cancel scheduled account deletion")
                    }
                } else {
                    OutlinedButton(
                        onClick = onScheduleDeletion,
                        enabled = !busy,
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(50)
                    ) {
                        Text("Request account deletion")
                    }
                }

                OutlinedButton(
                    onClick = onSignOut,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(50)
                ) {
                    Text("Sign out")
                }
            }
        }
    }
}
