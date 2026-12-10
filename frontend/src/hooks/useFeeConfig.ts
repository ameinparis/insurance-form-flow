import { useCallback, useEffect, useState } from "react"
import { API_BASE_URL } from "@/lib/api"

export interface FeeConfig {
  purchasePremiumPct: number
  upfrontCommissionPct: number
  administrationFeePct: number
  ongoingAdvisoryMaxPct: number
  switchFee: number
  funeralPremium: number
}

export const DEFAULT_FEE_CONFIG: FeeConfig = {
  purchasePremiumPct: 2,
  upfrontCommissionPct: 1,
  administrationFeePct: 0,
  ongoingAdvisoryMaxPct: 1,
  switchFee: 180,
  funeralPremium: 20,
}

const STORAGE_KEY = "fee_config_v1"
const EVENT = "fee-config-updated"

const read = (): FeeConfig => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === "object" ? { ...DEFAULT_FEE_CONFIG, ...parsed } : DEFAULT_FEE_CONFIG
  } catch {
    return DEFAULT_FEE_CONFIG
  }
}

const authHeaders = (): HeadersInit => {
  const token = typeof window !== "undefined" ? localStorage.getItem("token") : null
  return { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }
}

export const useFeeConfig = () => {
  const [config, setConfig] = useState<FeeConfig>(read)

  useEffect(() => {
    const sync = () => setConfig(read())
    window.addEventListener(EVENT, sync)
    window.addEventListener("storage", sync)
    return () => {
      window.removeEventListener(EVENT, sync)
      window.removeEventListener("storage", sync)
    }
  }, [])

  useEffect(() => {
    let active = true
    fetch(`${API_BASE_URL}/fee-config`, { headers: authHeaders() })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data || typeof data.administrationFeePct !== "string") return
        const value = Number(data.administrationFeePct)
        const switchFee = typeof data.switchFee === "string" && data.switchFee !== "" ? Number(data.switchFee) : NaN
        setConfig((prev) => ({ ...prev, ...(Number.isFinite(value) ? { administrationFeePct: value } : {}), ...(Number.isFinite(switchFee) ? { switchFee } : {}) }))
      })
      .catch(() => undefined)
    return () => { active = false }
  }, [])

  const saveConfig = useCallback((next: Partial<FeeConfig>) => {
    const merged = { ...read(), ...next }
    const nonAdmin = { ...merged }
    delete (nonAdmin as Partial<FeeConfig>).administrationFeePct
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...read(), ...nonAdmin }))
    } catch {
      /* ignore */
    }
    // Administration fee and switch fee are stored centrally; fund switching reads the switch fee on the server.
    if (next.administrationFeePct !== undefined || next.switchFee !== undefined) {
      void fetch(`${API_BASE_URL}/fee-config`, {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({
          ...(next.administrationFeePct !== undefined ? { administrationFeePct: String(next.administrationFeePct) } : {}),
          ...(next.switchFee !== undefined ? { switchFee: String(next.switchFee) } : {}),
        }),
      }).catch(() => undefined)
    }
    window.dispatchEvent(new Event(EVENT))
    setConfig(merged)
    return merged
  }, [])

  const resetConfig = useCallback(() => {
    try {
      localStorage.removeItem(STORAGE_KEY)
    } catch {
      /* ignore */
    }
    window.dispatchEvent(new Event(EVENT))
    setConfig(DEFAULT_FEE_CONFIG)
  }, [])

  return { config, saveConfig, resetConfig }
}
