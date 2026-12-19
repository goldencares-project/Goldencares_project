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
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `in`.goldencares.caregiver.data.CaregiverBooking
import `in`.goldencares.caregiver.theme.BrandBorder
import `in`.goldencares.caregiver.theme.BrandEmerald
import `in`.goldencares.caregiver.theme.BrandMuted

@Composable
fun VisitsScreen(bookings: List<CaregiverBooking>) {
    var filter by remember { mutableStateOf("all") }
    var expandedId by remember { mutableStateOf<String?>(null) }

    val filtered = remember(bookings, filter) {
        when (filter) {
            "active" -> bookings.filter { it.status in listOf("confirmed", "upcoming", "in_progress", "completion_requested") }
            "completed" -> bookings.filter { it.status == "completed" }
            else -> bookings
        }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text("My Visits", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("all" to "All", "active" to "Active", "completed" to "Completed").forEach { (key, label) ->
                    FilterChip(
                        selected = filter == key,
                        onClick = { filter = key },
                        label = { Text(label) }
                    )
                }
            }
        }

        if (filtered.isEmpty()) {
            item {
                Card(
                    shape = RoundedCornerShape(16.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Text(
                        text = "No visits in this view yet.",
                        color = BrandMuted,
                        modifier = Modifier.padding(18.dp)
                    )
                }
            }
        } else {
            items(filtered, key = { it.id }) { booking ->
                val expanded = expandedId == booking.id
                Card(
                    onClick = { expandedId = if (expanded) null else booking.id },
                    shape = RoundedCornerShape(16.dp),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                    border = BorderStroke(1.dp, BrandBorder)
                ) {
                    Column(modifier = Modifier.padding(16.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Text(
                                text = booking.serviceName,
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                text = booking.status.uppercase(),
                                style = MaterialTheme.typography.labelSmall,
                                color = if (booking.status == "completed") BrandEmerald else MaterialTheme.colorScheme.primary
                            )
                        }
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = listOf(booking.date, booking.timeSlot, booking.city).filter { it.isNotBlank() }.joinToString(" · "),
                            style = MaterialTheme.typography.bodySmall,
                            color = BrandMuted
                        )
                        if (booking.address.isNotBlank()) {
                            Spacer(Modifier.height(4.dp))
                            Text(booking.address, style = MaterialTheme.typography.bodySmall, color = BrandMuted)
                        }
                        if (expanded) {
                            Spacer(Modifier.height(12.dp))
                            VisitMapCard(
                                lat = booking.lat,
                                lng = booking.lng,
                                title = booking.elderName.ifBlank { booking.serviceName },
                                address = listOf(booking.address, booking.city).filter { it.isNotBlank() }.joinToString(", ")
                            )
                        }
                    }
                }
            }
        }
    }
}
