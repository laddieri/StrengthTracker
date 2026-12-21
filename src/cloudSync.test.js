import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PROFILE_MAX_BYTES,
  WORKOUT_MAX_BYTES,
  sessionKeyFor,
  workoutDocId,
  extractProfileFields,
  buildProfileDoc,
  buildWorkoutDoc,
  parseProfileDoc,
  parseWorkoutDoc,
  mergeWorkouts,
} from "./cloudSync.js";

describe("cloudSync helpers", () => {
  it("sanitizes sessionKeyFor and builds deterministic workoutDocId", () => {
    assert.equal(sessionKeyFor({ id: "abc-123_45:6.7" }), "abc-123_45:6.7");
    assert.equal(sessionKeyFor({ id: "a/b c?d#e" }), "a_b_c_d_e");
    assert.equal(sessionKeyFor({ srcId: "strong-2026-01-01" }), "strong-2026-01-01");
    assert.equal(sessionKeyFor({ date: 1700000000000 }), "1700000000000");
    assert.equal(sessionKeyFor({}), "s");
    assert.equal(sessionKeyFor({ id: "x".repeat(200) }).length, 120);
    assert.equal(workoutDocId("uid123", { id: "sess-1" }), "uid123_sess-1");
  });

  it("extracts profile fields without history and round-trips profile docs", () => {
    const state = {
      weights: { Squat: 225 },
      programs: { Custom: [] },
      history: [{ id: "w1", date: 1000, exercises: [] }],
    };
    const fields = extractProfileFields(state);
    assert.equal("history" in fields, false);
    assert.deepEqual(fields.weights, { Squat: 225 });

    const doc = buildProfileDoc("user-1", state, 1700000001000);
    assert.equal(doc.ownerId, "user-1");
    assert.equal(doc.version, 1);
    assert.equal(doc.updatedAt, 1700000001000);

    const parsed = parseProfileDoc(doc);
    assert.deepEqual(parsed.fields, fields);
    assert.equal(parsed.updatedAt, 1700000001000);
  });

  it("enforces profile and workout size limits", () => {
    const hugeProfile = { notes: "a".repeat(PROFILE_MAX_BYTES + 10) };
    assert.throws(() => buildProfileDoc("u1", hugeProfile), /size limit/i);

    const hugeSession = { id: "big", date: 100, programName: "Big", notes: "b".repeat(WORKOUT_MAX_BYTES + 10) };
    assert.throws(() => buildWorkoutDoc("u1", hugeSession), /size limit/i);
  });

  it("round-trips workout docs and strips internal _cloudUpdatedAt field", () => {
    const session = {
      id: "sess-42",
      date: 1700000002000,
      programName: "Upper / Lower",
      dayLabel: "Day 1",
      exercises: [{ name: "Bench Press", sets: 3, reps: 5, weight: 185 }],
      _cloudUpdatedAt: 999,
    };
    const doc = buildWorkoutDoc("user-1", session, 1700000003000);
    assert.equal(doc.ownerId, "user-1");
    assert.equal(doc.sessionKey, "sess-42");
    assert.equal(doc.date, 1700000002000);
    assert.equal(doc.programName, "Upper / Lower");
    assert.equal(doc.dayLabel, "Day 1");
    assert.equal(doc.payloadJson.includes("_cloudUpdatedAt"), false);

    const parsed = parseWorkoutDoc(doc);
    assert.equal(parsed.id, "sess-42");
    assert.equal(parsed._cloudUpdatedAt, 1700000003000);
    assert.equal(parsed.exercises[0].weight, 185);
  });

  it("returns null on malformed profile or workout docs", () => {
    assert.equal(parseProfileDoc(null), null);
    assert.equal(parseProfileDoc({ stateJson: "{bad json" }), null);
    assert.equal(parseWorkoutDoc(null), null);
    assert.equal(parseWorkoutDoc({ payloadJson: "not-json" }), null);
  });

  it("merges local and cloud workouts without losing local-only sessions and sorts chronologically", () => {
    const local = [
      { id: "w2", date: 2000, programName: "Local Newer", exercises: [] },
      { id: "w1", date: 1000, programName: "Local Copy", exercises: [] },
    ];
    const cloud = [
      { id: "w1", date: 1000, programName: "Cloud Copy", exercises: [], _cloudUpdatedAt: 5000 },
      { id: "w3", date: 3000, programName: "Cloud Only", exercises: [], _cloudUpdatedAt: 6000 },
    ];
    const { merged, localOnly } = mergeWorkouts(local, cloud);
    assert.deepEqual(merged.map((s) => s.id), ["w1", "w2", "w3"]);
    assert.equal(merged[0].programName, "Cloud Copy");
    assert.equal("_cloudUpdatedAt" in merged[0], false);
    assert.deepEqual(localOnly.map((s) => s.id), ["w2"]);
  });
});
