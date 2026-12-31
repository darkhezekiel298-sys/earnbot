import { Bot, InlineKeyboard, Keyboard } from "grammy";
import { sql } from "./db.js";
import { credit } from "./money.js";
import { verifyUrl } from "./verify.js";
import { register } from "./features.js";
import { registerProof } from "./proof.js";
import { registerBroadcast } from "./broadcast.js";
import { registerShots } from "./shots.js";
import { registerAdminHelp } from "./adminhelp.js";

export const bot = new Bot(process.env.BOT_TOKEN);

export const naira = (n) =>
  "₦" +
  Number(n).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const menu = new Keyboard()
  .text("💰 Balance").text("👥 Referrals").row()
  .text("🎁 Daily Bonus").text("📋 Tasks").row()
  .text("👤 Profile").text("🏧 Withdraw")
  .resized();

const getLinks = (step) =>
  sql`SELECT * FROM promo_links WHERE step=${step} AND active ORDER BY id`;

async function getSetting(key, def) {
  const r = await sql`SELECT value FROM settings WHERE key=${key}`;
  return r.length ? r[0].value : def;
}

async function step1Done(id) {
  const r = await sql`SELECT step1_done FROM user_steps WHERE user_id=${id}`;
  return r.length > 0 && r[0].step1_done;
}

async function isVerified(id) {
  const r = await sql`SELECT verified FROM users WHERE id=${id}`;
  return r.length > 0 && r[0].verified;
}

async function sendVerify(ctx) {
  const kb = new InlineKeyboard().url("🔐 Verify now", verifyUrl(ctx.from.id));
  await ctx.reply(
    "🔐 One quick step: tap Verify (2 seconds, no captcha). You need it to claim bonuses and withdraw.",
    { reply_markup: kb }
  );
}

async function sendJoin(ctx) {
  const chans = await getLinks(1);
  if (!chans.length) return finishStep1(ctx);
  const kb = new InlineKeyboard();
  chans.forEach((c) => kb.url("📢 Join " + c.title, c.link).row());
  kb.text("✅ I've joined", "check1");
  await ctx.reply(
    "👋 Welcome! Join ALL the channels below, then tap ✅ I've joined to unlock the bot.",
    { reply_markup: kb }
  );
}

async function missingChannels(ctx, chans) {
  const missing = [];
  for (const c of chans) {
    try {
      const m = await ctx.api.getChatMember(c.chat_id, ctx.from.id);
      const ok =
        ["member", "administrator", "creator"].includes(m.status) ||
        (m.status === "restricted" && m.is_member);
      if (!ok) missing.push(c);
    } catch {
      missing.push(c);
    }
  }
  return missing;
}

// Pays the upline once, after the new user completes their first task.
export async function rewardReferral(ctx, id) {
  const r = await sql`UPDATE referrals SET rewarded = true
                      WHERE referred_id=${id} AND NOT rewarded
                      RETURNING referrer_id`;
  if (!r.length) return;
  const bonus = Number(await getSetting("referral_bonus", "50"));
  await credit(r[0].referrer_id, bonus, "referral", "Referral bonus (user " + id + ")");
  try {
    await ctx.api.sendMessage(
      r[0].referrer_id,
      `🎉 New referral! You earned ${naira(bonus)}.`
    );
  } catch {}
}

async function finishStep1(ctx) {
  await sql`INSERT INTO user_steps (user_id, step1_done) VALUES (${ctx.from.id}, true)
            ON CONFLICT (user_id) DO UPDATE SET step1_done = true`;
  await sendWhatsApp(ctx);
}

async function sendWhatsApp(ctx) {
  const done = await sql`SELECT step2_done FROM user_steps WHERE user_id=${ctx.from.id}`;
  const groups = await getLinks(2);
  if (!groups.length || (done[0] && done[0].step2_done)) return showMenu(ctx);
  const required = (await getSetting("step2_required", "false")) === "true";
  const kb = new InlineKeyboard();
  groups.forEach((g) => kb.url("💬 Join " + g.title, g.link).row());
  kb.text("✅ I've joined", "wa_done");
  if (!required) kb.text("⏭ Skip", "wa_skip");
  await ctx.reply(
    "✅ Channels verified!\n\nNow join our WhatsApp group(s)" +
      (required ? "." : " (optional).") +
      " Then tap ✅ I've joined.",
    { reply_markup: kb }
  );
}

async function showMenu(ctx) {
  await ctx.reply("🏠 Main menu", { reply_markup: menu });
  if (!(await isVerified(ctx.from.id))) await sendVerify(ctx);
}

// Block banned users
bot.use(async (ctx, next) => {
  if (!ctx.from) return;
  const u = await sql`SELECT banned FROM users WHERE id=${ctx.from.id}`;
  if (u.length && u[0].banned) return;
  return next();
});

bot.command("start", async (ctx) => {
  const id = ctx.from.id;
  const ref = Number(ctx.match) || null;
  const ins = await sql`
    INSERT INTO users (id, username, first_name)
    VALUES (${id}, ${ctx.from.username ?? null}, ${ctx.from.first_name ?? null})
    ON CONFLICT (id) DO UPDATE SET
      username = EXCLUDED.username,
      first_name = EXCLUDED.first_name,
      last_seen_at = now()
    RETURNING (xmax = 0) AS is_new`;
  if (ins[0].is_new && ref && ref !== id) {
    const r = await sql`SELECT id FROM users WHERE id=${ref}`;
    if (r.length) {
      await sql`UPDATE users SET referred_by=${ref} WHERE id=${id}`;
      await sql`INSERT INTO referrals (referrer_id, referred_id)
                VALUES (${ref}, ${id}) ON CONFLICT DO NOTHING`;
    }
  }
  await sql`INSERT INTO user_steps (user_id) VALUES (${id}) ON CONFLICT DO NOTHING`;
  if (await step1Done(id)) return showMenu(ctx);
  await sendJoin(ctx);
});

