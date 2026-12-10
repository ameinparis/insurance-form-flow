import { useState } from "react"
import { Navigate } from "react-router-dom"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Users, Percent, Landmark, Wallet } from "lucide-react"
import Team from "./Team"
import FeeConfiguration from "@/components/admin/FeeConfiguration"
import InvestmentManagers from "@/components/admin/InvestmentManagers"
import SalaryProcessing from "@/components/admin/SalaryProcessing"
import { useAuth } from "@/lib/authlibrary"
import { roleLabel } from "@/lib/permissions"

const Administration = () => {
  const { role, permissions, organisation } = useAuth()
  const [tab, setTab] = useState("users")

  // Internal-only: super admins and root-organisation admins only
  const isSuperAdmin = role === "super_admin"
  const isRootAdmin = role === "admin" && organisation?.isRootOrganisation === true
  if (!isSuperAdmin && !isRootAdmin) {
    return <Navigate to="/dashboard" replace />
  }

  return (
    <div className="-m-6">
      <div className="bg-canvas px-6 pt-6 pb-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="page-title mb-2">Administration</h2>
            <p className="text-muted-foreground">
              Manage users, fee percentages and investment managers.
            </p>
          </div>
          <span className="rounded-full border border-primary/20 bg-accent px-3 py-1.5 text-xs font-medium text-accent-foreground">
            {roleLabel(role)}
          </span>
        </div>

        <Tabs value={tab} onValueChange={setTab} className="mt-4">
          <TabsList className="bg-input-surface rounded-2xl p-1">
            <TabsTrigger value="users" className="rounded-xl gap-2">
              <Users className="h-4 w-4" />
              Users
            </TabsTrigger>
            {permissions.canConfigureFees && (
              <TabsTrigger value="fees" className="rounded-xl gap-2">
                <Percent className="h-4 w-4" />
                Fee Configuration
              </TabsTrigger>
            )}
            {permissions.canManageInvestments && (
              <TabsTrigger value="investments" className="rounded-xl gap-2">
                <Landmark className="h-4 w-4" />
                Investment Managers
              </TabsTrigger>
            )}
            {permissions.canManageFunding && (
              <TabsTrigger value="salaries" className="rounded-xl gap-2">
                <Wallet className="h-4 w-4" />
                Salaries
              </TabsTrigger>
            )}
          </TabsList>
        </Tabs>
      </div>

      <div className="px-6 pb-6">
        <Tabs value={tab} onValueChange={setTab}>
          <TabsContent value="users" className="mt-0">
            <Team />
          </TabsContent>
          {permissions.canConfigureFees && (
            <TabsContent value="fees" className="mt-0">
              <FeeConfiguration />
            </TabsContent>
          )}
          {permissions.canManageInvestments && (
            <TabsContent value="investments" className="mt-0">
              <InvestmentManagers />
            </TabsContent>
          )}
          {permissions.canManageFunding && (
            <TabsContent value="salaries" className="mt-0">
              <SalaryProcessing />
            </TabsContent>
          )}
        </Tabs>
      </div>
    </div>
  )
}

export default Administration
