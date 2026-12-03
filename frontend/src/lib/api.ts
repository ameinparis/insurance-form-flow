import { resolveApiConfiguration, STAGING_API_ORIGIN } from "./apiConfig"

const configuration = resolveApiConfiguration(
  typeof window !== "undefined" ? window.location.hostname : "",
  import.meta.env.VITE_API_BASE_URL,
)
export const API_ORIGIN = configuration.apiOrigin
export const API_BASE_URL = configuration.apiBaseUrl
export const PDF_API_ORIGIN = configuration.pdfOrigin
export const TEAM_API_BASE_URL = configuration.teamApiBaseUrl

// Staging backend URL — used for Living Annuities calculator endpoints only
export const STAGING_API_BASE_URL = STAGING_API_ORIGIN

const BASE_URL = API_BASE_URL

export interface Quote {
  _id: string
  id: string
  createdBy: string
  customerName: string
  productName: string
  frequency: string
  contact: string
  quoteCreated: string
}

export interface Organisation {
  _id: string
  name: string
  code: string
  parentOrganisationId?: string | null
  isRootOrganisation: boolean
  allowedCalculators: string[]
  isActive: boolean
  createdAt: string
  updatedAt: string
}

export interface DashboardStats {
  totalQuotes: number
  totalCalculations: number
  successRate: number
  revenue: number
}

export interface ChartData {
  monthlyData: Array<{ month: string; quotes: number; calculations: number }>
  categoryData: Array<{ name: string; value: number; color: string }>
}

// Authentication
export const authApi = {
  signIn: async (email: string, password: string) => {
    const response = await fetch(`${API_BASE_URL}/auth/signin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, password }),
    })

    if (!response.ok) {
      throw new Error('Authentication failed')
    }

    return response.json()
  }
}

// Dashboard API
export const dashboardApi = {
  getStats: async (): Promise<DashboardStats> => {
    const response = await fetch(`${API_BASE_URL}/dashboard/stats`)

    if (!response.ok) {
      throw new Error('Failed to fetch dashboard stats')
    }

    return response.json()
  },

  getChartData: async (): Promise<ChartData> => {
    const response = await fetch(`${API_BASE_URL}/dashboard/charts`)

    if (!response.ok) {
      throw new Error('Failed to fetch chart data')
    }

    return response.json()
  }
}

// Quotes API
export const quotesApi = {
  getRecentQuotes: async (): Promise<Quote[]> => {
    const response = await fetch(`${API_BASE_URL}/quotes/recent`)

    if (!response.ok) {
      throw new Error('Failed to fetch recent quotes')
    }

    return response.json()
  },

getAllQuotes: async (): Promise<Quote[]> => {
  const token = localStorage.getItem("token");

  const response = await fetch(`${API_BASE_URL}/quotes`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    throw new Error("Failed to fetch quotes");
  }

  return response.json();
},


  deleteQuote: async (quoteId: string): Promise<void> => {
    const response = await fetch(`${API_BASE_URL}/quotes/${quoteId}`, {
      method: 'DELETE',
    })

    if (!response.ok) {
      throw new Error('Failed to delete quote')
    }
  }
}

// Calculator API
export const calculatorApi = {
  calculate: async (data: any) => {
    const response = await fetch(`${API_BASE_URL}/calculator`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    })

    if (!response.ok) {
      throw new Error('Calculation failed')
    }

    return response.json()
  }
}

// Organisations API (superuser + root organisation admins only)
export const organisationsApi = {
  getAll: async (): Promise<Organisation[]> => {
    const token = localStorage.getItem("token");
    const response = await fetch(`${API_BASE_URL}/organisations`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      throw new Error("Failed to fetch organisations");
    }

    return response.json();
  },

  create: async (data: {
    name: string;
    code: string;
    allowedCalculators: string[];
    parentOrganisationId: string | null;
    isRootOrganisation: boolean;
  }): Promise<Organisation> => {
    const token = localStorage.getItem("token");
    const response = await fetch(`${API_BASE_URL}/organisations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(data),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.message || 'Failed to create organisation');
    }

    return response.json();
  },

  update: async (
    id: string,
    data: { name?: string; code?: string; allowedCalculators?: string[]; isActive?: boolean }
  ): Promise<Organisation> => {
    const token = localStorage.getItem("token");
    const response = await fetch(`${API_BASE_URL}/organisations/${id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(data),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.message || 'Failed to update organisation');
    }

    return response.json();
  }
}
