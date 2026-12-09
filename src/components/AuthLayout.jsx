import React from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, CheckCircle2 } from "lucide-react";
import { assetPath } from "@/lib/assetPath";

const HIGHLIGHTS = [
  "Manage consultation requests and site content in one place",
  "Publish changes to the live website instantly",
  "Protected by Google reCAPTCHA and rate limiting",
];

/**
 * Shared shell for every authentication screen (login, register, password
 * reset). Brand panel on the left, form card on the right; it collapses to a
 * single column on small screens.
 */
export default function AuthLayout({ footer, icon: Icon, title, subtitle, children }) {
  return (
    <div className="min-h-screen bg-slate-mist lg:grid lg:grid-cols-[1.1fr_1fr]">
      {/* ── Brand panel ─────────────────────────────────────────────────── */}
      <aside className="relative overflow-hidden bg-navy px-6 py-8 sm:px-10 lg:px-14 lg:py-12 flex flex-col justify-between gap-10">
        {/* Decorative layers */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-32 -left-24 h-96 w-96 rounded-full bg-gold/20 blur-3xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-40 -right-24 h-96 w-96 rounded-full bg-gold/10 blur-3xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 opacity-[0.07]"
          style={{
            backgroundImage:
              "radial-gradient(circle at 1px 1px, #ffffff 1px, transparent 0)",
            backgroundSize: "28px 28px",
          }}
        />

        <Link to="/" className="relative flex items-center gap-3 w-fit">
          <img
            src={assetPath("/philmanpower_logo.png")}
            alt="PhilManPower GmbH"
            className="h-9 w-auto"
          />
        </Link>

        <div className="relative hidden lg:block max-w-md">
          <span className="inline-flex items-center gap-2 rounded-full border border-gold/40 bg-gold/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.18em] text-gold">
            Admin workspace
          </span>
          <h2 className="mt-5 font-heading text-4xl leading-tight text-white">
            International recruitment,
            <span className="block text-gold">handled end to end.</span>
          </h2>
          <p className="mt-4 text-sm leading-relaxed text-white/60">
            Sign in to review consultation requests, keep the website current and
            follow every placement from first contact to arrival.
          </p>
          <ul className="mt-8 space-y-3">
            {HIGHLIGHTS.map((item) => (
              <li key={item} className="flex items-start gap-3 text-sm text-white/70">
                <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-gold" aria-hidden="true" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>

        <p className="relative hidden lg:block text-xs text-white/35">
          © {new Date().getFullYear()} PhilManPower GmbH — International Recruitment
        </p>
      </aside>

      {/* ── Form panel ──────────────────────────────────────────────────── */}
      <main className="flex flex-col justify-center px-4 py-10 sm:px-6 lg:px-10">
        <div className="mx-auto w-full max-w-[430px]">
          <div className="animate-in fade-in slide-in-from-bottom-2 duration-500 rounded-3xl border border-white bg-white p-6 shadow-[0_24px_70px_-32px_rgba(10,25,47,0.45)] sm:p-8">
            <div className="mb-7 flex flex-col items-center justify-center">
              <h1 className="font-heading text-2xl font-bold tracking-tight text-navy sm:text-3xl">
                {title || "Welcome back"}
              </h1>
              <p className="mt-2 text-sm text-navy/55">
                {subtitle || "Sign in to continue to the admin workspace."}
              </p>
            </div>

            {children}

            {footer && (
              <p className="mt-6 text-center text-sm text-navy/55">{footer}</p>
            )}
          </div>

          <div className="mt-6 flex items-center justify-center">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-navy/50 transition-colors hover:text-gold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/40"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              Back to philmanpower.com
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}
