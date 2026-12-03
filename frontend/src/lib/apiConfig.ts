const PREVIEW_HOSTNAMES = new Set([
  "preview--quotation-generation.lovable.app",
  "6e9c9db2-5106-42d1-9189-e6c560ce8768.lovableproject.com",
  "id-preview--6e9c9db2-5106-42d1-9189-e6c560ce8768.lovable.app",
])
export const STAGING_API_ORIGIN = "https://exclusivelife-staging-138e70a865bc.herokuapp.com"

/** A Lovable embedded preview hostname (e.g. preview--<project>.lovable.app or id-preview--<id>.lovable.app). */
function isLovablePreviewHostname(hostname: string) {
  return (
    (hostname.startsWith("preview--") || hostname.startsWith("id-preview--")) &&
    (hostname.endsWith(".lovable.app") || hostname.endsWith(".lovableproject.com"))
  )
}

/** Only named previews and dynamic preview-- Lovable hostnames override to staging. */
export function resolveApiConfiguration(hostname: string, environmentOrigin?: string) {
  const isStagingPreview = PREVIEW_HOSTNAMES.has(hostname) || isLovablePreviewHostname(hostname)
  const apiOrigin = isStagingPreview ? STAGING_API_ORIGIN : environmentOrigin || "http://localhost:5002"
  return {
    apiOrigin,
    apiBaseUrl: `${apiOrigin}/api`,
    pdfOrigin: isStagingPreview ? STAGING_API_ORIGIN : "https://njs.exclusivelife.co.bw",
    // Preserve Team's existing localhost target outside the requested preview.
    teamApiBaseUrl: `${isStagingPreview ? STAGING_API_ORIGIN : "http://localhost:5002"}/api`,
  }
}