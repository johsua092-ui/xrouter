"use client";

import { useState, useEffect } from "react";
import { getPreferredLocale } from "@/i18n/preference";
import { LOCALE_CODES } from "@/shared/constants/locales";
import LanguageSwitcher from "./LanguageSwitcher";

export default function HeaderLanguage() {
  const [open, setOpen] = useState(false);
  const [locale, setLocale] = useState("en");

  useEffect(() => {
    setLocale(getPreferredLocale());
  }, [open]);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center justify-center p-2 rounded-lg text-text-muted hover:text-text-main hover:bg-surface-2 dark:hover:bg-surface-2 transition-all"
        title="Language"
        data-i18n-skip="true"
      >
        <span className="font-mono text-[11px] font-semibold tracking-wider leading-none">{LOCALE_CODES[locale] || locale.slice(0, 2).toUpperCase()}</span>
      </button>

      <LanguageSwitcher
        hideTrigger
        isOpen={open}
        onClose={(next) => {
          setOpen(false);
          setLocale(next);
        }}
      />
    </>
  );
}
