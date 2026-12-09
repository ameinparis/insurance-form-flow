import { useCallback, useEffect, useState } from "react"
import { API_BASE_URL } from "@/lib/api"
import type { StoredSalaryPayment } from "@/lib/investmentStatement"

export interface SalaryConfig {
  amount: string | null; frequency: "Monthly" | "Annual" | null; amountSource: string | null; missing: string[]
  sourceFund: { id: string; name: string } | null
}
export interface SalarySchedule { status: string; message?: string; firstPeriod?: string; nextPeriod?: string; nextScheduledDate?: string; today?: string; due?: boolean }
export interface SalaryPaymentRecord extends StoredSalaryPayment { id: string; period: string; status: string }
export interface SalaryState { config: SalaryConfig; schedule: SalarySchedule; history: SalaryPaymentRecord[] }

const headers = () => ({ "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("token") || ""}` })

/** Salary configuration, schedule and stored payments for one policy. Values are never defaulted. */
export function useSalaryPayments(policyId: string) {
  const [data, setData] = useState<SalaryState | null>(null)
  const [error, setError] = useState("")
  const url = `${API_BASE_URL}/policies/${encodeURIComponent(policyId)}/salary-payments`
  const refresh = useCallback(async () => {
    try {
      const res = await fetch(url, { headers: headers() })
      const body = await res.json().catch(() => null)
      if (!res.ok || !body?.config) throw new Error(body?.message || "Salary details could not be loaded.")
      setData(body); setError("")
    } catch (e) {
      setData(null); setError(e instanceof Error ? e.message : "Salary details could not be loaded.")
    }
  }, [url])
  useEffect(() => { if (policyId) void refresh() }, [policyId, refresh])
  const process = async (period: string) => {
    const res = await fetch(url, { method: "POST", headers: headers(), body: JSON.stringify({ period }) })
    const body = await res.json().catch(() => ({}))
    await refresh()
    if (!res.ok) throw new Error(body.message || "Salary could not be processed.")
    return body
  }
  return { data, error, loading: !data && !error, refresh, process }
}
