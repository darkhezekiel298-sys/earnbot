import { sql } from "./db.js";

const OWNER = Number(process.env.ADMIN_TELEGRAM_ID);

const isAdmin = async (id) => {
  if (id === OWNER) return true;
  const r = await sql`SELECT 1 FROM admins WHERE user_id=${id}`;
  return r.length > 0;
};

const SECTIONS = {
  main:
    "🛠 ADMIN PANEL\n\n" +
    "Send one of these for details:\n" +
    "/admin_withdraw  Withdrawals and funds\n" +
    "/admin_tasks  Tasks and screenshots\n" +
    "/admin_users  Users and security\n" +
    "/admin_channels  Channels and groups\n" +
    "/admin_settings  Settings and proofs\n" +
    "/admin_all  Full list in one message",

  withdraw:
    "🏧 WITHDRAWALS AND FUNDS\n\n" +
    "/pending\nShows requests with Paid and Reject buttons\n\n" +
    "/reject 12 reason\nRejects #12 and refunds the user\n\n" +
    "/addfunds 123456789 500 note\nAdds ₦500 to a user\n\n" +
    "/deduct 123456789 200 note\nRemoves ₦200 from a user",

  tasks:
    "📋 TASKS AND SCREENSHOTS\n\n" +
    "/addtask Title | link | reward | @channel\nClaim task. The @channel is optional. With it the bot checks the join\n\n" +
    "/addshot Title | link | reward\nScreenshot task. You approve each proof\n\n" +
    "/reviews\nScreenshots waiting for you\n\n" +
    "/tasks\nAll tasks with ids\n\n" +
    "/taskon 5  /taskoff 5\nTurn a task on or off\n\n" +
    "/shoton 5  /shotoff 5\nRequire or stop requiring a screenshot",

  users:
    "👤 USERS AND SECURITY\n\n" +
    "/user 123456789\nBalance, tasks, referrals, bank and flags\n\n" +
    "/flagged\nBlocked or risky users\n\n" +
    "/unblock 123456789\nClears the block and whitelists\n\n" +
    "/ban 123456789  /unban 123456789\n\n" +
    "/resetbank 123456789\nLets the user set new bank details\n\n" +
    "/stats\nUsers, balances owed, pending and total paid",

  channels:
    "📢 CHANNELS AND GROUPS\n\n" +
    "/addchannel Title | https://t.me/name | @name\nMust-join channel. Add the bot as admin there first\n\n" +
    "/addgroup Title | https://chat.whatsapp.com/xxxx\nWhatsApp group\n\n" +
    "/channels\nList with ids\n\n" +
    "/setlink 2 | Title | link | @channel\nFill a placeholder row and switch it on\n\n" +
    "/chanon 2  /chanoff 2  /delchannel 2",

  settings:
    "⚙️ SETTINGS AND PROOFS\n\n" +
    "/settings\nShows all values\n\n" +
    "/set referral_bonus 100\nKeys: referral_bonus, daily_bonus, min_withdraw, tasks_to_withdraw, max_accounts_per_ip, max_accounts_per_device, step2_required\n\n" +
    "/setproof https://t.me/channel | @channel\nTurns on payment proof posting\n\n" +
    "/proofoff\nTurns it off\n\n" +
    "/proofs\nSends users the proof channel link",
};

const OWNER_TEXT =
  "👑 OWNER ONLY\n\n" +
  "/broadcast\nThen send or forward your message, preview it and tap Send\n\n" +
  "/addadmin 123456789\n/removeadmin 123456789\n/admins";

export function registerAdminHelp(bot) {
  const show = (key) => async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return;
    let text = SECTIONS[key];
    if (key === "main" && ctx.from.id === OWNER) text += "\n/admin_owner  Owner
