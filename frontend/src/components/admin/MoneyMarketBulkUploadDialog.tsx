import { useState } from "react"
import { Download, Loader2, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { Progress } from "@/components/ui/progress"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog"
import { BULK_KINDS, bulkRequest, chunk, downloadResults, downloadTemplate, parseBulkSheet, type BulkKind, type BulkRow } from "@/lib/moneyMarketBulk"
import { formatPrice, formatUnits } from "@/lib/investmentStatement"
import { isFutureMonthlyDate } from "@/lib/botswanaDate"

const bwp = (v?: string) => v == null || v === "" ? "—" : `BWP ${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const tone: Record<BulkRow["status"], string> = { PENDING: "secondary", INVALID: "destructive", VALID: "default", PROCESSED: "default", SKIPPED: "secondary", FAILED: "destructive" }

export function MoneyMarketBulkUploadDialog({ open, onClose, fundId, fundName, managerName, kind = "money-market" }: { open: boolean; onClose: () => void; fundId: string; fundName: string; managerName: string; kind?: BulkKind }) {
  const cfg = BULK_KINDS[kind], isReturn = kind === "investment-return"
  const [date, setDate] = useState("")
  const [fileName, setFileName] = useState("")
  const [rows, setRows] = useState<BulkRow[]>([])
  const [uploadRef, setUploadRef] = useState("")
  const [stage, setStage] = useState<"select" | "preview" | "results">("select")
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState("")
  const [summaryNote, setSummaryNote] = useState("")

  const reset = () => { setDate(""); setFileName(""); setRows([]); setUploadRef(""); setStage("select"); setConfirmed(false); setError(""); setSummaryNote(""); setProgress({ done: 0, total: 0 }) }
  const close = () => { if (busy) return; reset(); onClose() }

  const runPreview = async (file: File) => {
    setError(""); setBusy(true)
    try {
      const parsed = parseBulkSheet(await file.arrayBuffer(), kind)
      if (parsed.error) throw new Error(parsed.error)
      const v = await bulkRequest<{ uploadRef: string; rows: BulkRow[] }>(fundId, "validate", { valuationDate: date, rows: parsed.rows }, kind)
      const out: BulkRow[] = []; setProgress({ done: 0, total: v.rows.length })
      for (const part of chunk(v.rows)) {
        const r = await bulkRequest<{ rows: BulkRow[] }>(fundId, "preview", { valuationDate: date, rows: part }, kind)
        out.push(...r.rows); setProgress({ done: out.length, total: v.rows.length })
      }
      setUploadRef(v.uploadRef); setRows(out); setStage("preview")
    } catch (e) { setError(e instanceof Error ? e.message : "The file could not be checked") }
    finally { setBusy(false) }
  }

  const process = async () => {
    setError(""); setBusy(true)
    const valid = rows.filter((r) => r.status === "VALID")
    const results = new Map<number, BulkRow>()
    setProgress({ done: 0, total: valid.length })
    try {
      for (const part of chunk(valid)) {
        try {
          const r = await bulkRequest<{ rows: BulkRow[] }>(fundId, "confirm", { valuationDate: date, uploadRef, confirmed: true,
            rows: part.map((x) => ({ rowNumber: x.rowNumber, policyNumber: x.policyNumber, clientName: x.clientName, [cfg.amountKey]: x[cfg.amountKey], inputHash: x.inputHash })) }, kind)
          r.rows.forEach((x) => results.set(x.rowNumber, x))
        } catch (e) {
          // Connection lost: outcome unknown, re-sending is safe because saved clients are rejected as already processed.
          part.forEach((x) => results.set(x.rowNumber, { ...x, status: "FAILED", reasons: [`${e instanceof Error ? e.message : "Request failed"} — outcome unknown; re-upload to check`] }))
        }
        setProgress((p) => ({ ...p, done: Math.min(p.total, p.done + part.length) }))
      }
      const final = rows.map((r) => results.get(r.rowNumber) ?? (r.status === "INVALID" ? { ...r, status: "SKIPPED" as const } : r))
      setRows(final); setStage("results")
      await recordSummary(final)
    } finally { setBusy(false) }
  }

  const recordSummary = async (final: BulkRow[]) => {
    try {
      await bulkRequest(fundId, "summary", { valuationDate: date, uploadRef, total: final.length,
        skipped: final.filter((r) => r.status === "SKIPPED").length, failed: final.filter((r) => r.status === "FAILED").length }, kind)
      setSummaryNote("")
    } catch { setSummaryNote("Summary audit not recorded. Processed transactions are saved and audited individually.") }
  }

  const count = (s: BulkRow["status"]) => rows.filter((r) => r.status === s).length
  const showMoney = stage !== "select"
  const futureMonthlyDate = !isReturn && isFutureMonthlyDate(date)

  return <Dialog open={open} onOpenChange={(o) => { if (!o) close() }}>
    <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{isReturn ? "Upload Investment Returns" : "Upload Monthly Interest"}</DialogTitle>
        <DialogDescription>{fundName} · {managerName}</DialogDescription>
      </DialogHeader>

      {stage === "select" && <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2"><Label htmlFor="bulk-date">Valuation date</Label><Input id="bulk-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} disabled={busy} /></div>
          <div className="space-y-2"><Label htmlFor="bulk-file">Spreadsheet (.xlsx)</Label>
            <Input id="bulk-file" type="file" accept=".xlsx,.xls" disabled={busy || !date}
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) { setFileName(f.name); void runPreview(f) } }} />
            {!date && <p className="text-xs text-muted-foreground">Choose the valuation date first.</p>}
          </div>
        </div>
        <Button variant="outline" size="sm" onClick={() => downloadTemplate(fundName, kind)}><Download />Download template</Button>
        {busy && <div className="space-y-2"><p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />Checking {fileName}… {progress.done} of {progress.total}</p><Progress value={progress.total ? progress.done / progress.total * 100 : 0} /></div>}
      </div>}

      {showMoney && <div className="space-y-4">
        <div className="flex flex-wrap gap-2 text-sm">
          <Badge variant="secondary">Total {rows.length}</Badge>
          {stage === "preview" ? <><Badge>Valid {count("VALID")}</Badge><Badge variant="destructive">Invalid {count("INVALID")}</Badge></>
            : <><Badge>Processed {count("PROCESSED")}</Badge><Badge variant="secondary">Skipped {count("SKIPPED")}</Badge><Badge variant="destructive">Failed {count("FAILED")}</Badge></>}
          <span className="text-muted-foreground">Valuation date {date}</span>
        </div>
        {summaryNote && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{summaryNote}<Button size="sm" variant="outline" onClick={() => void recordSummary(rows)}>Retry summary</Button></div>}
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted text-left"><tr>{(isReturn ? ["Row", "Policy Number", "Client Name", "Previous Balance", "Investment Return", "Unit Price", "Units Acquired", "Closing Balance", "Status"] : ["Row", "Policy Number", "Client Name", "Previous Balance", "Monthly Interest", "Funeral Premium", "Administration Fee", "Closing Balance", "Status"]).map((h) => <th key={h} className="px-3 py-2 whitespace-nowrap font-medium">{h}</th>)}</tr></thead>
            <tbody>{rows.map((r) => <tr key={r.rowNumber} className="border-t border-border align-top">
              <td className="px-3 py-2 tabular-nums">{r.rowNumber}</td><td className="px-3 py-2 whitespace-nowrap">{r.policyNumber || "—"}</td><td className="px-3 py-2">{r.clientName || "—"}</td>
              <td className="px-3 py-2 whitespace-nowrap tabular-nums">{bwp(r.previousClosingBalance)}</td>{isReturn ? <>
                <td className="px-3 py-2 whitespace-nowrap tabular-nums">{bwp(r.reasons.length ? undefined : r.investmentReturn)}</td>
                <td className="px-3 py-2 whitespace-nowrap tabular-nums" title={r.unitPrice}>{r.unitPrice ? formatPrice(r.unitPrice) : "—"}</td>
                <td className="px-3 py-2 whitespace-nowrap tabular-nums" title={r.unitsAcquired}>{r.unitsAcquired ? formatUnits(r.unitsAcquired) : "—"}</td>
              </> : <>
                <td className="px-3 py-2 whitespace-nowrap tabular-nums">{bwp(r.monthlyInterestMovement ?? (r.reasons.length ? undefined : r.monthlyInterest))}</td>
                <td className="px-3 py-2 whitespace-nowrap tabular-nums">{bwp(r.funeralPremium)}</td><td className="px-3 py-2 whitespace-nowrap tabular-nums">{bwp(r.administrationFee)}</td>
              </>}
              <td className="px-3 py-2 whitespace-nowrap tabular-nums font-medium">{bwp(r.closingBalance)}</td>
              <td className="px-3 py-2 min-w-48"><Badge variant={tone[r.status] as "default"} className="whitespace-nowrap">{r.status.charAt(0) + r.status.slice(1).toLowerCase()}</Badge>{r.reasons.length > 0 && <p className="mt-1 text-xs text-muted-foreground">{r.reasons.join("; ")}</p>}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {busy && <div className="space-y-2"><p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />Processing {progress.done} of {progress.total}</p><Progress value={progress.total ? progress.done / progress.total * 100 : 0} /></div>}
        {stage === "preview" && count("VALID") > 0 && <label className="flex items-start gap-2 text-sm"><Checkbox checked={confirmed} onCheckedChange={(v) => setConfirmed(v === true)} disabled={busy} />I confirm the {count("VALID")} valid records should be processed for {date}. Invalid records will be skipped.</label>}
      </div>}

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {futureMonthlyDate && <p className="text-sm text-muted-foreground">Future-dated previews are available, but monthly confirmation is blocked until the valuation date.</p>}
      <DialogFooter className="gap-2">
        {stage === "results" && <Button variant="outline" onClick={() => downloadResults(fundName, date, rows, summaryNote || undefined, kind)}><Download />Download results</Button>}
        {stage === "preview" && <Button variant="outline" disabled={busy} onClick={reset}>Start over</Button>}
        {stage === "preview" && <Button disabled={busy || futureMonthlyDate || !confirmed || count("VALID") === 0} onClick={() => void process()}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload />}{busy ? "Processing…" : "Process valid records"}</Button>}
        <Button variant="secondary" disabled={busy} onClick={close}>{stage === "results" ? "Done" : "Cancel"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
