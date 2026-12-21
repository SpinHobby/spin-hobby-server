/**
 * The shop's own time zone: Calgary. Every "day" the shop counts starts at midnight there: today's sales and orders on the
 * dashboard, the analytics days, the audit sales report, the orders export, "added between" dates in the product search, a
 * suspension's last day. The zone and Alberta's fixed-offset rule live in src/common/shop-time.ts (the one place to change them);
 * this name stays for the code that imports it from here. The server's own clock is UTC (Render sets no TZ), so code never uses
 * `new Date().setHours(0)` or `at time zone` for a shop day: it uses src/common/shop-day.ts, or shopWallSql / shopInstantSql in SQL.
 */
export { SHOP_TIME_ZONE } from '../common/shop-time.js';
