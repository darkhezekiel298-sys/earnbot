import { InlineKeyboard } from "grammy";
import { sql } from "./db.js";
import { credit } from "./money.js";

const OWNER = Number(process.env.ADMIN_TELEGRAM_ID);

const isAdmin = async (id) => {
  if (id === OWNER) return true;
  const r = await sql`SELECT 1 FROM admins WHERE user_id=${id}`;
  return r.length > 0;
};
const adminOnly = async (ctx, next) => {
  if (await isAdmin(ctx.from.id)) return next();
};
const adminIds = async () => {
  const r = await sql`SELECT user_id FROM admins`;
  return [...new Set([OWNER, ...r.map((a) => Number(a.user_id))])];
};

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

const parts = (s) => s.split("|").map((x) => x.trim());
const isUrl = (s) => /^https?:\/\/\S+$/i.test(s || "");
const MENU = ["💰 Balance", "👥 Referrals", "🎁 Daily Bonus", "📋 Tasks", "👤 Profile", "🏧 Withdraw"];

export function registerShots(bot, d) {
  const { gate, naira, rewardReferral, isVerified, step1Done } = d;

  /* ---------- USER: task list ---------- */
  bot.hears("📋 Tasks", gate, async (ctx) => {
    const id = ctx.from.id;
    await clearState(id);
    const rows = await sql`
      SELECT t.*,
        EXISTS (SELECT 1 FROM task_submissions s
                WHERE s.task_id = t.id AND s.user_id = ${id} AND s.status = 'pending') AS pending
      FROM tasks t
      WHERE t.active AND NOT EXISTS
        (SELECT 1 FROM task_completions c WHERE c.task_id = t.id AND c.user_id = ${id})
      ORDER BY t.id LIMIT 10`;
    const n = (await sql`SELECT COUNT(*)::int AS n FROM task_completions WHERE user_id=${id}`)[0].n;
    if (!rows.length)
      return ctx.reply(`📋 No new tasks right now. Check back soon!\nTasks completed: ${n}`);
    await ctx.reply(
      `📋 Tasks (completed: ${n})\nOpen the link, finish the task, then tap the button under it.\n📸 Screenshot tasks are checked by an admin before you are paid.`
    );
    for (const t of rows) {
      const head = `${t.title}\nReward: ${naira(t.reward)}`;
      if (t.needs_proof && t.pending) {
        await ctx.reply(head + "\n⏳ Screenshot under review");
        continue;
      }
      const kb = new InlineKeyboard();
      if (t.link) kb.url("🔗 Open", t.link);
      if (t.needs_proof) kb.text("📸 Submit screenshot", "shot:" + t.id);
      else kb.text("✅ Claim", "claim:" + t.id);
      await ctx.reply(head + (t.needs_proof ? "\n📸 Screenshot required" : ""), { reply_markup: kb });
    }
  });

  // Screenshot tasks cannot be claimed with the plain Claim button
  bot.callbackQuery(/^claim:(\d+)$/, async (ctx, next) => {
    const t = await sql`SELECT needs_proof FROM tasks WHERE id=${Number(ctx.match[1])}`;
    if (t.length && t[0].needs_proof)
      return ctx.answerCallbackQuery({
        text: "This task needs a screenshot. Open 📋 Tasks and tap Submit screenshot.",
        show_alert: true,
      });
    return next();
  });

  /* ---------- USER: submit screenshot ---------- */
  bot.callbackQuery(/^shot:(\d+)$/, async (ctx) => {
    const id = ctx.from.id;
    const tid = Number(ctx.match[1]);
    if (!(await step1Done(id)))
      return ctx.answerCallbackQuery({ text: "Join the channels first (/start).", show_alert: true });
    if (!(await isVerified(id)))
      return ctx.answerCallbackQuery({ text: "🔐 Verify first: send /verify", show_alert: true });

    const t = (await sql`SELECT * FROM tasks WHERE id=${tid} AND active AND needs_proof`)[0];
    if (!t) return ctx.answerCallbackQuery({ text: "This task is no longer available.", show_alert: true });

    const done = await sql`SELECT 1 FROM task_completions WHERE user_id=${id} AND task_id=${tid}`;
    if (done.length) return ctx.answerCallbackQuery({ text: "You already completed this task.", show_alert: true });
    const pend = await sql`SELECT 1 FROM task_submissions WHERE user_id=${id} AND task_id=${tid} AND status='pending'`;
    if (pend.length) return ctx.answerCallbackQuery({ text: "Your screenshot is already under review.", show_alert: true });

    await setState(id, "shot_wait", { task: tid });
    await ctx.answerCallbackQuery();
    await ctx.reply(`📸 Send your screenshot for:\n${t.title}\n\nSend it as a photo. Or /cancel.`);
  });

  bot.on("message:photo", async (ctx, next) => {
    const id = ctx.from.id;
    const s = await getState(id);
    if (!s || s.state !== "shot_wait") return next();

    const t = (await sql`SELECT * FROM tasks WHERE id=${s.data.task} AND active AND needs_proof`)[0];
    if (!t) {
      await clearState(id);
      return ctx.reply("This task is no longer available.");
    }
    const p = ctx.message.photo[ctx.message.photo.length - 1];

    const dup = await sql`SELECT 1 FROM task_submissions
                          WHERE file_unique_id=${p.file_unique_id} AND status <> 'rejected' LIMIT 1`;
    if (dup.length)
      return ctx.reply("❌ This screenshot was already submitted. Send your own new screenshot.");

    let sub;
    try {
      sub = await sql`INSERT INTO task_submissions (user_id, task_id, file_id, file_unique_id)
                      VALUES (${id}, ${t.id}, ${p.file_id}, ${p.file_unique_id}) RETURNING id`;
    } catch {
      await clearState(id);
      return ctx.reply("You already submitted this task.");
    }
    await clearState(id);
    await ctx.reply("✅ Screenshot received. An admin will check it soon and you will be messaged.");

    const who = ctx.from.username ? "@" + ctx.from.username : ctx.from.first_name;
    const kb = new InlineKeyboard()
      .text("✅ Approve", "sa:" + sub[0].id)
      .text("❌ Reject", "sr:" + sub[0].id);
    const caption = `📸 Proof #${sub[0].id}\nUser: ${who} (${id})\nTask: ${t.title}\nReward: ${naira(t.reward)}`;
    for (const a of await adminIds()) {
      try {
        await ctx.api.sendPhoto(a, p.file_id, { caption, reply_markup: kb });
      } catch {}
    }
  });

  // While waiting for a screenshot, remind the user (menu buttons still work)
  bot.on("message:text", async (ctx, next) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/") || MENU.includes(text)) return next();
    const s = await getState(ctx.from.id);
    if (s && s.state === "shot_wait")
      return ctx.reply("📸 Please send the screenshot as a photo, or /cancel.");
    return next();
  });

  /* ---------- ADMIN: approve / reject ---------- */
  bot.callbackQuery(/^sa:(\d+)$/, adminOnly, async (ctx) => {
    const sid = Number(ctx.match[1]);
    const r = await sql`UPDATE task_submissions
                        SET status='approved', reviewed_by=${ctx.from.id}, reviewed_at=now()
                        WHERE id=${sid} AND status='pending' RETURNING user_id, task_id`;
    if (!r.length) return ctx.answerCallbackQuery({ text: "Already reviewed.", show_alert: true });

    const uid = Number(r[0].user_id);
    const t = (await sql`SELECT title, reward FROM tasks WHERE id=${r[0].task_id}`)[0];
    const ins = await sql`INSERT INTO task_completions (user_id, task_id)
                          VALUES (${uid}, ${r[0].task_id}) ON CONFLICT DO NOTHING RETURNING task_id`;
    if (ins.length) {
      const bal = await credit(uid, t.reward, "task", "Task: " + t.title);
      const n = (await sql`SELECT COUNT(*)::int AS n FROM task_completions WHERE user_id=${uid}`)[0].n;
      if (n === 1) await rewardReferral(ctx, uid);
      try {
        await ctx.api.sendMessage(
          uid,
          `✅ Your screenshot for "${t.title}" was approved.\n+${naira(t.reward)} added\n💰 Balance: ${naira(bal)}`
        );
      } catch {}
    }
    await sql`INSERT INTO admin_logs (admin_id, action, details)
              VALUES (${ctx.from.id}, 'approve_proof', ${"#" + sid})`;
    await ctx.answerCallbackQuery({ text: "Approved and paid" });
    try {
      await ctx.editMessageCaption({ caption: (ctx.callbackQuery.message.caption || "") + "\n\n✅ APPROVED" });
    } catch {}
  });

  bot.callbackQuery(/^sr:(\d+)$/, adminOnly, async (ctx) => {
    const sid = Number(ctx.match[1]);
    const reason = "Screenshot is not clear or does not match the task";
    const r = await sql`UPDATE task_submissions
                        SET status='rejected', note=${reason}, reviewed_by=${ctx.from.id}, reviewed_at=now()
                        WHERE id=${sid} AND status='pending' RETURNING user_id, task_id`;
    if (!r.length) return ctx.answerCallbackQuery({ text: "Already reviewed.", show_alert: true });
    const t = (await sql`SELECT title FROM tasks WHERE id=${r[0].task_id}`)[0];
    try {
      await ctx.api.sendMessage(
        Number(r[0].user_id),
        `❌ Your screenshot for "${t.title}" was rejected.\nReason: ${reason}\nOpen 📋 Tasks and submit a correct one.`
      );
    } catch {}
    await sql`INSERT INTO admin_logs (admin_id, action, details)
              VALUES (${ctx.from.id}, 'reject_proof', ${"#" + sid})`;
    await ctx.answerCallbackQuery({ text: "Rejected" });
    try {
      await ctx.editMessageCaption({ caption: (ctx.callbackQuery.message.caption || "") + "\n\n❌ REJECTED" });
    } catch {}
  });

  /* ---------- ADMIN: commands ---------- */
  bot.command("addshot", adminOnly, async (ctx) => {
    const [title, link, reward] = parts(ctx.match);
    const amt = Number(reward);
    if (!title || !isUrl(link) || !(amt > 0))
      return ctx.reply("Usage:\n/addshot Title | https://link | reward");
    const r = await sql`INSERT INTO tasks (title, link, reward, needs_proof)
                        VALUES (${title}, ${link}, ${amt}, true) RETURNING id`;
    await ctx.reply(`✅ Screenshot task #${r[0].id} added: ${title} (${naira(amt)})`);
  });

  for (const [cmd, on] of [["shoton", true], ["shotoff", false]]) {
    bot.command(cmd, adminOnly, async (ctx) => {
      const id = Number(ctx.match.trim());
      if (!id) return ctx.reply(`Usage: /${cmd} <taskId>`);
      const r = await sql`UPDATE tasks SET needs_proof=${on} WHERE id=${id} RETURNING id`;
      await ctx.reply(
        r.length ? `✅ Task #${id}: screenshot ${on ? "REQUIRED" : "not required"}.` : "Task not found."
      );
    });
  }

  bot.command("reviews", adminOnly, async (ctx) => {
    const rows = await sql`
      SELECT s.id, s.user_id, s.file_id, t.title, t.reward, u.username, u.first_name
      FROM task_submissions s
      JOIN tasks t ON t.id = s.task_id
      JOIN users u ON u.id = s.user_id
      WHERE s.status = 'pending' ORDER BY s.id LIMIT 10`;
    if (!rows.length) return ctx.reply("✅ No screenshots waiting.");
    for (const x of rows) {
      const kb = new InlineKeyboard().text("✅ Approve", "sa:" + x.id).text("❌ Reject", "sr:" + x.id);
      try {
        await ctx.api.sendPhoto(ctx.chat.id, x.file_id, {
          caption: `📸 Proof #${x.id}\nUser: ${x.username ? "@" + x.username : x.first_name} (${x.user_id})\nTask: ${x.title}\nReward: ${naira(x.reward)}`,
          reply_markup: kb,
        });
      } catch {}
    }
  });
}
