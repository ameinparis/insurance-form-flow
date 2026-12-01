import { useRef, useState } from "react"
import { CalendarClock, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { formatDate, formatMoney, formatPrice, formatUnits } from "@/lib/investmentStatement"
import type { MoneyMarketMonthlyPreview } from "@/hooks/useInterestDeposits"
import { toast } from "sonner"

interface Props { preview: (date: string, amount: string) => Promise<MoneyMarketMonthlyPreview>; confirm: (p: MoneyMarketMonthlyPreview) => Promise<void> }
/** Money Market monthly batch: preview, tick to confirm, then the server re-checks and saves all three rows together. */
export function MoneyMarketMonthlySection({ preview, confirm }: Props) {
  const [open, setOpen] = useState(false)
  const [date, setDate] = useState("")
  const [amount, setAmount] = useState("")
  const [result, setResult] = useState<MoneyMarketMonthlyPreview | null>(null)
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const inFlight = useRef(false)
  const reset = () => { setResult(null); setChecked(false) }
  const run = async (save: boolean) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setError("")
    try {
      if (save && result && checked) { await confirm(result); setOpen(false); reset(); toast.success("Monthly transactions recorded") }
      else { setResult(await preview(date, amount)); setChecked(false) }
    } catch (e) { setError(e instanceof Error ? e.message : "Could not process monthly transactions"); reset() }
    finally { inFlight.current = false; setBusy(false) }
  }
  const line = (label: string, value: string) => <div className="grid grid-cols-2 gap-3 py-2 border-b border-border last:border-0" key={label}>
    <span className="text-sm text-muted-foreground">{label}</span><span className="text-sm font-semibold text-right break-words min-w-0">{value}</span>
  </div>
  return <>
    <Button variant="outline" className="rounded-full" onClick={() => { setDate(""); setAmount(""); reset(); setError(""); setOpen(true) }}>
      <CalendarClock className="h-4 w-4" /> Process Monthly Transactions
    </Button>
    <Dialog open={open} onOpenChange={v => !busy && setOpen(v)}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader><DialogTitle>Process Monthly Transactions</DialogTitle><DialogDescription>Money Market Fund · Fixed unit price BWP 1.00</DialogDescription></DialogHeader>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="text-sm font-medium">Valuation date<Input aria-label="Monthly valuation date" type="date" value={date} disabled={busy} onChange={e => { setDate(e.target.value); reset() }} className="mt-1" /></label>
          <label className="text-sm font-medium">Monthly interest (BWP)<Input aria-label="Monthly interest (BWP)" inputMode="decimal" value={amount} disabled={busy} onChange={e => { setAmount(e.target.value); reset() }} className="mt-1" /></label>
        </div>
        {result && <div data-mm-monthly-preview className="space-y-3">
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted text-muted-foreground"><tr>
                <th className="text-left p-2 font-semibold">Description</th><th className="text-right p-2 font-semibold">Units</th>
                <th className="text-right p-2 font-semibold">Amount</th><th className="text-right p-2 font-semibold">Closing Balance</th>
              </tr></thead>
              <tbody>{result.rows.map(r => <tr key={r.type} className="border-t border-border">
                <td className="p-2">{r.description}</td><td className="p-2 text-right whitespace-nowrap">{formatUnits(r.units)}</td>
                <td className="p-2 text-right whitespace-nowrap">{formatMoney(r.movement)}</td><td className="p-2 text-right font-semibold whitespace-nowrap">{formatMoney(r.closingBalance)}</td>
              </tr>)}</tbody>
            </table>
          </div>
          <div>
            {line("Valuation date", formatDate(result.valuationDate))}
            {line("Unit price", formatPrice(result.unitPrice))}
            {line("Previous closing balance", formatMoney(result.previousClosingBalance))}
            {line("Funeral premium × allocation", `${formatMoney(result.funeralPremium)} × ${result.allocationPercent}%`)}
            {line("Administration fee rate", `${result.adminFeePercent}%`)}
            {line("Units before → after", `${formatUnits(result.unitsBefore)} → ${formatUnits(result.unitsHeldAfter)}`)}
          </div>
        </div>}
        {result && <label className="flex items-start gap-2 text-sm"><Checkbox aria-label="Confirm monthly transactions" disabled={busy} checked={checked} onCheckedChange={v => setChecked(v === true)} />I confirm these three monthly transactions are correct.</label>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
          <Button disabled={busy || !date || !amount || (!!result && !checked)} onClick={() => run(!!result)}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}{busy ? "Processing…" : result ? "Confirm Monthly Transactions" : "Preview Monthly Transactions"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
