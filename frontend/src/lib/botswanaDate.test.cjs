const { test } = require('node:test')
const assert = require('node:assert/strict')
const ts = require('typescript')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const compiled = ts.transpileModule(readFileSync(join(__dirname, 'botswanaDate.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
const model = { exports: {} }
new Function('exports', 'module', compiled)(model.exports, model)
const { todayInBotswana, isFutureMonthlyDate } = model.exports

test('frontend confirmation guard follows Botswana midnight', () => {
  assert.equal(todayInBotswana(new Date('2026-12-09T21:59:00Z')), '2026-12-09')
  assert.equal(todayInBotswana(new Date('2026-12-09T22:00:00Z')), '2026-12-10')
})

test('future monthly confirmation is blocked without blocking today', () => {
  assert.equal(isFutureMonthlyDate('2026-12-10', '2026-12-10'), false)
  assert.equal(isFutureMonthlyDate('2026-12-11', '2026-12-10'), true)
})
