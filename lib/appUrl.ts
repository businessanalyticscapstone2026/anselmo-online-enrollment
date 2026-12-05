function normalizeConfiguredUrl(value: string | undefined | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;

  const withScheme = trimmed.startsWith("http")
    ? trimmed
    : `https://${trimmed}`;

  return withScheme.replace(/\/+$/, "");
}

/**
 * Resolve the public base URL used for links sent outside the app (emails,
 * password resets, staff setup, etc.).
 *
 * Priority:
 * 1. NEXT_PUBLIC_APP_URL - explicit public site URL.
 * 2. VERCEL_PROJECT_PRODUCTION_URL for preview deployments, whose own URLs are
 *    usually behind Vercel Deployment Protection.
 * 3. The incoming request origin.
 * 4. VERCEL_PROJECT_PRODUCTION_URL as a final hosted fallback.
 * 5. localhost for local development.
 *
 * VERCEL_URL is intentionally not used: it is the deployment-specific URL and
 * is commonly protected by Vercel Authentication, which shows a Vercel login
 * page instead of the application.
 */
export function resolveAppBaseUrl(requestUrl?: string | null): string {
  const configured = normalizeConfiguredUrl(process.env.NEXT_PUBLIC_APP_URL);
  if (configured) return configured;

  const productionUrl = normalizeConfiguredUrl(
    process.env.VERCEL_PROJECT_PRODUCTION_URL
  );

  // Preview deployments are protected by default, so email links should point
  // at the stable production domain rather than the preview URL.
  if (process.env.VERCEL_ENV === "preview" && productionUrl) {
    return productionUrl;
  }

  if (requestUrl) {
    try {
      return new URL(requestUrl).origin.replace(/\/+$/, "");
    } catch {
      // Ignore malformed request URLs and use the next fallback.
    }
  }

  return productionUrl || "http://localhost:3000";
}

export function buildLoginUrl(requestUrl?: string | null): string {
  return `${resolveAppBaseUrl(requestUrl)}/login`;
}
