import { webhookCallback } from "grammy";
import { bot } from "../lib/bot.js";

export default webhookCallback(bot, "express", {
  secretToken: process.env.WEBHOOK_SECRET,
});
