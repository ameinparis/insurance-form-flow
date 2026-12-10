const { test } = require('node:test')
const assert = require('node:assert/strict')
const ts = require('typescript')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const compiled = ts.transpileModule(readFileSync(join(__dirname, 'policySalary.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
const model = { exports: {} }
new Function('exports', 'module', compiled)(model.exports, model)
const { salaryPersistenceFields } = model.exports

test('new conversions persist the reviewed monthly salary amount and frequency', () => {
  assert.deepEqual(salaryPersistenceFields(12500, 'Monthly'), { salaryAmount: '12500.00', salaryFrequency: 'Monthly' })
})

test('annual frequency is preserved and missing values are never assumed', () => {
  assert.deepEqual(salaryPersistenceFields(12500, 'Annual income'), { salaryAmount: '12500.00', salaryFrequency: 'Annual' })
  assert.deepEqual(salaryPersistenceFields(null, null), { salaryAmount: '', salaryFrequency: '' })
})
