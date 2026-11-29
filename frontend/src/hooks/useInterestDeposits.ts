import { useCallback, useEffect, useRef, useState } from "react"
import { API_BASE_URL } from "@/lib/api"
import type { StoredInterestDeposit } from "@/lib/investmentStatement"

export interface InterestPreview extends StoredInterestDeposit {
  policyId: string; fundName: string; unitsBefore: string; unitsHeldAfter: string
  previousClosingBalance: string; inputHash: string
}
interface InterestState { policyStatus?: string; fundType: string; canAddInterest: boolean; reason: string; records: StoredInterestDeposit[] }
const headers = () => ({ "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("token") || ""}` })

export function useInterestDeposits(policyId: string, fundId: string) {
  const key = `${policyId}/${fundId}`
  const active = useRef(key); active.current = key
  const [state, setState] = useState<{ key: string; data: InterestState | null; error: string }>({ key: "", data: null, error: "" })
  const base = `${API_BASE_URL}/policies/${encodeURIComponent(policyId)}/funds/${encodeURIComponent(fundId)}/interest-deposits`
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (active.current !== key) return
    try {
      const res = await fetch(base, { headers: headers(), signal })
      const body = await res.json()
      if (!res.ok) throw new Error(body.message || "Could not load interest records")
      if (!signal?.aborted && active.current === key) setState({ key, data: body, error: "" })
    } catch (e) {
      if (signal?.aborted || active.current !== key) return
      setState({ key, data: null, error: e instanceof Error ? e.message : "Could not load interest records" })
      throw e
    }
  }, [base, key])
  useEffect(() => {
    const c = new AbortController()
    void refresh(c.signal).catch(() => {})
    return () => c.abort()
  }, [refresh])
  const request = async (path: string, body: unknown) => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: headers(), body: JSON.stringify(body) })
    const data = await res.json()
    if (!res.ok) throw new Error(data.message || "Could not record interest")
    return data
  }
  const preview = async (transactionDate: string, interestAmount: string): Promise<InterestPreview> =>
    request("/preview", { transactionDate, interestAmount })
  const confirm = async (p: InterestPreview) => {
    try { await request("", { transactionDate: p.transactionDate, interestAmount: p.interestAmount, inputHash: p.inputHash, confirmed: true }) }
    catch (e) { await refresh().catch(() => {}); throw e }
    try { await refresh() }
    catch { throw new Error("Interest was saved, but could not be reloaded. Reopen this fund to verify it before continuing.") }
  }
  const current = state.key === key ? state : { data: null, error: "" }
  return { data: current.data, error: current.error, loading: !current.data && !current.error, preview, confirm }
}