bot.command("verify", async (ctx) => {
  if (await isVerified(ctx.from.id)) return ctx.reply("✅ You are already verified.");
  await sendVerify(ctx);
});

bot.callbackQuery("check1", async (ctx) => {
  const chans = await getLinks(1);
  const missing = await missingChannels(ctx, chans);
  if (missing.length) {
    await ctx.answerCallbackQuery({
      text: "❌ You haven't joined: " + missing.map((c) => c.title).join(", "),
      show_alert: true,
    });
    return;
  }
  await ctx.answerCallbackQuery({ text: "✅ Verified!" });
  await finishStep1(ctx);
});

bot.callbackQuery("wa_done", async (ctx) => {
  await sql`UPDATE user_steps SET step2_done=true WHERE user_id=${ctx.from.id}`;
  await ctx.answerCallbackQuery({ text: "✅ Thanks!" });
  await showMenu(ctx);
});

bot.callbackQuery("wa_skip", async (ctx) => {
  const required = (await getSetting("step2_required", "false")) === "true";
  if (required) {
    return ctx.answerCallbackQuery({
      text: "WhatsApp is required. Please join first.",
      show_alert: true,
    });
  }
  await ctx.answerCallbackQuery();
  await showMenu(ctx);
});

// Lock the menu until channels are joined
async function gate(ctx, next) {
  if (!(await step1Done(ctx.from.id))) return sendJoin(ctx);
  return next();
}

bot.hears("💰 Balance", gate, async (ctx) => {
  const u = await sql`SELECT balance FROM users WHERE id=${ctx.from.id}`;
  await ctx.reply("💰 Balance: " + naira(u[0].balance));
});

bot.hears("👤 Profile", gate, async (ctx) => {
  const u = await sql`SELECT username, first_name, balance, verified, bank_name,
                      account_number, account_name FROM users WHERE id=${ctx.from.id}`;
  const x = u[0];
  await ctx.reply(
    `👤 Profile\n\nName: ${x.username ? "@" + x.username : x.first_name}\n` +
      `ID: ${ctx.from.id}\nBalance: ${naira(x.balance)}\n` +
      `Verified: ${x.verified ? "✅ Yes" : "❌ No (use /verify)"}\n` +
      (x.account_number
        ? `Bank: ${x.bank_name}\nAccount: ${x.account_number}\nName: ${x.account_name}`
        : "Bank: not set")
  );
});

bot.hears("👥 Referrals", gate, async (ctx) => {
  const id = ctx.from.id;
  const bonus = Number(await getSetting("referral_bonus", "50"));
  const c = await sql`SELECT COUNT(*)::int AS total,
                      COUNT(*) FILTER (WHERE rewarded)::int AS done
                      FROM referrals WHERE referrer_id=${id}`;
  const e = await sql`SELECT COALESCE(SUM(amount),0) AS s FROM ledger
                      WHERE user_id=${id} AND type='referral'`;
  const link = `https://t.me/${ctx.me.username}?start=${id}`;
  await ctx.reply(
    `👥 Referrals\n\nEarn ${naira(bonus)} for every friend who joins the channels and completes a task.\n\n` +
      `Your link:\n${link}\n\n` +
      `Invited: ${c[0].total}\nCompleted: ${c[0].done}\nEarned: ${naira(e[0].s)}`
  );
});

bot.hears("🎁 Daily Bonus", gate, async (ctx) => {
  const id = ctx.from.id;
  if (!(await isVerified(id))) return sendVerify(ctx);

  const claim = await sql`
    UPDATE users SET last_daily = now(),
      streak = CASE WHEN last_daily IS NOT NULL
                    AND last_daily > now() - interval '48 hours'
               THEN streak + 1 ELSE 1 END
    WHERE id=${id}
      AND (last_daily IS NULL OR last_daily <= now() - interval '24 hours')
    RETURNING streak`;

  if (!claim.length) {
    const t = await sql`SELECT EXTRACT(EPOCH FROM
      (last_daily + interval '24 hours' - now()))::int AS s
      FROM users WHERE id=${id}`;
    const s = Math.max(t[0].s, 0);
    return ctx.reply(
      `⏳ Already claimed. Come back in ${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m.`
    );
  }

  const streak = claim[0].streak;
  const base = Number(await getSetting("daily_bonus", "10"));
  const bonus = base + (Math.min(streak, 7) - 1);
  const bal = await credit(id, bonus, "daily", "Daily bonus, day " + streak);
  await ctx.reply(
    `🎁 Daily bonus: ${naira(bonus)}\n🔥 Streak: ${streak} day${streak > 1 ? "s" : ""}\n💰 Balance: ${naira(bal)}`
  );
});

// Admin help (must stay ABOVE register so it replaces the old /admin list)
registerAdminHelp(bot);

// Broadcast (must stay ABOVE register)
registerBroadcast(bot);

// Payment proof channel (must stay ABOVE register)
registerProof(bot, { naira });

// Screenshot tasks (must stay ABOVE register)
registerShots(bot, { gate, naira, rewardReferral, isVerified, step1Done });

// Tasks, Withdraw, bank details and all admin commands
register(bot, { gate, naira, rewardReferral, isVerified, sendVerify, getSetting, step1Done });

bot.catch((err) => console.error("Bot error:", err));
