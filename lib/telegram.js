export default async function handler(req, res) {
  try {
    const { webhookCallback } = await import("grammy");
    const { bot } = await import("../lib/bot.js");
    if (req.method !== "POST") return res.status(200).send("Bot is running");
    const handle = webhookCallback(bot, "https", {
      secretToken: process.env.WEBHOOK_SECRET,
    });
    return await handle(req, res);
  } catch (e) {
    console.error("Startup error:", e);
    if (req.method !== "POST")
      return res.status(200).send("STARTUP ERROR: " + (e && e.message));
    return res.status(200).end();
  }
}
