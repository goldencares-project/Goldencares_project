import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, Loader2, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { base44 } from "@/api/base44Client";
import { CaregiverKycGate } from "@/components/caregiver/CaregiverKycGate";
import { CITIES } from "@/lib/site";

const EXPERIENCE_OPTIONS = [
  { label: "Less than a year", years: 0 },
  { label: "1–3 years", years: 2 },
  { label: "3–5 years", years: 4 },
  { label: "More than 5 years", years: 6 },
];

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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);

  const isCaregiver = user.role === "caregiver" || profile?.role === "caregiver";

  useEffect(() => {
    if (!isCaregiver) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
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
      })
      .finally(() => {
        if (active) setLoading(false);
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
  const kycVerified = Boolean(kycState && kycState.status === "verified");
  const needsProfileCompletion = !loading && !kycVerified && !String(personnel?.city || "").trim();

  return (
    <section className="container-page py-12 lg:py-16">
      <div className="border-b border-border pb-8">
        <p className="eyebrow text-primary/70">Caregiver onboarding</p>
        <h1 className="mt-3 font-heading text-[2.2rem] leading-tight text-foreground sm:text-[2.8rem]">
          Welcome, {firstName}.
        </h1>
        <p className="mt-2 max-w-xl text-[0.98rem] text-muted-foreground">
          Complete your profile and identity verification here, then continue in the GoldenCares Caregiver mobile app.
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

      {loading ? (
        <div className="mx-auto mt-10 flex max-w-md items-center justify-center gap-2 rounded-[1.75rem] border border-border bg-card p-8 text-[0.92rem] text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading your onboarding status...
        </div>
      ) : needsProfileCompletion ? (
        <CaregiverProfileCompletion
          userId={user.id}
          initialPhone={profile?.phone || personnel?.phone || ""}
          onSaved={() => setReload((value) => value + 1)}
        />
      ) : kycVerified ? (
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

function CaregiverProfileCompletion({ userId, initialPhone, onSaved }) {
  const [city, setCity] = useState("");
  const [experience, setExperience] = useState(EXPERIENCE_OPTIONS[1].label);
  const [languages, setLanguages] = useState("");
  const [availability, setAvailability] = useState("");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function handleSave(event) {
    event.preventDefault();
    setError("");
    if (!CITIES.includes(city)) {
      setError("Please select your city to continue.");
      return;
    }
    const expEntry = EXPERIENCE_OPTIONS.find((item) => item.label === experience) || EXPERIENCE_OPTIONS[1];
    setSaving(true);
    try {
      await Promise.all([
        base44.entities.User.update(userId, {
          city,
          ...(initialPhone ? { phone: initialPhone } : {}),
        }),
        base44.entities.CaregiverApplication.update(userId, {
          city,
          experience: expEntry.label,
          experienceYears: expEntry.years,
          languages: languages.trim(),
          availability: availability.trim(),
          message: message.trim(),
          ...(initialPhone ? { phone: initialPhone } : {}),
        }),
      ]);
      toast("Profile saved", { description: "Now complete your Aadhaar e-KYC below." });
      onSaved?.();
    } catch (err) {
      setError(err?.message || "Could not save your profile. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto mt-10 max-w-2xl rounded-[1.75rem] border border-border bg-card p-8 sm:p-10">
      <p className="eyebrow text-primary/70">Step 2 of 3 · Profile details</p>
      <h2 className="mt-2 font-heading text-[1.7rem] leading-tight text-foreground">
        Complete your caregiver profile
      </h2>
      <p className="mt-2 text-[0.92rem] leading-relaxed text-muted-foreground">
        Add your city and caregiving experience before starting Aadhaar e-KYC.
      </p>

      <form onSubmit={handleSave} className="mt-6 space-y-5" noValidate>
        <div className="grid gap-5 sm:grid-cols-2">
          <div>
            <label htmlFor="cg-city" className="label-strong">City</label>
            <select id="cg-city" value={city} onChange={(e) => setCity(e.target.value)} className="field" required>
              <option value="">Select city</option>
              {CITIES.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="cg-exp" className="label-strong">Experience</label>
            <select id="cg-exp" value={experience} onChange={(e) => setExperience(e.target.value)} className="field">
              {EXPERIENCE_OPTIONS.map((item) => (
                <option key={item.label} value={item.label}>{item.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="cg-lang" className="label-strong">
              Languages <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <input id="cg-lang" placeholder="e.g. Hindi, English" value={languages} onChange={(e) => setLanguages(e.target.value)} className="field" />
          </div>
          <div>
            <label htmlFor="cg-avail" className="label-strong">
              Availability <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <input id="cg-avail" placeholder="e.g. Full-time, mornings" value={availability} onChange={(e) => setAvailability(e.target.value)} className="field" />
          </div>
        </div>

        <div>
          <label htmlFor="cg-bio" className="label-strong">
            About your caregiving experience <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <textarea
            id="cg-bio"
            rows={3}
            placeholder="Share relevant eldercare experience or specialties."
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            className="field min-h-[5.5rem]"
          />
        </div>

        {error ? (
          <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-[0.88rem] text-destructive">
            {error}
          </p>
        ) : null}

        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-full bg-primary px-6 py-3 text-[0.9rem] font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:opacity-60"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {saving ? "Saving..." : "Save and continue to KYC"}
          {!saving ? <ArrowRight className="h-4 w-4" /> : null}
        </button>
      </form>
    </div>
  );
}
