import { useMemo, useState } from "react"
import { Loader2, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { adminRequest } from "@/lib/adminRequest"
import { formatUnitPrice } from "./unitPrice"
import { isFutureMonthlyDate } from "@/lib/botswanaDate"

interface PreviewRow {
  policyId: string; policyNumber: string; clientName: string; eligible: boolean; reason: string | null
  preview: { inputHash: string; rows: { description: string; movement: string; closingBalance: string }[] } | null
  previousExclusion: { valuationDate: string; reason: string } | null
}
interface Result { policyId: string; outcome: string; message: string | null }
const money = (v?: string) => (v == null ? "—" : Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }))

/** Fund-level Prudential month-end: market adjustment, funeral premium and administration fee per selected policy. */
export function MonthEndProcessingDialog({ fundId, fundName, prices, onClose }: { fundId: string; fundName: string; prices: { valuationDate: string; unitPrice: string }[]; onClose: () => void }) {
  const [date, setDate] = useState(prices[0]?.valuationDate || "")
  const [rows, setRows] = useState<PreviewRow[] | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [reasons, setReasons] = useState<Record<string, string>>({})
  const [query, setQuery] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [confirmed, setConfirmed] = useState(false)
  const [results, setResults] = useState<Result[] | null>(null)
  const base = `/funds/${encodeURIComponent(fundId)}/monthly-processing`
  const price = prices.find((p) => p.valuationDate === date)
  const futureDate = isFutureMonthlyDate(date)

  const preview = async () => {
    setBusy(true); setError(""); setResults(null); setConfirmed(false)
    try {
      const r = await adminRequest<{ rows: PreviewRow[] }>(`${base}/preview?date=${encodeURIComponent(date)}`)
      setRows(r.rows); setSelected(new Set(r.rows.filter((x) => x.eligible).map((x) => x.policyId))); setReasons({})
    } catch (e) { setError(e instanceof Error ? e.message : "Preview failed") } finally { setBusy(false) }
  }
  const eligible = (rows || []).filter((r) => r.eligible)
  const excluded = eligible.filter((r) => !selected.has(r.policyId))
  const missingReason = excluded.some((r) => !reasons[r.policyId]?.trim())
  const visible = useMemo(() => (rows || []).filter((r) => `${r.policyNumber} ${r.clientName}`.toLowerCase().includes(query.toLowerCase())), [rows, query])
  const toggle = (id: string, on: boolean) => setSelected((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n })

  const confirm = async () => {
    setBusy(true); setError("")
    try {
      const r = await adminRequest<{ results: Result[] }>(`${base}/confirm`, { method: "POST", body: JSON.stringify({ confirmed: true, valuationDate: date,
        items: eligible.filter((x) => selected.has(x.policyId)).map((x) => ({ policyId: x.policyId, inputHash: x.preview?.inputHash })),
        exclusions: excluded.map((x) => ({ policyId: x.policyId, reason: reasons[x.policyId] })) }) })
      setResults(r.results)
    } catch (e) { setError(e instanceof Error ? e.message : "Processing failed") } finally { setBusy(false) }
  }
  const nameOf = (id: string) => rows?.find((r) => r.policyId === id)

  return <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose() }}>
    <DialogContent className="w-[90vw] max-w-6xl max-h-[90dvh] p-0 flex flex-col gap-0 rounded-2xl">
      <DialogHeader className="p-6 border-b border-border">
        <DialogTitle>Month-End Processing — {fundName}</DialogTitle>
        <DialogDescription>Applies the Market Price Adjustment, Allocated Funeral Cover Premium and Administration Fee to each selected policy, using the unit price recorded for the chosen date.</DialogDescription>
      </DialogHeader>
      <div className="flex-1 overflow-y-auto p-6 space-y-5">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-2"><Label htmlFor="me-date">Month-end valuation date</Label>
            <Input id="me-date" type="date" value={date} disabled={busy} onChange={(e) => { setDate(e.target.value); setRows(null); setResults(null) }} className="w-48" /></div>
          <p className="text-sm text-muted-foreground pb-2">{price ? `Unit price: ${formatUnitPrice(price.unitPrice)}` : date ? "No unit price recorded for this date. Record it first." : ""}</p>
          <Button onClick={() => void preview()} disabled={busy || !price}>{busy && !rows ? <Loader2 className="h-4 w-4 animate-spin" /> : null}Preview eligible policies</Button>
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {futureDate && <p className="text-sm text-muted-foreground">Future-dated previews are available, but confirmation is blocked until the valuation date.</p>}
        {rows && !results && <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-72"><Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" /><Input aria-label="Search policies" placeholder="Search policy or client" value={query} onChange={(e) => setQuery(e.target.value)} className="pl-9" /></div>
            <div className="flex items-center gap-4 text-sm">
              <span>{selected.size} selected · {excluded.length} excluded · {rows.length - eligible.length} not eligible</span>
              <Button variant="outline" size="sm" onClick={() => setSelected(new Set(eligible.map((r) => r.policyId)))}>Select all eligible</Button>
            </div>
          </div>
          <div className="overflow-x-auto rounded-lg border border-border"><table className="w-full text-left text-sm">
            <thead className="bg-muted/40"><tr>{["", "Policy", "Client", "Market Adjustment", "Funeral Premium", "Administration Fee", "Closing Balance", "Status / exclusion reason"].map((h, i) => <th key={i} className="px-3 py-3 font-medium whitespace-nowrap">{h}</th>)}</tr></thead>
            <tbody>{visible.map((r) => { const rr = r.preview?.rows || []; const on = selected.has(r.policyId); return <tr key={r.policyId} className="border-t border-border align-top">
              <td className="px-3 py-3"><Checkbox aria-label={`Include ${r.policyNumber}`} disabled={!r.eligible} checked={r.eligible && on} onCheckedChange={(v) => toggle(r.policyId, v === true)} /></td>
              <td className="px-3 py-3 whitespace-nowrap font-medium">{r.policyNumber}</td><td className="px-3 py-3 whitespace-nowrap">{r.clientName || "—"}</td>
              {[0, 1, 2].map((i) => <td key={i} className="px-3 py-3 tabular-nums whitespace-nowrap">{money(rr[i]?.movement)}</td>)}
              <td className="px-3 py-3 tabular-nums whitespace-nowrap">{money(rr[2]?.closingBalance)}</td>
              <td className="px-3 py-3 min-w-56">
                {!r.eligible ? <span className="text-muted-foreground">{r.reason}</span>
                  : on ? <Badge variant="secondary" className="whitespace-nowrap">Included</Badge>
                  : <Input aria-label={`Exclusion reason for ${r.policyNumber}`} placeholder="Reason for exclusion (required)" value={reasons[r.policyId] || ""} onChange={(e) => setReasons((x) => ({ ...x, [r.policyId]: e.target.value }))} />}
                {r.previousExclusion && <p className="mt-1 text-xs text-muted-foreground">Previously excluded on {r.previousExclusion.valuationDate}: {r.previousExclusion.reason}</p>}
              </td>
            </tr> })}</tbody></table></div>
        </>}
        {results && <div className="space-y-3">
          <p className="font-medium">{results.filter((r) => r.outcome === "processed").length} processed, {results.filter((r) => r.outcome !== "processed").length} not processed, {excluded.length} excluded.</p>
          <div className="overflow-x-auto rounded-lg border border-border"><table className="w-full text-left text-sm"><thead className="bg-muted/40"><tr>{["Policy", "Client", "Result"].map((h) => <th key={h} className="px-3 py-3 font-medium">{h}</th>)}</tr></thead>
            <tbody>{results.map((r) => <tr key={r.policyId} className="border-t border-border"><td className="px-3 py-3">{nameOf(r.policyId)?.policyNumber}</td><td className="px-3 py-3">{nameOf(r.policyId)?.clientName}</td>
              <td className="px-3 py-3">{r.outcome === "processed" ? <Badge className="whitespace-nowrap">Processed</Badge> : <span className="text-destructive">{r.message}</span>}</td></tr>)}</tbody></table></div>
        </div>}
      </div>
      <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-3 border-t border-border bg-background p-4 rounded-b-2xl">
        {rows && !results && <label className="mr-auto flex items-center gap-2 text-sm"><Checkbox checked={confirmed} onCheckedChange={(v) => setConfirmed(v === true)} />I have reviewed the preview and want to process {selected.size} {selected.size === 1 ? "policy" : "policies"}</label>}
        <Button variant="outline" disabled={busy} onClick={onClose}>{results ? "Close" : "Cancel"}</Button>
        {rows && !results && <Button disabled={busy || futureDate || !confirmed || selected.size + excluded.length === 0 || missingReason} onClick={() => void confirm()}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}Confirm processing</Button>}
      </div>
    </DialogContent>
  </Dialog>
}
