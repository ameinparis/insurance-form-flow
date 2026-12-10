import { useCallback, useEffect, useState } from "react"
import { Loader2, Play, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog"
import { adminRequest } from "@/lib/adminRequest"

interface Payment { id: string; period: string; paymentDate: string; amount: string; status: string; bank: { status: string; bankReference?: string; paidDate?: string } | null }
interface Row { policyId: string; policyNumber: string; clientName: string; amount: string | null; frequency: string | null; scheduleStatus: string; message: string | null
  nextPeriod: string | null; nextScheduledDate: string | null; due: boolean; lastPayment: Payment | null }
interface RunResult { policyId: string; period?: string; outcome: string; reason?: string; flag?: string }
interface Run { runId: string; trigger: string; createdAt: string; counts: { paid: number; skipped: number; failed: number }; results: RunResult[] }
interface Overview { today: string; automation: { enabled: boolean }; rows: Row[]; runs: Run[] }
const money = (v?: string | null) => (v == null ? "—" : `BWP ${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)

function statusOf(r: Row) {
  if (r.scheduleStatus !== "scheduled") return { label: r.scheduleStatus === "pending-rules" ? "Annual – not enabled" : r.scheduleStatus === "awaiting-purchase" ? "Awaiting purchase" : "Exception", tone: "outline" as const }
  return r.due ? { label: "Due", tone: "destructive" as const } : { label: "Scheduled", tone: "secondary" as const }
}

export default function SalaryProcessing() {
  const [data, setData] = useState<Overview | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [confirmRun, setConfirmRun] = useState(false)
  const [toggleTo, setToggleTo] = useState<boolean | null>(null)
  const [bank, setBank] = useState<{ row: Row; status: "PAID" | "FAILED"; ref: string; date: string } | null>(null)
  const load = useCallback(async () => {
    try { setData(await adminRequest<Overview>("/salary-run/overview")); setError("") } catch (e) { setError(e instanceof Error ? e.message : "Could not load salaries") }
  }, [])
  useEffect(() => { void load() }, [load])
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setError(""); try { await fn(); await load() } catch (e) { setError(e instanceof Error ? e.message : "Action failed") } finally { setBusy(false) } }
  if (!data) return error ? <p role="alert" className="pt-6 text-destructive">{error}</p> : <div className="py-12 flex justify-center gap-2 text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin" />Loading salaries…</div>
  const due = data.rows.filter((r) => r.due).length
  const flagged = (data.runs[0]?.results || []).filter((r) => r.outcome !== "paid")
  const lastRun = data.runs[0]

  return <div className="space-y-6 pt-6">
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div><h3 className="text-xl font-semibold">Salary Processing</h3>
        <p className="text-sm text-muted-foreground mt-1">Monthly salaries are deducted from the Money Market Fund on the 20th or the preceding Botswana working day. Today: {data.today}.</p></div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm"><Switch checked={data.automation.enabled} disabled={busy} onCheckedChange={(v) => setToggleTo(v)} aria-label="Scheduled salary processing" />Scheduled processing {data.automation.enabled ? "on" : "off"}</label>
        <Button variant="outline" onClick={() => void load()} disabled={busy}><RefreshCw />Refresh</Button>
        <Button onClick={() => setConfirmRun(true)} disabled={busy || due === 0}><Play />Run due salaries ({due})</Button>
      </div>
    </header>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <dl className="grid gap-4 sm:grid-cols-4">
      {[["Policies", data.rows.length], ["Due now", due], ["Last run processed", lastRun?.counts.paid ?? "—"], ["Last run flagged", lastRun ? lastRun.counts.skipped + lastRun.counts.failed : "—"]].map(([k, v]) =>
        <div key={String(k)} className="rounded-xl border border-border p-4"><dt className="text-xs text-muted-foreground">{k}</dt><dd className="mt-1 text-2xl font-semibold tabular-nums">{v}</dd></div>)}
    </dl>
    {flagged.length > 0 && <section className="rounded-xl border border-destructive/40 p-4 space-y-2"><h4 className="font-medium">Flagged in the last run</h4>
      <ul className="text-sm space-y-1">{flagged.map((f, i) => <li key={i}><span className="font-medium">{data.rows.find((r) => r.policyId === f.policyId)?.policyNumber || f.policyId}</span>{f.period ? ` (${f.period})` : ""}: {f.reason}</li>)}</ul></section>}
    <div className="overflow-x-auto rounded-lg border border-border"><table className="w-full text-left text-sm">
      <thead className="bg-muted/40"><tr>{["Policy", "Client", "Salary", "Next payment", "Status", "Last ledger deduction", "Bank payment", ""].map((h, i) => <th key={i} className="px-3 py-3 font-medium whitespace-nowrap">{h}</th>)}</tr></thead>
      <tbody>{data.rows.map((r) => { const s = statusOf(r); const p = r.lastPayment; return <tr key={r.policyId} className="border-t border-border">
        <td className="px-3 py-3 font-medium whitespace-nowrap">{r.policyNumber}</td><td className="px-3 py-3 whitespace-nowrap">{r.clientName || "—"}</td>
        <td className="px-3 py-3 whitespace-nowrap tabular-nums">{money(r.amount)}{r.frequency ? ` · ${r.frequency}` : ""}</td>
        <td className="px-3 py-3 whitespace-nowrap">{r.nextScheduledDate ? `${r.nextScheduledDate} (${r.nextPeriod})` : <span className="text-muted-foreground">{r.message}</span>}</td>
        <td className="px-3 py-3"><Badge variant={s.tone} className="whitespace-nowrap">{s.label}</Badge></td>
        <td className="px-3 py-3 whitespace-nowrap">{p ? `${p.period} · ${money(p.amount)}` : "—"}</td>
        <td className="px-3 py-3 whitespace-nowrap">{p ? (p.bank ? <Badge variant={p.bank.status === "PAID" ? "secondary" : "destructive"} className="whitespace-nowrap">{p.bank.status === "PAID" ? `Paid${p.bank.bankReference ? ` · ${p.bank.bankReference}` : ""}` : "Bank payment failed"}</Badge> : <span className="text-muted-foreground">Not confirmed</span>) : "—"}</td>
        <td className="px-3 py-3">{p && !p.bank && <Button size="sm" variant="ghost" onClick={() => setBank({ row: r, status: "PAID", ref: "", date: data.today })}>Confirm bank payment</Button>}</td>
      </tr> })}</tbody></table></div>

    <Dialog open={confirmRun} onOpenChange={(o) => !busy && setConfirmRun(o)}><DialogContent>
      <DialogHeader><DialogTitle>Run due salaries</DialogTitle><DialogDescription>{due} {due === 1 ? "policy has" : "policies have"} a salary due. Missed months are processed oldest first. Policies with an insufficient Money Market balance are skipped and flagged; no partial payments are made.</DialogDescription></DialogHeader>
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => setConfirmRun(false)}>Cancel</Button>
        <Button disabled={busy} onClick={() => void act(async () => { await adminRequest("/salary-run", { method: "POST", body: JSON.stringify({ confirmed: true }) }); setConfirmRun(false) })}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}Run now</Button></DialogFooter>
    </DialogContent></Dialog>

    <Dialog open={toggleTo !== null} onOpenChange={(o) => !o && !busy && setToggleTo(null)}><DialogContent>
      <DialogHeader><DialogTitle>{toggleTo ? "Enable" : "Disable"} scheduled salary processing</DialogTitle><DialogDescription>{toggleTo ? "Due salaries will be deducted automatically by the daily scheduled run in this environment. Only enable this after the automation has been tested." : "The daily scheduled run will stop making salary deductions. You can still run salaries manually."}</DialogDescription></DialogHeader>
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => setToggleTo(null)}>Cancel</Button>
        <Button disabled={busy} onClick={() => void act(async () => { await adminRequest("/salary-run/automation", { method: "PUT", body: JSON.stringify({ enabled: toggleTo, confirmed: true }) }); setToggleTo(null) })}>{toggleTo ? "Enable" : "Disable"}</Button></DialogFooter>
    </DialogContent></Dialog>

    <Dialog open={!!bank} onOpenChange={(o) => !o && !busy && setBank(null)}><DialogContent>
      <DialogHeader><DialogTitle>Bank payment — {bank?.row.policyNumber} ({bank?.row.lastPayment?.period})</DialogTitle><DialogDescription>Records whether the bank paid this salary. It does not change the investment ledger.</DialogDescription></DialogHeader>
      {bank && <div className="space-y-4">
        <label className="flex items-center gap-2 text-sm"><Checkbox checked={bank.status === "FAILED"} onCheckedChange={(v) => setBank({ ...bank, status: v === true ? "FAILED" : "PAID" })} />The bank payment failed</label>
        <div className="space-y-2"><Label htmlFor="bank-ref">Bank reference</Label><Input id="bank-ref" maxLength={100} value={bank.ref} onChange={(e) => setBank({ ...bank, ref: e.target.value })} /></div>
        <div className="space-y-2"><Label htmlFor="bank-date">Bank payment date</Label><Input id="bank-date" type="date" value={bank.date} onChange={(e) => setBank({ ...bank, date: e.target.value })} /></div>
      </div>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => setBank(null)}>Cancel</Button>
        <Button disabled={busy} onClick={() => bank && void act(async () => { await adminRequest(`/salary-payments/${bank.row.lastPayment!.id}/bank-confirmation`, { method: "POST", body: JSON.stringify({ status: bank.status, bankReference: bank.ref, paidDate: bank.date || undefined }) }); setBank(null) })}>Save</Button></DialogFooter>
    </DialogContent></Dialog>
  </div>
}
