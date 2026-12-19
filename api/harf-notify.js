// Harf Nagar Challenge push notifications — Vercel serverless sender (Route A).
//
// POST /api/harf-notify
//   Header: Authorization: Bearer <Firebase ID token>
//   Body:   { type: "challenge_invite", roomCode, targetUid }
//        or { type: "player_joined",   roomCode }
//
// The Firebase service-account key lives ONLY in the Vercel env var
// FIREBASE_SERVICE_ACCOUNT_JSON. It is never logged, never returned.
// Caller identity comes from the verified ID token, never from the body.
// Every send is gated on the room document in Firestore (host / member
// checks), and each (room, type, caller, target) event notifies at most once.

import admin from "firebase-admin";

const CHANNEL_ID = "harf_challenge";
const DEEP_LINK_BASE = "https://harf-nagar.web.app/challenge/";
const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;

// ---- Admin SDK init (once per cold start) ----------------------------------

let adminApp = null;

function getAdmin() {
  if (adminApp) return adminApp;
  if (admin.apps.length > 0) {
    adminApp = admin.apps[0];
    return adminApp;
  }
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not set");
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(raw);
  } catch {
    // Do not include the raw value or parse detail in the error/log.
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON");
  }
  adminApp = admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
  return adminApp;
}

// ---- Small helpers ----------------------------------------------------------

function sendJson(res, status, payload) {
  res.status(status).json(payload);
}

function sanitizeName(value) {
  if (typeof value !== "string") return "";
  // Strip control characters, collapse whitespace, cap length (rules cap
  // displayName at 40 chars; mirror that here for the notification body).
  return value
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

function parseBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body.length > 0) {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return null;
}

// Caller display name: room player doc first, then users doc, then fallback.
async function resolveCallerName(db, roomCode, callerUid) {
  const playerSnap = await db
    .doc(`rooms/${roomCode}/players/${callerUid}`)
    .get();
  const fromPlayer = sanitizeName(playerSnap.exists ? playerSnap.data().displayName : "");
  if (fromPlayer) return fromPlayer;

  const userSnap = await db.doc(`users/${callerUid}`).get();
  const fromUser = sanitizeName(userSnap.exists ? userSnap.data().displayName : "");
  if (fromUser) return fromUser;

  return "Ek player";
}

