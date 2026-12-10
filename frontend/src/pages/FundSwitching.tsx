import { useMemo, useRef, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import { AlertTriangle, ArrowLeft, ArrowRightLeft, CheckCircle2, Eye, FileText, Info, Loader2, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useClient } from "@/hooks/useClients"
import { useAuth } from "@/lib/authlibrary"
import { useFundSwitches, type StoredFundSwitch, type SwitchDocument, type SwitchLeg, type SwitchPreview, type SwitchRequest } from "@/hooks/useFundSwitches"
import { formatDate, formatMoney, formatPrice, formatUnits } from "@/lib/investmentStatement"

const card = "rounded-[1.75rem] bg-card border border-border shadow-sm p-6"
const Step = ({ n, title }: { n: number; title: string }) => (
  <div className="flex items-center gap-3 mb-3">
    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary text-primary-foreground text-sm font-semibold">{n}</span>
    <h2 className="font-heading text-lg font-semibold">{title}</h2>
  </div>
)
const Line = ({ label, value, strong }: { label: string; value: string; strong?: boolean }) => (
  <div className="flex items-center justify-between gap-4 py-1.5 text-sm border-b border-border/60 last:border-0">
    <span className="text-muted-foreground">{label}</span><span className={strong ? "font-semibold" : "font-medium"}>{value}</span>
  </div>
)
// Group only the integer part for display; leave the submitted decimal string unchanged.
const formatAmountInput = (input: string) => {
  const raw = input.replace(/,/g, "")
  if (!/^\d*(\.\d*)?$/.test(raw)) return input
  const [integer, fraction] = raw.split(".")
  return integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction === undefined ? "" : `.${fraction}`)
}
const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}-key`)

const LegRows = ({ leg }: { leg: SwitchLeg }) => (
  <div className="rounded-xl border border-border p-4">
    <p className="text-sm font-semibold">{leg.fundName}</p>
    <Table className="mt-2 min-w-[560px]">
      <TableHeader><TableRow><TableHead>Description</TableHead><TableHead className="text-right">Units</TableHead><TableHead className="text-right whitespace-nowrap">Market Value</TableHead><TableHead className="text-right whitespace-nowrap">Closing Balance</TableHead></TableRow></TableHeader>
      <TableBody>{leg.rows.map((r, i) => (
        <TableRow key={i}><TableCell className="whitespace-nowrap">{r.description}</TableCell>
          <TableCell className="text-right whitespace-nowrap">{r.units ? formatUnits(r.units) : "-"}</TableCell>
          <TableCell className="text-right whitespace-nowrap">{formatMoney(r.movement)}</TableCell>
          <TableCell className="text-right whitespace-nowrap font-semibold">{formatMoney(r.closingBalance)}</TableCell></TableRow>
      ))}</TableBody>
    </Table>
  </div>
)

/** Fund switching for one policy. The server calculates, validates and posts; this page only collects and shows. */
const FundSwitching = () => {
  const { id, policyId = "" } = useParams()
  const navigate = useNavigate()
  const { client, policies, loading } = useClient(id)
  const policy = policies.find((p) => p.id === policyId)
  const { permissions } = useAuth()
  const sw = useFundSwitches(policyId)
  const [sourceFundId, setSource] = useState("")
  const [destinationFundId, setDestination] = useState("")
  const [mode, setMode] = useState<"AMOUNT" | "PERCENT">("AMOUNT")
  const [value, setValue] = useState("")
  const [effectiveDate, setDate] = useState("")
  const [preview, setPreview] = useState<{ req: SwitchRequest; data: SwitchPreview } | null>(null)
  const [doc, setDoc] = useState<SwitchDocument | null>(null)
  const [agree, setAgree] = useState(false)
  const [busy, setBusy] = useState<"" | "preview" | "upload" | "confirm">("")
  const [error, setError] = useState("")
  const [done, setDone] = useState<StoredFundSwitch | null>(null)
  const keyRef = useRef(newKey())
  const back = () => navigate(`/clients/${id}/policies/${policyId}`)

  const held = (sw.data?.held || []).filter((h) => h.position && Number(h.position.units) > 0)
  const source = sw.data?.held.find((h) => h.id === sourceFundId)
  const destinations = (sw.data?.destinations || []).filter((d) => d.id !== sourceFundId)
  const approved = useMemo(() => (sw.data?.held || []).filter((h) => Number(h.approvedAllocation) > 0).map((h) => `${h.approvedAllocation}% ${h.name}`).join(" / "), [sw.data])
  const canManage = !!permissions?.canManageFunding && !!sw.data?.canSwitch
  const reset = () => { setPreview(null); setAgree(false); setError("") }
  const req: SwitchRequest = { sourceFundId, destinationFundId, mode, value: value.replace(/,/g, "").trim(), effectiveDate }

  const runPreview = async () => {
    setBusy("preview"); setError("")
    try { setPreview({ req, data: await sw.preview(req) }); keyRef.current = newKey() }
    catch (e) { setPreview(null); setError(e instanceof Error ? e.message : "Could not preview the switch") }
    finally { setBusy("") }
  }
  const onFile = async (file?: File) => {
    if (!file) return
    setBusy("upload"); setError("")
    try { setDoc(await sw.uploadForm(file)) } catch (e) { setError(e instanceof Error ? e.message : "Upload failed") } finally { setBusy("") }
  }
  const runConfirm = async () => {
    if (!preview || !doc) return
    setBusy("confirm"); setError("")
    try {
      const saved = await sw.confirm(preview.req, preview.data, doc.id, keyRef.current)
      setDone(saved); setPreview(null); setDoc(null); setAgree(false); setValue(""); keyRef.current = newKey()
    } catch (e) {
      // The uploaded form stays available for a retry unless the server says it was used.
      setError(e instanceof Error ? e.message : "Could not post the switch")
    } finally { setBusy("") }
  }

  if (loading || sw.loading) return <div className={card}><p className="text-sm text-muted-foreground">Loading…</p></div>
  if (!client || !policy || !sw.data) return <div className={card}>
    <p className="text-sm text-muted-foreground">{sw.error || "This policy is not available for fund switching."}</p>
    <Button variant="outline" className="mt-4 rounded-full" onClick={back}><ArrowLeft className="h-4 w-4" /> Back to Client Policy</Button>
  </div>

  const p = preview?.data
  return (
    <div className="space-y-6" data-fund-switching>
      <Button variant="outline" className="rounded-full" onClick={back}><ArrowLeft className="h-4 w-4" /> Back to Client Policy</Button>
      <div>
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Investment Management</p>
        <h1 className="font-heading text-3xl font-bold mt-1">Fund Switching</h1>
        <p className="text-sm text-muted-foreground">Transfer part or all of a client's investment from one fund to another.</p>
      </div>
      <div className={`${card} grid grid-cols-1 md:grid-cols-4 gap-4 items-center`}>
        <div><p className="text-xs text-muted-foreground">Client</p><p className="font-semibold">{client.fullName}</p></div>
        <div><p className="text-xs text-muted-foreground">Policy</p><p className="font-semibold">{String(policy.form?.policyNumber || policy.id)}</p></div>
        <div><p className="text-xs text-muted-foreground">Approved Allocation (unchanged by switches)</p><p className="font-semibold">{approved || "—"}</p></div>
        <div className="md:text-right"><Badge variant="secondary" className="whitespace-nowrap">Policy Status: {sw.data.policyStatus}</Badge></div>
      </div>

      {done && <div className={`${card} border-emerald-500/50`} data-switch-completed>
        <div className="flex items-start gap-3">
          <CheckCircle2 className="h-6 w-6 text-emerald-600 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-heading text-lg font-semibold">Fund switch completed</p>
            <p className="text-sm text-muted-foreground">{formatMoney(done.switchAmount)} from {done.source.fundName} to {done.destination.fundName} on {formatDate(done.effectiveDate)} was posted to both investment statements.</p>
          </div>
        </div>
        <div className="mt-4 grid gap-4 lg:grid-cols-2"><LegRows leg={done.source} /><LegRows leg={done.destination} /></div>
      </div>}

      {!canManage && <p className="text-sm text-muted-foreground">{!permissions?.canManageFunding ? "Only Root Organisation Admins and Super Admins can process fund switches." : sw.data.reason}</p>}

      <div className="grid gap-6 xl:grid-cols-3">
        <div className={`${card} xl:col-span-2 space-y-6`}>
          <div>
            <Step n={1} title="Source Fund (Transfer From)" />
            <Select value={sourceFundId} onValueChange={(v) => { setSource(v); if (v === destinationFundId) setDestination(""); reset() }} disabled={!canManage}>
              <SelectTrigger aria-label="Source fund"><SelectValue placeholder="Select the fund to switch from" /></SelectTrigger>
              <SelectContent>{held.map((h) => <SelectItem key={h.id} value={h.id}>{h.name}{h.assetManagerName ? ` — ${h.assetManagerName}` : ""}</SelectItem>)}</SelectContent>
            </Select>
            {source?.position && <div className="mt-3 grid grid-cols-2 gap-4 rounded-xl bg-muted/50 p-4">
              <div><p className="text-xs text-muted-foreground">Available Balance (last recorded)</p><p className="text-lg font-semibold">{formatMoney(source.position.balance)}</p></div>
              <div><p className="text-xs text-muted-foreground">Units Held</p><p className="text-lg font-semibold">{formatUnits(source.position.units)}</p></div>
              <p className="col-span-2 text-xs text-muted-foreground">Last transaction {formatDate(source.position.priorDate)} at {formatPrice(source.position.priorPrice)}. A Prudential price change up to the effective date is shown as a Market Price Adjustment in the preview.</p>
            </div>}
          </div>
          <div>
            <Step n={2} title="Destination Fund (Transfer To)" />
            <Select value={destinationFundId} onValueChange={(v) => { setDestination(v); reset() }} disabled={!canManage || !sourceFundId}>
              <SelectTrigger aria-label="Destination fund"><SelectValue placeholder="Select the fund to switch to" /></SelectTrigger>
              <SelectContent>{destinations.map((d) => <SelectItem key={d.id} value={d.id}>{d.name} ({d.type}){d.assetManagerName ? ` — ${d.assetManagerName}` : ""}</SelectItem>)}</SelectContent>
            </Select>
            <p className="mt-2 text-xs text-muted-foreground">{sw.data.eligibilityNote}</p>
          </div>
          <div>
            <Step n={3} title="Switch Details" />
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <Label>Switch by</Label>
                <ToggleGroup type="single" value={mode} onValueChange={(v) => { if (v) { setMode(v as "AMOUNT" | "PERCENT"); setValue(v === "AMOUNT" ? formatAmountInput(value) : value.replace(/,/g, "")); reset() } }} className="mt-1 justify-start" disabled={!canManage}>
                  <ToggleGroupItem value="AMOUNT" aria-label="Amount">Amount (BWP)</ToggleGroupItem>
                  <ToggleGroupItem value="PERCENT" aria-label="Percentage">Percentage</ToggleGroupItem>
                </ToggleGroup>
                <Input className="mt-2" inputMode="decimal" aria-label={mode === "AMOUNT" ? "Switch amount" : "Switch percentage"} placeholder={mode === "AMOUNT" ? "e.g. 10,000.00" : "e.g. 25"} value={value} onChange={(e) => { setValue(mode === "AMOUNT" ? formatAmountInput(e.target.value) : e.target.value); reset() }} disabled={!canManage} />
              </div>
              <div>
                <Label htmlFor="switch-date">Effective Date</Label>
                <Input id="switch-date" type="date" className="mt-1" max={sw.data.today} value={effectiveDate} onChange={(e) => { setDate(e.target.value); reset() }} disabled={!canManage} />
                <p className="mt-1 text-xs text-muted-foreground">Not in the future, and not before either fund's latest transaction. Complete month-end processing before switching on the same date.</p>
              </div>
            </div>
          </div>
        <div className="rounded-xl border border-dashed border-border p-4">
          <Label htmlFor="switch-form" className="font-semibold">Signed Fund Switching Form (required)</Label>
          <p className="text-xs text-muted-foreground">PDF, JPG or PNG, up to 10 MB.</p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <Input id="switch-form" type="file" accept="application/pdf,image/jpeg,image/png" className="max-w-sm" onChange={(e) => onFile(e.target.files?.[0])} disabled={!canManage || busy !== ""} />
            {busy === "upload" && <Loader2 className="h-4 w-4 animate-spin" />}
            {doc && <span className="flex items-center gap-1 text-sm text-emerald-700 dark:text-emerald-400"><Upload className="h-4 w-4" />{doc.fileName} uploaded</span>}
          </div>
        </div>
          <Button className="w-full rounded-full" onClick={runPreview} disabled={!canManage || !sourceFundId || !destinationFundId || !value || !effectiveDate || busy !== ""}>
            {busy === "preview" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" />} Preview Switch
          </Button>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>

        <div className="space-y-6">
          <div className={`${card} bg-primary/5`}>
            <div className="flex items-center gap-2"><Info className="h-5 w-5 text-primary" /><h2 className="font-heading font-semibold">Switching Fee Policy</h2></div>
            <ul className="mt-3 list-disc pl-5 space-y-1.5 text-sm">
              <li>The first {sw.data.freeSwitchesPerYear} successful switches per calendar year, per policy, are free.</li>
              <li>From the next switch onwards, the configured switch fee applies.</li>
              <li>The fee is deducted from the switched amount in the source fund.</li>
            </ul>
          </div>
          <div className={card}>
            <h2 className="font-heading font-semibold">Switches in {sw.data.year}</h2>
            <p className="mt-2 text-sm">Used <strong>{sw.data.switchesUsed}</strong> · Free remaining <strong>{sw.data.freeSwitchesRemaining}</strong> of {sw.data.freeSwitchesPerYear}</p>
          </div>
        </div>
      </div>

      <Dialog open={!!p} onOpenChange={(open) => { if (!open && busy !== "confirm") reset() }}>
        {p && <DialogContent className="flex w-[90vw] max-w-[1440px] max-h-[90dvh] flex-col gap-0 overflow-hidden rounded-3xl sm:rounded-3xl bg-card p-0" onEscapeKeyDown={(e) => { if (busy === "confirm") e.preventDefault() }} onPointerDownOutside={(e) => { if (busy === "confirm") e.preventDefault() }}>
          <DialogHeader className="shrink-0 border-b border-border px-6 py-5 pr-12 sm:px-8 sm:pr-12">
            <DialogTitle className="flex items-center gap-2 font-heading text-xl"><ArrowRightLeft className="h-5 w-5 text-primary" />Review and Confirm</DialogTitle>
            <DialogDescription>Review the switch figures and signed instruction before posting to both fund statements.</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6 sm:px-8" data-switch-review>
        <div className="mt-4 grid gap-6 lg:grid-cols-2">
          <div>
            <Line label="Effective date" value={formatDate(p.effectiveDate)} />
            <Line label="Switch number this year" value={`${p.switchNumberInYear} (${p.switchNumberInYear <= p.freeSwitchesPerYear ? "free" : "charged"})`} />
            <Line label="Switch amount" value={formatMoney(p.switchAmount)} strong />
            <Line label={`Source unit price (${p.source.fundName})`} value={formatPrice(p.source.unitPrice)} />
            <Line label="Source units redeemed" value={formatUnits(p.unitsRedeemed)} />
            <Line label="Switch fee" value={formatMoney(p.switchFee)} />
            <Line label="Amount invested in destination" value={formatMoney(p.netTransfer)} strong />
            <Line label={`Destination unit price (${p.destination.fundName})`} value={formatPrice(p.destination.unitPrice)} />
            <Line label="Destination units purchased" value={formatUnits(p.unitsPurchased)} />
            <Line label={`${p.source.fundName} balance after`} value={`${formatMoney(p.source.closingBalance)} · ${formatUnits(p.source.unitsHeldAfter)} units`} />
            <Line label={`${p.destination.fundName} balance after`} value={`${formatMoney(p.destination.closingBalance)} · ${formatUnits(p.destination.unitsHeldAfter)} units`} />
            {p.destination.opened && <p className="mt-2 text-xs text-muted-foreground">{p.destination.fundName} is not yet held; this switch opens its holding and statement.</p>}
          </div>
          <div>
            <p className="text-sm font-semibold mb-2">Current Portfolio Distribution</p>
            <p className="mb-3 text-xs text-muted-foreground">Distribution by investment value before and after this switch, not the original approved allocation.</p>
            <Table>
              <TableHeader><TableRow><TableHead>Fund</TableHead><TableHead className="text-right">Before</TableHead><TableHead className="text-right">After</TableHead></TableRow></TableHeader>
              <TableBody>{p.allocationAfter.map((a) => {
                const b = p.allocationBefore.find((x) => x.fundId === a.fundId)
                return <TableRow key={a.fundId}><TableCell>{a.fundName}</TableCell><TableCell className="text-right">{b ? `${b.percent}%` : "—"}</TableCell><TableCell className="text-right">{a.percent}%</TableCell></TableRow>
              })}</TableBody>
            </Table>
            <p className="mt-2 text-xs text-muted-foreground">Original approved allocation (unchanged): {approved || "as approved"}. This continues to drive funeral premium splits.</p>
          </div>
        </div>
        <div className="mt-6 space-y-4"><LegRows leg={p.source} /><LegRows leg={p.destination} /></div>
        {p.warnings.length > 0 && <div className="mt-4 space-y-2">{p.warnings.map((w) => (
          <p key={w.code + w.message} className="flex gap-2 rounded-xl border border-amber-500/50 bg-amber-500/10 p-3 text-sm"><AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />{w.message}</p>
        ))}</div>}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/30 p-4">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-muted-foreground">Signed Fund Switching Form</p>
            <p className="mt-1 flex items-start gap-2 text-sm font-medium"><FileText className="h-4 w-4 shrink-0" /><span className="break-all">{doc?.fileName || "No signed form attached. Return to the form to upload it."}</span></p>
          </div>
          {doc && <Button variant="outline" className="rounded-full" onClick={() => sw.openDocument(doc.id).catch((e) => setError(e.message))}><Eye className="h-4 w-4" />View document</Button>}
        </div>
        <label className="mt-4 flex items-start gap-3 text-sm">
          <Checkbox checked={agree} onCheckedChange={(v) => setAgree(v === true)} aria-label="Confirm switch" />
          I confirm these figures and that the client's signed instruction is attached.
        </label>
        {error && <p role="alert" className="mt-4 text-sm text-destructive">{error}</p>}
          </div>
          <div className="sticky bottom-0 flex shrink-0 flex-wrap items-center justify-end gap-3 border-t border-border bg-card px-6 py-4 sm:px-8">
            <Button variant="outline" className="rounded-full" onClick={reset} disabled={busy !== ""}><ArrowLeft className="h-4 w-4" />Back</Button>
        <Button className="rounded-full" onClick={runConfirm} disabled={!agree || !doc || busy !== ""}>
          {busy === "confirm" ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />} {busy === "confirm" ? "Posting…" : "Confirm and Post Switch"}
        </Button>
          </div>
        </DialogContent>}
      </Dialog>

      <div className={card} data-switch-history>
        <h2 className="font-heading text-lg font-semibold">Switch History</h2>
        {sw.data.records.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">No fund switches recorded for this policy.</p> : (
          <div className="overflow-x-auto mt-3"><Table>
            <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>From</TableHead><TableHead>To</TableHead><TableHead className="text-right">Amount</TableHead><TableHead className="text-right">Fee</TableHead><TableHead>No.</TableHead><TableHead>By</TableHead><TableHead>Signed Form</TableHead></TableRow></TableHeader>
            <TableBody>{[...sw.data.records].reverse().map((r) => (
              <TableRow key={r.id}>
                <TableCell className="whitespace-nowrap">{formatDate(r.effectiveDate)}</TableCell>
                <TableCell className="whitespace-nowrap">{r.source.fundName}</TableCell><TableCell className="whitespace-nowrap">{r.destination.fundName}</TableCell>
                <TableCell className="text-right whitespace-nowrap">{formatMoney(r.switchAmount)}</TableCell><TableCell className="text-right whitespace-nowrap">{formatMoney(r.switchFee)}</TableCell>
                <TableCell>{r.switchNumberInYear}</TableCell><TableCell className="whitespace-nowrap">{r.authorisedBy?.name || "—"}</TableCell>
                <TableCell>{r.document ? <Button variant="ghost" size="sm" onClick={() => sw.openDocument(r.document!.id).catch((e) => setError(e.message))}><FileText className="h-4 w-4" /> View</Button> : "—"}</TableCell>
              </TableRow>
            ))}</TableBody>
          </Table></div>
        )}
      </div>
    </div>
  )
}
export default FundSwitching
