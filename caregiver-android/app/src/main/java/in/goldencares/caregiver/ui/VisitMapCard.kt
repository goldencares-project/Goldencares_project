package `in`.goldencares.caregiver.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Navigation
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.google.android.gms.maps.model.CameraPosition
import com.google.android.gms.maps.model.LatLng
import com.google.maps.android.compose.GoogleMap
import com.google.maps.android.compose.MapUiSettings
import com.google.maps.android.compose.Marker
import com.google.maps.android.compose.MarkerState
import com.google.maps.android.compose.rememberCameraPositionState

@Composable
fun VisitMapCard(
    lat: Double?,
    lng: Double?,
    title: String,
    address: String,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    Column(modifier = modifier.fillMaxWidth()) {
        if (lat != null && lng != null) {
            val target = LatLng(lat, lng)
            val cameraState = rememberCameraPositionState {
                position = CameraPosition.fromLatLngZoom(target, 14.5f)
            }
            GoogleMap(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(170.dp)
                    .clip(RoundedCornerShape(14.dp)),
                cameraPositionState = cameraState,
                uiSettings = MapUiSettings(
                    zoomControlsEnabled = false,
                    mapToolbarEnabled = false,
                )
            ) {
                Marker(
                    state = MarkerState(position = target),
                    title = title,
                    snippet = address
                )
            }
            Spacer(Modifier.height(10.dp))
        }

        val navUri = if (lat != null && lng != null) {
            Uri.parse("google.navigation:q=$lat,$lng")
        } else if (address.isNotBlank()) {
            Uri.parse("geo:0,0?q=${Uri.encode(address)}")
        } else {
            null
        }

        if (navUri != null) {
            OutlinedButton(
                onClick = {
                    val intent = Intent(Intent.ACTION_VIEW, navUri)
                    context.startActivity(intent)
                },
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(50)
            ) {
                Icon(Icons.Default.Navigation, contentDescription = null)
                Text("  Navigate in Google Maps")
            }
        }
    }
}
