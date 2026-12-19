package `in`.goldencares.caregiver

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.draw.scale
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AccountBalanceWallet
import androidx.compose.material.icons.rounded.CalendarMonth
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Person
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import com.google.android.gms.auth.api.signin.GoogleSignIn
import com.google.android.gms.auth.api.signin.GoogleSignInOptions
import com.google.android.gms.common.api.ApiException
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.GoogleAuthProvider
import `in`.goldencares.caregiver.data.CaregiverBooking
import `in`.goldencares.caregiver.data.CaregiverNotification
import `in`.goldencares.caregiver.data.CaregiverProfile
import `in`.goldencares.caregiver.data.CaregiverRepository
import `in`.goldencares.caregiver.data.PayoutRecord
import `in`.goldencares.caregiver.data.PendingConfirmation
import `in`.goldencares.caregiver.data.PickOrder
import `in`.goldencares.caregiver.data.SavedLocation
import `in`.goldencares.caregiver.theme.GoldenCaresTheme
import `in`.goldencares.caregiver.ui.AuthScreen
import `in`.goldencares.caregiver.ui.EarningsScreen
import `in`.goldencares.caregiver.ui.HomeOrdersScreen
import `in`.goldencares.caregiver.ui.LocationPickerDialog
import `in`.goldencares.caregiver.ui.OnboardingGateScreen
import `in`.goldencares.caregiver.ui.ProfileScreen
import `in`.goldencares.caregiver.ui.VisitsScreen
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            GoldenCaresTheme {
                CaregiverApp()
            }
        }
    }
}

