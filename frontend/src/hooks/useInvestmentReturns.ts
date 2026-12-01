import { useCallback, useEffect, useState } from "react"
import { API_BASE_URL } from "@/lib/api"
import type { StoredInvestmentReturn } from "@/lib/investmentStatement"

/** Stored Prudential Investment Return records for one policy (read-only; recorded via the fund's bulk upload). */
export function useInvestmentReturns(policyId: string) {
  const [data, setData] = useState<StoredInvestmentReturn[]>([])
  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/policies/${encodeURIComponent(policyId)}/investment-returns`, { headers: { Authorization: `Bearer ${localStorage.getItem("token") || ""}` } })
      if (res.ok) setData(await res.json())
    } catch { /* keep last known records */ }
  }, [policyId])
  useEffect(() => { if (policyId) refresh() }, [policyId, refresh])
  return { data, refresh }
}
