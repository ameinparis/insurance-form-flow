const { test } = require('node:test')
const assert = require('node:assert/strict')
const { todayInBotswana, isFutureMonthlyDate } = require('./transactionDates.cjs')

test('monthly confirmation date uses the Botswana calendar day', () => {
  assert.equal(todayInBotswana(new Date('2026-12-09T21:59:00Z')), '2026-12-09')
  assert.equal(todayInBotswana(new Date('2026-12-09T22:00:00Z')), '2026-12-10')
})

test('today and past dates may confirm; only future dates are blocked', () => {
  assert.equal(isFutureMonthlyDate('2026-12-09', '2026-12-10'), false)
  assert.equal(isFutureMonthlyDate('2026-12-10', '2026-12-10'), false)
  assert.equal(isFutureMonthlyDate('2026-12-11', '2026-12-10'), true)
})
