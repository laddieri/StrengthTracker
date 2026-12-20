import test from "node:test";
import assert from "node:assert/strict";
import {
  fmtDuration,
  parseRest,
  extractJsonPayload,
  parseWorkoutImport,
  toStoredExercise,
  buildAiPrompt,
  buildSessionExport,
  buildRecentExport,
} from "./aiImport.js";

test("fmtDuration rounds cleanly across minute boundaries", () => {
  assert.equal(fmtDuration(0), "0:00");
  assert.equal(fmtDuration(59.4), "0:59");
  assert.equal(fmtDuration(59.7), "1:00");
  assert.equal(fmtDuration(119.6), "2:00");
  assert.equal(fmtDuration(185), "3:05");
});

test("parseRest handles numeric seconds, m:ss, single units, and ranges", () => {
  assert.deepEqual(parseRest({ restSec: 180 }), { restSec: 180, restLabel: "3:00" });
  assert.deepEqual(parseRest({ rest: "2:30" }), { restSec: 150, restLabel: "2:30" });
  assert.deepEqual(parseRest({ rest: "3 min" }), { restSec: 180, restLabel: "3:00" });
  assert.deepEqual(parseRest({ rest: "2-3 min" }), { restSec: 150, restLabel: "2-3 min" });
  assert.deepEqual(parseRest({ rest: "90s" }), { restSec: 90, restLabel: "1:30" });
});

test("extractJsonPayload handles prose wrappers, fenced blocks, and trailing commas", () => {
  const prose = `Sure! Here is your Gemini workout:\n{\n  "name": "Upper A",\n  "exercises": [\n    { "name": "Bench Press", "sets": 3, "reps": 5, "weight": 185, },\n  ],\n}\nLet me know how it feels!`;
  const parsed = extractJsonPayload(prose);
  assert.equal(parsed.name, "Upper A");
  assert.equal(parsed.exercises[0].weight, 185);
});

test("parseWorkoutImport preserves multi-day plans, warmups, day labels, cues, and day-specific weights", () => {
  const payload = JSON.stringify({
    name: "4-Day Upper/Lower",
    days: [
      {
        label: "Lower Heavy",
        notes: "Belt on top set",
        exercises: [
          {
            name: "Squat",
            setDetails: [{ weight: 245, reps: 3 }, { weight: 225, reps: 5 }, { weight: 225, reps: 5 }],
            rpe: "8",
            restSec: 240,
            notes: "Control descent",
            warmup: [{ bar: true, reps: 10 }, { weight: 135, reps: 5 }, { pct: 75, reps: 2 }],
          },
        ],
      },
      {
        label: "Lower Volume",
        exercises: [
          { name: "Squat", sets: 3, reps: 8, weight: 195, rir: 2, rest: "2-3 min" },
        ],
      },
    ],
  });

  const res = parseWorkoutImport(payload);
  assert.equal(res.type, "program");
  assert.equal(res.days[0].label, "Lower Heavy");
  assert.equal(res.days[0].notes, "Belt on top set");
  assert.equal(res.days[1].label, "Lower Volume");

  const heavy = toStoredExercise(res.days[0].exercises[0]);
  const vol = toStoredExercise(res.days[1].exercises[0]);
  assert.equal(heavy.weight, 245);
  assert.equal(heavy.plan.length, 3);
  assert.equal(heavy.plan[0].weight, 245);
  assert.equal(heavy.plan[1].weight, 225);
  assert.equal(heavy.warmup.length, 3);
  assert.equal(heavy.warmup[1].pct, null);
  assert.equal(heavy.warmup[1].weight, 135);
  assert.equal(heavy.rpe, "RPE 8");
  assert.equal(heavy.restSec, 240);
  assert.equal(heavy.notes, "Control descent");

  // Day 2 keeps its own weight without overwriting Day 1 or global fallback.
  assert.equal(vol.weight, 195);
  assert.equal(vol.rpe, "2 RIR");
  assert.equal(vol.restSec, 150);
  assert.equal(res.weights.Squat, 245);
});

test("parseWorkoutImport disambiguates duplicate exercise names", () => {
  const res = parseWorkoutImport(JSON.stringify({
    name: "Squat Focus",
    exercises: [
      { name: "Squat", sets: 1, reps: 3, weight: 255 },
      { name: "Squat", sets: 3, reps: 5, weight: 225 },
    ],
  }));
  assert.deepEqual(res.exercises.map((e) => e.name), ["Squat", "Squat (2)"]);
});

test("buildAiPrompt includes equipment, PRs, and recent workouts", () => {
  const state = {
    equipment: {
      activeBar: "45lb Bar",
      bars: [{ name: "45lb Bar", weight: 45 }],
      plates: [{ weight: 45, count: 4 }, { weight: 2.5, count: 2 }],
    },
    weights: { Squat: 225 },
    history: [
      {
        date: Date.UTC(2026, 11, 18, 12, 0),
        programName: "Lower A",
        dayLabel: "",
        exercises: [
          {
            name: "Squat",
            sets: 3,
            reps: 5,
            weight: 225,
            setsData: [
              { weight: 225, reps: 5, completed: true },
              { weight: 225, reps: 5, completed: true, restSec: 180 },
            ],
          },
        ],
      },
    ],
  };
  const prompt = buildAiPrompt(state, {
    allExerciseNames: () => ["Squat"],
    getExerciseStats: () => ({ heaviestSingle: { weight: 225 }, topThree: null, topFive: { weight: 225 } }),
    markWarmups: (sets) => sets.map(() => false),
    defaultEquipment: state.equipment,
  });
  assert.match(prompt, /smallest increment: 5lb/);
  assert.match(prompt, /Barbell: 45lb Bar \(45lb\)/);
  assert.match(prompt, /My recent workouts:/);
  assert.match(prompt, /Squat: 2×5 @ 225lb \(avg rest 3:00\)/);
});

test("buildSessionExport and buildRecentExport format workout summaries cleanly", () => {
  const session = {
    date: Date.UTC(2026, 11, 20, 12, 0),
    programName: "Upper A",
    dayLabel: "",
    notes: "Felt snappy",
    exercises: [
      {
        name: "Bench Press",
        setsData: [
          { weight: 185, reps: 5, completed: true },
          { weight: 185, reps: 5, completed: true, restSec: 150 },
        ],
      },
    ],
  };
  const out = buildSessionExport(session, {
    markWarmups: (s) => s.map(() => false),
    prs: [{ name: "Bench Press", type: "five", weight: 185, prevWeight: 180 }],
  });
  assert.match(out, /### Upper A/);
  assert.match(out, /Notes: Felt snappy/);
  assert.match(out, /Bench Press: 2×5 @ 185lb \(avg rest 2:30\)/);
  assert.match(out, /Bench Press 5RM: 185lb \(prev 180lb\)/);

  const recent = buildRecentExport([session], { markWarmups: (s) => s.map(() => false) });
  assert.match(recent, /last logged workout/);
});
