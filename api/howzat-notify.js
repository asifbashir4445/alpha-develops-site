// Alpha Howzat match push notifications — Vercel serverless sender (free Route A).
// POST /api/howzat-notify  Authorization: Bearer <Firebase ID token>
// Body: { type: "match_confirm"|"match_invite", matchKey, targetUid }
// Key ONLY in Vercel env HOWZAT_FIREBASE_SERVICE_ACCOUNT_JSON. Never logged/returned.
// Caller from verified token. Gated on RTDB matchConfirmations (scorer==caller,
// status PENDING). In-app inbox item written first, so tasdeeq works in-app
// even if push is missed (player away from phone at ground).
import admin from "firebase-admin";
const DB_URL = "https://alpha-howzat-default-rtdb.firebaseio.com";
let app = null;
function getApp() {
  if (app) return app;
  app = admin.apps.find(a => a.name === "howzat");
  if (app) return app;
  const raw = process.env.HOWZAT_FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("not set");
  let sa; try { sa = JSON.parse(raw); } catch { throw new Error("invalid json"); }
  app = admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: DB_URL }, "howzat");
  return app;
}
const json = (res, s, p) => res.status(s).json(p);
const clean = v => typeof v === "string" ? v.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) : "";
export default async function handler(req, res) {
  if (req.method !== "POST") return json(res, 405, { ok: false, error: "method_not_allowed" });
  let a; try { a = getApp(); } catch { return json(res, 500, { ok: false, error: "server_not_configured" }); }
  const h = req.headers.authorization || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!tok) return json(res, 401, { ok: false, error: "unauthenticated" });
  let callerUid;
  try { callerUid = (await a.auth().verifyIdToken(tok)).uid; }
  catch { return json(res, 401, { ok: false, error: "unauthenticated" }); }
  const body = (req.body && typeof req.body === "object") ? req.body : (() => { try { return JSON.parse(req.body); } catch { return null; } })();
  if (!body) return json(res, 400, { ok: false, error: "invalid_body" });
  const { type } = body;
  const matchKey = typeof body.matchKey === "string" ? body.matchKey.trim() : "";
  const targetUid = typeof body.targetUid === "string" ? body.targetUid.trim() : "";
  if (!["match_confirm", "match_invite"].includes(type)) return json(res, 400, { ok: false, error: "invalid_type" });
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(matchKey)) return json(res, 400, { ok: false, error: "invalid_match_key" });
  if (!targetUid || targetUid.length > 128 || targetUid === callerUid) return json(res, 400, { ok: false, error: "invalid_target" });
  const db = a.database();
  try {
    const conf = (await db.ref(`matchConfirmations/${matchKey}/${targetUid}`).get()).val();
    if (!conf) return json(res, 404, { ok: false, error: "confirmation_not_found" });
    if (conf.scorerUid !== callerUid) return json(res, 403, { ok: false, error: "only_scorer_can_notify" });
    if (conf.status !== "PENDING") return json(res, 409, { ok: false, error: "not_pending" });
    // In-app inbox fallback first (idempotent deterministic id).
    const itemId = `${matchKey}_${type}`;
    const inboxRef = db.ref(`userInbox/${targetUid}/${itemId}`);
    if (!(await inboxRef.get()).exists()) {
      await inboxRef.set({ fromUid: callerUid, type, matchKey, status: "PENDING", createdAtMs: Date.now() });
    }
    const tokenSnap = (await db.ref(`userFcmTokens/${targetUid}`).get()).val();
    if (!tokenSnap || tokenSnap.consentGranted !== true || !tokenSnap.token)
      return json(res, 200, { ok: true, delivered: false, reason: "no_token_or_consent", inbox: true });
    // Idempotency: one push per match/type/caller/target.
    const claimRef = db.ref(`notificationsSent/${matchKey}_${type}_${callerUid}_${targetUid}`);
    const claim = await claimRef.transaction(cur => cur === null ? { sentAtMs: Date.now() } : undefined);
    if (!claim.committed) return json(res, 200, { ok: true, duplicate: true, inbox: true });
    const caller = (await db.ref(`users/${callerUid}`).get()).val() || {};
    const name = clean(caller.displayName) || "Scorer";
    const title = type === "match_confirm" ? "🏏 Match tasdeeq karein" : "🏏 Match mein bulaya gaya hai";
    const text = type === "match_confirm"
      ? `${name} ke match ka record aap ki tasdeeq ka muntazir hai — app mein haan ya aitraaz karein`
      : `${name} ne aap ko match mein shamil kiya hai — app mein dekhein`;
    try {
      await a.messaging().send({
        token: tokenSnap.token,
        notification: { title, body: text },
        data: { type, matchKey },
        android: { priority: "high", notification: { tag: itemId } },
      });
    } catch (err) {
      if (err && err.code === "messaging/registration-token-not-registered") {
        await db.ref(`userFcmTokens/${targetUid}`).remove().catch(() => {});
        return json(res, 200, { ok: true, delivered: false, reason: "dead_token_cleaned", inbox: true });
      }
      await claimRef.remove().catch(() => {});
      return json(res, 502, { ok: false, error: "push_send_failed", inbox: true });
    }
    return json(res, 200, { ok: true, delivered: true, inbox: true });
  } catch (err) {
    console.error("howzat-notify error:", err && err.code ? err.code : "unknown");
    return json(res, 500, { ok: false, error: "internal_error" });
  }
}
