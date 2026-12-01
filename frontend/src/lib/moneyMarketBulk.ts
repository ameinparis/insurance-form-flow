import * as XLSX from "xlsx"
import { API_BASE_URL } from "@/lib/api"

export const BULK_CHUNK = 50
export const BULK_MAX_ROWS = 2000
export const BULK_COLUMNS = ["Policy Number", "Client Name", "Monthly Interest"] as const

export interface BulkRow {
  rowNumber: number; policyNumber: string; clientName: string; monthlyInterest: string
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
export function parseBulkSheet(data: ArrayBuffer): { rows: { rowNumber: number; policyNumber: string; clientName: string; monthlyInterest: string }[]; error?: string } {
  const wb = XLSX.read(data, { type: "array" })
  const sheet = wb.Sheets[wb.SheetNames[0]]
  if (!sheet) return { rows: [], error: "The file has no sheets" }
  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "" })
  const header = (grid[0] || []).map((h) => String(h).trim().toLowerCase())
  const idx = BULK_COLUMNS.map((c) => header.indexOf(c.toLowerCase()))
  if (idx.some((i) => i < 0)) return { rows: [], error: `The first row must contain the columns: ${BULK_COLUMNS.join(", ")}` }
  const rows = grid.slice(1).map((r, i) => ({ rowNumber: i + 2, policyNumber: String(r[idx[0]] ?? "").trim(),
    clientName: String(r[idx[1]] ?? "").trim(), monthlyInterest: String(r[idx[2]] ?? "").trim() }))
    .filter((r) => r.policyNumber || r.clientName || r.monthlyInterest)
  if (!rows.length) return { rows, error: "The spreadsheet has no data rows" }
  if (rows.length > BULK_MAX_ROWS) return { rows: [], error: `Uploads are limited to ${BULK_MAX_ROWS} rows` }
  return { rows }
}

export function downloadTemplate(fundName: string) {
  const ws = XLSX.utils.aoa_to_sheet([[...BULK_COLUMNS]])
  ws["!cols"] = [{ wch: 20 }, { wch: 32 }, { wch: 18 }]
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Monthly Interest")
  XLSX.writeFile(wb, `${fundName.replace(/[^\w-]+/g, "_")}_monthly_interest_template.xlsx`)
}

export function downloadResults(fundName: string, valuationDate: string, rows: BulkRow[], note?: string) {
  const data = rows.map((r) => ({ "Policy Number": r.policyNumber, "Client Name": r.clientName, "Monthly Interest": r.monthlyInterest,
    Status: r.status, Reason: r.reasons.join("; "), "Closing Balance": r.closingBalance ?? "" }))
  const ws = XLSX.utils.json_to_sheet(data)
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Results")
  if (note) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[note]]), "Notes")
  XLSX.writeFile(wb, `${fundName.replace(/[^\w-]+/g, "_")}_${valuationDate}_results.xlsx`)
}

export async function bulkRequest<T>(fundId: string, step: "validate" | "preview" | "confirm" | "summary", body: unknown): Promise<T> {
  const res = await fetch(`${API_BASE_URL}/funds/${encodeURIComponent(fundId)}/money-market-monthly/bulk/${step}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("token") || ""}` }, body: JSON.stringify(body) })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.message || "The request could not be completed")
  return json as T
}
