import { sql } from "./db.js";

const OWNER = Number(process.env.ADMIN_TELEGRAM_ID);

const isAdmin = async (id) => {
  if (id === OWNER) return true;
  const r = await sql`SELECT 1 FROM admins WHERE user_id=${id}`;
  return r.length > 0;
};

const N = (n) => Number(n).toLocaleString("en-US");
const money = (n) =>
  "₦" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function registerStats(bot) {
  bot.command("stats", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return;
    const a = (await sql`SELECT
      (SELECT COUNT(*) FROM users)::int AS total,
      (SELECT COUNT(*) FROM users WHERE created_at > now() - interval '24 hours')::int AS new24,
      (SELECT COUNT(*) FROM users WHERE last_seen_at > now() - interval '24 hours')::int AS act24,
      (SELECT COUNT(*) FROM users WHERE last_seen_at > now() - interval '7 days')::int AS act7,
      (SELECT COUNT(*) FROM users WHERE last_seen_at > now() - interval '30 days')::int AS act30,
      (SELECT COUNT(*) FROM users WHERE verified)::int AS verified,
      (SELECT COUNT(*) FROM users WHERE banned)::int AS banned,
      (SELECT COUNT(DISTINCT user_id) FROM withdrawals WHERE status='paid')::int AS paid_users,
      (SELECT COUNT(*) FROM withdrawals WHERE status='paid')::int AS paid_count,
      (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status='paid') AS paid_amt,
      (SELECT COALESCE(SUM(amount),0) FROM withdrawals
         WHERE status='paid' AND processed_at > now() - interval '24 hours') AS paid_today,
      (SELECT COUNT(*) FROM withdrawals WHERE status='pending')::int AS pend_count,
      (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status='pending') AS pend_amt,
      (SELECT COALESCE(SUM(balance),0) FROM users) AS owed`)[0];

    await ctx.reply(
      `📊 BOT STATISTICS\n\n` +
        `👥 USERS\n` +
        `Total: ${N(a.total)}\n` +
        `New (24h): ${N(a.new24)}\n` +
        `Verified: ${N(a.verified)}\n` +
        `Banned: ${N(a.banned)}\n\n` +
        `🟢 ACTIVE USERS\n` +
        `Last 24 hours: ${N(a.act24)}\n` +
        `Last 7 days: ${N(a.act7)}\n` +
        `Last 30 days: ${N(a.act30)}\n\n` +
        `🏧 WITHDRAWALS\n` +
        `Users paid: ${N(a.paid_users)}\n` +
        `Payments made: ${N(a.paid_count)}\n` +
        `Total paid: ${money(a.paid_amt)}\n` +
        `Paid (24h): ${money(a.paid_today)}\n` +
        `Pending: ${N(a.pend_count)} (${money(a.pend_amt)})\n\n` +
        `💰 Owed to users (balances): ${money(a.owed)}`
    );
  });
}
