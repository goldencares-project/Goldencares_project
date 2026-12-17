import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { base44 } from "@/api/base44Client";
import { CaregiverKycGate } from "@/components/caregiver/CaregiverKycGate";

export const Route = createFileRoute("/_authed/caregiver")({
  head: () => ({
    meta: [{ title: "Caregiver onboarding | GoldenCares" }],
  }),
  component: CaregiverPage,
});

function CaregiverPage() {
  const { user } = Route.useRouteContext();
  const [profile, setProfile] = useState(null);
  const [personnel, setPersonnel] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);

  const isCaregiver = user.role === "caregiver" || profile?.role === "caregiver";

  useEffect(() => {
    if (!isCaregiver) return;
    let active = true;
    setLoadError("");
    Promise.all([
      base44.entities.User.get(user.id).catch(() => null),
      base44.entities.CaregiverApplication.get(user.id).catch(() => null),
    ])
      .then(([profileDoc, personnelDoc]) => {
        if (!active) return;
        setProfile(profileDoc);
        setPersonnel(personnelDoc);
      })
      .catch((error) => {
        if (active) setLoadError(error?.message || "We could not load your onboarding status. Please try again.");
      });
    return () => {
      active = false;
    };
  }, [user.id, user.role, isCaregiver, reload]);

  if (!isCaregiver) {
    return (
      <section className="container-page py-16">
        <div className="mx-auto max-w-md rounded-[1.75rem] border border-border bg-card p-8 text-center">
          <h1 className="font-heading text-[1.7rem] text-foreground">This page is for caregivers.</h1>
          <p className="mt-2 text-[0.92rem] leading-relaxed text-muted-foreground">
            Your account is not set up as a caregiver. Apply on our caregiver onboarding page to get started.
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-3">
            <Link
              to="/join"
              className="inline-flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-[0.86rem] font-semibold text-primary-foreground"
            >
              Caregiver onboarding <ArrowRight className="h-4 w-4" />
            </Link>
            <Link
              to="/account"
              className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-5 py-2.5 text-[0.86rem] font-semibold text-foreground"
            >
              My account
            </Link>
          </div>
        </div>
      </section>
    );
  }

  const firstName = (personnel?.name || profile?.name || user.full_name || "there").split(" ")[0];
  const approved = Boolean(personnel?.isApproved ?? profile?.isApproved);
  const kycState = personnel?.kyc || profile?.kyc || null;
  const kycVerified = !kycState || kycState.status === "verified";

  return (
    <section className="container-page py-12 lg:py-16">
      <div className="border-b border-border pb-8">
        <p className="eyebrow text-primary/70">Caregiver onboarding</p>
        <h1 className="mt-3 font-heading text-[2.2rem] leading-tight text-foreground sm:text-[2.8rem]">
          Welcome, {firstName}.
        </h1>
        <p className="mt-2 max-w-xl text-[0.98rem] text-muted-foreground">
          Complete your identity verification here, then continue in the GoldenCares Caregiver mobile app.
        </p>
      </div>

      {loadError ? (
        <div role="alert" className="mt-5 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-[0.9rem] text-destructive">
          <p>{loadError}</p>
          <button type="button" onClick={() => setReload((value) => value + 1)} className="mt-2 font-semibold underline">
            Try again
          </button>
        </div>
      ) : null}

      {kycVerified ? (
        <div className="mx-auto mt-10 max-w-2xl rounded-[1.75rem] border border-border bg-card p-8 sm:p-10">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-700">
            <CheckCircle2 className="h-6 w-6" />
          </div>
          <h2 className="mt-5 font-heading text-[1.8rem] leading-tight text-foreground">
            {approved ? "You're verified — download the mobile app" : "KYC verified — download the mobile app"}
          </h2>
          <p className="mt-3 text-[0.96rem] leading-relaxed text-muted-foreground">
            Your email, mobile number, and Aadhaar e-KYC are complete. Caregiver visits, order picking,
            live availability, and payouts are managed exclusively in the{" "}
            <strong className="text-foreground">GoldenCares Caregiver Android app</strong>.
          </p>
          {!approved ? (
            <p className="mt-3 rounded-xl border border-amber-300/60 bg-amber-50 px-4 py-3 text-[0.86rem] text-amber-900">
              Your profile is awaiting final team approval. Once approved, you&apos;ll start receiving visit requests in the app.
            </p>
          ) : null}
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() =>
                toast("Coming soon", {
                  description: "The GoldenCares Caregiver Android app is launching soon.",
                })
              }
              className="inline-flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-[0.88rem] font-semibold text-primary-foreground transition hover:bg-primary/90"
            >
              <Smartphone className="h-4 w-4" />
              Download GoldenCares Caregiver App
            </button>
            <Link
              to="/account"
              className="inline-flex items-center gap-2 rounded-full border border-border bg-background px-5 py-2.5 text-[0.88rem] font-semibold text-foreground hover:border-primary/40"
            >
              Account settings <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        </div>
      ) : (
        <CaregiverKycGate
          user={{ ...user, ...(profile || {}) }}
          personnel={personnel}
          onVerified={() => setReload((value) => value + 1)}
        />
      )}
    </section>
  );
}
