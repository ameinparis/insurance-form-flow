import { API_BASE_URL } from "@/lib/api"

/** Authenticated JSON request to the backend; throws the server's message on failure. */
export async function adminRequest<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const token = localStorage.getItem("token")
  const response = await fetch(`${API_BASE_URL}${path}`, { ...init, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.message || "The request could not be completed")
  return result as T
}
