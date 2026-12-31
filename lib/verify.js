import crypto from "crypto";

const sign = (body) =>
  crypto
    .createHmac("sha256", process.env.WEBHOOK_SECRET)
    .update(body)
    .digest("hex")
    .slice(0, 32);

export function verifyUrl(uid) {
  const base = process.env.APP_URL || "https://earnbot-five.vercel.app";
  const body = `${uid}.${Date.now() + 24 * 3600 * 1000}`;
  return `${base}/api/verify?t=${body}.${sign(body)}`;
}

export function readToken(t) {
  if (typeof t !== "string") return null;
  const [uid, exp, sig] = t.split(".");
  if (!uid || !exp || !sig) return null;
  const good = sign(`${uid}.${exp}`);
  const a = Buffer.from(sig);
  const b = Buffer.from(good);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Date.now() > Number(exp)) return null;
  return Number(uid);
}
