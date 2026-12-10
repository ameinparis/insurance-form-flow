'use strict'
// Heroku Scheduler: `node backend/jobs/runSalaries.cjs` daily. Needs APP_URL and SALARY_RUN_TOKEN.
// The server refuses to write unless an administrator has enabled scheduled salary processing.
const url = `${String(process.env.APP_URL || '').replace(/\/$/, '')}/api/internal/salary-run`
fetch(url, { method: 'POST', headers: { 'x-salary-run-token': process.env.SALARY_RUN_TOKEN || '' } })
  .then(async (r) => { console.log(r.status, await r.text()); process.exit(r.ok ? 0 : 1) })
  .catch((e) => { console.error('Salary run request failed:', e.message); process.exit(1) })
