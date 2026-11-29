import { useCallback, useEffect, useRef, useState } from "react"
import { API_BASE_URL } from "@/lib/api"

export interface PolicyFundingStatus {
  status: "awaiting" | "confirmed" | "reversed"
  confirmedBy?: string; confirmedByName?: string; confirmedAt?: string; canConfirm?: boolean
}

/** Reads/creates the one-time funding confirmation. Authority is decided server-side only. */
export function usePolicyFunding(policyId?: string) {
  const [state, setState] = useState<{ policyId?: string; data: PolicyFundingStatus | null; loading: boolean; error: string }>({ data: null, loading: false, error: "" })
  const activePolicy = useRef(policyId)
  activePolicy.current = policyId
  const url = policyId ? `${API_BASE_URL}/policies/${encodeURIComponent(policyId)}/funding` : ""
  const headers = () => ({ "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("token") || ""}` })

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!policyId || activePolicy.current !== policyId) return
    setState({ policyId, data: null, loading: true, error: "" })
    try {
      const res = await fetch(url, { headers: headers(), signal })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.message || "Failed to load funding status")
      if (!signal?.aborted && activePolicy.current === policyId) setState({ policyId, data: body, loading: false, error: "" })
    } catch (e) {
      if (signal?.aborted || activePolicy.current !== policyId) return
      setState({ policyId, data: null, loading: false, error: e instanceof Error ? e.message : "Failed to load funding status" })
      throw e
    }
  }, [policyId, url])

  useEffect(() => {
    const controller = new AbortController()
    if (policyId) void load(controller.signal).catch(() => {})
    else setState({ data: null, loading: false, error: "" })
    return () => controller.abort()
  }, [load, policyId])

  const confirm = async () => {
    if (!policyId) throw new Error("An approved client policy is required")
    const res = await fetch(`${url}/confirm`, { method: "POST", headers: headers(), body: JSON.stringify({ confirmed: true }) })
    const body = await res.json().catch(() => ({}))
    try { await load() }
    catch (e) {
      if (res.ok) throw new Error("Confirmation was saved, but funding status could not be reloaded. Reopen this policy to verify it before continuing.")
    }
    if (!res.ok) throw new Error(body.message || "Failed to confirm funds")
  }
  const current = state.policyId === policyId ? state : { data: null, loading: !!policyId, error: "" }
  return { data: current.data, loading: current.loading, error: current.error, confirm }
}
