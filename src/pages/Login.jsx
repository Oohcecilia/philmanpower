import React, { useState } from "react";
import { Link } from "react-router-dom";
import jsonService from "@/lib/jsonService";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { User, Lock, Eye, EyeOff, Loader2, ShieldCheck, AlertCircle, LogIn } from "lucide-react";
import AuthLayout from "@/components/AuthLayout";
import Recaptcha, { recaptchaConfigured } from "@/components/landing/Recaptcha";

const fieldClass =
  "h-12 w-full rounded-xl border border-slate-200 bg-white pl-11 pr-4 text-sm text-navy shadow-sm transition-all duration-200 placeholder:text-navy/30 hover:border-slate-300 focus-visible:border-gold focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-gold/10 disabled:cursor-not-allowed disabled:opacity-60";
const labelClass = "text-sm font-medium text-navy/80";

/**
 * Resolve the post-login destination. Administrators return to the page that
 * bounced them to the login form; anything unsafe falls back to the dashboard.
 */
function redirectTarget() {
  const raw = new URLSearchParams(window.location.search).get("from") || "";
  if (!raw) return "/admin";
  try {
    const url = new URL(raw, window.location.origin);
    if (url.origin !== window.location.origin) return "/admin";
    const path = `${url.pathname}${url.search}${url.hash}`;
    return path.startsWith("/login") ? "/admin" : path;
  } catch {
    return "/admin";
  }
}

export default function Login() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [captchaToken, setCaptchaToken] = useState("");
  const [captchaReset, setCaptchaReset] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");

    if (recaptchaConfigured && !captchaToken) {
      setError("Please confirm you're not a robot before signing in.");
      return;
    }

    setLoading(true);
    try {
      await jsonService.auth.loginViaUsername(username, password, captchaToken);
      window.location.href = redirectTarget();
    } catch (err) {
      if (err?.code === "captcha_failed" || err?.code === "captcha_unavailable") {
        setError("Verification failed or expired. Please complete the checkbox again.");
        // reCAPTCHA tokens are single-use: request a fresh one.
        setCaptchaToken("");
        setCaptchaReset((value) => value + 1);
      } else {
        setError(err.message || "Invalid email or password");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthLayout
      icon={LogIn}
      title="Welcome back"
      subtitle="Sign in to manage consultations and website content."
    >
      {error && (
        <div
          role="alert"
          className="mb-5 flex items-start gap-2.5 rounded-xl border border-red-100 bg-red-50 px-3.5 py-3 text-sm text-red-700"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-5">
        <div className="space-y-2">
          <Label htmlFor="username" className={labelClass}>
            Email or username
          </Label>
          <div className="relative">
            <User
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-navy/35"
              aria-hidden="true"
            />
            <Input
              id="username"
              type="text"
              autoComplete="username"
              autoFocus
              placeholder="you@example.com"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className={fieldClass}
              required
            />
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-baseline justify-between gap-3">
            <Label htmlFor="password" className={labelClass}>
              Password
            </Label>
            <Link
              to="/forgot-password"
              className="text-xs font-medium text-navy/45 transition-colors hover:text-gold hover:underline"
            >
              Forgot password?
            </Link>
          </div>
          <div className="relative">
            <Lock
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-navy/35"
              aria-hidden="true"
            />
            <Input
              id="password"
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={`${fieldClass} pr-11`}
              required
            />
            <button
              type="button"
              onClick={() => setShowPassword((value) => !value)}
              aria-label={showPassword ? "Hide password" : "Show password"}
              aria-pressed={showPassword}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-navy/35 transition-colors hover:bg-slate-50 hover:text-navy/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/40"
            >
              {showPassword ? (
                <EyeOff className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Eye className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        <div className="space-y-2 flex justify-center">
          {recaptchaConfigured ? (
            <div className="overflow-x-auto rounded-xl">
              <Recaptcha onToken={setCaptchaToken} resetKey={captchaReset} />
            </div>
          ) : (
            <p className="rounded-xl bg-slate-mist px-4 py-3 text-xs leading-relaxed text-navy/60">
              Verification is not configured on this server yet, so sign-in is
              protected by rate limiting only.
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={loading}
          className="group relative flex h-12 w-full items-center justify-center gap-2 rounded-full bg-gold text-sm font-semibold text-white transition-all duration-300 hover:bg-deep-ochre focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-gold/25 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {loading ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Signing in...
            </>
          ) : (
            "Log in"
          )}
        </button>
      </form>

      <p className="mt-5 text-center text-[11px] leading-relaxed text-navy/35">
        <ShieldCheck className="mr-1.5 inline h-3.5 w-3.5 text-gold align-[-2px]" aria-hidden="true" />
        Protected by Google reCAPTCHA —{" "}
        <a
          href="https://policies.google.com/privacy"
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-navy/20 underline-offset-2 transition-colors hover:text-navy/60"
        >
          Privacy
        </a>{" "}
        &amp;{" "}
        <a
          href="https://policies.google.com/terms"
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-navy/20 underline-offset-2 transition-colors hover:text-navy/60"
        >
          Terms
        </a>
      </p>
    </AuthLayout>
  );
}
