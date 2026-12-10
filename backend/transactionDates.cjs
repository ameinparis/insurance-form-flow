'use strict'

/** Today's calendar date in Botswana (UTC+2, no DST) as YYYY-MM-DD. */
const todayInBotswana = (now = new Date()) => new Date(now.getTime() + 2 * 3600 * 1000).toISOString().slice(0, 10)

/** Previews may use future dates; callers apply this only at confirmation time. */
const isFutureMonthlyDate = (date, today = todayInBotswana()) => String(date) > String(today)
const FUTURE_MONTHLY_MESSAGE = 'Monthly transactions cannot be confirmed for a future date.'

module.exports = { todayInBotswana, isFutureMonthlyDate, FUTURE_MONTHLY_MESSAGE }
