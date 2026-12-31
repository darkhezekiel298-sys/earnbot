import { webhookCallback } from "grammy";
import { bot } from "../lib/bot.js";

const handle = webhookCallback(bot, "https", {
  secretToken: process.env.WEBHOOK_SECRET,
});

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(200).send("Bot is running");
  }
  try {
    return await handle(req, res);
  } catch (e) {
    console.error("Webhook error:", e);
    return res.status(200).end();
  }
}
