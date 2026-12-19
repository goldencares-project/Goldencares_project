package `in`.goldencares.caregiver.data

data class CaregiverProfile(
    val uid: String = "",
    val name: String = "",
    val email: String = "",
    val phone: String = "",
    val photoUrl: String = "",
    val role: String = "",
    val city: String = "",
    val experience: String = "",
    val languages: String = "",
    val availability: String = "",
    val activationComplete: Boolean = false,
    val kycStatus: String = "not_started",
    val isApproved: Boolean = false,
    val isAvailable: Boolean = false,
    val heldPaise: Long = 0L,
    val availablePaise: Long = 0L,
    val lifetimeEarnedPaise: Long = 0L,
    val fyGrossPaise: Long = 0L,
    val payoutUpiId: String = "",
    val payoutAccountNumber: String = "",
    val payoutIfsc: String = "",
    val payoutHolderName: String = "",
    val deletionStatus: String = "",
)

data class PickOrder(
    val id: String = "",
    val serviceName: String = "",
    val date: String = "",
    val timeSlot: String = "",
    val duration: String = "",
    val area: String = "",
    val city: String = "",
    val distanceKm: Double? = null,
    val payoutPaise: Long = 0L,
    val lat: Double? = null,
    val lng: Double? = null,
)

data class CaregiverBooking(
    val id: String = "",
    val serviceName: String = "",
    val elderName: String = "",
    val familyName: String = "",
    val status: String = "",
    val date: String = "",
    val timeSlot: String = "",
    val duration: String = "",
    val address: String = "",
    val city: String = "",
    val lat: Double? = null,
    val lng: Double? = null,
    val amountPaise: Long = 0L,
    val startOtpVerified: Boolean = false,
    val completionOtpVerified: Boolean = false,
)

data class CareRecipientContact(
    val name: String = "",
    val phone: String = "",
    val address: String = "",
)

data class PayoutRecord(
    val id: String = "",
    val amountPaise: Long = 0L,
    val status: String = "",
    val createdAtLabel: String = "",
    val failureReason: String = "",
)

data class CaregiverNotification(
    val id: String = "",
    val title: String = "",
    val body: String = "",
    val read: Boolean = false,
)

data class SavedLocation(
    val address: String = "",
    val lat: Double = 0.0,
    val lng: Double = 0.0,
)

data class PlacePrediction(
    val placeId: String = "",
    val description: String = "",
)

data class PendingConfirmation(
    val bookingId: String = "",
    val jobType: String = "",
    val location: String = "",
    val city: String = "",
    val area: String = "",
    val date: String = "",
    val time: String = "",
    val duration: String = "",
    val priceInr: Int = 0,
    val expiresAtMs: Long = 0L,
)

data class PickOrdersResult(
    val canPickOrders: Boolean = true,
    val pendingConfirmation: PendingConfirmation? = null,
    val orders: List<PickOrder> = emptyList(),
)
