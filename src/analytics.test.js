import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DAY_MS,
  WEEK_MS,
  calcE1RM,
  buildExerciseSeries,
  projectStrength,
  buildDashboardData,
  nextMilestoneFor,
} from "./analytics.js";

describe("calcE1RM", () => {
  it("returns exact weight for 1-rep sets and Epley estimate for 2–12 reps", () => {
    assert.equal(calcE1RM(315, 1), 315);
    assert.equal(Math.round(calcE1RM(225, 5)), 263); // 225 * (1 + 5/30) = 262.5
    assert.equal(Math.round(calcE1RM(200, 10)), 267);
  });

  it("dampens estimates above 12 reps and returns 0 for invalid inputs", () => {
    const at12 = calcE1RM(100, 12); // 140
    const at20 = calcE1RM(100, 20); // 148 instead of 166.7
    assert.equal(Math.round(at12), 140);
    assert.ok(at20 > at12 && at20 < 155);
    assert.equal(calcE1RM(0, 5), 0);
    assert.equal(calcE1RM(135, 0), 0);
  });
});

describe("buildExerciseSeries", () => {
  it("filters warmups, supports aliases, and computes chronological e1RM, heaviest, and volume", () => {
    const t0 = Date.UTC(2026, 9, 1);
    const history = [
      {
        date: t0 + 7 * DAY_MS,
        exercises: [
          {
            name: "Strict Military Press",
            setsData: [
              { weight: 45, reps: 10 }, // warmup (before top set)
              { weight: 135, reps: 5 },
              { weight: 135, reps: 5 },
            ],
          },
        ],
      },
      {
        date: t0,
        exercises: [
          {
            name: "Overhead Press",
            setsData: [
              { weight: 45, reps: 10, warmup: true },
              { weight: 125, reps: 5, warmup: false },
              { weight: 130, reps: 3, warmup: false },
            ],
          },
        ],
      },
    ];

    const series = buildExerciseSeries(history, ["Overhead Press", "Strict Military Press"]);
    assert.equal(series.length, 2);
    assert.equal(series[0].date, t0);
    assert.equal(series[0].heaviest, 130);
    assert.equal(series[0].volume, 125 * 5 + 130 * 3);
    assert.equal(series[0].topFive, 125);
    assert.equal(series[1].date, t0 + 7 * DAY_MS);
    assert.equal(series[1].heaviest, 135);
    assert.equal(series[1].volume, 135 * 5 * 2);
  });
});

