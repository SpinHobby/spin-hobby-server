/**
 * The shop's own time zone: Calgary (America/Edmonton is the IANA name for Alberta). Every "day" the shop counts starts at midnight
 * here: today's sales and orders on the dashboard, the analytics days, the audit sales report, the orders export, "added between"
 * dates in the product search, a suspension's last day. The server's own clock is UTC (Render sets no TZ), so code never uses
 * `new Date().setHours(0)` for a shop day: it uses src/common/shop-day.ts, or `at time zone '${SHOP_TIME_ZONE}'` in SQL.
 *
 * A constant rather than an environment setting on purpose: it goes into SQL text, and the shop does not move.
 */
export const SHOP_TIME_ZONE = 'America/Edmonton';
