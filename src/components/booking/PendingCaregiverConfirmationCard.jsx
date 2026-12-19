import { useEffect, useState } from "react";
import { BadgeCheck, Check, Clock, MapPin, Star, UserRound, X } from "lucide-react";
import { toast } from "sonner";
import { base44 } from "@/api/base44Client";

function toMillis(ts) {
  if (!ts) return 0;
  if (typeof ts === "number") return ts;
  if (typeof ts?.toMillis === "function") return ts.toMillis();
  if (typeof ts?.seconds === "number") return ts.seconds * 1000;
  return 0;
}

export default function PendingCaregiverConfirmationCard({ booking, onChanged }) {
  const cg = booking?.pendingCaregiverSnapshot;
  const expiresAtMs = toMillis(booking?.pendingConfirmationExpiresAt);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyAction, setBusyAction] = useState("");

  useEffect(() => {
    if (!expiresAtMs) return undefined;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [expiresAtMs]);

  if (booking?.status !== "pending_user_confirmation" || !cg) return null;

  const remainingMs = Math.max(0, expiresAtMs - nowMs);
  const mins = Math.floor(remainingMs / 60000);
  const secs = Math.floor((remainingMs % 60000) / 1000);
  const countdown = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;

  async function handleConfirm() {
    setBusyAction("confirm");
    try {
      await base44.functions.invoke("confirmCaregiverAssignment", { bookingId: booking.id });
      toast("Caregiver confirmed", { description: `${cg.name || "Your caregiver"} is now assigned to this visit.` });
      await onChanged?.();
    } catch (err) {
      toast.error(err?.message || "Could not confirm caregiver.");
    } finally {
      setBusyAction("");
    }
  }

  async function handleDecline() {
    setBusyAction("decline");
    try {
      await base44.functions.invoke("declineCaregiverAssignment", { bookingId: booking.id });
      toast("Request declined", { description: "Your booking is back in the pool for another caregiver." });
      await onChanged?.();
    } catch (err) {
      toast.error(err?.message || "Could not decline request.");
    } finally {
      setBusyAction("");
    }
  }

  return (
    <div className="mt-4 rounded-2xl border-2 border-emerald-500/40 bg-emerald-50/70 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-3 py-1 text-[0.72rem] font-semibold text-white">
          <BadgeCheck className="h-3.5 w-3.5" />
          Caregiver ready — please confirm
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1 text-[0.76rem] font-semibold text-foreground shadow-xs">
          <Clock className="h-3.5 w-3.5 text-amber-600" />
          Expires in {countdown}
        </span>
      </div>

      <div className="mt-3 flex items-center gap-3.5">
        <div className="relative h-14 w-14 shrink-0">
          {cg.photoUrl ? (
            <img
              src={cg.photoUrl}
              alt={cg.name || "Caregiver"}
              className="h-14 w-14 rounded-full object-cover ring-2 ring-white"
            />
          ) : (
            <div className="grid h-14 w-14 place-items-center rounded-full bg-primary text-primary-foreground ring-2 ring-white">
              <UserRound className="h-6 w-6" />
            </div>
          )}
          <span
            title="Verified caregiver"
            className="absolute -bottom-0.5 -right-0.5 grid h-5 w-5 place-items-center rounded-full bg-white"
          >
            <BadgeCheck className="h-4 w-4 text-emerald-600" />
          </span>
        </div>

        <div className="min-w-0 flex-1">
          <p className="font-heading text-[1.1rem] font-semibold text-foreground">
            {cg.name || "Verified Caregiver"}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.8rem] text-muted-foreground">
            {cg.city ? (
              <span className="inline-flex items-center gap-1">
                <MapPin className="h-3.5 w-3.5" /> {cg.city}
              </span>
            ) : null}
            {cg.experience ? <span>{cg.experience}</span> : null}
            <span>{Number(cg.visitsCompleted || 0)} orders completed</span>
            {Number(cg.rating || 0) > 0 ? (
              <span className="inline-flex items-center gap-1 text-amber-700 font-medium">
                <Star className="h-3.5 w-3.5 fill-amber-500 text-amber-500" />
                {Number(cg.rating).toFixed(1)}
              </span>
            ) : null}
          </div>
          {cg.languages ? (
            <p className="mt-1 text-[0.78rem] text-muted-foreground">Languages: {cg.languages}</p>
          ) : null}
        </div>
      </div>

      <div className="mt-4 flex flex-wrap gap-2.5">
        <button
          type="button"
          disabled={Boolean(busyAction) || remainingMs === 0}
          onClick={handleConfirm}
          className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-4 py-2 text-[0.84rem] font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-60"
        >
          <Check className="h-4 w-4" />
          {busyAction === "confirm" ? "Confirming..." : "Confirm Caregiver"}
        </button>
        <button
          type="button"
          disabled={Boolean(busyAction)}
          onClick={handleDecline}
          className="inline-flex items-center gap-1.5 rounded-full border border-border bg-white px-4 py-2 text-[0.84rem] font-semibold text-foreground transition hover:bg-muted disabled:opacity-60"
        >
          <X className="h-4 w-4" />
          {busyAction === "decline" ? "Declining..." : "Decline"}
        </button>
      </div>
    </div>
  );
}
