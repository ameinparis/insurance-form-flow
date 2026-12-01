# Backend rules

- Bulk Money Market monthly interest uploads live in backend/moneyMarketBulk.cjs and only call computeMoneyMarketBatch plus the persist returned by registerMoneyMarketMonthly (one transaction per client), so bulk and individual processing cannot diverge; the server enforces funding-manager role, Money Market fund type, 2,000-row/50-row-chunk limits on every request, and the summary audit counts only committed per-row audits so it can never overstate saved transactions.
