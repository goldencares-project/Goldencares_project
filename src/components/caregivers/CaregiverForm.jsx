import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { ArrowRight, Loader2 } from "lucide-react";
import { base44 } from "@/api/base44Client";
import { GoogleButton, OrDivider } from "@/components/auth/parts";
import { useAuth } from "@/lib/AuthContext";
import { signUpWithEmail } from "@/lib/authMfa";
import { normalizePhoneInput } from "@/lib/activation";
import { CITIES } from "@/lib/site";
import { isValidEmail, isValidPhoneNumber } from "@/lib/validation";

const EXPERIENCE_OPTIONS = [
  { label: "Less than a year", years: 0 },
  { label: "1–3 years", years: 2 },
  { label: "3–5 years", years: 4 },
  { label: "More than 5 years", years: 6 },
];

export default function CaregiverForm() {
  const { user, isAuthenticated } = useAuth();
  const [form, setForm] = useState({
    full_name: "",
    phone: "",
    email: "",
    password: "",
    confirm: "",
    city: "",
    experience: EXPERIENCE_OPTIONS[1].label,
    languages: "",
    availability: "",
    message: "",
  });
  const [state, setState] = useState("idle");
  const [error, setError] = useState("");

  const update = (key) => (event) => setForm((prev) => ({ ...prev, [key]: event.target.value }));

  async function handleSubmit(event) {
    event.preventDefault();
    setError("");

    if (!form.full_name.trim() || !isValidPhoneNumber(form.phone) || !CITIES.includes(form.city)) {
      setError("Please add your full name, a valid 10-digit mobile number, and your city.");
      return;
    }
    if (!isValidEmail(form.email)) {
      setError("Please enter a valid email address so we can send your verification link.");
      return;
    }
    if (form.password.length < 6) {
      setError("Password must be at least 6 characters.");
      return;
    }
    if (form.password !== form.confirm) {
      setError("Passwords do not match.");
      return;
    }

    const normalizedPhone = normalizePhoneInput(form.phone);
    if (!/^\+?\d{10,13}$/.test(normalizedPhone)) {
      setError("Enter a valid 10-digit mobile number.");
      return;
    }

    const expEntry = EXPERIENCE_OPTIONS.find((item) => item.label === form.experience) || EXPERIENCE_OPTIONS[1];
    const cleanEmail = form.email.trim().toLowerCase();
    const cleanName = form.full_name.trim();

    setState("saving");
    try {
      const cred = await signUpWithEmail(cleanEmail, form.password);
      const uid = cred?.user?.uid || cred?.user?.id;
      if (!uid) throw new Error("Account was created but could not be identified. Please sign in.");

      await base44.entities.User.create({
        id: uid,
        email: cleanEmail,
        name: cleanName,
        phone: normalizedPhone,
        city: form.city,
        role: "caregiver",
        activation: {
          emailVerified: false,
          phoneVerified: false,
          complete: false,
          startedAt: Date.now(),
        },
        kyc: { status: "not_started" },
      });

      await base44.entities.CaregiverApplication.create({
        id: uid,
        email: cleanEmail,
        name: cleanName,
        phone: normalizedPhone,
        city: form.city,
        experience: expEntry.label,
        experienceYears: expEntry.years,
        languages: form.languages.trim(),
        availability: form.availability.trim(),
        message: form.message.trim(),
        role: "caregiver",
        status: "new",
        kyc: { status: "not_started" },
        isActive: true,
        isAvailable: false,
        isApproved: false,
      });

      let emailSent = true;
      try {
        await base44.auth.sendActivationEmail();
      } catch {
        emailSent = false;
      }
      toast("Caregiver account created", {
        description: emailSent
          ? "Verify your email link and mobile number, then complete KYC."
          : "Verify your email and mobile number on the next step, then complete KYC.",
      });

      window.location.href = `/activate?returnTo=${encodeURIComponent("/caregiver")}`;
    } catch (err) {
      setState("idle");
      setError(err?.message || "We could not create your caregiver account. Please try again.");
    }
  }

  if (isAuthenticated && user) {
    const isCaregiver = user.role === "caregiver";
    return (
      <div className="rounded-[2rem] border border-border bg-card p-6 sm:p-8">
        <h3 className="font-heading text-[1.5rem] text-foreground">You&apos;re already signed in</h3>
        <p className="mt-2 text-[0.92rem] leading-relaxed text-muted-foreground">
          {isCaregiver
            ? "Continue your caregiver verification and KYC from your onboarding page."
            : `Signed in as ${user.email || "your account"}. Caregiver onboarding requires a caregiver account.`}
        </p>
        <div className="mt-5 flex flex-wrap gap-3">
          <Link
            to={isCaregiver ? "/caregiver" : "/account"}
            className="inline-flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-[0.88rem] font-semibold text-primary-foreground transition hover:bg-primary/90"
          >
            {isCaregiver ? "Continue onboarding" : "Go to my account"} <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-[2rem] border border-border bg-card p-6 sm:p-8">
      <GoogleButton returnTo="/caregiver" role="caregiver" onError={setError} />
      <OrDivider />

      <form onSubmit={handleSubmit} noValidate>
        <div className="grid gap-5 sm:grid-cols-2">
          <div>
            <label htmlFor="c-name" className="label-strong">Full name</label>
            <input id="c-name" value={form.full_name} onChange={update("full_name")} className="field" autoComplete="name" required />
          </div>
          <div>
            <label htmlFor="c-phone" className="label-strong">Mobile number</label>
            <input id="c-phone" type="tel" inputMode="numeric" placeholder="9876543210" value={form.phone} onChange={update("phone")} className="field" autoComplete="tel" required />
          </div>
          <div>
            <label htmlFor="c-email" className="label-strong">Email</label>
            <input id="c-email" type="email" value={form.email} onChange={update("email")} className="field" autoComplete="email" required />
          </div>
          <div>
            <label htmlFor="c-city" className="label-strong">City</label>
            <select id="c-city" value={form.city} onChange={update("city")} className="field" required>
              <option value="">Select city</option>
              {CITIES.map((city) => (
                <option key={city} value={city}>{city}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="c-password" className="label-strong">Password</label>
            <input id="c-password" type="password" value={form.password} onChange={update("password")} className="field" autoComplete="new-password" placeholder="At least 6 characters" required />
          </div>
          <div>
            <label htmlFor="c-confirm" className="label-strong">Confirm password</label>
            <input id="c-confirm" type="password" value={form.confirm} onChange={update("confirm")} className="field" autoComplete="new-password" placeholder="Re-enter password" required />
          </div>
          <div>
            <label htmlFor="c-exp" className="label-strong">Experience with seniors</label>
            <select id="c-exp" value={form.experience} onChange={update("experience")} className="field">
              {EXPERIENCE_OPTIONS.map((option) => (
                <option key={option.label} value={option.label}>{option.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="c-lang" className="label-strong">Languages you speak <span className="font-normal text-muted-foreground">(optional)</span></label>
            <input
              id="c-lang"
              value={form.languages}
              onChange={update("languages")}
              placeholder="Hindi, Punjabi, English…"
              className="field"
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="c-avail" className="label-strong">When are you usually free? <span className="font-normal text-muted-foreground">(optional)</span></label>
            <input
              id="c-avail"
              value={form.availability}
              onChange={update("availability")}
              placeholder="Weekday mornings, weekends, evenings after 5…"
              className="field"
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="c-msg" className="label-strong">Tell us about yourself <span className="font-normal text-muted-foreground">(optional)</span></label>
            <textarea
              id="c-msg"
              rows={3}
              value={form.message}
              onChange={update("message")}
              placeholder="What makes you good with older people? Any background we should know?"
              className="field resize-y"
            />
          </div>
        </div>

        {error ? <p role="alert" className="mt-4 text-[0.88rem] font-medium text-destructive">{error}</p> : null}

        <div className="mt-6 flex flex-wrap items-center justify-between gap-4">
          <p className="text-[0.8rem] text-muted-foreground">
            Next steps: verify your email &amp; mobile number, then upload your Aadhaar e-KYC.
          </p>
          <button
            type="submit"
            disabled={state === "saving"}
            className="inline-flex items-center gap-2 rounded-full bg-primary px-6 py-3 text-[0.94rem] font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:opacity-60"
          >
            {state === "saving" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {state === "saving" ? "Creating account…" : "Continue to verification"}
            {state !== "saving" ? <ArrowRight className="h-4 w-4" /> : null}
          </button>
        </div>
      </form>
    </div>
  );
}
