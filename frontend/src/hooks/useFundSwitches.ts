import { useCallback, useEffect, useState } from "react"
import { API_BASE_URL } from "@/lib/api"

export interface SwitchRow { type: string; description: string; movement: string; units: string | null; unitPrice: string | null; closingBalance: string }
export interface SwitchLeg {
  fundId: string; fundName: string; fundType: string; assetManagerName?: string; sequence: number; unitPrice: string; previousUnitPrice?: string | null
  unitsBefore: string; unitsMovement: string; unitsHeldAfter: string; previousClosingBalance: string; marketAdjustment: string; closingBalance: string; opened?: boolean; rows: SwitchRow[]
}
export interface AllocationLine { fundId: string; fundName: string; balance: string; percent: string }
export interface SwitchWarning { code: string; message: string }
export interface SwitchDocument { id: string; fileName: string; mimeType: string; size: number; status: string; switchId?: string; uploadedBy?: { id: string; name?: string }; uploadedAt?: string }
export interface StoredFundSwitch {
  id: string; effectiveDate: string; year: number; switchNumberInYear: number; mode: "AMOUNT" | "PERCENT"; requestedValue: string
  switchAmount: string; switchFee: string; netTransfer: string; source: SwitchLeg; destination: SwitchLeg
  allocationBefore: AllocationLine[]; allocationAfter: AllocationLine[]; warnings: SwitchWarning[]; documentId: string
  authorisedBy?: { id: string; name?: string }; confirmedAt?: string; document?: SwitchDocument | null
}
export interface SwitchPreview extends Omit<StoredFundSwitch, "id" | "documentId"> { inputHash: string; freeSwitchesRemaining: number; freeSwitchesPerYear: number; unitsRedeemed: string; unitsPurchased: string }
export interface HeldFund { id: string; name: string; type: string; code: string; assetManagerName: string; approvedAllocation: string
  position: { units: string; balance: string; priorDate: string; priorPrice: string; openedBySwitch: boolean } | null }
export interface FundSwitchState {
  policyStatus: string; canSwitch: boolean; reason: string; year: number; switchesUsed: number; freeSwitchesPerYear: number; freeSwitchesRemaining: number
  today: string; held: HeldFund[]; destinations: { id: string; name: string; type: string; code: string; assetManagerName: string }[]
  eligibilityNote: string; records: StoredFundSwitch[]
}
export interface SwitchRequest { sourceFundId: string; destinationFundId: string; mode: "AMOUNT" | "PERCENT"; value: string; effectiveDate: string }

const auth = () => ({ Authorization: `Bearer ${localStorage.getItem("token") || ""}` })
const parse = async (res: Response, fallback: string) => {
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.message || fallback)
  return body
}

/** Fund switch state and history for a policy. All amounts, fees and eligibility are decided by the server. */
export function useFundSwitches(policyId: string) {
  const base = `${API_BASE_URL}/policies/${encodeURIComponent(policyId)}/fund-switches`
  const [data, setData] = useState<FundSwitchState | null>(null)
  const [loading, setLoading] = useState(!!policyId)
  const [error, setError] = useState("")
  const refresh = useCallback(async () => {
    if (!policyId) return
    try { setData(await parse(await fetch(base, { headers: auth() }), "Could not load fund switches")); setError("") }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load fund switches") }
    finally { setLoading(false) }
  }, [base, policyId])
  useEffect(() => { void refresh() }, [refresh])
  const post = async (path: string, body: unknown, fallback: string) =>
    parse(await fetch(`${base}${path}`, { method: "POST", headers: { ...auth(), "Content-Type": "application/json" }, body: JSON.stringify(body) }), fallback)
  const preview = (req: SwitchRequest): Promise<SwitchPreview> => post("/preview", req, "Could not preview the switch")
  const uploadForm = async (file: File): Promise<SwitchDocument> => {
    const fd = new FormData(); fd.append("file", file)
    return parse(await fetch(`${base}/documents`, { method: "POST", headers: auth(), body: fd }), "Could not upload the signed form")
  }
  const confirm = async (req: SwitchRequest, p: SwitchPreview, documentId: string, idempotencyKey: string): Promise<StoredFundSwitch> => {
    try { return await post("", { ...req, inputHash: p.inputHash, documentId, idempotencyKey, confirmed: true }, "Could not post the switch") }
    finally { await refresh() }
  }
  const openDocument = async (documentId: string) => {
    const res = await fetch(`${base}/documents/${encodeURIComponent(documentId)}/file`, { headers: auth() })
    if (!res.ok) throw new Error("Could not open the document")
    const url = URL.createObjectURL(await res.blob())
    window.open(url, "_blank", "noopener")
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
  return { data, loading, error, refresh, preview, uploadForm, confirm, openDocument }
}
