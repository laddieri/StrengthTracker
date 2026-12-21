// Firebase Auth + Cloud Firestore sync client for StrengthTracker.
import { onAuthStateChanged, signInWithPopup, signOut } from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  setDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { auth, db, googleProvider, OperationType, handleFirestoreError } from "./firebase.js";
import {
  buildProfileDoc,
  buildWorkoutDoc,
  mergeWorkouts,
  parseProfileDoc,
  parseWorkoutDoc,
  workoutDocId,
} from "./cloudSync.js";

export function subscribeAuth(callback) {
  return onAuthStateChanged(auth, callback);
}

export function getStandaloneSignInUrl() {
  const url = new URL(window.location.href);
  if (url.hostname === "127.0.0.1") url.hostname = "localhost";
  return url.toString();
}

export async function signInGoogle() {
  const standaloneUrl = new URL(window.location.href);
  if (standaloneUrl.hostname === "127.0.0.1") {
    standaloneUrl.hostname = "localhost";
    window.location.replace(standaloneUrl.toString());
    return { ok: false, redirecting: true };
  }
  const inIframe = (() => { try { return window.self !== window.top; } catch { return true; } })();
  if (inIframe) {
    return {
      ok: false,
      message: "Sign-in popups are blocked inside embedded previews.",
      showOpenInBrowser: true,
      standaloneUrl: standaloneUrl.toString(),
    };
  }
  try {
    const res = await signInWithPopup(auth, googleProvider);
    return { ok: true, user: res.user };
  } catch (err) {
    const code = err?.code || "";
    const fallbackCodes = new Set([
      "auth/popup-blocked",
      "auth/popup-closed-by-user",
      "auth/cancelled-popup-request",
      "auth/unauthorized-domain",
    ]);
    return {
      ok: false,
      code,
      message:
        code === "auth/popup-closed-by-user"
          ? "Sign-in window was closed."
          : code === "auth/popup-blocked"
            ? "Browser blocked the sign-in popup."
            : code === "auth/unauthorized-domain"
              ? "This domain isn't authorized for Google Sign-In yet (wait ~60s and reload)."
              : err?.message || "Couldn't sign in with Google.",
      showOpenInBrowser: fallbackCodes.has(code),
      standaloneUrl: standaloneUrl.toString(),
    };
  }
}

export async function signOutGoogle() {
  await signOut(auth);
}

export async function saveCloudProfile(uid, state, updatedAt = Date.now()) {
  const path = `profiles/${uid}`;
  try {
    await setDoc(doc(db, "profiles", uid), buildProfileDoc(uid, state, updatedAt));
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function upsertCloudWorkouts(uid, sessions, updatedAt = Date.now()) {
  if (!sessions?.length) return;
  const CHUNK = 400;
  try {
    for (let i = 0; i < sessions.length; i += CHUNK) {
      const batch = writeBatch(db);
      sessions.slice(i, i + CHUNK).forEach((s) => {
        const id = workoutDocId(uid, s);
        batch.set(doc(db, "workouts", id), buildWorkoutDoc(uid, s, updatedAt));
      });
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, "workouts");
  }
}

export async function deleteCloudWorkout(uid, session) {
  const id = workoutDocId(uid, session);
  try {
    await deleteDoc(doc(db, "workouts", id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `workouts/${id}`);
  }
}

// Initial sign-in sync: merges local and cloud workout histories without data
// loss, uploads local-only sessions, and reconciles profile settings.
export async function initialCloudSync(uid, localState, localUpdatedAt = 0) {
  const profilePath = `profiles/${uid}`;
  let profileSnap;
  try {
    profileSnap = await getDoc(doc(db, "profiles", uid));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, profilePath);
  }

  let workoutsSnap;
  try {
    workoutsSnap = await getDocs(query(collection(db, "workouts"), where("ownerId", "==", uid)));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, "workouts");
  }

  const cloudProfile = profileSnap.exists() ? parseProfileDoc(profileSnap.data()) : null;
  const cloudSessions = [];
  workoutsSnap.forEach((d) => {
    const parsed = parseWorkoutDoc(d.data());
    if (parsed) cloudSessions.push(parsed);
  });

  const { merged, localOnly } = mergeWorkouts(localState.history, cloudSessions);
  const now = Date.now();
  if (localOnly.length) {
    await upsertCloudWorkouts(uid, localOnly, now);
  }

  let nextProfileFields = null;
  let profileUpdatedAt = now;
  const localHasData = (localState.history?.length || 0) > 0 || localUpdatedAt > 0;
  if (cloudProfile && (!localHasData || cloudProfile.updatedAt >= localUpdatedAt)) {
    nextProfileFields = cloudProfile.fields;
    profileUpdatedAt = cloudProfile.updatedAt;
  } else {
    await saveCloudProfile(uid, localState, now);
    profileUpdatedAt = now;
  }

  return {
    nextProfileFields,
    mergedHistory: merged,
    uploadedCount: localOnly.length,
    profileUpdatedAt,
  };
}

// Replaces cloud state after an explicit user backup/snapshot restore.
export async function replaceCloudState(uid, restoredState) {
  const now = Date.now();
  let existingSnap;
  try {
    existingSnap = await getDocs(query(collection(db, "workouts"), where("ownerId", "==", uid)));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, "workouts");
  }

  const keepIds = new Set((restoredState.history || []).map((s) => workoutDocId(uid, s)));
  const toDelete = [];
  existingSnap.forEach((d) => {
    if (!keepIds.has(d.id)) toDelete.push(d.id);
  });

  const CHUNK = 400;
  try {
    for (let i = 0; i < toDelete.length; i += CHUNK) {
      const batch = writeBatch(db);
      toDelete.slice(i, i + CHUNK).forEach((id) => batch.delete(doc(db, "workouts", id)));
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, "workouts");
  }

  await upsertCloudWorkouts(uid, restoredState.history || [], now);
  await saveCloudProfile(uid, restoredState, now);
  return now;
}

// Subscribe to realtime profile + workout changes from other devices.
export function subscribeCloud(uid, { onProfile, onWorkouts, onError }) {
  const unsubProfile = onSnapshot(
    doc(db, "profiles", uid),
    (snap) => {
      if (snap.metadata.hasPendingWrites || !snap.exists()) return;
      const parsed = parseProfileDoc(snap.data());
      if (parsed) onProfile(parsed);
    },
    (err) => {
      try { handleFirestoreError(err, OperationType.GET, `profiles/${uid}`); }
      catch (wrapped) { onError?.(wrapped); }
    }
  );

  const unsubWorkouts = onSnapshot(
    query(collection(db, "workouts"), where("ownerId", "==", uid)),
    (snap) => {
      if (snap.metadata.hasPendingWrites) return;
      const list = [];
      snap.forEach((d) => {
        const parsed = parseWorkoutDoc(d.data());
        if (parsed) {
          const clean = { ...parsed };
          delete clean._cloudUpdatedAt;
          list.push(clean);
        }
      });
      list.sort((a, b) => (a.date || 0) - (b.date || 0));
      onWorkouts(list);
    },
    (err) => {
      try { handleFirestoreError(err, OperationType.LIST, "workouts"); }
      catch (wrapped) { onError?.(wrapped); }
    }
  );

  return () => {
    unsubProfile();
    unsubWorkouts();
  };
}
