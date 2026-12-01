import * as XLSX from "xlsx"
import { API_BASE_URL } from "@/lib/api"

export const BULK_CHUNK = 50
export const BULK_MAX_ROWS = 2000
export const BULK_COLUMNS = ["Policy Number", "Client Name", "Monthly Interest"] as const

/** Upload kinds share parsing, chunking and reports; only the amount column, endpoint and file names differ. */
export type BulkKind = "money-market" | "investment-return"
export const BULK_KINDS: Record<BulkKind, { columns: readonly string[]; amountKey: "monthlyInterest" | "investmentReturn"; amountLabel: string; endpoint: string; sheet: string; suffix: string }> = {
  "money-market": { columns: BULK_COLUMNS, amountKey: "monthlyInterest", amountLabel: "Monthly Interest", endpoint: "money-market-monthly/bulk", sheet: "Monthly Interest", suffix: "monthly_interest" },
  "investment-return": { columns: ["Policy Number", "Client Name", "Investment Return"], amountKey: "investmentReturn", amountLabel: "Investment Return", endpoint: "investment-returns/bulk", sheet: "Investment Returns", suffix: "investment_returns" },
}

export interface BulkRow {
  rowNumber: number; policyNumber: string; clientName: string; monthlyInterest?: string; investmentReturn?: string
  unitPrice?: string; unitsAcquired?: string
  status: "PENDING" | "INVALID" | "VALID" | "PROCESSED" | "SKIPPED" | "FAILED"; reasons: string[]
  previousClosingBalance?: string; monthlyInterestMovement?: string; funeralPremium?: string; administrationFee?: string
  closingBalance?: string; inputHash?: string
}

export function chunk<T>(items: T[], size = BULK_CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** Reads the first sheet; header names must match the template. Values are kept as text for the server to validate. */
export function parseBulkSheet(data: ArrayBuffer, kind: BulkKind = "money-market"): { rows: ({ rowNumber: number; policyNumber: string; clientName: string } & Record<string, string | number>)[]; error?: string } {
  const cfg = BULK_KINDS[kind]
  const wb = XLSX.read(data, { type: "array" })
  const sheet = wb.Sheets[wb.SheetNames[0]]
  if (!sheet) return { rows: [], error: "The file has no sheets" }
  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "" })
  const header = (grid[0] || []).map((h) => String(h).trim().toLowerCase())
  const idx = cfg.columns.map((c) => header.indexOf(c.toLowerCase()))
  if (idx.some((i) => i < 0)) return { rows: [], error: `The first row must contain the columns: ${cfg.columns.join(", ")}` }
  const rows = grid.slice(1).map((r, i) => ({ rowNumber: i + 2, policyNumber: String(r[idx[0]] ?? "").trim(),
    clientName: String(r[idx[1]] ?? "").trim(), [cfg.amountKey]: String(r[idx[2]] ?? "").trim() }))
    .filter((r) => r.policyNumber || r.clientName || r[cfg.amountKey])
  if (!rows.length) return { rows, error: "The spreadsheet has no data rows" }
  if (rows.length > BULK_MAX_ROWS) return { rows: [], error: `Uploads are limited to ${BULK_MAX_ROWS} rows` }
  return { rows }
}

export function downloadTemplate(fundName: string, kind: BulkKind = "money-market") {
  const cfg = BULK_KINDS[kind]
  const ws = XLSX.utils.aoa_to_sheet([[...cfg.columns]])
  ws["!cols"] = [{ wch: 20 }, { wch: 32 }, { wch: 18 }]
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, cfg.sheet)
  XLSX.writeFile(wb, `${fundName.replace(/[^\w-]+/g, "_")}_${cfg.suffix}_template.xlsx`)
}

export function downloadResults(fundName: string, valuationDate: string, rows: BulkRow[], note?: string, kind: BulkKind = "money-market") {
  const cfg = BULK_KINDS[kind]
  const data = rows.map((r) => ({ "Policy Number": r.policyNumber, "Client Name": r.clientName, [cfg.amountLabel]: r[cfg.amountKey] ?? "",
    ...(kind === "investment-return" ? { "Previous Closing Balance": r.previousClosingBalance ?? "", "Unit Price": r.unitPrice ?? "", "Units Acquired": r.unitsAcquired ?? "" } : {}),
    Status: r.status, Reason: r.reasons.join("; "), "Closing Balance": r.closingBalance ?? "" }))
  const ws = XLSX.utils.json_to_sheet(data)
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Results")
  if (note) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[note]]), "Notes")
  XLSX.writeFile(wb, `${fundName.replace(/[^\w-]+/g, "_")}_${valuationDate}_results.xlsx`)
}

export async function bulkRequest<T>(fundId: string, step: "validate" | "preview" | "confirm" | "summary", body: unknown, kind: BulkKind = "money-market"): Promise<T> {
  const res = await fetch(`${API_BASE_URL}/funds/${encodeURIComponent(fundId)}/${BULK_KINDS[kind].endpoint}/${step}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("token") || ""}` }, body: JSON.stringify(body) })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.message || "The request could not be completed")
  return json as T
}
