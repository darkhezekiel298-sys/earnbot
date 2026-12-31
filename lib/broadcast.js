import { InlineKeyboard } from "grammy";
import { sql } from "./db.js";

const OWNER = Number(process.env.ADMIN_TELEGRAM_ID);

const setState = (id, state, data = {}) =>
  sql`INSERT INTO user_state (user_id, state, data)
      VALUES (${id}, ${state}, ${JSON.stringify(data)}::jsonb)
      ON CONFLICT (user_id) DO UPDATE
      SET state = EXCLUDED.state, data = EXCLUDED.data, updated_at = now()`;

const getState = async (id) => {
  const r = await sql`SELECT state, data FROM user_state WHERE user_id=${id}`;
  return r[0] || null;
};

const clearState = (id) => sql`DELETE FROM user_state WHERE user_id=${id}`;

export function registerBroadcast(bot) {
  // Step 1: owner types /broadcast
  bot.command("broadcast", async (ctx) => {
    if (ctx.from.id !== OWNER) return;
    await setState(OWNER, "bc_wait");
    await ctx.reply(
      "📢 Broadcast\n\nNow send or forward the message you want everyone to receive (text, photo, video or file).\n\nSend /cancel to stop."
    );
  });

  // Step 2: owner sends or forwards the message
  bot.on("message", async (ctx, next) => {
    if (ctx.from.id !== OWNER) return next();
    if (ctx.message.text && ctx.message.text.startsWith("/")) return next();
    const s = await getState(OWNER);
    if (!s || s.state !== "bc_wait") return next();

    const data = { chat: ctx.chat.id, msg: ctx.message.message_id, last: 0, sent: 0, failed: 0 };
    await setState(OWNER, "bc_ready", data);

    await ctx.reply("👇 Preview of what users will receive:");
    try {
      await ctx.api.copyMessage(ctx.chat.id, ctx.chat.id, ctx.message.message_id);
    } catch {
      await clearState(OWNER);
      return ctx.reply("❌ I can't copy that kind of message. Try sending text, a photo or a video.");
    }
    const total = (await sql`SELECT COUNT(*)::int AS n FROM users WHERE NOT banned`)[0].n;
    const kb = new InlineKeyboard()
      .text("✅ Send to all", "bc_go")
      .text("❌ Cancel", "bc_cancel");
    await ctx.reply(`Send this to ${total} users?`, { reply_markup: kb });
  });

  bot.callbackQuery("bc_cancel", async (ctx) => {
    if (ctx.from.id !== OWNER) return ctx.answerCallbackQuery();
    await clearState(OWNER);
    await ctx.answerCallbackQuery({ text: "Cancelled" });
    try { await ctx.editMessageText("❌ Broadcast cancelled."); } catch {}
  });

  // Step 3: send (can continue in rounds to avoid Vercel's time limit)
  bot.callbackQuery("bc_go", async (ctx) => {
    if (ctx.from.id !== OWNER) return ctx.answerCallbackQuery();
    const s = await getState(OWNER);
    if (!s || !["bc_ready", "bc_sending"].includes(s.state))
      return ctx.answerCallbackQuery({ text: "Nothing to send. Use /broadcast again.", show_alert: true });
    await ctx.answerCallbackQuery({ text: "Sending..." });

    const d = s.data;
    const start = Date.now();
    let finished = false;

    while (Date.now() - start < 7000) {
      const users = await sql`SELECT id FROM users
                              WHERE NOT banned AND id > ${d.last}
                              ORDER BY id LIMIT 25`;
      if (!users.length) { finished = true; break; }
      const res = await Promise.allSettled(
        users.map((u) => ctx.api.copyMessage(u.id, d.chat, d.msg))
      );
      d.sent += res.filter((r) => r.status === "fulfilled").length;
      d.failed += res.filter((r) => r.status === "rejected").length;
      d.last = users[users.length - 1].id;
      await new Promise((r) => setTimeout(r, 1000));
    }

    if (finished) {
      await clearState(OWNER);
      await sql`INSERT INTO admin_logs (admin_id, action, details)
                VALUES (${OWNER}, 'broadcast', ${`sent ${d.sent}, failed ${d.failed}`})`;
      try {
        await ctx.editMessageText(
          `✅ Broadcast finished.\nDelivered: ${d.sent}\nFailed (blocked the bot): ${d.failed}`
        );
      } catch {}
      return;
    }

    await setState(OWNER, "bc_sending", d);
    const kb = new InlineKeyboard().text("▶️ Continue sending", "bc_go").text("❌ Stop", "bc_cancel");
    try {
      await ctx.editMessageText(
        `⏳ Sending...\nDelivered so far: ${d.sent}\nFailed: ${d.failed}\n\nTap Continue to send to the rest.`,
        { reply_markup: kb }
      );
    } catch {}
  });
}