@Composable
private fun CaregiverApp() {
    val context = LocalContext.current
    val repo = remember { CaregiverRepository() }
    val scope = rememberCoroutineScope()
    val snackbarHostState = remember { SnackbarHostState() }

    var isSignedIn by remember { mutableStateOf(repo.currentUser() != null) }
    var loading by remember { mutableStateOf(isSignedIn) }
    var busy by remember { mutableStateOf(false) }
    var authError by remember { mutableStateOf<String?>(null) }

    var profile by remember { mutableStateOf<CaregiverProfile?>(null) }
    var pickOrders by remember { mutableStateOf<List<PickOrder>>(emptyList()) }
    var canPickOrders by remember { mutableStateOf(true) }
    var pendingConfirmation by remember { mutableStateOf<PendingConfirmation?>(null) }
    var bookings by remember { mutableStateOf<List<CaregiverBooking>>(emptyList()) }
    var payouts by remember { mutableStateOf<List<PayoutRecord>>(emptyList()) }
    var notifications by remember { mutableStateOf<List<CaregiverNotification>>(emptyList()) }
    var savedLocation by remember { mutableStateOf<SavedLocation?>(null) }
    var showLocationDialog by remember { mutableStateOf(false) }
    var promptedLocationThisSession by remember { mutableStateOf(false) }
    var selectedTab by remember { mutableIntStateOf(0) }

    val notifPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {}
    val locationPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {}

    LaunchedEffect(isSignedIn) {
        if (isSignedIn) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED
            ) {
                locationPermissionLauncher.launch(
                    arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
                )
            }
        }
    }

    fun getLastLocationCoords(): Pair<Double, Double>? {
        val hasFine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val hasCoarse = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (!hasFine && !hasCoarse) return null
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
        val loc = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER)
            .firstNotNullOfOrNull { provider -> runCatching { lm.getLastKnownLocation(provider) }.getOrNull() }
        return loc?.let { it.latitude to it.longitude }
    }

    fun resolveActiveCoords(saved: SavedLocation? = savedLocation): Pair<Double, Double>? {
        if (saved != null && (saved.lat != 0.0 || saved.lng != 0.0)) {
            return saved.lat to saved.lng
        }
        return getLastLocationCoords()
    }

    fun showMessage(msg: String) {
        scope.launch { snackbarHostState.showSnackbar(msg) }
    }

    suspend fun reloadAll() {
        loading = true
        runCatching {
            val loadedProfile = repo.loadProfile()
            profile = loadedProfile
            if (loadedProfile.role == "caregiver" && loadedProfile.activationComplete && loadedProfile.kycStatus == "verified") {
                repo.syncFcmTokenBestEffort()
                val loadedSavedLoc = repo.loadSavedLocation()
                savedLocation = loadedSavedLoc
                val gpsCoords = getLastLocationCoords()
                if (loadedSavedLoc == null && gpsCoords == null && !promptedLocationThisSession) {
                    promptedLocationThisSession = true
                    showLocationDialog = true
                }
                val coords = resolveActiveCoords(loadedSavedLoc)
                bookings = runCatching { repo.loadMyBookings() }.getOrDefault(emptyList())
                if (loadedProfile.isApproved) {
                    val res = runCatching { repo.getPickOrders(coords?.first, coords?.second) }.getOrNull()
                    if (res != null) {
                        pickOrders = res.orders
                        canPickOrders = res.canPickOrders
                        pendingConfirmation = res.pendingConfirmation
                    }
                } else {
                    pickOrders = emptyList()
                    canPickOrders = false
                    pendingConfirmation = null
                }
                payouts = runCatching { repo.loadPayoutHistory() }.getOrDefault(emptyList())
                notifications = runCatching { repo.loadNotifications() }.getOrDefault(emptyList())
            }
        }.onFailure { err ->
            showMessage(err.message ?: "Failed to load caregiver data")
        }
        loading = false
    }

    LaunchedEffect(isSignedIn) {
        if (isSignedIn) reloadAll() else {
            profile = null
            loading = false
        }
    }

    // Live order feed: auto-refresh every 10s on Home tab + on incoming notification
    LaunchedEffect(isSignedIn, selectedTab, profile?.isApproved, profile?.deletionStatus) {
        val p = profile
        if (isSignedIn && p != null && p.isApproved && p.deletionStatus != "scheduled" && selectedTab == 0) {
            while (isActive) {
                delay(10_000)
                val coords = resolveActiveCoords()
                runCatching { repo.getPickOrders(coords?.first, coords?.second) }
                    .onSuccess { res ->
                        pickOrders = res.orders
                        canPickOrders = res.canPickOrders
                        pendingConfirmation = res.pendingConfirmation
                    }
            }
        }
    }

    // Faster 5s poll while waiting on user confirmation so assignment shows up immediately
    LaunchedEffect(isSignedIn, pendingConfirmation?.bookingId) {
        val pendingId = pendingConfirmation?.bookingId
        if (isSignedIn && pendingId != null) {
            while (isActive) {
                delay(5_000)
                val coords = resolveActiveCoords()
                val res = runCatching { repo.getPickOrders(coords?.first, coords?.second) }.getOrNull()
                if (res != null) {
                    pickOrders = res.orders
                    canPickOrders = res.canPickOrders
                    pendingConfirmation = res.pendingConfirmation
                    if (res.pendingConfirmation == null) {
                        bookings = runCatching { repo.loadMyBookings() }.getOrDefault(bookings)
                        break
                    }
                }
            }
        }
    }

    DisposableEffect(isSignedIn, profile?.isApproved, profile?.deletionStatus) {
        val p = profile
        val reg = if (isSignedIn && p != null && p.isApproved && p.deletionStatus != "scheduled") {
            repo.observeNotifications {
                scope.launch {
                    val coords = resolveActiveCoords()
                    runCatching { repo.getPickOrders(coords?.first, coords?.second) }
                        .onSuccess { res ->
                            pickOrders = res.orders
                            canPickOrders = res.canPickOrders
                            pendingConfirmation = res.pendingConfirmation
                        }
                    bookings = runCatching { repo.loadMyBookings() }.getOrDefault(bookings)
                }
            }
        } else null
        onDispose { reg?.remove() }
    }

    val googleSignInLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        scope.launch {
            busy = true
            authError = null
            runCatching {
                val task = GoogleSignIn.getSignedInAccountFromIntent(result.data)
                val account = task.getResult(ApiException::class.java)
                val idToken = account.idToken ?: error("Missing Google ID token")
                val cred = GoogleAuthProvider.getCredential(idToken, null)
                FirebaseAuth.getInstance().signInWithCredential(cred).await()
                isSignedIn = true
            }.onFailure { err ->
                authError = err.message ?: "Google sign-in failed"
            }
            busy = false
        }
    }

    Scaffold(
        containerColor = androidx.compose.material3.MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbarHostState) },
        bottomBar = {
            val p = profile
            if (isSignedIn && p != null && p.role == "caregiver" && p.activationComplete && p.kycStatus == "verified" && p.deletionStatus != "scheduled") {
                NavigationBar(containerColor = MaterialTheme.colorScheme.surface) {
                    val items = listOf(
                        "Home" to Icons.Rounded.Home,
                        "Visits" to Icons.Rounded.CalendarMonth,
                        "Earnings" to Icons.Rounded.AccountBalanceWallet,
                        "Profile" to Icons.Rounded.Person,
                    )
                    items.forEachIndexed { idx, (label, icon) ->
                        val selected = selectedTab == idx
                        val iconScale by animateFloatAsState(
                            targetValue = if (selected) 1.15f else 1f,
                            animationSpec = spring(dampingRatio = Spring.DampingRatioMediumBouncy),
                            label = "navIconScale"
                        )
                        NavigationBarItem(
                            selected = selected,
                            onClick = { selectedTab = idx },
                            icon = { Icon(icon, contentDescription = label, modifier = Modifier.scale(iconScale)) },
                            label = { Text(label) },
                            colors = NavigationBarItemDefaults.colors(
                                selectedIconColor = MaterialTheme.colorScheme.primary,
                                selectedTextColor = MaterialTheme.colorScheme.primary,
                                indicatorColor = MaterialTheme.colorScheme.primaryContainer
                            )
                        )
                    }
                }
            }
        }
    ) { innerPadding ->
        Box(modifier = Modifier.fillMaxSize().padding(innerPadding)) {
            when {
                !isSignedIn -> {
                    AuthScreen(
                        busy = busy,
                        error = authError,
                        onEmailSignIn = { email, pass ->
                            scope.launch {
                                busy = true
                                authError = null
                                runCatching {
                                    repo.signInWithEmail(email, pass)
                                    isSignedIn = true
                                }.onFailure { err ->
                                    authError = err.message ?: "Sign-in failed"
                                }
                                busy = false
                            }
                        },
                        onGoogleSignIn = {
                            val webClientIdRes = context.resources.getIdentifier(
                                "default_web_client_id", "string", context.packageName
                            )
                            val gsoBuilder = GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
                                .requestEmail()
                            if (webClientIdRes != 0) {
                                gsoBuilder.requestIdToken(context.getString(webClientIdRes))
                            }
                            val client = GoogleSignIn.getClient(context, gsoBuilder.build())
                            googleSignInLauncher.launch(client.signInIntent)
                        }
                    )
                }

                loading && profile == null -> {
                    CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
                }

                profile == null -> {
                    CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
                }

                profile!!.role != "caregiver" || !profile!!.activationComplete || profile!!.kycStatus != "verified" -> {
                    OnboardingGateScreen(
                        profile = profile!!,
                        onRefresh = { reloadAll() },
                        onSignOut = {
                            repo.signOut()
                            isSignedIn = false
                        }
                    )
                }

                else -> {
                    val currentProfile = profile!!
                    if (currentProfile.deletionStatus == "scheduled" && selectedTab != 3) {
                        selectedTab = 3
                    }
                    val activeBooking = bookings.firstOrNull {
                        it.status in listOf("in_progress", "confirmed", "upcoming", "completion_requested")
                    }

                    AnimatedContent(
                        targetState = selectedTab,
                        transitionSpec = {
                            val dir = if (targetState > initialState) 1 else -1
                            (slideInHorizontally(spring(stiffness = Spring.StiffnessMediumLow)) { it / 4 * dir } + fadeIn()) togetherWith
                                (slideOutHorizontally(spring(stiffness = Spring.StiffnessMediumLow)) { -it / 4 * dir } + fadeOut())
                        },
                        label = "tabTransition"
                    ) { tab ->
                        when (tab) {
                            0 -> HomeOrdersScreen(
                            profile = currentProfile,
                            activeBooking = activeBooking,
                            pendingConfirmation = pendingConfirmation,
                            canPickOrders = canPickOrders,
                            pickOrders = pickOrders,
                            savedLocation = savedLocation,
                            hasGpsCoords = getLastLocationCoords() != null,
                            busy = busy,
                            onRefresh = { scope.launch { reloadAll() } },
                            onOpenLocationDialog = { showLocationDialog = true },
                            onToggleAvailability = { next ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.setAvailability(next)
                                        profile = currentProfile.copy(isAvailable = next)
                                    }.onFailure { showMessage(it.message ?: "Could not update availability") }
                                    busy = false
                                }
                            },
                            onPickOrder = { bookingId ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.pickOrder(bookingId)
                                        showMessage("Request sent! Waiting up to 7 min for user confirmation.")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not pick order") }
                                    busy = false
                                }
                            },
                            onCancelPendingConfirmation = { bookingId ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.cancelPendingConfirmation(bookingId)
                                        showMessage("Order request cancelled.")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not cancel request") }
                                    busy = false
                                }
                            },
                            onUpdateProgress = { bookingId, action ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.updateBookingProgress(bookingId, action)
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not update visit") }
                                    busy = false
                                }
                            },
                            onVerifyStartOtp = { bookingId, otp ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.verifyStartOtp(bookingId, otp)
                                        showMessage("Visit started!")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Invalid start OTP") }
                                    busy = false
                                }
                            },
                            onVerifyCompletionOtp = { bookingId, otp ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.verifyCompletionOtp(bookingId, otp)
                                        showMessage("Visit completed!")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Invalid completion OTP") }
                                    busy = false
                                }
                            },
                            onCallFamily = { bookingId, onPhone ->
                                scope.launch {
                                    runCatching { repo.getCareRecipientContact(bookingId) }
                                        .onSuccess { contact ->
                                            if (contact.phone.isNotBlank()) onPhone(contact.phone)
                                            else showMessage("Phone number not available")
                                        }
                                        .onFailure { showMessage(it.message ?: "Could not fetch contact") }
                                }
                            }
                        )

                        1 -> VisitsScreen(bookings = bookings)

                        2 -> EarningsScreen(
                            profile = currentProfile,
                            payouts = payouts,
                            busy = busy,
                            onSavePayoutDetails = { upi, acc, ifsc, holder ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.savePayoutDetails(upi, acc, ifsc, holder)
                                        showMessage("Payout details saved")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not save payout details") }
                                    busy = false
                                }
                            },
                            onRequestPayout = {
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.requestPayout()
                                        showMessage("Payout requested")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Payout request failed") }
                                    busy = false
                                }
                            }
                        )

                        3 -> ProfileScreen(
                            profile = currentProfile,
                            notifications = notifications,
                            busy = busy,
                            onUploadPhoto = { uri ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.uploadProfilePhoto(context, uri)
                                        showMessage("Profile photo updated")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not upload photo") }
                                    busy = false
                                }
                            },
                            onUpdateProfile = { name, city, exp, expYears, langs, avail ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.updateProfileDetails(name, city, exp, expYears, langs, avail)
                                        showMessage("Profile updated")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not update profile") }
                                    busy = false
                                }
                            },
                            onScheduleDeletion = { feedback ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.scheduleDeletion(feedback)
                                        showMessage("Account deactivated — deletion takes 2–3 weeks")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not deactivate account") }
                                    busy = false
                                }
                            },
                            onCancelDeletion = {
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.cancelDeletion()
                                        showMessage("Account reactivated!")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not reactivate account") }
                                    busy = false
                                }
                            },
                            onSignOut = {
                                repo.signOut()
                                isSignedIn = false
                            }
                        )
                        }
                    }

                    if (showLocationDialog) {
                        LocationPickerDialog(
                            onDismiss = { showLocationDialog = false },
                            onSearchPlaces = { q -> repo.searchPlaces(q) },
                            onSelectPlace = { prediction ->
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        val resolved = repo.resolvePlace(prediction.placeId)
                                        repo.saveMyLocation(resolved.address, resolved.lat, resolved.lng)
                                        savedLocation = resolved
                                        showLocationDialog = false
                                        showMessage("Location updated: ${resolved.address}")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not save location") }
                                    busy = false
                                }
                            },
                            onUseGpsNow = {
                                scope.launch {
                                    val gps = getLastLocationCoords()
                                    if (gps != null) {
                                        runCatching {
                                            repo.saveMyLocation("GPS (${"%.4f".format(gps.first)}, ${"%.4f".format(gps.second)})", gps.first, gps.second)
                                            savedLocation = SavedLocation("Current GPS location", gps.first, gps.second)
                                            showMessage("Using GPS for nearest orders")
                                            reloadAll()
                                        }
                                    } else {
                                        showMessage("GPS not ready yet — turn on Location and tap Refresh")
                                    }
                                }
                            }
                        )
                    }
                }
            }
        }
    }
}
