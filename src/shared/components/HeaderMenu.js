"use client";

import { useState, useRef, useEffect } from "react";
import Link from "next/link";
import PropTypes from "prop-types";
import ChangelogModal from "./ChangelogModal";
import { ConfirmModal } from "./Modal";
import ThemeModal from "./ThemeModal";

function MenuItem({ icon, label, onClick, trailing, danger }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`flex items-center gap-3 w-full px-4 py-2.5 text-sm transition-colors ${
        danger
          ? "text-danger hover:bg-danger-bg"
          : "text-text-main hover:bg-surface-2"
      }`}
    >
      <span className={`material-symbols-outlined text-[20px] ${danger ? "" : "text-text-muted"}`} aria-hidden="true">
        {icon}
      </span>
      <span className="flex-1 text-left">{label}</span>
      {trailing && <span className="text-base">{trailing}</span>}
    </button>
  );
}

MenuItem.propTypes = {
  icon: PropTypes.string.isRequired,
  label: PropTypes.string.isRequired,
  onClick: PropTypes.func.isRequired,
  trailing: PropTypes.node,
  danger: PropTypes.bool,
};

const PLACEMENTS = {
  "top-left": "bottom-full left-0 mb-2 fade-in",
  "top-right": "bottom-full right-0 mb-2 fade-in",
  "bottom-right": "right-0 top-full mt-2 slide-in-top",
};

export default function HeaderMenu({ onLogout, placement = "bottom-right" }) {
  // The dropdown is a development aid: production keeps the 9router behaviour
  // where the palette button opens the theme modal directly.
  const isDev = process.env.NODE_ENV !== "production";
  const [isOpen, setIsOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [themeModalOpen, setThemeModalOpen] = useState(false);
  const [shutdownOpen, setShutdownOpen] = useState(false);
  const [isShuttingDown, setIsShuttingDown] = useState(false);
  const menuRef = useRef(null);

  const handleShutdown = async () => {
    setIsShuttingDown(true);
    try {
      await fetch("/api/version/shutdown", { method: "POST" });
    } catch (e) {
      // Expected to fail as server shuts down; ignore error
    }
    setIsShuttingDown(false);
    setShutdownOpen(false);
  };

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setIsOpen(false);
      }
    };
    const handleEscape = (e) => {
      if (e.key === "Escape") setIsOpen(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [isOpen]);

  const close = () => setIsOpen(false);
  const triggerLabel = isDev ? "Theme, settings and session" : "Theme & Appearance";

  return (
    <>
      <div className="relative" ref={menuRef}>
        <button
          type="button"
          onClick={() => (isDev ? setIsOpen((v) => !v) : setThemeModalOpen(true))}
          aria-haspopup={isDev ? "menu" : undefined}
          aria-expanded={isDev ? isOpen : undefined}
          aria-label={triggerLabel}
          className="flex items-center justify-center p-2 rounded-md text-text-muted hover:text-text-main hover:bg-surface-2 transition-all cursor-pointer"
          title={triggerLabel}
        >
          <span className="material-symbols-outlined text-[20px]" aria-hidden="true">palette</span>
        </button>

        {isDev && isOpen && (
          <div
            role="menu"
            className={`absolute w-60 bg-surface border border-border-subtle rounded-md shadow-[var(--shadow-elev)] z-50 overflow-hidden py-1 ${PLACEMENTS[placement] || PLACEMENTS["bottom-right"]}`}
          >
            <MenuItem
              icon="history"
              label="Change Log"
              onClick={() => { close(); setChangelogOpen(true); }}
            />
            <MenuItem
              icon="palette"
              label="Theme"
              onClick={() => { close(); setThemeModalOpen(true); }}
            />
            <Link
              href="/dashboard/profile"
              role="menuitem"
              onClick={close}
              className="flex items-center gap-3 w-full px-4 py-2.5 text-sm text-text-main hover:bg-surface-2 transition-colors"
            >
              <span className="material-symbols-outlined text-[20px] text-text-muted" aria-hidden="true">settings</span>
              <span className="flex-1 text-left">Settings</span>
            </Link>
            <MenuItem
              icon="power_settings_new"
              label="Shutdown"
              danger
              onClick={() => { close(); setShutdownOpen(true); }}
            />
            <MenuItem
              icon="logout"
              label="Logout"
              danger
              onClick={() => { close(); onLogout(); }}
            />
          </div>
        )}
      </div>

      <ChangelogModal isOpen={changelogOpen} onClose={() => setChangelogOpen(false)} />
      <ThemeModal isOpen={themeModalOpen} onClose={() => setThemeModalOpen(false)} />
      <ConfirmModal
        isOpen={shutdownOpen}
        onClose={() => setShutdownOpen(false)}
        onConfirm={handleShutdown}
        title="Close Proxy"
        message="Are you sure you want to close the proxy server?"
        confirmText="Close"
        cancelText="Cancel"
        variant="danger"
        loading={isShuttingDown}
      />
    </>
  );
}

HeaderMenu.propTypes = {
  onLogout: PropTypes.func.isRequired,
  placement: PropTypes.oneOf(["top-left", "top-right", "bottom-right"]),
};
