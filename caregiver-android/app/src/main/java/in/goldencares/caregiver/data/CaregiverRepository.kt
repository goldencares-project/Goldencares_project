package `in`.goldencares.caregiver.data

import android.content.Context
import android.net.Uri
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.Query
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.storage.FirebaseStorage
import com.google.firebase.storage.StorageMetadata
import kotlinx.coroutines.tasks.await
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class CaregiverRepository(
    private val auth: FirebaseAuth = FirebaseAuth.getInstance(),
    private val db: FirebaseFirestore = FirebaseFirestore.getInstance("production-mumbai"),
    private val functions: FirebaseFunctions = FirebaseFunctions.getInstance("asia-south1"),
    private val storage: FirebaseStorage = FirebaseStorage.getInstance(),
) {
    fun currentUser(): FirebaseUser? = auth.currentUser

    suspend fun signInWithEmail(email: String, password: String) {
        auth.signInWithEmailAndPassword(email.trim().lowercase(), password).await()
        syncFcmTokenBestEffort()
    }

    fun signOut() {
        auth.signOut()
    }

    suspend fun syncFcmTokenBestEffort() {
        val uid = auth.currentUser?.uid ?: return
        runCatching {
            val token = FirebaseMessaging.getInstance().token.await()
            if (!token.isNullOrBlank()) {
                db.collection("servicePersonnel").document(uid)
                    .update("fcmToken", token, "updatedAt", FieldValue.serverTimestamp())
                    .await()
            }
        }
    }

    suspend fun loadProfile(): CaregiverProfile {
        val user = auth.currentUser ?: throw IllegalStateException("Not signed in")
        val uid = user.uid
        val userSnap = db.collection("users").document(uid).get().await()
        val personnelSnap = runCatching { db.collection("servicePersonnel").document(uid).get().await() }.getOrNull()

        val uData = userSnap.data ?: emptyMap()
        val pData = personnelSnap?.data ?: emptyMap()

        val activation = uData["activation"] as? Map<*, *>
        val activationComplete = activation == null || (activation["complete"] as? Boolean == true)
        val kycMap = (pData["kyc"] as? Map<*, *>) ?: (uData["kyc"] as? Map<*, *>)
        val kycStatus = kycMap?.get("status")?.toString() ?: "not_started"
        val payout = pData["payoutDetails"] as? Map<*, *>

        return CaregiverProfile(
            uid = uid,
            name = (pData["name"] ?: uData["name"] ?: user.displayName ?: "").toString(),
            email = (pData["email"] ?: uData["email"] ?: user.email ?: "").toString(),
            phone = (pData["phone"] ?: uData["phone"] ?: user.phoneNumber ?: "").toString(),
            photoUrl = (pData["photoUrl"] ?: pData["photoURL"] ?: uData["photoUrl"] ?: uData["photoURL"] ?: user.photoUrl?.toString() ?: "").toString(),
            role = (uData["role"] ?: pData["role"] ?: "").toString(),
            city = (pData["city"] ?: uData["city"] ?: "").toString(),
            experience = (pData["experience"] ?: "").toString(),
            languages = (pData["languages"] ?: "").toString(),
            availability = (pData["availability"] ?: "").toString(),
            activationComplete = activationComplete,
            kycStatus = kycStatus,
            isApproved = (pData["isApproved"] as? Boolean) ?: (uData["isApproved"] as? Boolean) ?: false,
            isAvailable = (pData["isAvailable"] as? Boolean) ?: false,
            heldPaise = (pData["heldPaise"] as? Number)?.toLong() ?: 0L,
            availablePaise = (pData["availablePaise"] as? Number)?.toLong() ?: 0L,
            lifetimeEarnedPaise = (pData["lifetimeEarnedPaise"] as? Number)?.toLong() ?: 0L,
            fyGrossPaise = (pData["fyGrossPaise"] as? Number)?.toLong() ?: 0L,
            payoutUpiId = payout?.get("upiId")?.toString() ?: "",
            payoutAccountNumber = payout?.get("accountNumber")?.toString() ?: "",
            payoutIfsc = payout?.get("ifsc")?.toString() ?: "",
            payoutHolderName = payout?.get("holderName")?.toString() ?: "",
            deletionStatus = pData["deletionStatus"]?.toString() ?: "",
        )
    }

    suspend fun setAvailability(isAvailable: Boolean) {
        val uid = auth.currentUser?.uid ?: return
        val today = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
        db.collection("servicePersonnel").document(uid).update(
            mapOf(
                "isAvailable" to isAvailable,
                "isAvailableOverrideDate" to today,
                "updatedAt" to FieldValue.serverTimestamp(),
            )
        ).await()
    }

    suspend fun getPickOrders(lat: Double? = null, lng: Double? = null): PickOrdersResult {
        val payload = if (lat != null && lng != null) {
            mapOf("lat" to lat, "lng" to lng)
        } else {
            emptyMap<String, Any>()
        }
        val res = functions.getHttpsCallable("getPickOrders").call(payload).await()
        val data = res.getData() as? Map<*, *> ?: return PickOrdersResult()
        val canPickOrders = data["canPickOrders"] as? Boolean ?: true
        val rawPending = data["pendingConfirmation"] as? Map<*, *>
        val pendingConfirmation = rawPending?.let { map ->
            PendingConfirmation(
                bookingId = (map["bookingId"] ?: "").toString(),
                jobType = (map["jobType"] ?: "Care Visit").toString(),
                location = (map["location"] ?: "").toString(),
                city = (map["city"] ?: "").toString(),
                area = (map["area"] ?: "").toString(),
                date = (map["date"] ?: "").toString(),
                time = (map["time"] ?: "").toString(),
                duration = (map["duration"] ?: "").toString(),
                priceInr = (map["priceInr"] as? Number)?.toInt() ?: 0,
                expiresAtMs = (map["expiresAtMs"] as? Number)?.toLong() ?: 0L,
            )
        }
        val rawOrders = data["orders"] as? List<*> ?: emptyList<Any>()
        val orders = rawOrders.mapNotNull { item ->
            val map = item as? Map<*, *> ?: return@mapNotNull null
            val priceInr = (map["priceInr"] as? Number)?.toLong() ?: 0L
            PickOrder(
                id = (map["id"] ?: map["bookingId"] ?: "").toString(),
                serviceName = (map["jobType"] ?: map["serviceName"] ?: map["service_name"] ?: "Care Visit").toString(),
                date = (map["date"] ?: map["preferred_date"] ?: "").toString(),
                timeSlot = (map["time"] ?: map["preferred_time"] ?: "").toString(),
                duration = (map["duration"] ?: "").toString(),
                area = (map["area"] ?: map["address"] ?: map["location"] ?: "").toString(),
                city = (map["city"] ?: "").toString(),
                distanceKm = (map["distanceKm"] as? Number)?.toDouble(),
                payoutPaise = (map["caregiverPayoutPaise"] as? Number)?.toLong()
                    ?: (map["netPaise"] as? Number)?.toLong()
                    ?: (priceInr * 100L),
                lat = (map["lat"] as? Number)?.toDouble(),
                lng = (map["lng"] as? Number)?.toDouble(),
            )
        }
        return PickOrdersResult(
            canPickOrders = canPickOrders,
            pendingConfirmation = pendingConfirmation,
            orders = orders,
        )
    }

    suspend fun pickOrder(bookingId: String) {
        functions.getHttpsCallable("pickOrder").call(mapOf("bookingId" to bookingId)).await()
    }

    suspend fun cancelPendingConfirmation(bookingId: String) {
        functions.getHttpsCallable("declineCaregiverAssignment").call(mapOf("bookingId" to bookingId)).await()
    }

    suspend fun loadMyBookings(): List<CaregiverBooking> {
        val uid = auth.currentUser?.uid ?: return emptyList()
        val byPersonnel = db.collection("bookings")
            .whereEqualTo("servicePersonnelId", uid)
            .orderBy("createdAt", Query.Direction.DESCENDING)
            .limit(40)
            .get()
            .await()
        return byPersonnel.documents.map { doc ->
            val d = doc.data ?: emptyMap()
            val loc = d["location"] as? Map<*, *>
            CaregiverBooking(
                id = doc.id,
                serviceName = (d["serviceName"] ?: d["service_name"] ?: "Care Visit").toString(),
                elderName = (d["elderName"] ?: "").toString(),
                familyName = (d["full_name"] ?: d["userName"] ?: "").toString(),
                status = (d["status"] ?: "").toString(),
                date = (d["preferred_date"] ?: d["dateString"] ?: "").toString(),
                timeSlot = (d["preferred_time"] ?: d["time"] ?: "").toString(),
                duration = (d["duration"] ?: "").toString(),
                address = (d["address"] ?: "").toString(),
                city = (d["city"] ?: "").toString(),
                lat = (d["lat"] as? Number)?.toDouble() ?: (loc?.get("lat") as? Number)?.toDouble(),
                lng = (d["lng"] as? Number)?.toDouble() ?: (loc?.get("lng") as? Number)?.toDouble(),
                amountPaise = (d["totalPaise"] as? Number)?.toLong() ?: 0L,
                startOtpVerified = d["startOtpVerified"] as? Boolean ?: false,
                completionOtpVerified = d["isVerifiedComplete"] as? Boolean ?: false,
            )
        }
    }

    suspend fun updateBookingProgress(bookingId: String, action: String) {
        functions.getHttpsCallable("updateBookingProgress")
            .call(mapOf("bookingId" to bookingId, "action" to action))
            .await()
    }

    suspend fun verifyStartOtp(bookingId: String, otp: String) {
        functions.getHttpsCallable("verifyStartOtp")
            .call(mapOf("bookingId" to bookingId, "otp" to otp.trim()))
            .await()
    }

    suspend fun verifyCompletionOtp(bookingId: String, otp: String) {
        functions.getHttpsCallable("verifyCompletionOtp")
            .call(mapOf("bookingId" to bookingId, "otp" to otp.trim()))
            .await()
    }

    suspend fun getCareRecipientContact(bookingId: String): CareRecipientContact {
        val res = functions.getHttpsCallable("getCareRecipientContact")
            .call(mapOf("bookingId" to bookingId))
            .await()
        val data = res.getData() as? Map<*, *> ?: emptyMap<String, Any>()
        return CareRecipientContact(
            name = (data["name"] ?: data["elderName"] ?: "Family").toString(),
            phone = (data["phone"] ?: "").toString(),
            address = (data["address"] ?: "").toString(),
        )
    }

    suspend fun savePayoutDetails(upiId: String, accountNumber: String, ifsc: String, holderName: String) {
        functions.getHttpsCallable("savePayoutDetails").call(
            mapOf(
                "upiId" to upiId.trim(),
                "accountNumber" to accountNumber.trim(),
                "ifsc" to ifsc.trim().uppercase(),
                "holderName" to holderName.trim(),
            )
        ).await()
    }

    suspend fun requestPayout() {
        functions.getHttpsCallable("requestPayout").call(emptyMap<String, Any>()).await()
    }

    suspend fun loadPayoutHistory(): List<PayoutRecord> {
        val uid = auth.currentUser?.uid ?: return emptyList()
        val snap = db.collection("payoutRequests")
            .whereEqualTo("caregiverId", uid)
            .orderBy("createdAt", Query.Direction.DESCENDING)
            .limit(20)
            .get()
            .await()
        val fmt = SimpleDateFormat("dd MMM, hh:mm a", Locale("en", "IN"))
        return snap.documents.map { doc ->
            val d = doc.data ?: emptyMap()
            val ts = doc.getTimestamp("createdAt")?.toDate()
            PayoutRecord(
                id = doc.id,
                amountPaise = (d["amountPaise"] as? Number)?.toLong() ?: 0L,
                status = (d["status"] ?: "").toString(),
                createdAtLabel = ts?.let { fmt.format(it) } ?: "",
                failureReason = (d["failureReason"] ?: "").toString(),
            )
        }
    }

    fun observeNotifications(onChanged: () -> Unit): ListenerRegistration? {
        val uid = auth.currentUser?.uid ?: return null
        return db.collection("servicePersonnel").document(uid)
            .collection("notifications")
            .limit(1)
            .addSnapshotListener { _, _ -> onChanged() }
    }

    suspend fun loadNotifications(): List<CaregiverNotification> {
        val uid = auth.currentUser?.uid ?: return emptyList()
        val snap = db.collection("servicePersonnel").document(uid)
            .collection("notifications")
            .orderBy("createdAt", Query.Direction.DESCENDING)
            .limit(20)
            .get()
            .await()
        return snap.documents.map { doc ->
            val d = doc.data ?: emptyMap()
            CaregiverNotification(
                id = doc.id,
                title = (d["title"] ?: "Notification").toString(),
                body = (d["body"] ?: "").toString(),
                read = d["read"] as? Boolean ?: false,
            )
        }
    }

    suspend fun scheduleDeletion(feedback: String = "") {
        functions.getHttpsCallable("scheduleCaregiverDeletion")
            .call(mapOf("feedback" to feedback.trim()))
            .await()
    }

    suspend fun cancelDeletion() {
        functions.getHttpsCallable("cancelCaregiverDeletion").call(emptyMap<String, Any>()).await()
    }

    suspend fun uploadProfilePhoto(context: Context, imageUri: Uri): String {
        val uid = auth.currentUser?.uid ?: throw IllegalStateException("Not signed in")
        val bytes = context.contentResolver.openInputStream(imageUri)?.use { it.readBytes() }
            ?: throw IllegalStateException("Could not read selected image")
        if (bytes.size >= 5 * 1024 * 1024) {
            throw IllegalStateException("Image must be smaller than 5 MB")
        }
        val ref = storage.reference.child("profile_images/$uid.jpg")
        val metadata = StorageMetadata.Builder().setContentType("image/jpeg").build()
        ref.putBytes(bytes, metadata).await()
        val downloadUrl = ref.downloadUrl.await().toString()
        db.collection("users").document(uid).update(
            mapOf("photoUrl" to downloadUrl, "updatedAt" to FieldValue.serverTimestamp())
        ).await()
        db.collection("servicePersonnel").document(uid).update(
            mapOf("photoUrl" to downloadUrl, "updatedAt" to FieldValue.serverTimestamp())
        ).await()
        return downloadUrl
    }

    suspend fun updateProfileDetails(
        name: String,
        city: String,
        experience: String,
        experienceYears: Int,
        languages: String,
        availability: String,
    ) {
        val uid = auth.currentUser?.uid ?: throw IllegalStateException("Not signed in")
        val cleanName = name.trim()
        val cleanCity = city.trim()
        db.collection("users").document(uid).update(
            mapOf(
                "name" to cleanName,
                "city" to cleanCity,
                "updatedAt" to FieldValue.serverTimestamp(),
            )
        ).await()
        db.collection("servicePersonnel").document(uid).update(
            mapOf(
                "name" to cleanName,
                "city" to cleanCity,
                "experience" to experience.trim(),
                "experienceYears" to experienceYears,
                "languages" to languages.trim(),
                "availability" to availability.trim(),
                "updatedAt" to FieldValue.serverTimestamp(),
            )
        ).await()
    }

    suspend fun loadSavedLocation(): SavedLocation? {
        val uid = auth.currentUser?.uid ?: return null
        val snap = runCatching {
            db.collection("servicePersonnel").document(uid)
                .collection("private").document("location").get().await()
        }.getOrNull() ?: return null
        if (!snap.exists()) return null
        val lat = (snap.get("lat") as? Number)?.toDouble() ?: (snap.get("latitude") as? Number)?.toDouble() ?: return null
        val lng = (snap.get("lng") as? Number)?.toDouble() ?: (snap.get("longitude") as? Number)?.toDouble() ?: return null
        val addr = (snap.getString("address") ?: snap.getString("formatted") ?: "Saved location").trim()
        return SavedLocation(address = addr, lat = lat, lng = lng)
    }

    suspend fun saveMyLocation(address: String, lat: Double, lng: Double) {
        val uid = auth.currentUser?.uid ?: throw IllegalStateException("Not signed in")
        db.collection("servicePersonnel").document(uid)
            .collection("private").document("location")
            .set(
                mapOf(
                    "address" to address.trim(),
                    "lat" to lat,
                    "lng" to lng,
                    "latitude" to lat,
                    "longitude" to lng,
                    "updatedAt" to FieldValue.serverTimestamp(),
                )
            ).await()
    }

    suspend fun searchPlaces(input: String): List<PlacePrediction> {
        val clean = input.trim()
        if (clean.length < 2) return emptyList()
        val res = functions.getHttpsCallable("placeSearch")
            .call(mapOf("input" to clean))
            .await()
        val data = res.getData() as? Map<*, *> ?: return emptyList()
        val list = data["predictions"] as? List<*> ?: return emptyList()
        return list.mapNotNull { item ->
            val m = item as? Map<*, *> ?: return@mapNotNull null
            val id = (m["placeId"] ?: m["place_id"] ?: "").toString()
            val desc = (m["description"] ?: m["text"] ?: "").toString()
            if (id.isBlank() || desc.isBlank()) null else PlacePrediction(placeId = id, description = desc)
        }
    }

    suspend fun resolvePlace(placeId: String): SavedLocation {
        val res = functions.getHttpsCallable("resolvePlaceLocation")
            .call(mapOf("placeId" to placeId))
            .await()
        val data = res.getData() as? Map<*, *> ?: throw IllegalStateException("Location not found")
        val lat = (data["latitude"] as? Number)?.toDouble() ?: (data["lat"] as? Number)?.toDouble()
            ?: throw IllegalStateException("Missing latitude")
        val lng = (data["longitude"] as? Number)?.toDouble() ?: (data["lng"] as? Number)?.toDouble()
            ?: throw IllegalStateException("Missing longitude")
        val addr = (data["formatted"] ?: data["address"] ?: "Selected location").toString()
        return SavedLocation(address = addr, lat = lat, lng = lng)
    }
}
