import { InlineKeyboard } from "grammy";
import { sql } from "./db.js";
import { credit } from "./money.js";

const OWNER = Number(process.env.ADMIN_TELEGRAM_ID);

const BANKS = [
  "OPay", "Palmpay", "Kuda", "Moniepoint", "GTBank", "Access Bank",
  "Zenith Bank", "UBA", "First Bank", "Fidelity Bank", "Sterling Bank", "Wema Bank",
];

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

const isAdmin = async (id) => {
  if (id === OWNER) return true;
  const r = await sql`SELECT 1 FROM admins WHERE user_id=${id}`;
  return r.length > 0;
};
const adminOnly = async (ctx, next) => {
  if (await isAdmin(ctx.from.id)) return next();
};
const ownerOnly = async (ctx, next) => {
  if (ctx.from.id === OWNER) return next();
};
const log = (ctx, action, details) =>
  sql`INSERT INTO admin_logs (admin_id, action, details)
      VALUES (${ctx.from.id}, ${action}, ${String(details || "")})`;
const parts = (s) => s.split("|").map((x) => x.trim());
const isUrl = (s) => /^https?:\/\/\S+$/i.test(s || "");

function wdError(e) {
  const m = String(e?.message || e);
  if (m.includes("TASK_REQUIRED")) return "📋 Complete the required task(s) first (tap 📋 Tasks), then try again.";
  if (m.includes("NOT_VERIFIED")) return "🔐 Verify your account first (/verify).";
  if (m.includes("WITHDRAW_BLOCKED")) return "⛔ Your withdrawals are on hold for review. Please contact support.";
  if (m.includes("ACCOUNT_BANNED")) return "⛔ Your account is restricted.";
  if (m.includes("BANK_NOT_VERIFIED")) return "🏦 Set your bank details first.";
  if (m.includes("uq_one_pending") || m.includes("duplicate key"))
    return "⏳ You already have a pending withdrawal.";
  console.error("withdraw error:", e);
  return "Something went wrong. Please try again later.";
}

