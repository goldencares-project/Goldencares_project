package `in`.goldencares.caregiver

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountBalanceWallet
import androidx.compose.material.icons.filled.CalendarToday
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Person
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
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
import `in`.goldencares.caregiver.data.PickOrder
import `in`.goldencares.caregiver.theme.GoldenCaresTheme
import `in`.goldencares.caregiver.ui.AuthScreen
import `in`.goldencares.caregiver.ui.EarningsScreen
import `in`.goldencares.caregiver.ui.HomeOrdersScreen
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
    var bookings by remember { mutableStateOf<List<CaregiverBooking>>(emptyList()) }
    var payouts by remember { mutableStateOf<List<PayoutRecord>>(emptyList()) }
    var notifications by remember { mutableStateOf<List<CaregiverNotification>>(emptyList()) }
    var selectedTab by remember { mutableIntStateOf(0) }

    val notifPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {}

    LaunchedEffect(isSignedIn) {
        if (isSignedIn && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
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
                bookings = runCatching { repo.loadMyBookings() }.getOrDefault(emptyList())
                pickOrders = if (loadedProfile.isApproved) {
                    runCatching { repo.getPickOrders() }.getOrDefault(emptyList())
                } else emptyList()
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
            if (isSignedIn && p != null && p.role == "caregiver" && p.activationComplete && p.kycStatus == "verified") {
                NavigationBar {
                    val items = listOf(
                        "Home" to Icons.Default.Home,
                        "Visits" to Icons.Default.CalendarToday,
                        "Earnings" to Icons.Default.AccountBalanceWallet,
                        "Profile" to Icons.Default.Person,
                    )
                    items.forEachIndexed { idx, (label, icon) ->
                        NavigationBarItem(
                            selected = selectedTab == idx,
                            onClick = { selectedTab = idx },
                            icon = { Icon(icon, contentDescription = label) },
                            label = { Text(label) }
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
                        onRefresh = { scope.launch { reloadAll() } },
                        onSignOut = {
                            repo.signOut()
                            isSignedIn = false
                        }
                    )
                }

                else -> {
                    val currentProfile = profile!!
                    val activeBooking = bookings.firstOrNull {
                        it.status in listOf("in_progress", "confirmed", "upcoming", "completion_requested")
                    }

                    when (selectedTab) {
                        0 -> HomeOrdersScreen(
                            profile = currentProfile,
                            activeBooking = activeBooking,
                            pickOrders = pickOrders,
                            busy = busy,
                            onRefresh = { scope.launch { reloadAll() } },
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
                                        showMessage("Order assigned to you!")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not pick order") }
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
                            onScheduleDeletion = {
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.scheduleDeletion()
                                        showMessage("Account deletion scheduled")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not schedule deletion") }
                                    busy = false
                                }
                            },
                            onCancelDeletion = {
                                scope.launch {
                                    busy = true
                                    runCatching {
                                        repo.cancelDeletion()
                                        showMessage("Account deletion cancelled")
                                        reloadAll()
                                    }.onFailure { showMessage(it.message ?: "Could not cancel deletion") }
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
            }
        }
    }
}