describe("projectStrength", () => {
  it("requires at least 2 sessions spanning 7+ days", () => {
    const t0 = Date.UTC(2026, 10, 1);
    const one = projectStrength([{ date: t0, e1rm: 225, heaviest: 200, volume: 3000 }], "e1rm", 12);
    assert.equal(one.hasEnoughData, false);
    assert.equal(one.current, 225);

    const tooClose = projectStrength([
      { date: t0, e1rm: 225 },
      { date: t0 + 3 * DAY_MS, e1rm: 230 },
    ], "e1rm", 12);
    assert.equal(tooClose.hasEnoughData, false);
  });

  it("projects steady gains with realistic diminishing returns over longer horizons", () => {
    const start = Date.UTC(2026, 7, 1);
    // Steady +2.5 lb/week over 8 weeks: 200 -> 220
    const pts = Array.from({ length: 9 }, (_, w) => ({
      date: start + w * WEEK_MS,
      e1rm: 200 + w * 2.5,
      heaviest: 180 + w * 2.5,
      volume: 3000 + w * 100,
    }));

    const p4 = projectStrength(pts, "e1rm", 4);
    const p12 = projectStrength(pts, "e1rm", 12);
    const p24 = projectStrength(pts, "e1rm", 24);

    assert.equal(p4.hasEnoughData, true);
    assert.equal(p4.trend, "climbing");
    assert.ok(Math.abs(p4.slopePerWeek - 2.5) < 0.15);
    // 4 weeks stays near linear (~+10 lb)
    assert.ok(p4.projected >= 229 && p4.projected <= 231);
    // 24 weeks tapers below raw linear (220 + 60 = 280)
    assert.ok(p24.projected > p12.projected);
    assert.ok(p24.projected < 275);
    assert.ok(p12.high > p12.projected && p12.low < p12.projected);
    // Next milestone after 220 is 225 with a short ETA
    assert.equal(p12.nextMilestone.target, 225);
    assert.ok(p12.nextMilestone.etaWeeks >= 1 && p12.nextMilestone.etaWeeks <= 4);
  });

  it("resists a single deload outlier via Huber reweighting", () => {
    const start = Date.UTC(2026, 7, 1);
    const pts = [
      { date: start + 0 * WEEK_MS, e1rm: 200 },
      { date: start + 1 * WEEK_MS, e1rm: 205 },
      { date: start + 2 * WEEK_MS, e1rm: 210 },
      { date: start + 3 * WEEK_MS, e1rm: 215 },
      { date: start + 4 * WEEK_MS, e1rm: 155 }, // sick / deload day
      { date: start + 5 * WEEK_MS, e1rm: 225 },
      { date: start + 6 * WEEK_MS, e1rm: 230 },
    ];
    const proj = projectStrength(pts, "e1rm", 8);
    assert.equal(proj.hasEnoughData, true);
    assert.equal(proj.trend, "climbing");
    assert.ok(proj.slopePerWeek > 3.5);
    assert.ok(proj.projected > 250);
  });

  it("damps negative trends so a short dip does not collapse to zero", () => {
    const start = Date.UTC(2026, 9, 1);
    const pts = [
      { date: start + 0 * WEEK_MS, e1rm: 250 },
      { date: start + 1 * WEEK_MS, e1rm: 245 },
      { date: start + 2 * WEEK_MS, e1rm: 240 },
      { date: start + 3 * WEEK_MS, e1rm: 235 },
    ];
    const proj = projectStrength(pts, "e1rm", 24);
    assert.equal(proj.trend, "dip");
    assert.ok(proj.projected > 190);
    assert.equal(proj.nextMilestone.etaWeeks, null);
  });
});

describe("buildDashboardData", () => {
  it("handles empty history cleanly", () => {
    const dash = buildDashboardData([], [], 12, Date.UTC(2026, 11, 21));
    assert.equal(dash.totalWorkouts, 0);
    assert.equal(dash.weeklyBars.length, 12);
    assert.equal(dash.big3.current, 0);
    assert.equal(dash.exercises.length, 0);
  });

  it("aggregates 30d volume delta, weekly cadence, and Big 3 projected total", () => {
    const now = Date.UTC(2026, 11, 21, 12);
    const history = [
      {
        date: now - 40 * DAY_MS,
        exercises: [
          { name: "Squat", setsData: [{ weight: 225, reps: 5 }, { weight: 225, reps: 5 }] },
          { name: "Bench Press", setsData: [{ weight: 155, reps: 5 }] },
        ],
      },
      {
        date: now - 20 * DAY_MS,
        exercises: [
          { name: "Squat", setsData: [{ weight: 235, reps: 5 }, { weight: 235, reps: 5 }] },
          { name: "Bench Press", setsData: [{ weight: 160, reps: 5 }] },
          { name: "Deadlift", setsData: [{ weight: 315, reps: 5 }] },
        ],
      },
      {
        date: now - 5 * DAY_MS,
        exercises: [
          { name: "Squat", setsData: [{ weight: 245, reps: 5 }, { weight: 245, reps: 5 }] },
          { name: "Bench Press", setsData: [{ weight: 165, reps: 5 }] },
          { name: "Deadlift", setsData: [{ weight: 325, reps: 5 }] },
        ],
      },
    ];
    const lib = [
      { name: "Squat", category: "Lower" },
      { name: "Bench Press", category: "Upper" },
      { name: "Deadlift", category: "Lower" },
    ];
    const dash = buildDashboardData(history, lib, 12, now);
    assert.equal(dash.totalWorkouts, 3);
    assert.equal(dash.workouts30d, 2);
    assert.ok(dash.volume30d > 0);
    assert.ok(dash.volume30dPct > 0);
    assert.equal(dash.big3.count, 3);
    assert.equal(dash.big3.hasProjection, true);
    assert.ok(dash.big3.projected > dash.big3.current);
    assert.equal(nextMilestoneFor(220), 225);
    assert.equal(nextMilestoneFor(314), 340);
  });
});
