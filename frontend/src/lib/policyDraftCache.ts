/**
 * Per-user cache of policy conversions.
 *
 * Memory is the source the UI reads; localStorage is a best-effort, slimmed
 * copy (document base64 stripped) so a full storage quota can never leave the
 * screens showing stale records. Slimmed records carry `_slim: true` and must
 * never be used to build a save payload.
 */
export const LEGACY_KEY = "policy_drafts_v1"
export const keyFor = (userId: string) => `${LEGACY_KEY}:${userId}`

type Rec = { id: string; form?: Record<string, string>; _slim?: boolean; [k: string]: unknown }
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">

/** Strip inline file data from the documents field, keeping name and type. */
export const slimRecord = <T extends Rec>(record: T): T => {
  const docs = record?.form?.documents
  if (!docs) return record
  try {
    const parsed = JSON.parse(docs)
    if (!parsed || typeof parsed !== "object") return record
    let stripped = false
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(parsed)) {
      let entry: unknown = value
      if (typeof value === "string") {
        try {
          const inner = JSON.parse(value)
          if (inner && typeof inner === "object" && "data" in inner) {
            const { data: _data, ...rest } = inner
            entry = JSON.stringify(rest)
            stripped = true
          }
        } catch { /* plain string */ }
      } else if (value && typeof value === "object" && "data" in (value as object)) {
        const { data: _data, ...rest } = value as Record<string, unknown>
        entry = rest
        stripped = true
      }
      out[key] = entry
    }
    if (!stripped) return record
    return { ...record, form: { ...record.form, documents: JSON.stringify(out) }, _slim: true }
  } catch {
    return record
  }
}

export const createDraftCache = <T extends Rec>(
  getStore: () => Store | null,
  getOwner: () => { userId: string | null; token: string | null },
) => {
  let owner: string | null = null
  let memory: T[] = []

  const ownerKey = () => {
    const o = getOwner()
    return o.userId ? `${o.userId}|${o.token || ""}` : null
  }

  const removeAll = () => {
    const store = getStore()
    if (!store) return
    const keys: string[] = []
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i)
      if (k && (k === LEGACY_KEY || k.startsWith(`${LEGACY_KEY}:`))) keys.push(k)
    }
    keys.forEach((k) => store.removeItem(k))
  }

  const load = () => {
    const current = ownerKey()
    if (current === owner) return
    owner = current
    memory = []
    const store = getStore()
    if (!store) return
    try { store.removeItem(LEGACY_KEY) } catch { /* ignore */ }
    const userId = getOwner().userId
    if (!userId) return
    try {
      const parsed = JSON.parse(store.getItem(keyFor(userId)) || "[]")
      memory = Array.isArray(parsed) ? parsed : []
    } catch { memory = [] }
  }

  const persist = (list: T[]) => {
    const store = getStore()
    const userId = getOwner().userId
    if (!store || !userId) return
    const key = keyFor(userId)
    const value = JSON.stringify(list.map(slimRecord))
    try {
      store.setItem(key, value)
    } catch {
      try {
        removeAll()
        store.setItem(key, value)
      } catch (error) {
        console.warn("Conversion cache could not be saved locally:", error)
      }
    }
  }

  return {
    read: (): T[] => { load(); return [...memory] },
    write: (list: T[]) => { load(); memory = [...list]; persist(memory) },
    clear: () => { owner = null; memory = []; try { removeAll() } catch { /* ignore */ } },
  }
}

const browserStore = () => (typeof window !== "undefined" ? window.localStorage : null)
export const policyDraftCache = createDraftCache<Rec>(browserStore, () => ({
  userId: browserStore()?.getItem("userId") ?? null,
  token: browserStore()?.getItem("token") ?? null,
}))

/** Called on login/logout so one account never sees another's cache. */
export const clearPolicyDraftCache = () => policyDraftCache.clear()

/**
 * The server wins for anything past draft. A local copy survives only while it
 * is an unsent draft with newer edits, and never when it is a slimmed copy.
 */
export const mergeDrafts = <T extends { id: string; updatedAt?: string; _slim?: boolean }>(
  local: T[],
  remote: T[],
  isDraft: (d: T) => boolean,
): T[] => {
  const byId = new Map<string, T>()
  local.filter(isDraft).forEach((d) => byId.set(d.id, d))
  remote.forEach((d) => {
    const existing = byId.get(d.id)
    const keepLocal =
      existing && !existing._slim && isDraft(existing) && isDraft(d) && (existing.updatedAt || "") > (d.updatedAt || "")
    if (!keepLocal) byId.set(d.id, d)
  })
  return Array.from(byId.values()).sort((a, b) => ((a.updatedAt || "") < (b.updatedAt || "") ? 1 : -1))
}

/** Autosave is only allowed for records the advisor may still edit. */
export const canAutosave = (status: unknown, submitting: boolean) =>
  !submitting && ["", "draft", "returned", "rejected"].includes(String(status ?? "").toLowerCase())
