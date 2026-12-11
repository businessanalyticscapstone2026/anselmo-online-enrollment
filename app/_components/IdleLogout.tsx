"use client";

import { useEffect } from "react";
import { supabase } from "@/lib/supabaseClient";

const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const ACTIVITY_THROTTLE_MS = 1000;
const LAST_ACTIVITY_KEY = "aasmnhs:last-activity";

const ACTIVITY_EVENTS = [
  "mousemove",
  "mousedown",
  "keydown",
  "touchstart",
  "scroll",
  "wheel",
] as const;

/**
 * Signs every role out after ten minutes without user activity.
 *
 * The timer is shared across tabs through localStorage so activity in one tab
 * keeps the others alive, and returning to a background tab re-checks the
 * elapsed time because background timers are throttled by browsers.
 */
export function IdleLogout() {
  useEffect(() => {
    let disposed = false;
    let timerId: number | null = null;
    let authenticated = false;
    let loggingOut = false;
    let lastActivity = 0;

    function clearTimer() {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    }

    function readStoredActivity(): number {
      try {
        const value = Number(window.localStorage.getItem(LAST_ACTIVITY_KEY));
        return Number.isFinite(value) && value > 0 ? value : 0;
      } catch {
        return 0;
      }
    }

    function writeStoredActivity(value: number) {
      try {
        window.localStorage.setItem(LAST_ACTIVITY_KEY, String(value));
      } catch {
        // Storage may be unavailable (private mode). The in-memory timer still
        // protects the current tab.
      }
    }

    function clearStoredActivity() {
      try {
        window.localStorage.removeItem(LAST_ACTIVITY_KEY);
      } catch {
        // Ignore storage errors.
      }
    }

    async function logoutForInactivity() {
      if (loggingOut) return;
      loggingOut = true;
      stopTracking();

      try {
        await fetch("/api/auth/mfa/logout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }).catch(() => null);

        await supabase.auth.signOut().catch(() => null);
      } finally {
        clearStoredActivity();

        if (window.location.pathname !== "/login") {
          window.location.replace("/login?error=idle");
        }
      }
    }

    function armTimer(remainingMs: number) {
      clearTimer();

      if (remainingMs <= 0) {
        void logoutForInactivity();
        return;
      }

      timerId = window.setTimeout(() => {
        void logoutForInactivity();
      }, remainingMs);
    }

    function currentIdleDeadline(): number {
      return Date.now() - IDLE_TIMEOUT_MS;
    }

    function checkIdle() {
      if (!authenticated) return;

      const stored = readStoredActivity();
      lastActivity = Math.max(lastActivity, stored);

      armTimer(lastActivity - currentIdleDeadline());
    }

    function recordActivity() {
      if (!authenticated) return;

      const now = Date.now();

      // If the browser suspended timers (sleep, background tab), the first
      // interaction after the deadline must log out rather than revive the
      // session. Only read shared storage at that boundary so mouse/keyboard
      // events stay cheap.
      if (now - lastActivity >= IDLE_TIMEOUT_MS) {
        const stored = readStoredActivity();
        const latest = Math.max(lastActivity, stored);

        if (now - latest >= IDLE_TIMEOUT_MS) {
          void logoutForInactivity();
          return;
        }

        lastActivity = latest;
      }

      if (now - lastActivity < ACTIVITY_THROTTLE_MS) return;

      lastActivity = now;
      writeStoredActivity(now);
      armTimer(IDLE_TIMEOUT_MS);
    }

    function handleStorage(event: StorageEvent) {
      if (event.key !== LAST_ACTIVITY_KEY || !authenticated) return;

      const value = Number(event.newValue);

      if (Number.isFinite(value) && value > 0) {
        lastActivity = value;
        armTimer(lastActivity - currentIdleDeadline());
      }
    }

    function handleWake() {
      checkIdle();
    }

    function addActivityListeners() {
      for (const eventName of ACTIVITY_EVENTS) {
        window.addEventListener(eventName, recordActivity, { passive: true });
      }

      document.addEventListener("visibilitychange", handleWake);
      window.addEventListener("focus", handleWake);
      window.addEventListener("storage", handleStorage);
    }

    function removeActivityListeners() {
      for (const eventName of ACTIVITY_EVENTS) {
        window.removeEventListener(eventName, recordActivity);
      }

      document.removeEventListener("visibilitychange", handleWake);
      window.removeEventListener("focus", handleWake);
      window.removeEventListener("storage", handleStorage);
    }

    function stopTracking() {
      authenticated = false;
      clearTimer();
      removeActivityListeners();
    }

    function startTracking(resetActivity: boolean) {
      if (authenticated) return;

      authenticated = true;
      loggingOut = false;
      addActivityListeners();

      const now = Date.now();

      if (resetActivity) {
        lastActivity = now;
        writeStoredActivity(now);
        armTimer(IDLE_TIMEOUT_MS);
        return;
      }

      const stored = readStoredActivity();
      lastActivity = stored > 0 ? stored : now;

      if (stored <= 0) {
        writeStoredActivity(now);
      }

      armTimer(lastActivity - currentIdleDeadline());
    }

    void supabase.auth
      .getSession()
      .then(({ data }) => {
        if (disposed || !data.session) return;
        startTracking(false);
      })
      .catch(() => null);

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (disposed) return;

      if (!session || event === "SIGNED_OUT") {
        stopTracking();
        return;
      }

      // A fresh sign-in starts a new idle window. The initial page load uses
      // the stored timestamp so a long-closed tab logs out on return.
      if (event === "SIGNED_IN") {
        startTracking(true);
      } else if (event === "INITIAL_SESSION" || event === "TOKEN_REFRESHED") {
        startTracking(false);
      }
    });

    return () => {
      disposed = true;
      stopTracking();
      subscription.unsubscribe();
    };
  }, []);

  return null;
}
