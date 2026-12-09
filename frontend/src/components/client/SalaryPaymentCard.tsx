import { useState } from "react"
import { Button } from "@/components/ui/button"
import { useAuth } from "@/lib/authlibrary"
import { useSalaryPayments } from "@/hooks/useSalaryPayments"
import { formatDate, formatMoney } from "@/lib/investmentStatement"

const Field = ({ label, value }: { label: string; value: string }) => (
  <div><span className="text-muted-foreground">{label}:</span> <span className="font-medium">{value}</span></div>
)

/** Living Annuity salary: configuration as reviewed, schedule after the initial Money Market purchase. */
export const SalaryPaymentCard = ({ policyId, policyStatus }: { policyId: string; policyStatus?: string }) => {
  const { data, error, loading, process } = useSalaryPayments(policyId)
  const { permissions } = useAuth()
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const cfg = data?.config
  const schedule = data?.schedule
  const canProcess = !!permissions?.canManageFunding && String(policyStatus).toUpperCase() === "ACTIVE" && schedule?.status === "scheduled" && !!schedule.nextPeriod

  const run = async () => {
    if (!schedule?.nextPeriod) return
    setBusy(true); setMessage("")
    try { await process(schedule.nextPeriod); setConfirmed(false); setMessage("Salary payment recorded.") }
    catch (e) { setMessage(e instanceof Error ? e.message : "Salary could not be processed.") }
    finally { setBusy(false) }
  }

  return (
    <div className="lg:col-span-2 rounded-2xl border border-border/60 bg-card p-5">
      <h3 className="text-lg font-bold text-foreground mb-3">Salary Payment</h3>
      {loading ? <p className="text-sm text-muted-foreground">Loading salary details…</p>
        : error || !cfg ? <p className="text-sm text-destructive">{error || "Salary details could not be loaded."}</p>
        : <>
          <div className="grid grid-cols-2 gap-3 text-sm">
            <Field label="Amount" value={cfg.amount ? formatMoney(cfg.amount) : "Not configured"} />
            <Field label="Frequency" value={cfg.frequency ?? "Not configured"} />
            <Field label="Paid from" value={cfg.sourceFund?.name ?? "No Money Market Fund on this policy"} />
            <Field label="Next scheduled" value={schedule?.nextScheduledDate ? `${formatDate(schedule.nextScheduledDate)} (${schedule.nextPeriod})` : "—"} />
          </div>
          {cfg.amountSource === "derived-from-saved-review" && (
            <p className="mt-3 text-xs text-muted-foreground">Amount taken from the saved review figures of this conversion; please verify against the approved conversion.</p>
          )}
          {schedule?.status !== "scheduled" && schedule?.message && <p className="mt-3 text-sm text-muted-foreground">{schedule.message}</p>}
          {canProcess && schedule?.due === false && (
            <p className="mt-3 text-sm text-muted-foreground">Next payment due {formatDate(schedule.nextScheduledDate!)}. It can be processed on or after that date.</p>
          )}
          {canProcess && schedule?.due !== false && (
            <div className="mt-4 space-y-2">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                I confirm paying {formatMoney(cfg.amount!)} from {cfg.sourceFund?.name} for {schedule!.nextPeriod}
              </label>
              <Button className="rounded-full" disabled={!confirmed || busy} onClick={run}>{busy ? "Processing…" : "Process Salary Payment"}</Button>
            </div>
          )}
          {message && <p className="mt-2 text-sm">{message}</p>}
          {data!.history.length > 0 && (
            <div className="mt-4">
              <h4 className="text-sm font-semibold mb-2">Payment History</h4>
              <ul className="text-sm space-y-1">
                {data!.history.map((h) => (
                  <li key={h.id} className="flex justify-between">
                    <span>{h.period} — {formatDate(h.paymentDate)}</span>
                    <span>{formatMoney(h.amount)} ({h.status})</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>}
    </div>
  )
}
