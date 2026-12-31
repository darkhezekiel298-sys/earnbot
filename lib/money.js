import { sql } from "./db.js";

// Adds money and writes the ledger row in one atomic step
export async function credit(userId, amount, type, note) {
  const r = await sql`
    WITH u AS (
      UPDATE users SET balance = balance + ${amount}::numeric
      WHERE id = ${userId}::bigint RETURNING balance
    )
    INSERT INTO ledger (user_id, amount, type, balance_after, note)
    SELECT ${userId}::bigint, ${amount}::numeric, ${type}::text, balance, ${note}::text
    FROM u RETURNING balance_after`;
  return r.length ? r[0].balance_after : null;
}
