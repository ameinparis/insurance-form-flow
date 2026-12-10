/** Botswana uses UTC+2 year-round; confirmation guards use its calendar date. */
export const todayInBotswana = (now = new Date()) => new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString().slice(0, 10)

/** Future previews remain available; use this only to gate confirmation. */
export const isFutureMonthlyDate = (date: string, today = todayInBotswana()) => Boolean(date) && date > today