// Claim the idempotency slot. Returns true if this call claimed it (send now),
// false if the event was already recorded (duplicate — do not send again).
async function claimNotification(db, { roomCode, type, targetUid, callerUid }) {
  const ref = db.doc(`notifications/${roomCode}_${type}_${callerUid}_${targetUid}`);
  try {
    await ref.create({
      roomCode,
      type,
      targetUid,
      callerUid,
      sentAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { claimed: true, ref };
  } catch (err) {
    // Firestore create() on an existing doc -> ALREADY_EXISTS (code 6).
    if (err && (err.code === 6 || err.code === "already-exists")) {
      return { claimed: false, ref };
    }
    throw err;
  }
}

// Send one FCM message. Handles dead tokens by removing fcmToken from the
// user doc. Returns "sent" | "dead-token". Throws on other FCM errors.
async function sendPush(db, { targetUid, token, title, body, type, roomCode }) {
  const message = {
    token,
    notification: { title, body },
    data: {
      type,
      roomCode,
      deepLink: DEEP_LINK_BASE + roomCode,
    },
    android: {
      priority: "high",
      notification: {
        channelId: CHANNEL_ID,
        tag: `${roomCode}_${type}`,
      },
    },
  };

  try {
    await admin.messaging().send(message);
    return "sent";
  } catch (err) {
    if (err && err.code === "messaging/registration-token-not-registered") {
      // Token is dead (app uninstalled / token rotated). Clean it up so we
      // never try it again; the app re-saves a fresh token on next launch.
      await db
        .doc(`users/${targetUid}/private/device`)
        .update({ fcmToken: admin.firestore.FieldValue.delete() })
        .catch(() => {});
      return "dead-token";
    }
    throw err;
  }
}

// ---- Handler ----------------------------------------------------------------

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
  }

  let db;
  try {
    getAdmin();
    db = admin.firestore();
  } catch (err) {
    console.error("harf-notify config error:", err.message);
    return sendJson(res, 500, { ok: false, error: "server_not_configured" });
  }

  // 1. Authenticate: Firebase ID token -> caller uid.
  const authHeader = req.headers.authorization || "";
  const idToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : "";
  if (!idToken) {
    return sendJson(res, 401, { ok: false, error: "unauthenticated" });
  }

  let callerUid;
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    callerUid = decoded.uid;
  } catch {
    return sendJson(res, 401, { ok: false, error: "unauthenticated" });
  }

  // 2. Validate body shape.
  const body = parseBody(req);
  if (!body || typeof body !== "object") {
    return sendJson(res, 400, { ok: false, error: "invalid_body" });
  }

  const type = body.type;
  const roomCode =
    typeof body.roomCode === "string" ? body.roomCode.trim().toUpperCase() : "";
  if (type !== "challenge_invite" && type !== "player_joined") {
    return sendJson(res, 400, { ok: false, error: "invalid_type" });
  }
  if (!ROOM_CODE_RE.test(roomCode)) {
    return sendJson(res, 400, { ok: false, error: "invalid_room_code" });
  }

  try {
    // 3. Load the room; all authorisation derives from it.
    const roomSnap = await db.doc(`rooms/${roomCode}`).get();
    if (!roomSnap.exists) {
      return sendJson(res, 404, { ok: false, error: "room_not_found" });
    }
    const room = roomSnap.data();
    const hostUid = room.hostUid;
    const memberUids = Array.isArray(room.memberUids) ? room.memberUids : [];

    let targetUid;
    let title;
    let makeBody;

    if (type === "challenge_invite") {
      targetUid = typeof body.targetUid === "string" ? body.targetUid.trim() : "";
      if (!targetUid || targetUid.length > 128) {
        return sendJson(res, 400, { ok: false, error: "invalid_target" });
      }
      if (targetUid === callerUid) {
        return sendJson(res, 400, { ok: false, error: "cannot_challenge_self" });
      }
      if (callerUid !== hostUid) {
        return sendJson(res, 403, { ok: false, error: "only_host_can_invite" });
      }
      if (room.status !== "lobby") {
        return sendJson(res, 409, { ok: false, error: "room_not_in_lobby" });
      }
      title = "⚔️ Challenge aaya hai!";
      makeBody = (name) =>
        `${name} ne aapko Harf Nagar challenge bheja hai — tap karke room mein aayein`;
    } else {
      // player_joined: caller just joined; notify the host.
      if (!memberUids.includes(callerUid)) {
        return sendJson(res, 403, { ok: false, error: "not_a_room_member" });
      }
      if (callerUid === hostUid) {
        return sendJson(res, 400, { ok: false, error: "host_does_not_notify_self" });
      }
      if (room.status === "finished") {
        return sendJson(res, 409, { ok: false, error: "room_finished" });
      }
      targetUid = hostUid;
      title = "✅ Player join ho gaya";
      makeBody = (name) => `${name} aapke room mein aa gaya hai`;
    }

    // 4. Target must exist and have a token. No token = nothing to send;
    //    deliberately BEFORE claiming idempotency, so a later call (after
    //    the app saves a token) can still deliver.
    // Token lives in a private subcollection doc (users/{uid} itself is
    // readable by any signed-in user, so tokens must never sit there).
    const targetSnap = await db.doc(`users/${targetUid}/private/device`).get();
    if (!targetSnap.exists) {
      return sendJson(res, 200, { ok: false, reason: "no_token" });
    }
    const token = targetSnap.data().fcmToken;
    if (typeof token !== "string" || token.length === 0) {
      return sendJson(res, 200, { ok: false, reason: "no_token" });
    }

    // 5. Idempotency claim: one notification per (room, type, caller, target).
    const { claimed, ref } = await claimNotification(db, {
      roomCode,
      type,
      targetUid,
      callerUid,
    });
    if (!claimed) {
      return sendJson(res, 200, { ok: true, duplicate: true });
    }

    // 6. Send. On a transient FCM failure, release the claim so the app's
    //    retry can still deliver; on success / dead token the claim stands.
    const callerName = await resolveCallerName(db, roomCode, callerUid);
    let outcome;
    try {
      outcome = await sendPush(db, {
        targetUid,
        token,
        title,
        body: makeBody(callerName),
        type,
        roomCode,
      });
    } catch (err) {
      await ref.delete().catch(() => {});
      console.error(
        "harf-notify FCM send failed:",
        err && err.code ? err.code : "unknown_error"
      );
      return sendJson(res, 502, { ok: false, error: "push_send_failed" });
    }

    return sendJson(res, 200, {
      ok: true,
      delivered: outcome === "sent",
      ...(outcome === "dead-token" ? { reason: "dead_token_cleaned" } : {}),
    });
  } catch (err) {
    console.error(
      "harf-notify unexpected error:",
      err && err.code ? err.code : "unknown_error"
    );
    return sendJson(res, 500, { ok: false, error: "internal_error" });
  }
}
