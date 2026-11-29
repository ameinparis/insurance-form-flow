import { useRef, useState } from "react"
import { Banknote, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { formatDate, formatMoney, formatPrice, formatUnits } from "@/lib/investmentStatement"
import type { InterestPreview } from "@/hooks/useInterestDeposits"
import { toast } from "sonner"

interface Props { preview: (date: string, amount: string) => Promise<InterestPreview>; confirm: (p: InterestPreview) => Promise<void> }
export function InterestDepositSection({ preview, confirm }: Props) {
  const [open, setOpen] = useState(false)
  const [date, setDate] = useState("")
  const [amount, setAmount] = useState("")
  const [result, setResult] = useState<InterestPreview | null>(null)
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const inFlight = useRef(false)
  const run = async (save: boolean) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setError("")
    try {
      if (save && result && checked) {
        await confirm(result); setOpen(false); setResult(null); toast.success("Interest on Deposit recorded")
      } else { setResult(await preview(date, amount)); setChecked(false) }
    } catch (e) { setError(e instanceof Error ? e.message : "Could not process interest"); setResult(null); setChecked(false) }
    finally { inFlight.current = false; setBusy(false) }
  }
  const row = (label: string, value: string) => <div className="grid grid-cols-2 gap-3 py-2 border-b border-border last:border-0" key={label}>
    <span className="text-sm text-muted-foreground">{label}</span><span className="text-sm font-semibold text-right break-words min-w-0">{value}</span>
  </div>
  return <>
    <Button className="rounded-full" onClick={() => { setDate(""); setAmount(""); setResult(null); setChecked(false); setError(""); setOpen(true) }}>
      <Banknote className="h-4 w-4" /> Add Interest on Deposit
    </Button>
    <Dialog open={open} onOpenChange={v => !busy && setOpen(v)}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Interest on Deposit</DialogTitle><DialogDescription>Money Market Fund · Fixed unit price BWP 1.00</DialogDescription></DialogHeader>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="text-sm font-medium">Transaction date<Input aria-label="Interest transaction date" type="date" value={date} disabled={busy} onChange={e => { setDate(e.target.value); setResult(null); setChecked(false) }} className="mt-1" /></label>
          <label className="text-sm font-medium">Interest amount (BWP)<Input aria-label="Interest amount (BWP)" inputMode="decimal" value={amount} disabled={busy} onChange={e => { setAmount(e.target.value); setResult(null); setChecked(false) }} className="mt-1" /></label>
        </div>
        {result && <div data-interest-preview>
          {row("Transaction date", formatDate(result.transactionDate))}
          {row("Interest amount", formatMoney(result.interestAmount))}
          {row("Unit price", formatPrice(result.unitPrice))}
          {row("Added units", formatUnits(result.addedUnits))}
          {row("Units before", formatUnits(result.unitsBefore))}
          {row("Units after", formatUnits(result.unitsHeldAfter))}
          {row("Previous closing balance", formatMoney(result.previousClosingBalance))}
          {row("New closing balance", formatMoney(result.closingBalance))}
        </div>}
        {result && <label className="flex items-start gap-2 text-sm"><Checkbox aria-label="Confirm interest details" disabled={busy} checked={checked} onCheckedChange={v => setChecked(v === true)} />I confirm these interest details are correct.</label>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
          <Button disabled={busy || !date || !amount || (!!result && !checked)} onClick={() => run(!!result)}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}{busy ? "Processing…" : result ? "Confirm Interest" : "Preview Interest"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}