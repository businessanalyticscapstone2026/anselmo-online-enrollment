/**
 * Turns raw Supabase recovery-link errors into messages students and staff can
 * act on. The PKCE error happens when a link generated with the code flow is
 * opened in a different browser/device from the one that requested it; the
 * reset emails now use token-hash links, so this is only a fallback for older
 * emails.
 */
export function friendlyRecoveryError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const normalized = message.toLowerCase();

  if (normalized.includes("pkce code verifier")) {
    return "This reset link was opened in a different browser or device, so it could not be verified. Please request a new reset link and open it in the same browser you used to request it.";
  }

  if (
    normalized.includes("expired") ||
    normalized.includes("invalid") ||
    normalized.includes("already used") ||
    normalized.includes("token")
  ) {
    return "This reset link is invalid, has expired, or was already used. Please request a new password reset link.";
  }

  return message || "Could not verify the reset link. Please request a new one.";
}
