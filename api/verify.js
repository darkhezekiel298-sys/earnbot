import { sql } from "../lib/db.js";
import { readToken } from "../lib/verify.js";

const page = (t) => `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Verify</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f172a;color:#fff;display:flex;
align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center;padding:20px}
button{background:#22c55e;color:#fff;border:0;border-radius:12px;padding:16px 36px;
font-size:18px;font-weight:600}
p{color:#cbd5e1}
</style></head><body><div>
<h2>🔐 Verify your account</h2>
<p id="msg">Tap the button once. No captcha.</p>
<button id="b">Verify me</button>
</div>
<script>
async function fp(){
  const c=document.createElement('canvas');const g=c.getContext('2d');
  g.textBaseline='top';g.font='14px Arial';g.fillText('earnbot-fp-1',2,2);
  const raw=[c.toDataURL(),screen.width+'x'+screen.height,screen.colorDepth,
  navigator.hardwareConcurrency||'',navigator.deviceMemory||'',navigator.platform||'',
  navigator.language,Intl.DateTimeFormat().resolvedOptions().timeZone,
  navigator.maxTouchPoints||0].join('|');
  const buf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(buf)).map(x=>x.toString(16).padStart(2,'0')).join('');
}
document.getElementById('b').onclick=async()=>{
  const b=document.getElementById('b'),m=document.getElementById('msg');
  b.disabled=true;m.textContent='Verifying...';
  try{
    const r=await fetch('/api/verify',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({t:'${t}',fp:await fp()})});
    const j=await r.json();
    if(j.ok){m.textContent='✅ Verified! Go back to Telegram.';b.style.display='none';}
    else{m.textContent='Link expired. Go back to the bot and tap Verify again.';b.disabled=false;}
  }catch(e){m.textContent='Network error. Try again.';b.disabled=false;}
};
</script></body></html>`;

export default async function handler(req, res) {
  if (req.method === "GET") {
    const t = String(req.query.t || "");
    if (!readToken(t)) {
      return res
        .status(400)
        .send("Invalid or expired link. Go back to the bot and tap Verify again.");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(200).send(page(t));
  }

  if (req.method !== "POST") return res.status(405).end();

  try {
    const { t, fp } = req.body || {};
    const uid = readToken(t);
    if (!uid) return res.status(400).json({ ok: false });

    const u = await sql`SELECT id FROM users WHERE id=${uid}`;
    if (!u.length) return res.status(404).json({ ok: false });

    const ip =
      String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
      req.socket?.remoteAddress ||
      "";
    const fingerprint = /^[a-f0-9]{64}$/.test(fp || "") ? fp : "";
    const ua = String(req.headers["user-agent"] || "").slice(0, 300);

    await sql`
      INSERT INTO user_ips (user_id, ip, fingerprint, user_agent)
      VALUES (${uid}, ${ip}::inet, ${fingerprint}, ${ua})
      ON CONFLICT (user_id, ip, fingerprint)
      DO UPDATE SET hits = user_ips.hits + 1, last_seen = now()`;

    await sql`UPDATE users SET verified = true,
              verified_at = COALESCE(verified_at, now()) WHERE id=${uid}`;

    try {
      await fetch(
        `https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: uid,
            text: "✅ Verified! You can now claim your Daily Bonus.",
          }),
        }
      );
    } catch {}

    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error("verify error:", e);
    return res.status(500).json({ ok: false });
  }
}
