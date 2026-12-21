// Pure data-mapping helpers and Firestore cloud sync for StrengthTracker.
//
// Data layout (see firebase-blueprint.json & firestore.rules):
// - /profiles/{uid}           -> settings, programs, weights, equipment (no history)
// - /workouts/{uid}_{key}     -> one document per logged workout session

export const PROFILE_MAX_BYTES = 250000;
export const WORKOUT_MAX_BYTES = 100000;

export function sessionKeyFor(session) {
  const raw = String(session?.id || session?.srcId || session?.date || "s");
  return raw.replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 120) || "s";
}

export function workoutDocId(uid, session) {
  return `${uid}_${sessionKeyFor(session)}`;
}

export function extractProfileFields(state) {
  const { history: _h, ...rest } = state || {};
  void _h;
  return rest;
}

export function buildProfileDoc(uid, state, updatedAt = Date.now()) {
  const stateJson = JSON.stringify(extractProfileFields(state));
  if (stateJson.length > PROFILE_MAX_BYTES) {
    throw new Error("Profile data exceeds cloud sync size limit.");
  }
  return {
    ownerId: uid,
    version: 1,
    updatedAt,
    stateJson,
  };
}

export function buildWorkoutDoc(uid, session, updatedAt = Date.now()) {
  const sessionKey = sessionKeyFor(session);
  const clean = { ...session };
  delete clean._cloudUpdatedAt;
  const payloadJson = JSON.stringify(clean);
  if (payloadJson.length > WORKOUT_MAX_BYTES) {
    throw new Error(`Workout "${session.programName || sessionKey}" exceeds cloud sync size limit.`);
  }
  return {
    ownerId: uid,
    sessionKey,
    date: Number(session.date) || 0,
    programName: String(session.programName || "Workout").slice(0, 120),
    dayLabel: String(session.dayLabel || "").slice(0, 60),
    updatedAt,
    payloadJson,
  };
}

export function parseProfileDoc(data) {
  if (!data || typeof data.stateJson !== "string") return null;
  try {
    const parsed = JSON.parse(data.stateJson);
    if (parsed && typeof parsed === "object") {
      return { fields: parsed, updatedAt: Number(data.updatedAt) || 0 };
    }
  } catch { /* ignore malformed */ }
  return null;
}

export function parseWorkoutDoc(data) {
  if (!data || typeof data.payloadJson !== "string") return null;
  try {
    const parsed = JSON.parse(data.payloadJson);
    if (parsed && typeof parsed === "object") {
      return { ...parsed, _cloudUpdatedAt: Number(data.updatedAt) || 0 };
    }
  } catch { /* ignore malformed */ }
  return null;
}

// Union local and cloud workout histories by sessionKey so signing in on a
// device with existing local workouts never discards them.
export function mergeWorkouts(localHistory, cloudSessions) {
  const byKey = new Map();
  const cloudKeys = new Set();

  (cloudSessions || []).forEach((s) => {
    const k = sessionKeyFor(s);
    cloudKeys.add(k);
    byKey.set(k, s);
  });

  const localOnly = [];
  (localHistory || []).forEach((s) => {
    const k = sessionKeyFor(s);
    if (!cloudKeys.has(k)) {
      byKey.set(k, s);
      localOnly.push(s);
    }
  });

  const merged = [...byKey.values()]
    .map((s) => {
      const copy = { ...s };
      delete copy._cloudUpdatedAt;
      return copy;
    })
    .sort((a, b) => (a.date || 0) - (b.date || 0));

  return { merged, localOnly };
}
