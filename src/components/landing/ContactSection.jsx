import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Send, Upload, CheckCircle2, Clock, User, Shield, AlertCircle } from "lucide-react";
import jsonService from "@/lib/jsonService";
import ScrollReveal from "./ScrollReveal";
import SectionLabel from "./SectionLabel";
import Recaptcha, { recaptchaConfigured } from "./Recaptcha";

const initialForm = {
  name: "", company: "", email: "", phone: "", country: "",
  industry: "", message: "",
};

// Phone is optional, but when given it must look like a real number: an optional
// leading +, then digits with spaces, dashes, dots or brackets, 7–15 digits total.
const PHONE_ALLOWED = /^\+?[0-9][0-9\s\-().]*$/;
const phoneError = (value) => {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const digits = trimmed.replace(/\D/g, "");
  return PHONE_ALLOWED.test(trimmed) && digits.length >= 7 && digits.length <= 15
    ? ""
    : "Please enter a valid phone number, e.g. +49 30 1234567.";
};

export default function ContactSection() {
  const { t } = useTranslation();
  const [form, setForm] = useState(initialForm);
  const [file, setFile] = useState(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [captchaToken, setCaptchaToken] = useState("");
  const [captchaReset, setCaptchaReset] = useState(0);
  const [error, setError] = useState("");
  const [phoneTouched, setPhoneTouched] = useState(false);

  const update = (field) => (e) =>
    setForm((p) => ({ ...p, [field]: e.target.value }));

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    if (phoneError(form.phone)) {
      setPhoneTouched(true);
      return;
    }
    if (!recaptchaConfigured) {
      setError("CAPTCHA verification is not configured. Please try again later.");
      return;
    }
    if (!captchaToken) {
      setError("Please complete the CAPTCHA verification before sending.");
      return;
    }
    setSending(true);
    try {
      await jsonService.integrations.Core.SendEmail({
        to: import.meta.env.VITE_CONTACT_EMAIL || "info@philmanpower.com",
        subject: `New Consultation Request from ${form.name}${form.company ? ` — ${form.company}` : ""}`,
        file,
        captchaToken,
        body: `
Name: ${form.name}
Company: ${form.company}
Email: ${form.email}
Phone: ${form.phone}
Country: ${form.country}
Industry: ${form.industry}
Message: ${form.message}
        `.trim(),
      });
      setSent(true);
    } catch (err) {
      setError(
        err?.code === "captcha_failed" || err?.code === "captcha_unavailable"
          ? "CAPTCHA verification failed. Please try again."
          : err?.message || "Could not send your request. Please try again."
      );
      // reCAPTCHA tokens are single-use, so a failed attempt needs a new one.
      setCaptchaToken("");
      setCaptchaReset((value) => value + 1);
    }
    setSending(false);
  };

  const inputClass =
    "w-full px-4 py-3.5 rounded-xl bg-slate-mist border text-navy text-sm placeholder:text-navy/35 focus:outline-none focus:ring-1 transition-all duration-200";
  const inputBorder = (invalid) =>
    invalid
      ? "border-red-400 focus:border-red-400 focus:ring-red-200"
      : "border-transparent focus:border-gold focus:ring-gold/20";
  const labelClass = "block text-xs font-semibold text-navy/60 mb-1.5 tracking-wide uppercase";
  const phoneInvalid = phoneTouched && !!phoneError(form.phone);

  const countries = [t("regions.germany"), t("regions.austria"), t("regions.spain")];

  if (sent) {
    return (
      <section id="contact" className="py-24 lg:py-32 bg-white">
        <div className="max-w-2xl mx-auto px-5 sm:px-8 text-center">
          <div className="w-16 h-16 rounded-full bg-gold/10 flex items-center justify-center mx-auto mb-6">
            <CheckCircle2 size={32} className="text-gold" />
          </div>
          <h2 className="font-heading font-semibold text-navy text-3xl mb-3">
            {t("contact.thankYouTitle")}
          </h2>
          <p className="text-navy/55 leading-relaxed">
            {t("contact.thankYouText")}
          </p>
        </div>
      </section>
    );
  }

  const industryOptions = Array.from({ length: 6 }, (_, i) => t(`contact.formIndustry${i + 1}`));

  return (
    <section id="contact" className="py-24 lg:py-32 bg-slate-mist">
      <div className="max-w-7xl mx-auto px-5 sm:px-8">
        <div className="grid lg:grid-cols-5 gap-16">
          {/* Left - Why Consult */}
          <div className="lg:col-span-2">
            <ScrollReveal>
              <SectionLabel>{t("contact.label")}</SectionLabel>
              <h2 className="font-heading font-semibold text-navy text-3xl sm:text-4xl leading-tight mb-6">
                {t("contact.title")}
              </h2>
              <p className="text-navy/55 leading-relaxed mb-10">
                {t("contact.subtitle")}
              </p>

              <div className="space-y-6">
                {[
                  { icon: Clock, key: "perk1" },
                  { icon: User, key: "perk2" },
                  { icon: Shield, key: "perk3" },
                ].map((item) => (
                  <div key={item.key} className="flex items-center gap-4">
                    <div className="w-10 h-10 rounded-xl bg-gold/8 flex items-center justify-center flex-shrink-0">
                      <item.icon size={18} className="text-gold" />
                    </div>
                    <span className="text-sm text-navy/65 font-medium">
                      {t(`contact.${item.key}`)}
                    </span>
                  </div>
                ))}
              </div>
            </ScrollReveal>
          </div>

          {/* Right - Form */}
          <div className="lg:col-span-3">
            <ScrollReveal delay={0.1}>
              <form
                onSubmit={handleSubmit}
                className="bg-white rounded-2xl border border-navy/[0.06] shadow-[0_20px_50px_rgba(10,25,47,0.06)] p-8 sm:p-10"
              >
                <div className="grid sm:grid-cols-2 gap-5">
                  <div>
                    <label className={labelClass}>{t("contact.formFullName")} *</label>
                    <input
                      required value={form.name} onChange={update("name")}
                      placeholder={t("contact.formFullNamePlaceholder")} className={`${inputClass} ${inputBorder(false)}`}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>{t("contact.formCompany")}</label>
                    <input
                      value={form.company} onChange={update("company")}
                      placeholder={t("contact.formCompanyPlaceholder")} className={`${inputClass} ${inputBorder(false)}`}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>{t("contact.formEmail")} *</label>
                    <input
                      required type="email" value={form.email} onChange={update("email")}
                      placeholder={t("contact.formEmailPlaceholder")} className={`${inputClass} ${inputBorder(false)}`}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>{t("contact.formPhone")}</label>
                    <input
                      type="tel" value={form.phone} onChange={update("phone")}
                      onBlur={() => setPhoneTouched(true)}
                      aria-invalid={phoneInvalid}
                      aria-describedby={phoneInvalid ? "contact-phone-error" : undefined}
                      placeholder={t("contact.formPhonePlaceholder")}
                      className={`${inputClass} ${inputBorder(phoneInvalid)}`}
                    />
                    {phoneInvalid && (
                      <p id="contact-phone-error" className="mt-1.5 text-xs text-red-600">
                        {phoneError(form.phone)}
                      </p>
                    )}
                  </div>
                  <div>
                    <label className={labelClass}>{t("contact.formCountry")} *</label>
                    <select required value={form.country} onChange={update("country")} className={`${inputClass} ${inputBorder(false)}`}>
                      <option value="">{t("contact.formCountryPlaceholder")}</option>
                      {countries.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelClass}>{t("contact.formIndustry")} *</label>
                    <select required value={form.industry} onChange={update("industry")} className={`${inputClass} ${inputBorder(false)}`}>
                      <option value="">{t("contact.formIndustryPlaceholder")}</option>
                      {industryOptions.map((ind) => (
                        <option key={ind} value={ind}>{ind}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="mt-5">
                  <label className={labelClass}>{t("contact.formMessage")} *</label>
                  <textarea
                    required rows={4} value={form.message} onChange={update("message")}
                    placeholder={t("contact.formMessagePlaceholder")}
                    className={`${inputClass} ${inputBorder(false)} resize-none`}
                  />
                </div>

                <div className="mt-5">
                  <label className={labelClass}>{t("contact.formAttachment")}</label>

                  <label className="group relative mt-2 flex flex-col items-center justify-center w-full min-h-[150px] px-5 py-6 rounded-2xl bg-slate-mist/60 border-2 border-dashed border-navy/15 cursor-pointer transition-all duration-300 hover:border-gold hover:bg-gold/5">
                    {file ? (
                      <div className="flex items-center gap-3 w-full max-w-md">
                        <div className="flex items-center justify-center w-11 h-11 rounded-xl bg-gold/15 shrink-0">
                          <Upload size={20} className="text-gold" />
                        </div>

                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-navy truncate">
                            {file.name}
                          </p>
                          <p className="text-xs text-navy/45 mt-1">
                            {(file.size / 1024 / 1024).toFixed(2)} MB
                          </p>
                        </div>

                        <span className="text-xs font-medium text-gold">
                          Change file
                        </span>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center justify-center w-12 h-12 rounded-2xl bg-white shadow-sm mb-3 group-hover:scale-105 transition-transform duration-300">
                          <Upload size={21} className="text-gold" />
                        </div>

                        <p className="text-sm font-semibold text-navy">
                          Click to upload or browse files
                        </p>

                        <p className="text-xs text-navy/45 mt-1 text-center">
                          {t("contact.formAttachmentPlaceholder")}
                        </p>
                      </>
                    )}

                    <input
                      type="file"
                      className="hidden"
                      accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.txt,.rtf,.png,.jpg,.jpeg,.webp,.gif,.zip"
                      onChange={(e) => setFile(e.target.files?.[0] || null)}
                    />
                  </label>

                  <p className="mt-2 text-[11px] text-navy/40">
                    {t("contact.formAttachmentHint")}
                  </p>
                </div>

                <div className="mt-5 flex justify-center">
                  {recaptchaConfigured ? (
                    <Recaptcha
                      onToken={setCaptchaToken}
                      resetKey={captchaReset}
                      className="mt-1"
                    />
                  ) : (
                    <p className="rounded-xl bg-slate-mist px-4 py-3 text-sm text-navy/60 text-center">
                      {t("contact.formVerificationNotConfigured")}
                    </p>
                  )}
                </div>

                {error && (
                  <div className="mt-5 flex items-start gap-2 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">
                    <AlertCircle size={16} className="mt-0.5 flex-shrink-0" />
                    <span>{error}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={sending}
                  className="w-full mt-8 px-8 py-4 rounded-full bg-gold text-white font-semibold text-base hover:bg-gold/90 transition-all duration-300 flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  {sending ? (
                    <>
                      {t("contact.formSending")}
                      <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    </>
                  ) : (
                    <>
                      {t("contact.formSubmit")} <Send size={16} />
                    </>
                  )}
                </button>
              </form>
            </ScrollReveal>
          </div>
        </div>
      </div>
    </section>
  );
}
