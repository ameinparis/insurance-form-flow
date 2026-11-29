/** Prospective Money Market pricing only. Historical records are never normalised. */
const MONEY_MARKET_PRICE = "1.00";
const isMoneyMarket = (fund) => fund?.type === "Money Market";
function assertMoneyMarketPrice(fund, price) {
  if (isMoneyMarket(fund) && !/^1(?:\.0+)?$/.test(String(price))) {
    const error = new Error("Money Market funds require a fixed unit price of BWP 1.00. Existing non-1.00 records require review; they are not changed automatically.");
    error.validation = true;
    throw error;
  }
}
module.exports = { MONEY_MARKET_PRICE, isMoneyMarket, assertMoneyMarketPrice };