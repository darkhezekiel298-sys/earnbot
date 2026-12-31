import { InlineKeyboard } from "grammy";
import { sql } from "./db.js";

const OWNER = Number(process.env.ADMIN_TELEGRAM_ID);

async function isAdmin(id) {
  if (id === OWNER) return true;
  const r = await sql`SELECT 1 FROM admins WHERE user_id=${id}`;
  return r.length > 0;
}

async function val(key) {
  const r = await sql`SELECT value FROM settings WHERE key=${key}`;
  return r.length ? r[0].value : "";
}

export function registerProof(bot, { naira }) {
  // Runs the normal Paid handler first, then posts the proof once
  bot.callbackQuery(/^wd_paid:(\d+)$/, async (ctx, next) => {
    await next();
    try {
      if (!(await isAdmin(ctx.from.id))) return;
      const chat = await val("proof_chat");
      if (!chat) return;
      const id = Number(ctx.match[1]);
      const r = await sql`
        UPDATE withdrawals SET proof_posted = true
        WHERE id=${id} AND status='paid' AND NOT proof_posted
        RETURNING user_id, amount, bank_name, account_number, processed_at`;
      if (!r.length) return;
      const w = r[0];
      const u = (await sql`SELECT username, first_name FROM users WHERE id=${w.user_id}`)[0] || {};
      const who = u.username
        ? u.username.slice(0, 2) + "***"
        : (u.first_name || "User").slice(0, 1) + "***";
      const kb = new InlineKeyboard().url("💸 Start earning", `https://t.me/${ctx.me.username}`);
      await ctx.api.sendMessage(
        chat,
        `✅ PAYMENT SENT\n\n` +
          `User: ${who}\n` +
          `Amount: ${naira(w.amount)}\n` +
          `Bank: ${w.bank_name}\n` +
          `Account: ******${String(w.account_number).slice(-4)}\n` +
          `Ref: #${id}\n` +
          `Date: ${new Date(w.processed_at).toISOString().slice(0, 10)}`,
        { reply_markup: kb }
      );
    } catch (e) {
      console.error("proof post error:", e);
    }
  });

  bot.command("setproof", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return;
    const [link, chat] = ctx.match.split("|").map((x) => x.trim());
    if (!/^https?:\/\/\S+$/i.test(link || "") || !/^@\w+$/.test(chat || ""))
      return ctx.reply(
        "Usage:\n/setproof https://t.me/yourchannel | @yourchannel\n\nAdd the bot as admin (with permission to post) in that channel first."
      );
    try {
      await ctx.api.sendMessage(chat, "✅ Payment proof channel connected.");
    } catch {
      return ctx.reply("❌ I can't post there. Add me as admin in that channel with permission to post messages, then try again.");
    }
    await sql`INSERT INTO settings (key,value) VALUES ('proof_link',${link}) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`;
    await sql`INSERT INTO settings (key,value) VALUES ('proof_chat',${chat}) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`;
    await ctx.reply(`✅ Proofs will now be posted to ${chat}.`);
  });

  bot.command("proofoff", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return;
    await sql`UPDATE settings SET value='' WHERE key='proof_chat'`;
    await ctx.reply("✅ Proof posting is OFF. Use /setproof to turn it on again.");
  });

  bot.command("proofs", async (ctx) => {
    const link = await val("proof_link");
    if (!link) return ctx.reply("Payment proofs are coming soon.");
    await ctx.reply("📢 See real payments to our users:", {
      reply_markup: new InlineKeyboard().url("✅ Payment Proofs", link),
    });
  });
}
