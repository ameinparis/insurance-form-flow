const PREVIEW_HOSTNAME = "preview--quotation-generation.lovable.app"
export const STAGING_API_ORIGIN = "https://exclusivelife-staging-138e70a865bc.herokuapp.com"

/** Only the named editor preview overrides existing host-specific defaults. */
export function resolveApiConfiguration(hostname: string, environmentOrigin?: string) {
  const isStagingPreview = hostname === PREVIEW_HOSTNAME
  const apiOrigin = isStagingPreview ? STAGING_API_ORIGIN : environmentOrigin || "http://localhost:5002"
  return {
    apiOrigin,
    apiBaseUrl: `${apiOrigin}/api`,
    pdfOrigin: isStagingPreview ? STAGING_API_ORIGIN : "https://njs.exclusivelife.co.bw",
    // Preserve Team's existing localhost target outside the requested preview.
    teamApiBaseUrl: `${isStagingPreview ? STAGING_API_ORIGIN : "http://localhost:5002"}/api`,
  }
}