export function register(bot, d) {
  const { gate, naira, rewardReferral, isVerified, sendVerify, getSetting, step1Done } = d;

  /* ================= USER: TASKS ================= */
  bot.hears("📋 Tasks", gate, async (ctx) => {
    const id = ctx.from.id;
    await clearState(id);
    const rows = await sql`
      SELECT t.* FROM tasks t
      WHERE t.active AND NOT EXISTS
        (SELECT 1 FROM task_completions c WHERE c.task_id = t.id AND c.user_id = ${id})
      ORDER BY t.id LIMIT 10`;
    const n = await sql`SELECT COUNT(*)::int AS n FROM task_completions WHERE user_id=${id}`;
    if (!rows.length)
      return ctx.reply(`📋 No new tasks right now. Check back soon!\nTasks completed: ${n[0].n}`);
    await ctx.reply(
      `📋 Tasks (completed: ${n[0].n})\nOpen the link, finish the task, then tap ✅ Claim.`
    );
    for (const t of rows) {
      const kb = new InlineKeyboard();
      if (t.link) kb.url("🔗 Open", t.link);
      kb.text("✅ Claim", "claim:" + t.id);
      await ctx.reply(`${t.title}\nReward: ${naira(t.reward)}`, { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^claim:(\d+)$/, async (ctx) => {
    const id = ctx.from.id;
    const tid = Number(ctx.match[1]);
    if (!(await step1Done(id)))
      return ctx.answerCallbackQuery({ text: "Join the channels first (/start).", show_alert: true });
    if (!(await isVerified(id)))
      return ctx.answerCallbackQuery({ text: "🔐 Verify first: send /verify", show_alert: true });

    const t = (await sql`SELECT * FROM tasks WHERE id=${tid} AND active`)[0];
    if (!t) return ctx.answerCallbackQuery({ text: "This task is no longer available.", show_alert: true });

    if (t.chat_id) {
      try {
        const m = await ctx.api.getChatMember(t.chat_id, id);
        const ok =
          ["member", "administrator", "creator"].includes(m.status) ||
          (m.status === "restricted" && m.is_member);
        if (!ok) throw new Error("no");
      } catch {
        return ctx.answerCallbackQuery({ text: "❌ You haven't completed this task yet.", show_alert: true });
      }
    }

    const ins = await sql`INSERT INTO task_completions (user_id, task_id)
                          VALUES (${id}, ${tid}) ON CONFLICT DO NOTHING RETURNING task_id`;
    if (!ins.length)
      return ctx.answerCallbackQuery({ text: "You already claimed this task.", show_alert: true });

    const bal = await credit(id, t.reward, "task", "Task: " + t.title);
    const n = await sql`SELECT COUNT(*)::int AS n FROM task_completions WHERE user_id=${id}`;
    if (n[0].n === 1) await rewardReferral(ctx, id);

    await ctx.answerCallbackQuery({ text: "✅ Task completed!" });
    try {
      await ctx.editMessageText(`✅ ${t.title}\n+${naira(t.reward)} added\n💰 Balance: ${naira(bal)}`);
    } catch {}
  });

  /* ================= USER: BANK DETAILS ================= */
  async function startBank(ctx) {
    await setState(ctx.from.id, "bank_pick");
    const kb = new InlineKeyboard();
    BANKS.forEach((b, i) => {
      kb.text(b, "bk:" + i);
      if (i % 2 === 1) kb.row();
    });
    kb.row().text("Other bank", "bk:other");
    await ctx.reply("🏦 Choose your bank:", { reply_markup: kb });
  }

  bot.callbackQuery(/^bk:(\d+|other)$/, async (ctx) => {
    const v = ctx.match[1];
    await ctx.answerCallbackQuery();
    if (v === "other") {
      await setState(ctx.from.id, "bank_other");
      return ctx.reply("Type your bank name:");
    }
    const bank = BANKS[Number(v)];
    if (!bank) return;
    await setState(ctx.from.id, "bank_acct", { bank });
    await ctx.reply(`Bank: ${bank}\n\nType your 10-digit account number:`);
  });

  bot.callbackQuery("bank_change", async (ctx) => {
    const u = (await sql`SELECT bank_set_at FROM users WHERE id=${ctx.from.id}`)[0];
    const locked =
      u?.bank_set_at && Date.now() - new Date(u.bank_set_at).getTime() < 30 * 86400000;
    if (locked && !(await isAdmin(ctx.from.id)))
      return ctx.answerCallbackQuery({
        text: "Bank details are locked for 30 days. Contact admin to change them.",
        show_alert: true,
      });
    await ctx.answerCallbackQuery();
    await startBank(ctx);
  });

  bot.callbackQuery("bank_redo", async (ctx) => {
    await ctx.answerCallbackQuery();
    await startBank(ctx);
  });

  bot.callbackQuery("bank_ok", async (ctx) => {
    const s = await getState(ctx.from.id);
    if (!s || s.state !== "bank_confirm")
      return ctx.answerCallbackQuery({ text: "Session expired. Tap 🏧 Withdraw again.", show_alert: true });
    const { bank, acct, name } = s.data;
    try {
      await sql`UPDATE users SET bank_name=${bank}, account_number=${acct},
                account_name=${name}, bank_verified=true, bank_set_at=now()
                WHERE id=${ctx.from.id}`;
    } catch (e) {
      await ctx.answerCallbackQuery();
      const m = String(e?.message || e);
      if (m.includes("uq_users_bank") || m.includes("duplicate key"))
        return ctx.reply("❌ This bank account is already linked to another user.");
      console.error(e);
      return ctx.reply("Something went wrong. Try again.");
    }
    await clearState(ctx.from.id);
    await ctx.answerCallbackQuery({ text: "✅ Saved!" });
    try {
      await ctx.editMessageText(`✅ Bank details saved\n\n${bank}\n${acct}\n${name}\n\nTap 🏧 Withdraw to continue.`);
    } catch {}
  });

  /* ================= USER: WITHDRAW ================= */
  bot.hears("🏧 Withdraw", gate, async (ctx) => {
    const id = ctx.from.id;
    await clearState(id);
    if (!(await isVerified(id))) return sendVerify(ctx);

    const u = (await sql`SELECT balance, bank_name, account_number, account_name,
                         bank_verified, withdraw_blocked, whitelisted
                         FROM users WHERE id=${id}`)[0];
    if (!u.bank_verified) return startBank(ctx);
    if (u.withdraw_blocked && !u.whitelisted)
      return ctx.reply("⛔ Your withdrawals are on hold for review. Please contact support.");

    const p = await sql`SELECT id FROM withdrawals WHERE user_id=${id} AND status='pending'`;
    if (p.length) return ctx.reply(`⏳ You already have a pending withdrawal (#${p[0].id}). Please wait for it to be paid.`);

    const need = Number(await getSetting("tasks_to_withdraw", "1"));
    const done = (await sql`SELECT COUNT(*)::int AS n FROM task_completions WHERE user_id=${id}`)[0].n;
    if (done < need && !u.whitelisted)
      return ctx.reply(`📋 Complete at least ${need} task(s) before withdrawing.\nYou have completed ${done}. Tap 📋 Tasks.`);

    const min = Number(await getSetting("min_withdraw", "1000"));
    if (Number(u.balance) < min)
      return ctx.reply(`💰 Balance: ${naira(u.balance)}\nMinimum withdrawal: ${naira(min)}\nKeep earning!`);

    await setState(id, "wd_amount");
    const kb = new InlineKeyboard().text("✏️ Change bank", "bank_change");
    await ctx.reply(
      `🏧 Withdraw\n\nBalance: ${naira(u.balance)}\nMinimum: ${naira(min)}\n\n` +
        `Pay to:\n${u.bank_name}\n${u.account_number}\n${u.account_name}\n\n` +
        `Type the amount you want to withdraw (or /cancel):`,
      { reply_markup: kb }
    );
  });

  bot.command("cancel", async (ctx) => {
    await clearState(ctx.from.id);
    await ctx.reply("Cancelled.");
  });

  /* ================= ADMIN ================= */
  bot.command("admin", adminOnly, (ctx) =>
    ctx.reply(
      "🛠 ADMIN COMMANDS\n\n" +
        "WITHDRAWALS\n/pending\n/reject <id> <reason>\n\n" +
        "FUNDS\n/addfunds <userId> <amount> [note]\n/deduct <userId> <amount> [note]\n\n" +
        "USERS\n/user <id>\n/flagged\n/unblock <id>\n/ban <id>\n/unban <id>\n/resetbank <id>\n/stats\n\n" +
        "TASKS\n/addtask Title | link | reward | @channel(optional)\n/tasks\n/taskon <id>\n/taskoff <id>\n\n" +
        "CHANNELS / GROUPS\n/addchannel Title | link | @channel\n/addgroup Title | whatsapp link\n/channels\n/setlink <id> | Title | link | @channel(optional)\n/chanon <id>\n/chanoff <id>\n/delchannel <id>\n\n" +
        "SETTINGS\n/settings\n/set <key> <value>\n\n" +
        "OWNER ONLY\n/broadcast <message>\n/addadmin <id>\n/removeadmin <id>\n/admins"
    )
  );

  // ----- Withdrawals -----
  bot.command("pending", adminOnly, async (ctx) => {
    const rows = await sql`
      SELECT w.*, u.username, u.first_name FROM withdrawals w
      JOIN users u ON u.id = w.user_id
      WHERE w.status='pending' ORDER BY w.id LIMIT 15`;
    if (!rows.length) return ctx.reply("✅ No pending withdrawals.");
    for (const w of rows) {
      const kb = new InlineKeyboard()
        .text("✅ Paid", "wd_paid:" + w.id)
        .text("❌ Reject", "wd_rej:" + w.id);
      await ctx.reply(
        `#${w.id} | ${w.username ? "@" + w.username : w.first_name} (${w.user_id})\n` +
          `${naira(w.amount)}\n${w.bank_name} | ${w.account_number}\n${w.account_name}`,
        { reply_markup: kb }
      );
    }
  });

  async function rejectWd(ctx, id, reason) {
    const r = await sql`
      WITH w AS (
        UPDATE withdrawals SET status='rejected', note=${reason}::text, processed_at=now()
        WHERE id=${id} AND status='pending' RETURNING user_id, amount
      ),
      u AS (
        UPDATE users SET balance = users.balance + w.amount FROM w
        WHERE users.id = w.user_id
        RETURNING users.id AS uid, users.balance AS bal, w.amount AS amt
      )
      INSERT INTO ledger (user_id, amount, type, balance_after, note)
      SELECT uid, amt, 'refund', bal, ${"Withdrawal #" + id + " rejected"}::text FROM u
      RETURNING user_id, amount`;
    if (!r.length) return null;
    await log(ctx, "reject_withdrawal", `#${id} ${reason}`);
    try {
      await ctx.api.sendMessage(
        r[0].user_id,
        `❌ Your withdrawal #${id} was rejected.\nReason: ${reason}\n${naira(r[0].amount)} was refunded to your balance.`
      );
    } catch {}
    return r[0];
  }

  bot.callbackQuery(/^wd_paid:(\d+)$/, adminOnly, async (ctx) => {
    const id = Number(ctx.match[1]);
    const r = await sql`UPDATE withdrawals SET status='paid', processed_at=now()
                        WHERE id=${id} AND status='pending' RETURNING user_id, amount`;
    if (!r.length) return ctx.answerCallbackQuery({ text: "Already processed.", show_alert: true });
    await log(ctx, "paid_withdrawal", `#${id}`);
    try {
      await ctx.api.sendMessage(r[0].user_id, `✅ Your withdrawal #${id} of ${naira(r[0].amount)} has been paid. Check your bank.`);
    } catch {}
    await ctx.answerCallbackQuery({ text: "Marked as paid" });
    try {
      await ctx.editMessageText(ctx.callbackQuery.message.text + "\n\n✅ PAID");
    } catch {}
  });

  bot.callbackQuery(/^wd_rej:(\d+)$/, adminOnly, async (ctx) => {
    const id = Number(ctx.match[1]);
    const r = await rejectWd(ctx, id, "Please check your bank details and try again");
    if (!r) return ctx.answerCallbackQuery({ text: "Already processed.", show_alert: true });
    await ctx.answerCallbackQuery({ text: "Rejected and refunded" });
    try {
      await ctx.editMessageText(ctx.callbackQuery.message.text + "\n\n❌ REJECTED (refunded)");
    } catch {}
  });

  bot.command("reject", adminOnly, async (ctx) => {
    const [idStr, ...rest] = ctx.match.trim().split(/\s+/);
    const id = Number(idStr);
    if (!id) return ctx.reply("Usage: /reject <id> <reason>");
    const r = await rejectWd(ctx, id, rest.join(" ") || "Please check your bank details");
    await ctx.reply(r ? `❌ #${id} rejected and refunded.` : "Not found or already processed.");
  });

  // ----- Funds -----
  bot.command("addfunds", adminOnly, async (ctx) => {
    const [u, a, ...n] = ctx.match.trim().split(/\s+/);
    const uid = Number(u), amt = Number(a);
    if (!uid || !(amt > 0)) return ctx.reply("Usage: /addfunds <userId> <amount> [note]");
    const note = "Admin credit" + (n.length ? ": " + n.join(" ") : "");
    const bal = await credit(uid, amt, "admin_add", note);
    if (bal === null) return ctx.reply("User not found.");
    await log(ctx, "addfunds", `${uid} +${amt} ${note}`);
    try { await ctx.api.sendMessage(uid, `💰 ${naira(amt)} was added to your balance.`); } catch {}
    await ctx.reply(`✅ Added ${naira(amt)} to ${uid}. New balance: ${naira(bal)}`);
  });

  bot.command("deduct", adminOnly, async (ctx) => {
    const [u, a, ...n] = ctx.match.trim().split(/\s+/);
    const uid = Number(u), amt = Number(a);
    if (!uid || !(amt > 0)) return ctx.reply("Usage: /deduct <userId> <amount> [note]");
    const note = "Admin deduction" + (n.length ? ": " + n.join(" ") : "");
    const r = await sql`
      WITH x AS (
        UPDATE users SET balance = balance - ${amt}::numeric
        WHERE id=${uid}::bigint AND balance >= ${amt}::numeric RETURNING balance
      )
      INSERT INTO ledger (user_id, amount, type, balance_after, note)
      SELECT ${uid}::bigint, ${-amt}::numeric, 'admin_deduct', balance, ${note}::text FROM x
      RETURNING balance_after`;
    if (!r.length) return ctx.reply("User not found or balance too low.");
    await log(ctx, "deduct", `${uid} -${amt} ${note}`);
    await ctx.reply(`✅ Deducted ${naira(amt)} from ${uid}. New balance: ${naira(r[0].balance_after)}`);
  });

  // ----- Users -----
  bot.command("user", adminOnly, async (ctx) => {
    const id = Number(ctx.match.trim());
    if (!id) return ctx.reply("Usage: /user <id>");
    const r = await sql`
      SELECT u.*,
        (SELECT COUNT(*)::int FROM task_completions WHERE user_id=u.id) AS tasks,
        (SELECT COUNT(*)::int FROM referrals WHERE referrer_id=u.id) AS refs,
        (SELECT COUNT(DISTINCT ip)::int FROM user_ips WHERE user_id=u.id) AS ips
      FROM users u WHERE u.id=${id}`;
    if (!r.length) return ctx.reply("User not found.");
    const x = r[0];
    await ctx.reply(
      `👤 ${x.username ? "@" + x.username : x.first_name} (${x.id})\n` +
        `Balance: ${naira(x.balance)}\nVerified: ${x.verified ? "yes" : "no"}\n` +
        `Banned: ${x.banned ? "YES" : "no"}\nWithdraw blocked: ${x.withdraw_blocked ? "YES (" + x.block_reason + ")" : "no"}\n` +
        `Whitelisted: ${x.whitelisted ? "yes" : "no"}\nRisk: ${x.risk_score}\n` +
        `Tasks: ${x.tasks} | Referrals: ${x.refs} | IPs: ${x.ips}\n` +
        `Bank: ${x.account_number ? `${x.bank_name} ${x.account_number} ${x.account_name}` : "not set"}`
    );
  });

  bot.command("flagged", adminOnly, async (ctx) => {
    const r = await sql`SELECT * FROM flagged_users LIMIT 20`;
    if (!r.length) return ctx.reply("✅ No flagged users.");
    await ctx.reply(
      r.map((x) =>
        `${x.id} ${x.username ? "@" + x.username : x.first_name} | ${naira(x.balance)} | risk ${x.risk_score}\n${x.withdraw_blocked ? "⛔ " + x.block_reason : "watch"}${x.whitelisted ? " (whitelisted)" : ""}`
      ).join("\n\n") + "\n\nUse /unblock <id> to clear a genuine user."
    );
  });

  bot.command("unblock", adminOnly, async (ctx) => {
    const id = Number(ctx.match.trim());
    if (!id) return ctx.reply("Usage: /unblock <id>");
    const r = await sql`UPDATE users SET withdraw_blocked=false, block_reason=NULL,
                        whitelisted=true, risk_score=0 WHERE id=${id} RETURNING id`;
    if (!r.length) return ctx.reply("User not found.");
    await log(ctx, "unblock", String(id));
    await ctx.reply(`✅ ${id} unblocked and whitelisted.`);
  });

  for (const [cmd, val] of [["ban", true], ["unban", false]]) {
    bot.command(cmd, adminOnly, async (ctx) => {
      const id = Number(ctx.match.trim());
      if (!id) return ctx.reply(`Usage: /${cmd} <id>`);
      if (id === OWNER) return ctx.reply("You can't do that to the owner.");
      const r = await sql`UPDATE users SET banned=${val} WHERE id=${id} RETURNING id`;
      if (!r.length) return ctx.reply("User not found.");
      await log(ctx, cmd, String(id));
      await ctx.reply(`✅ ${id} ${val ? "banned" : "unbanned"}.`);
    });
  }

  bot.command("resetbank", adminOnly, async (ctx) => {
    const id = Number(ctx.match.trim());
    if (!id) return ctx.reply("Usage: /resetbank <id>");
    const r = await sql`UPDATE users SET bank_name=NULL, bank_code=NULL, account_number=NULL,
                        account_name=NULL, bank_verified=false, bank_set_at=NULL
                        WHERE id=${id} RETURNING id`;
    if (!r.length) return ctx.reply("User not found.");
    await log(ctx, "resetbank", String(id));
    try { await ctx.api.sendMessage(id, "🏦 Your bank details were reset. Tap 🏧 Withdraw to set them again."); } catch {}
    await ctx.reply(`✅ Bank details cleared for ${id}.`);
  });

  bot.command("stats", adminOnly, async (ctx) => {
    const a = (await sql`SELECT
      (SELECT COUNT(*) FROM users)::int AS users,
      (SELECT COUNT(*) FROM users WHERE verified)::int AS verified,
      (SELECT COUNT(*) FROM users WHERE withdraw_blocked)::int AS blocked,
      (SELECT COALESCE(SUM(balance),0) FROM users) AS owed,
      (SELECT COUNT(*) FROM withdrawals WHERE status='pending')::int AS pend,
      (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status='pending') AS pendamt,
      (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status='paid') AS paid`)[0];
    await ctx.reply(
      `📊 Stats\nUsers: ${a.users}\nVerified: ${a.verified}\nBlocked: ${a.blocked}\n` +
        `Total user balances: ${naira(a.owed)}\nPending: ${a.pend} (${naira(a.pendamt)})\nTotal paid: ${naira(a.paid)}`
    );
  });

  // ----- Tasks -----
  bot.command("addtask", adminOnly, async (ctx) => {
    const [title, link, reward, chat] = parts(ctx.match);
    const amt = Number(reward);
    if (!title || !isUrl(link) || !(amt > 0))
      return ctx.reply("Usage:\n/addtask Title | https://link | reward | @channel(optional)\n\nAdd @channel only if the bot is admin there. It lets the bot verify the join.");
    const r = await sql`INSERT INTO tasks (title, link, reward, chat_id)
                        VALUES (${title}, ${link}, ${amt}, ${chat || null}) RETURNING id`;
    await log(ctx, "addtask", title);
    await ctx.reply(`✅ Task #${r[0].id} added: ${title} (${naira(amt)})${chat ? "\nVerified join: " + chat : "\n⚠️ No channel set, so it is claimed on trust."}`);
  });

  bot.command("tasks", adminOnly, async (ctx) => {
    const r = await sql`SELECT t.*, (SELECT COUNT(*)::int FROM task_completions c WHERE c.task_id=t.id) AS n
                        FROM tasks t ORDER BY t.id DESC LIMIT 30`;
    if (!r.length) return ctx.reply("No tasks yet. Use /addtask.");
    await ctx.reply(r.map((t) => `#${t.id} ${t.active ? "🟢" : "⚫"} ${t.title} | ${naira(t.reward)} | done ${t.n}${t.chat_id ? " | " + t.chat_id : ""}`).join("\n"));
  });

  for (const [cmd, on] of [["taskon", true], ["taskoff", false]]) {
    bot.command(cmd, adminOnly, async (ctx) => {
      const id = Number(ctx.match.trim());
      if (!id) return ctx.reply(`Usage: /${cmd} <id>`);
      const r = await sql`UPDATE tasks SET active=${on} WHERE id=${id} RETURNING id`;
      await ctx.reply(r.length ? `✅ Task #${id} ${on ? "on" : "off"}.` : "Task not found.");
    });
  }

  // ----- Channels / WhatsApp groups -----
  bot.command("addchannel", adminOnly, async (ctx) => {
    const [title, link, chat] = parts(ctx.match);
    if (!title || !isUrl(link) || !/^@\w+$/.test(chat || ""))
      return ctx.reply("Usage: /addchannel Title | https://t.me/name | @name\nAdd the bot as admin in that channel first.");
    const r = await sql`INSERT INTO promo_links (platform,title,link,chat_id,step,active)
                        VALUES ('telegram',${title},${link},${chat},1,true) RETURNING id`;
    await log(ctx, "addchannel", title);
    await ctx.reply(`✅ Channel #${r[0].id} added and must-join is ON.`);
  });

  bot.command("addgroup", adminOnly, async (ctx) => {
    const [title, link] = parts(ctx.match);
    if (!title || !isUrl(link)) return ctx.reply("Usage: /addgroup Title | https://chat.whatsapp.com/xxxx");
    const r = await sql`INSERT INTO promo_links (platform,title,link,step,active)
                        VALUES ('whatsapp',${title},${link},2,true) RETURNING id`;
    await log(ctx, "addgroup", title);
    await ctx.reply(`✅ WhatsApp group #${r[0].id} added.`);
  });

  bot.command("channels", adminOnly, async (ctx) => {
    const r = await sql`SELECT id, platform, title, link, chat_id, active FROM promo_links ORDER BY id`;
    await ctx.reply(r.map((c) => `#${c.id} ${c.active ? "🟢" : "⚫"} ${c.platform} | ${c.title}\n${c.link}${c.chat_id ? " | " + c.chat_id : ""}`).join("\n\n") || "None.");
  });

  bot.command("setlink", adminOnly, async (ctx) => {
    const [idStr, title, link, chat] = parts(ctx.match);
    const id = Number(idStr);
    if (!id || !title || !isUrl(link))
      return ctx.reply("Usage: /setlink <id> | Title | link | @channel(optional)\nThis updates the row and switches it ON.");
    const r = await sql`UPDATE promo_links SET title=${title}, link=${link},
                        chat_id=COALESCE(${chat || null}, chat_id), active=true
                        WHERE id=${id} RETURNING platform, chat_id`;
    if (!r.length) return ctx.reply("Not found.");
    if (r[0].platform === "telegram" && !r[0].chat_id)
      return ctx.reply("⚠️ Telegram rows need a @channel as the 4th part.");
    await log(ctx, "setlink", `${id} ${title}`);
    await ctx.reply(`✅ #${id} updated and ON.`);
  });

  for (const [cmd, on] of [["chanon", true], ["chanoff", false]]) {
    bot.command(cmd, adminOnly, async (ctx) => {
      const id = Number(ctx.match.trim());
      if (!id) return ctx.reply(`Usage: /${cmd} <id>`);
      const r = await sql`UPDATE promo_links SET active=${on} WHERE id=${id} RETURNING id`;
      await ctx.reply(r.length ? `✅ #${id} ${on ? "ON" : "OFF"}.` : "Not found.");
    });
  }

  bot.command("delchannel", adminOnly, async (ctx) => {
    const id = Number(ctx.match.trim());
    if (!id) return ctx.reply("Usage: /delchannel <id>");
    const r = await sql`DELETE FROM promo_links WHERE id=${id} RETURNING id`;
    await ctx.reply(r.length ? `🗑 #${id} deleted.` : "Not found.");
  });

  // ----- Settings -----
  const SETTING_RULES = {
    referral_bonus: "number",
    daily_bonus: "number",
    min_withdraw: "number",
    tasks_to_withdraw: "int",
    max_accounts_per_ip: "int",
    max_accounts_per_device: "int",
    step2_required: "bool",
  };

  bot.command("settings", adminOnly, async (ctx) => {
    const r = await sql`SELECT key, value FROM settings ORDER BY key`;
    await ctx.reply("⚙️ Settings\n\n" + r.map((s) => `${s.key} = ${s.value}`).join("\n") + "\n\nChange: /set <key> <value>");
  });

  bot.command("set", adminOnly, async (ctx) => {
    const [key, value] = ctx.match.trim().split(/\s+/);
    const rule = SETTING_RULES[key];
    if (!rule || value === undefined)
      return ctx.reply("Usage: /set <key> <value>\nKeys: " + Object.keys(SETTING_RULES).join(", "));
    const ok =
      rule === "bool" ? ["true", "false"].includes(value)
      : rule === "int" ? /^\d+$/.test(value)
      : /^\d+(\.\d+)?$/.test(value);
    if (!ok) return ctx.reply(`Invalid value for ${key}. Expected ${rule}.`);
    await sql`INSERT INTO settings (key, value) VALUES (${key}, ${value})
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await log(ctx, "set", `${key}=${value}`);
    await ctx.reply(`✅ ${key} = ${value}`);
  });

  // ----- Owner only -----
  bot.command("broadcast", ownerOnly, async (ctx) => {
    const msg = ctx.match.trim();
    if (!msg) return ctx.reply("Usage: /broadcast <message>");
    const users = await sql`SELECT id FROM users WHERE NOT banned`;
    const start = Date.now();
    let sent = 0, i = 0;
    for (; i < users.length; i += 25) {
      if (Date.now() - start > 8000) break;
      const res = await Promise.allSettled(users.slice(i, i + 25).map((u) => ctx.api.sendMessage(u.id, msg)));
      sent += res.filter((r) => r.status === "fulfilled").length;
      await new Promise((r) => setTimeout(r, 800));
    }
    await log(ctx, "broadcast", msg.slice(0, 100));
    await ctx.reply(`📢 Delivered to ${sent} of ${users.length} users.` + (i < users.length ? "\n⚠️ Stopped early to avoid a timeout." : ""));
  });

  bot.command("addadmin", ownerOnly, async (ctx) => {
    const id = Number(ctx.match.trim());
    if (!id) return ctx.reply("Usage: /addadmin <telegramId>");
    await sql`INSERT INTO admins (user_id, added_by) VALUES (${id}, ${ctx.from.id}) ON CONFLICT DO NOTHING`;
    await log(ctx, "addadmin", String(id));
    await ctx.reply(`✅ ${id} is now an admin.`);
  });

  bot.command("removeadmin", ownerOnly, async (ctx) => {
    const id = Number(ctx.match.trim());
    if (!id) return ctx.reply("Usage: /removeadmin <telegramId>");
    await sql`DELETE FROM admins WHERE user_id=${id}`;
    await log(ctx, "removeadmin", String(id));
    await ctx.reply(`✅ ${id} removed.`);
  });

  bot.command("admins", ownerOnly, async (ctx) => {
    const r = await sql`SELECT user_id FROM admins ORDER BY created_at`;
    await ctx.reply(`👑 Owner: ${OWNER}\n` + (r.length ? r.map((a) => "• " + a.user_id).join("\n") : "No other admins."));
  });

  /* ================= TEXT INPUT (must stay LAST) ================= */
  bot.on("message:text", async (ctx, next) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return next();
    const id = ctx.from.id;
    const s = await getState(id);
    if (!s) return next();

    if (s.state === "bank_other") {
      if (text.length < 2 || text.length > 40) return ctx.reply("Please type a valid bank name.");
      await setState(id, "bank_acct", { bank: text });
      return ctx.reply(`Bank: ${text}\n\nType your 10-digit account number:`);
    }

    if (s.state === "bank_acct") {
      if (!/^\d{10}$/.test(text)) return ctx.reply("Account number must be exactly 10 digits. Try again:");
      await setState(id, "bank_name", { bank: s.data.bank, acct: text });
      return ctx.reply("Type the account name exactly as your bank shows it:");
    }

    if (s.state === "bank_name") {
      if (text.length < 3 || text.length > 60) return ctx.reply("Please type the full account name.");
      const name = text.toUpperCase();
      await setState(id, "bank_confirm", { bank: s.data.bank, acct: s.data.acct, name });
      const kb = new InlineKeyboard().text("✅ Confirm", "bank_ok").text("✏️ Edit", "bank_redo");
      return ctx.reply(
        `Please check:\n\nBank: ${s.data.bank}\nAccount: ${s.data.acct}\nName: ${name}\n\nDetails are locked for 30 days after you confirm.`,
        { reply_markup: kb }
      );
    }

    if (s.state === "wd_amount") {
      const amt = Math.round(Number(text.replace(/[₦,\s]/g, "")) * 100) / 100;
      if (!isFinite(amt) || amt <= 0) return ctx.reply("Type a valid amount, e.g. 1500. Or /cancel.");
      const min = Number(await getSetting("min_withdraw", "1000"));
      if (amt < min) return ctx.reply(`Minimum withdrawal is ${naira(min)}.`);

      let r;
      try {
        r = await sql`
          WITH u AS (
            UPDATE users SET balance = balance - ${amt}::numeric
            WHERE id=${id}::bigint AND balance >= ${amt}::numeric
            RETURNING balance, bank_name, account_number, account_name
          ),
          w AS (
            INSERT INTO withdrawals (user_id, amount, bank_name, account_number, account_name)
            SELECT ${id}::bigint, ${amt}::numeric, bank_name, account_number, account_name FROM u
            RETURNING id
          ),
          l AS (
            INSERT INTO ledger (user_id, amount, type, balance_after, note)
            SELECT ${id}::bigint, ${-amt}::numeric, 'withdraw', balance, 'Withdrawal request' FROM u
          )
          SELECT id FROM w`;
      } catch (e) {
        await clearState(id);
        return ctx.reply(wdError(e));
      }
      if (!r.length) return ctx.reply("❌ Insufficient balance. Type a smaller amount or /cancel.");

      await clearState(id);
      await ctx.reply(`✅ Withdrawal request #${r[0].id} for ${naira(amt)} submitted.\nStatus: Pending. We'll message you when it's paid.`);
      try {
        await ctx.api.sendMessage(OWNER, `🏧 New withdrawal #${r[0].id}: ${naira(amt)} from ${ctx.from.username ? "@" + ctx.from.username : id}\nUse /pending`);
      } catch {}
      return;
    }

    return next();
  });
}
