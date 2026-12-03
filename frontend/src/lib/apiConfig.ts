const PREVIEW_HOSTNAMES = new Set([
  "preview--quotation-generation.lovable.app",
  "6e9c9db2-5106-42d1-9189-e6c560ce8768.lovableproject.com",
])
export const STAGING_API_ORIGIN = "https://exclusivelife-staging-138e70a865bc.herokuapp.com"

/** Only the two named previews override existing host-specific defaults. */
export function resolveApiConfiguration(hostname: string, environmentOrigin?: string) {
  const isStagingPreview = PREVIEW_HOSTNAMES.has(hostname)
  const apiOrigin = isStagingPreview ? STAGING_API_ORIGIN : environmentOrigin || "http://localhost:5002"
  return {
    apiOrigin,
    apiBaseUrl: `${apiOrigin}/api`,
    pdfOrigin: isStagingPreview ? STAGING_API_ORIGIN : "https://njs.exclusivelife.co.bw",
    // Preserve Team's existing localhost target outside the requested preview.
    teamApiBaseUrl: `${isStagingPreview ? STAGING_API_ORIGIN : "http://localhost:5002"}/api`,
  }
}