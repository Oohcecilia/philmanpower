import React, { useEffect, useRef, useState } from "react";

const SITE_KEY = import.meta.env.VITE_RECAPTCHA_SITE_KEY || "";
const SCRIPT_SRC = "https://www.google.com/recaptcha/api.js?render=explicit";

/** True when a public site key is configured (the widget can render). */
export const recaptchaConfigured = Boolean(SITE_KEY);

let scriptPromise = null;

function loadRecaptcha() {
  if (typeof window === "undefined") return Promise.reject(new Error("No browser"));
  if (window.grecaptcha?.render) return Promise.resolve(window.grecaptcha);
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      script.onload = () => {
        if (!window.grecaptcha) {
          reject(new Error("The verification widget did not initialise."));
          return;
        }
        window.grecaptcha.ready(() => resolve(window.grecaptcha));
      };
      script.onerror = () => reject(new Error("Could not load the verification widget."));
      document.head.appendChild(script);
    });
  }
  return scriptPromise;
}

/**
 * Google reCAPTCHA v2 checkbox. Reports the single-use token through
 * `onToken`; clears it when the token expires or the widget errors.
 * `resetKey` forces a fresh challenge after a failed submission.
 */
export default function Recaptcha({ onToken, resetKey = 0, className = "" }) {
  const containerRef = useRef(null);
  const widgetId = useRef(null);
  const onTokenRef = useRef(onToken);
  const [error, setError] = useState("");
  onTokenRef.current = onToken;

  useEffect(() => {
    let cancelled = false;
    loadRecaptcha()
      .then((grecaptcha) => {
        if (cancelled || !containerRef.current || widgetId.current !== null) return;
        widgetId.current = grecaptcha.render(containerRef.current, {
          sitekey: SITE_KEY,
          theme: "light",
          callback: (token) => onTokenRef.current?.(token),
          "expired-callback": () => onTokenRef.current?.(""),
          "error-callback": () => onTokenRef.current?.(""),
        });
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
      widgetId.current = null;
    };
  }, []);

  useEffect(() => {
    if (resetKey && widgetId.current !== null && window.grecaptcha) {
      window.grecaptcha.reset(widgetId.current);
    }
  }, [resetKey]);

  if (!SITE_KEY) return null;

  return (
    <div className={className}>
      <div ref={containerRef} />
      {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}
