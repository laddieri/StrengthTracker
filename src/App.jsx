import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { STORAGE_KEY, readLocalState, writeLocalState, requestPersistence, mirrorState, listBackups, exportBackup, lastExportTime, parseBackup } from "./storage.js";
import { deriveLink, encryptMessage, publish, normalizeCode, isValidCode, formatCode, cryptoAvailable, MAX_MESSAGE_BYTES } from "./tvLink.js";
import { fmtDuration, parseWorkoutImport, toStoredExercise, buildAiPrompt, buildSessionExport, buildRecentExport } from "./aiImport.js";
import { APP_BUILD, subscribeUpdateReady, checkForUpdates, applyUpdate, forceRefreshApp } from "./pwaUpdate.js";
import { subscribeAuth, signInGoogle, signOutGoogle, saveCloudProfile, upsertCloudWorkouts, deleteCloudWorkout, initialCloudSync, replaceCloudState, subscribeCloud, getStandaloneSignInUrl } from "./cloudClient.js";
import { extractProfileFields, sessionKeyFor } from "./cloudSync.js";

const EXERCISE_LIBRARY = [
  { name: "Squat",                defaultSets: 3, defaultReps: 5, increment: 5,   category: "Lower" },
  { name: "Deadlift",             defaultSets: 1, defaultReps: 5, increment: 10,  category: "Lower" },
  { name: "Bench Press",          defaultSets: 3, defaultReps: 5, increment: 2.5, category: "Upper" },
  { name: "Close-Grip Bench Press", defaultSets: 3, defaultReps: 8, increment: 2.5, category: "Upper" },
  { name: "Overhead Press",       defaultSets: 3, defaultReps: 5, increment: 2.5, category: "Upper" },
  { name: "Barbell Curl",         defaultSets: 3, defaultReps: 8, increment: 2.5, category: "Upper" },
  { name: "Skull Crusher",        defaultSets: 3, defaultReps: 8, increment: 2.5, category: "Upper" },
  { name: "Chin-Up",              defaultSets: 3, defaultReps: 5, increment: 2.5, category: "Upper" },
];

const DEFAULT_WEIGHTS = {
  "Squat": 135, "Deadlift": 135, "Bench Press": 95, "Close-Grip Bench Press": 85,
  "Overhead Press": 65, "Barbell Curl": 45, "Skull Crusher": 45, "Chin-Up": 0,
};

const DEFAULT_PROGRAMS = {
  "Starting Strength": [
    { id: "ss-a", label: "A", exercises: [
      { name: "Squat",       sets: 3, reps: 5, increment: 5  },
      { name: "Bench Press", sets: 3, reps: 5, increment: 2.5 },
      { name: "Deadlift",    sets: 1, reps: 5, increment: 10 },
    ]},
    { id: "ss-b", label: "B", exercises: [
      { name: "Squat",          sets: 3, reps: 5, increment: 5   },
      { name: "Overhead Press", sets: 3, reps: 5, increment: 2.5 },
      { name: "Chin-Up",        sets: 3, reps: 5, increment: 2.5 },
    ]},
  ],
};

const DEFAULT_EQUIPMENT = {
  activeBar: "45lb Bar",
  bars: [
    { name: "45lb Bar", weight: 45 },
    { name: "20lb Bar", weight: 20 },
  ],
  plates: [
    { weight: 45,   count: 8 },
    { weight: 35,   count: 4 },
    { weight: 25,   count: 4 },
    { weight: 10,   count: 8 },
    { weight: 5,    count: 8 },
    { weight: 2.5,  count: 4 },
    { weight: 1.25, count: 4 },
  ],
};

const WARMUP_PROTOCOL = [
  { pct: 0.4, reps: 5 },
  { pct: 0.5, reps: 5 },
  { pct: 0.6, reps: 3 },
  { pct: 0.7, reps: 2 },
];

// Per-exercise overrides for warmup protocol and smallest weight increment.
// state.exerciseSettings[name] = { increment, warmup: [{ pct, reps }] }
function defaultIncrementFor(name) {
  return EXERCISE_LIBRARY.find((e) => e.name === name)?.increment ?? 5;
}

function getExerciseSettings(state, name, fallbackIncrement) {
  const stored = state.exerciseSettings?.[name] || {};
  return {
    increment: stored.increment ?? fallbackIncrement ?? defaultIncrementFor(name),
    warmup: stored.warmup?.length ? stored.warmup : WARMUP_PROTOCOL,
  };
}

// Collect every exercise the user has touched (library + programs + history).
function allExerciseNames(state) {
  const names = new Set(EXERCISE_LIBRARY.map((e) => e.name));
  (state.customExercises || []).forEach((e) => names.add(e.name));
  Object.values(state.programs || {}).forEach((days) =>
    days.forEach((d) => d.exercises.forEach((e) => names.add(e.name)))
  );
  (state.history || []).forEach((s) => s.exercises.forEach((e) => names.add(e.name)));
  return [...names].sort();
}

// Full set of selectable exercises for the picker: the built-in library plus
// any exercise that appears in saved programs or imported/logged history.
// Non-library exercises get sensible defaults (reps inferred from history).
function buildExerciseList(state) {
  const byName = new Map();
  EXERCISE_LIBRARY.forEach((e) => byName.set(e.name, { ...e }));
  (state.customExercises || []).forEach((e) => byName.set(e.name, { ...e, custom: true }));
  allExerciseNames(state).forEach((name) => {
    if (byName.has(name)) return;
    let defaultSets = 3, defaultReps = 5;
    for (let i = (state.history || []).length - 1; i >= 0; i--) {
      const ex = state.history[i].exercises.find((e) => e.name === name);
      if (ex) { defaultReps = ex.reps || defaultReps; break; }
    }
    byName.set(name, { name, category: null, defaultSets, defaultReps, increment: getExerciseSettings(state, name).increment });
  });
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Set-type colors: work sets are green, warmups are pink.
const WORK_COLOR = "#c8f542";
const WARMUP_COLOR = "#f48fb1";
const PR_COLOR = "#ffd54f";      // a set that was a PR when performed
const CUR_PR_COLOR = "#ff7043";  // the current (most recent) record for a lift

// Determine which sets in a group are warmups. Uses the stored `warmup` flag
// when present; otherwise falls back to a heuristic: only the leading ramp-up
// sets (those before the first set at the top weight) are warmups — once a work
// set is hit, every set after it is a work set, even if lighter.
function markWarmups(sets) {
  if (sets.some((s) => "warmup" in s)) return sets.map((s) => !!s.warmup);
  const maxW = Math.max(0, ...sets.map((s) => s.weight || 0));
  const firstTop = sets.findIndex((s) => (s.weight || 0) >= maxW);
  return sets.map((_, i) => i < firstTop);
}

// Derive program-day exercises ({ name, sets, reps, increment }) from a logged
// session: count the work sets (excluding warmups) and use the most common
// work-set rep count.
function sessionToProgramExercises(session, state) {
  return session.exercises.map((ex) => {
    const sets = ex.setsData?.length ? ex.setsData : [];
    const wm = sets.length ? markWarmups(sets) : [];
    const workSets = sets.filter((_, i) => !wm[i]);
    const count = workSets.length || ex.sets || 3;
    let reps = ex.reps || 5;
    if (workSets.length) {
      const freq = {};
      workSets.forEach((s) => { freq[s.reps] = (freq[s.reps] || 0) + 1; });
      reps = Number(Object.entries(freq).sort((a, b) => b[1] - a[1])[0][0]);
    }
    return { name: ex.name, sets: count, reps, increment: getExerciseSettings(state, ex.name).increment };
  });
}

// Walk history for an exercise: heaviest single (1-rep PR), best session volume, and per-session log.
function getExerciseStats(history, name) {
  let heaviestSingle = null; // heaviest 1-rep set: { weight, date }
  let topThree = null;       // heaviest set of 3 reps: { weight, date }
  let topFive = null;        // heaviest set of 5 reps: { weight, date }
  const sessions = [];
  (history || []).forEach((s) => {
    const ex = s.exercises.find((e) => e.name === name);
    if (!ex) return;
    const sets = ex.setsData?.length ? ex.setsData : (ex.weight ? [{ weight: ex.weight, reps: ex.reps }] : []);
    if (!sets.length) return;
    const wm = markWarmups(sets);
    let volume = 0;
    sets.forEach((set, i) => {
      if (wm[i]) return;
      const w = set.weight || 0, r = set.reps || 0;
      volume += w * r;
      if (r >= 1 && (!heaviestSingle || w > heaviestSingle.weight)) heaviestSingle = { weight: w, date: s.date };
      if (r === 3 && (!topThree || w > topThree.weight)) topThree = { weight: w, date: s.date };
      if (r === 5 && (!topFive || w > topFive.weight)) topFive = { weight: w, date: s.date };
    });
    sessions.push({ date: s.date, sets, volume });
  });
  return { heaviestSingle, topThree, topFive, sessions: sessions.reverse() };
}

// Identify the individual sets that set a new PR (heaviest single-rep or
// heaviest 5-rep, per exercise) at the time they were performed, walking
// history chronologically. Returns a Map of `${date}|${name}|${setIndex}` ->
// { single?, five?, curSingle?, curFive? }, where cur* marks the set holding
// the current (most recent) record. Warmup sets are ignored.
function computePrSetKeys(history) {
  const keys = new Map();
  const singleMax = {}, fiveMax = {}, curSingleKey = {}, curFiveKey = {};
  [...(history || [])].sort((a, b) => a.date - b.date).forEach((s) => {
    s.exercises.forEach((ex) => {
      const sets = ex.setsData || [];
      if (!sets.length) return;
      const wm = markWarmups(sets);
      sets.forEach((set, i) => {
        if (wm[i]) return;
        const w = set.weight || 0, r = set.reps || 0;
        if (w <= 0) return;
        const key = `${s.date}|${ex.name}|${i}`;
        if (r >= 1 && w > (singleMax[ex.name] ?? 0)) { singleMax[ex.name] = w; keys.set(key, { ...keys.get(key), single: true }); curSingleKey[ex.name] = key; }
        if (r === 5 && w > (fiveMax[ex.name] ?? 0)) { fiveMax[ex.name] = w; keys.set(key, { ...keys.get(key), five: true }); curFiveKey[ex.name] = key; }
      });
    });
  });
  Object.values(curSingleKey).forEach((k) => keys.set(k, { ...keys.get(k), curSingle: true }));
  Object.values(curFiveKey).forEach((k) => keys.set(k, { ...keys.get(k), curFive: true }));
  return keys;
}

// Derive chip styling info from a PR-map entry (or undefined for a normal set).
function prInfo(pr) {
  if (!pr) return null;
  const isCur = !!(pr.curSingle || pr.curFive);
  const label = pr.curSingle ? "current single-rep PR" : pr.curFive ? "current top-5 PR" : pr.single ? "single-rep PR" : "top-5 PR";
  return { isCur, color: isCur ? CUR_PR_COLOR : PR_COLOR, label };
}

function calcPlateLoading(targetWeight, barWeight, plates) {
  const perSide = (targetWeight - barWeight) / 2;
  if (perSide < 0) return null;
  if (perSide < 0.001) return [];
  const result = [];
  let rem = perSide;
  const sorted = [...plates].sort((a, b) => b.weight - a.weight);
  for (const p of sorted) {
    const use = Math.min(Math.floor(rem / p.weight + 1e-9), Math.floor(p.count / 2));
    if (use > 0) { result.push({ weight: p.weight, count: use }); rem = Math.round((rem - use * p.weight) * 1000) / 1000; }
  }
  return Math.abs(rem) < 0.01 ? result : null;
}

// The editable "base" list of warmup rows: a leading bar-only row, then the
// protocol's percentage rows. Each row carries { pct, reps, weight, barOnly },
// where a null `weight` means "derive from pct × working weight" (auto-tracks
// the working weight) and a non-null `weight` is an explicit manual override.
function defaultWarmupRows(protocol = WARMUP_PROTOCOL) {
  return [
    { pct: null, reps: 10, weight: null, barOnly: true },
    ...protocol.map(({ pct, reps }) => ({ pct, reps, weight: null })),
  ];
}

// Resolve a base row list into concrete { pct, reps, weight, barOnly } rows,
// computing each weight from its percentage unless a manual weight is set.
function resolveWarmupRows(rows, workingWeight, barWeight, rounding = 2.5) {
  const unit = rounding > 0 ? rounding : 2.5;
  return rows.map((row) => {
    const auto = row.barOnly || row.pct == null
      ? barWeight
      : Math.max(Math.round(workingWeight * row.pct / unit) * unit, barWeight);
    return { ...row, weight: row.weight != null ? row.weight : auto };
  });
}

const CATEGORY_COLORS = { Lower: "#7eb8f7", Upper: "#c8f542", Power: "#f7a07e" };

// Major lifts shown on the Records page. `names` lists aliases so PRs are found
// across naming variants (e.g. imported "Strict Military Press").
const MAJOR_LIFTS = [
  { label: "Squat", names: ["Squat"] },
  { label: "Bench Press", names: ["Bench Press"] },
  { label: "Deadlift", names: ["Deadlift"] },
  { label: "Strict Press", names: ["Overhead Press", "Strict Military Press", "Strict Press", "Military Press"] },
];
const uid = () => Math.random().toString(36).slice(2, 9);

// Derive each set's rest time (seconds since the previously-completed set) from
// completion timestamps, so the data stays correct even when sets are toggled.
function computeRests(sets) {
  const order = sets.map((s, idx) => ({ idx, at: s.completedAt })).filter((o) => o.at).sort((a, b) => a.at - b.at);
  const restByIdx = {};
  order.forEach((o, k) => { restByIdx[o.idx] = k === 0 ? null : Math.round((o.at - order[k - 1].at) / 1000); });
  return sets.map((s, idx) => ({ ...s, restSec: s.completedAt ? (restByIdx[idx] ?? null) : null }));
}

// ---- Strong CSV import ----------------------------------------------------
const KG_TO_LB = 1 / 0.45359237;
const roundWeight = (lb) => Math.round((Math.round(lb / 0.25) * 0.25) * 100) / 100;

// Map Strong's exercise names onto this app's library where they correspond.
const STRONG_ALIASES = {
  "Squat": "Squat",
  "Bench Press": "Bench Press",
  "Deadlift": "Deadlift",
  "Overhead Press": "Overhead Press",
  "Chin Up": "Chin-Up",
  "Bicep Curl": "Barbell Curl",
  "Skullcrusher": "Skull Crusher",
  "Bench Press - Close Grip": "Close-Grip Bench Press",
};

function autoMapExerciseName(raw) {
  const base = raw.replace(/\s*\((?:Barbell|Dumbbell|Machine|Cable|Smith Machine|Bodyweight|Plate Loaded|Weighted)\)\s*$/i, "").trim();
  return STRONG_ALIASES[base] || base;
}

// Character-level CSV parser: handles quoted fields, escaped quotes, and
// newlines inside quotes. Delimiter is configurable (Strong uses ';').
function parseCSV(text, delim) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === delim) { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// Parse a Strong export into a normalized, flat list of rep-based sets.
function parseStrongCsv(rawText) {
  const text = String(rawText || "").replace(/^\uFEFF/, "");
  const delim = (text.split("\n")[0].match(/;/g) || []).length >= (text.split("\n")[0].match(/,/g) || []).length ? ";" : ",";
  const rows = parseCSV(text, delim).filter((r) => r.some((c) => c.trim() !== ""));
  if (rows.length < 2) throw new Error("File looks empty.");
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (pred) => header.findIndex(pred);
  const idx = {
    workoutNo: col((h) => h.includes("workout") && h.includes("#")),
    date: col((h) => h === "date"),
    workoutName: col((h) => h === "workout name"),
    exercise: col((h) => h === "exercise name"),
    setOrder: col((h) => h === "set order"),
    weight: col((h) => h.includes("weight")),
    reps: col((h) => h === "reps"),
  };
  if (idx.exercise < 0 || idx.reps < 0 || idx.weight < 0) throw new Error("This doesn't look like a Strong export (missing Exercise/Weight/Reps columns).");
  const weightIsKg = (header[idx.weight] || "").includes("kg");

  const sets = [];
  const exerciseCounts = {};
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const order = (r[idx.setOrder] || "").trim();
    if (order === "Rest Timer" || order === "Note") continue; // metadata rows, not sets
    const reps = parseInt(r[idx.reps], 10);
    if (!Number.isFinite(reps) || reps <= 0) continue; // skip cardio / time-only rows
    const rawWeight = parseFloat(r[idx.weight]) || 0;
    const setType = order === "W" ? "warmup" : order === "D" ? "drop" : "work";
    const srcExercise = (r[idx.exercise] || "Unknown").trim();
    const dateMs = Date.parse((r[idx.date] || "").replace(" ", "T"));
    sets.push({
      workoutNo: (r[idx.workoutNo] || "").trim() || String(dateMs),
      dateMs: Number.isFinite(dateMs) ? dateMs : 0,
      workoutName: (r[idx.workoutName] || "Workout").trim(),
      srcExercise,
      setType,
      weight: roundWeight(weightIsKg ? rawWeight * KG_TO_LB : rawWeight),
      reps,
    });
    exerciseCounts[srcExercise] = (exerciseCounts[srcExercise] || 0) + 1;
  }
  if (!sets.length) throw new Error("No logged sets found in the file.");
  const dates = sets.map((s) => s.dateMs).filter(Boolean).sort((a, b) => a - b);
  const workouts = new Set(sets.map((s) => s.workoutNo));
  return {
    sets,
    exerciseCounts,
    summary: { sets: sets.length, workouts: workouts.size, exercises: Object.keys(exerciseCounts).length, from: dates[0], to: dates[dates.length - 1] },
  };
}

// Turn parsed sets + a source→target name mapping into app-format sessions.
function buildImportSessions(parsed, mapping) {
  const groups = new Map(); // workoutNo -> { dateMs, workoutName, exercises: Map }
  for (const s of parsed.sets) {
    if (!groups.has(s.workoutNo)) groups.set(s.workoutNo, { dateMs: s.dateMs, workoutName: s.workoutName, exercises: new Map() });
    const g = groups.get(s.workoutNo);
    const target = (mapping[s.srcExercise] || s.srcExercise).trim();
    if (!target) continue;
    if (!g.exercises.has(target)) g.exercises.set(target, []);
    g.exercises.get(target).push({ weight: s.weight, reps: s.reps, completed: true, _type: s.setType });
  }
  const sessions = [];
  for (const [workoutNo, g] of groups) {
    const exercises = [...g.exercises].map(([name, items]) => {
      const work = items.filter((it) => it._type !== "warmup");
      const ref = (work.length ? work : items).reduce((a, b) => (b.weight > a.weight ? b : a));
      return { name, sets: items.length, reps: ref.reps, weight: ref.weight, setsData: items.map(({ weight, reps, completed, _type }) => ({ weight, reps, completed, warmup: _type === "warmup" })) };
    });
    sessions.push({ date: g.dateMs, programName: g.workoutName, dayLabel: "", exercises, imported: true, srcId: `strong:${workoutNo}:${g.dateMs}` });
  }
  return sessions.sort((a, b) => a.date - b.date);
}

// Seed a per-exercise increment for brand-new (non-library) imported exercises
// that have no saved settings yet, so their +/- step honors the imported value
// instead of the generic default. Existing settings and known library lifts
// are left untouched.
function seedImportedIncrements(state, exercises) {
  const next = { ...(state.exerciseSettings || {}) };
  exercises.forEach((e) => {
    const known = EXERCISE_LIBRARY.some((l) => l.name === e.name);
    if (!known && !next[e.name] && e.increment > 0) {
      next[e.name] = { ...getExerciseSettings(state, e.name), increment: e.increment };
    }
  });
  return next;
}

const defaultState = () => ({ weights: { ...DEFAULT_WEIGHTS }, history: [], programs: DEFAULT_PROGRAMS, activeProgram: "Starting Strength", currentDayIndex: 0, equipment: DEFAULT_EQUIPMENT, customWorkout: { exercises: [] }, exerciseSettings: {}, customExercises: [], programMode: false, autoIncrement: false });
// Fill in fields added in later versions so older saves/backups still load.
const normalizeState = (saved) => ({ equipment: DEFAULT_EQUIPMENT, customWorkout: { exercises: [] }, exerciseSettings: {}, customExercises: [], programMode: false, autoIncrement: false, ...saved, history: Array.isArray(saved.history) ? saved.history : [] });
// loadFailed = data exists but couldn't be read; saving is blocked until the
// user restores or explicitly starts fresh, so it is never overwritten.
const initialLoad = () => {
  const { state, ok } = readLocalState();
  return { state: state ? normalizeState(state) : defaultState(), loadFailed: !ok, fresh: ok && !state };
};

// In-progress workout (completed work sets, warmup completion, light-day
// toggles) is persisted separately so it survives navigation, reloads, and
// closing the app. Kept apart from the main state to avoid re-serializing the
// full history on every set edit.
const ACTIVE_KEY = "strengthtracker_active";
const emptyActive = () => ({ completedSets: {}, warmupDone: {}, warmupOverrides: {}, lightDays: {}, isCustomMode: true });
const loadActive = () => {
  try {
    const saved = localStorage.getItem(ACTIVE_KEY);
    if (saved) return { ...emptyActive(), ...JSON.parse(saved) };
  } catch { /* ignore */ }
  return emptyActive();
};
// Any completed work set or checked warmup means a workout is in progress.
const hasActiveProgress = (completedSets, warmupDone) =>
  Object.values(completedSets || {}).some((c) => c?.sets?.some((s) => s.completed)) ||
  Object.values(warmupDone || {}).some((d) => Object.values(d || {}).some(Boolean));
// Earliest completed-set timestamp = when the workout started (null if unknown).
const workoutStartTime = (completedSets) => {
  let min = Infinity;
  Object.values(completedSets || {}).forEach((c) => c?.sets?.forEach((s) => { if (s.completedAt && s.completedAt < min) min = s.completedAt; }));
  return Number.isFinite(min) ? min : null;
};

// Format a day label cleanly: short labels like "A" / "1" get a "DAY " prefix,
// while descriptive labels like "Upper A" or "Push" are shown as-is.
const formatDayTitle = (label) => (label && label.length <= 2 ? `DAY ${label}` : (label || "DAY"));

// ---- TV dashboard snapshot -------------------------------------------------
// Compact, self-contained description of the current workout for the TV page
// (see TvView.jsx): everything the TV needs is precomputed here, using the
// same light-day / warmup / plate math as ExerciseCard, so the TV never needs
// the full app state.
function platesText(weight, barWeight, plates) {
  if (!(weight > 0)) return "";
  if (weight <= barWeight) return "bar";
  const loading = calcPlateLoading(weight, barWeight, plates);
  if (loading === null) return "?";
  return loading.map(({ weight: w, count }) => (count > 1 ? `${count}×${w}` : `${w}`)).join(" + ");
}

function buildTvSnapshot({ state, exercises, completedSets, warmupDone, warmupOverrides, lightDays, inCustom, title, sub }) {
  const eq = state.equipment || DEFAULT_EQUIPMENT;
  const bar = eq.bars.find((b) => b.name === eq.activeBar) || eq.bars[0] || { weight: 45 };
  const pl = (w) => platesText(w, bar.weight, eq.plates);
  const ex = exercises.map((e) => {
    const settings = getExerciseSettings(state, e.name, e.increment);
    const increment = settings.increment;
    const unit = increment > 0 ? increment : 2.5;
    const weight = e.weight != null ? e.weight : (state.weights[e.name] ?? 0);
    const light = !!(inCustom && lightDays[e.name]);
    const effWeight = light ? Math.round((Math.round((weight * 0.85) / unit) * unit) * 100) / 100 : weight;
    const effReps = light ? 5 : e.reps;
    const sets = completedSets[e.name]?.sets || e.plan || Array.from({ length: e.sets }, () => ({ weight: effWeight, reps: effReps }));
    const baseWarmup = warmupOverrides[e.name] || (e.warmup?.length ? e.warmup : defaultWarmupRows(settings.warmup));
    const warm = effWeight > 0 ? resolveWarmupRows(baseWarmup, effWeight, bar.weight, increment) : [];
    const wd = warmupDone[e.name] || {};
    return {
      n: e.name, w: effWeight, r: effReps,
      ...(light ? { light: 1 } : {}),
      ...(e.rpe ? { rpe: e.rpe } : {}),
      ...(e.notes ? { note: e.notes } : {}),
      ...(e.restSec ? { rest: e.restSec } : {}),
      wu: warm.map((row, i) => [row.weight, row.reps, wd[i] ? 1 : 0, pl(row.weight)]),
      s: sets.map((st) => [st.weight ?? 0, st.reps ?? 0, st.completed ? 1 : 0, st.completedAt || 0, pl(st.weight ?? 0)]),
    };
  });
  return { v: 1, title, sub, bar: bar.weight, ex };
}

// Shrinks a snapshot until its encrypted form fits in one relay message.
const utf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
function fitTvSnapshot(snap) {
  const byteLen = (str) => (utf8Encoder ? utf8Encoder.encode(str).length : str.length);
  const sizeOf = (o) => Math.ceil(((byteLen(JSON.stringify(o)) + 28) * 4) / 3) + 8;
  if (sizeOf(snap) <= MAX_MESSAGE_BYTES) return snap;
  let s = { ...snap, ex: snap.ex.map((e) => { const copy = { ...e }; delete copy.note; return copy; }) };
  if (sizeOf(s) <= MAX_MESSAGE_BYTES) return s;
  s = { ...s, ex: s.ex.map((e) => ({ ...e, wu: e.wu.map((w) => [w[0], w[1], w[2], ""]) })) };
  if (sizeOf(s) <= MAX_MESSAGE_BYTES) return s;
  s = { ...s, ex: s.ex.map((e) => ({ ...e, wu: [] })) };
  if (sizeOf(s) <= MAX_MESSAGE_BYTES) return s;
  return { ...s, ex: s.ex.map((e) => ({ ...e, s: e.s.map((x) => [x[0], x[1], x[2], x[3], ""]) })) };
}

const NO_EXERCISES = [];
const TV_CODE_KEY = "strengthtracker_tv_code";
const TV_HEARTBEAT_MS = 5 * 60 * 1000;

function TvLinkSection({ code, status, onPair, onUnpair }) {
  const [input, setInput] = useState("");
  const [err, setErr] = useState(null);
  const tvUrl = `${window.location.origin}/tv`;
  const submit = () => {
    const c = normalizeCode(input);
    if (!isValidCode(c)) { setErr("Enter the 8-character code shown on your TV."); return; }
    setErr(null); setInput(""); onPair(c);
  };
  const box = { background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "12px 14px" };
  return (
    <div style={{ marginTop: 24 }}>
      <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 }}>TV DISPLAY</div>
      <div style={box}>
        <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", lineHeight: 1.6 }}>
          Show your live workout on a TV. On the TV's browser open <span style={{ color: "#c8f542" }}>{tvUrl}</span>, then enter the code it shows here.
        </div>
        {!cryptoAvailable() ? (
          <div style={{ fontSize: 11, color: "#e0a252", fontFamily: "monospace", marginTop: 8 }}>This browser can't encrypt the link (it needs HTTPS).</div>
        ) : code ? (
          <>
            <div style={{ fontSize: 12, color: "#d0d0d0", fontFamily: "monospace", marginTop: 10 }}>
              📺 Linked to <span style={{ color: "#c8f542", fontWeight: 700 }}>{formatCode(code)}</span>
            </div>
            <div style={{ fontSize: 10, fontFamily: "monospace", marginTop: 4, color: status.error ? "#f7a07e" : "#707070" }}>
              {status.error ? `Couldn't reach the TV relay: ${status.error}` : status.at ? `Last update sent ${new Date(status.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}` : "Sending…"}
            </div>
            <button onClick={onUnpair} style={smallBtn(false)}>DISCONNECT</button>
          </>
        ) : (
          <div style={{ display: "flex", gap: 6, marginTop: 10, alignItems: "center" }}>
            <input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") submit(); }} placeholder="ABCD-EFGH" autoCapitalize="characters" autoCorrect="off" spellCheck={false}
              style={{ flex: 1, minWidth: 0, background: "#111", border: "1px solid #3c3c3c", borderRadius: 6, color: "#e0e0e0", fontSize: 15, fontWeight: 700, padding: "8px 10px", fontFamily: "monospace", letterSpacing: 2, outline: "none", textTransform: "uppercase" }} />
            <button onClick={submit} style={{ ...smallBtn(true), marginTop: 0, marginRight: 0 }}>CONNECT</button>
          </div>
        )}
        {err && <div style={{ fontSize: 11, color: "#f7a07e", fontFamily: "monospace", marginTop: 8 }}>{err}</div>}
        <div style={{ fontSize: 9, color: "#606060", fontFamily: "monospace", marginTop: 10, lineHeight: 1.5 }}>
          Updates go through the free ntfy.sh relay, end-to-end encrypted with a key derived from the code.
        </div>
      </div>
    </div>
  );
}

// Numeric input that avoids the controlled-number quirk where leading zeros
// (e.g. "03") stick around. Filters non-numeric characters, strips leading
// zeros as you type, and selects-all on focus so typing replaces.
function NumberInput({ value, onChange, integer = false, style, ...rest }) {
  const [text, setText] = useState(null);
  const display = text != null ? text : (value === "" || value == null ? "" : String(value));
  const handleChange = (e) => {
    let raw = e.target.value.replace(integer ? /[^\d]/g : /[^\d.]/g, "");
    if (!integer) {
      const dot = raw.indexOf(".");
      if (dot >= 0) raw = raw.slice(0, dot + 1) + raw.slice(dot + 1).replace(/\./g, "");
    }
    raw = raw.replace(/^0+(?=\d)/, "");
    setText(raw);
    const n = integer ? parseInt(raw, 10) : parseFloat(raw);
    onChange(Number.isFinite(n) ? n : 0);
  };
  return (
    <input
      type="text"
      inputMode={integer ? "numeric" : "decimal"}
      value={display}
      onChange={handleChange}
      onFocus={(e) => e.target.select()}
      onBlur={() => setText(null)}
      style={style}
      {...rest}
    />
  );
}

function PlateLoadingDisplay({ weight, barWeight, plates }) {
  if (weight <= 0) return null;
  if (weight < barWeight) return <span style={{ fontSize: 10, fontFamily: "monospace", color: "#909090" }}>bar only</span>;
  const loading = calcPlateLoading(weight, barWeight, plates);
  if (loading === null) return <span style={{ fontSize: 10, fontFamily: "monospace", color: "#e05252" }}>can't load</span>;
  if (loading.length === 0) return <span style={{ fontSize: 10, fontFamily: "monospace", color: "#808080" }}>bar only</span>;
  return (
    <span style={{ fontSize: 10, fontFamily: "monospace", color: "#909090" }}>
      {loading.map(({ weight: pw, count }, i) => (
        <span key={pw}>{i > 0 && <span style={{ color: "#707070" }}> + </span>}<span style={{ color: "#7eb8f7" }}>{count > 1 ? `${count}×` : ""}{pw}</span></span>
      ))}
      <span style={{ color: "#707070" }}> / side</span>
    </span>
  );
}

function WarmupSection({ workingWeight, equipment, protocol, programmedWarmup, rounding, initialDone, onDoneChange, override, onOverrideChange }) {
  const [open, setOpen] = useState(true);
  const [editing, setEditing] = useState(false);
  const [done, setDone] = useState(() => initialDone || {});
  useEffect(() => { onDoneChange?.(done); }, [done, onDoneChange]);
  const bar = equipment.bars.find((b) => b.name === equipment.activeBar) || equipment.bars[0];

  // Base rows come from: (1) local in-workout override, (2) imported/programmed
  // warmup for this exercise, or (3) the exercise's saved default protocol.
  const baseRows = override || (programmedWarmup?.length ? programmedWarmup : defaultWarmupRows(protocol));
  const sets = resolveWarmupRows(baseRows, workingWeight, bar.weight, rounding);
  const customized = !!override;

  const toggle = (i) => setDone((d) => ({ ...d, [i]: !d[i] }));
  const doneCount = sets.filter((_, i) => done[i]).length;

  // Edits below are ephemeral: they write a workout-local override and never
  // touch the exercise's saved settings.
  const commit = (rows) => onOverrideChange?.(rows.map((r) => ({ pct: r.pct, reps: r.reps, weight: r.weight, barOnly: r.barOnly })));
  const editRow = (i, patch) => commit(baseRows.map((r, idx) => idx === i ? { ...r, ...patch } : r));
  // Changing the percentage clears any manual weight so it tracks the % again.
  const setPct = (i, pctInt) => editRow(i, pctInt > 0 ? { pct: pctInt / 100, weight: null } : { pct: null });
  const setWeight = (i, w) => editRow(i, { weight: w });
  const setReps = (i, r) => editRow(i, { reps: r });
  const addRow = () => {
    const last = baseRows[baseRows.length - 1] || { pct: 0.5, reps: 5 };
    commit([...baseRows, { pct: Math.min(1, (last.pct ?? 0.5) + 0.1), reps: last.reps ?? 5, weight: null }]);
  };
  const removeRow = (i) => {
    commit(baseRows.filter((_, idx) => idx !== i));
    // Re-index completion flags so later rows keep their checked state.
    setDone((d) => { const next = {}; Object.keys(d).forEach((k) => { const n = Number(k); if (n < i) next[n] = d[k]; else if (n > i) next[n - 1] = d[k]; }); return next; });
  };
  const resetWarmup = () => { onOverrideChange?.(null); setDone({}); };

  const repInp = { background: "#111", border: "1px solid #3c3c3c", borderRadius: 4, color: "#e0e0e0", textAlign: "center", fontSize: 12, fontWeight: 700, padding: "2px 0", fontFamily: "monospace", width: 30, outline: "none" };
  const editInp = { background: "#111", border: "1px solid #3c3c3c", borderRadius: 4, color: "#e0e0e0", textAlign: "center", fontSize: 12, fontWeight: 700, padding: "3px 0", fontFamily: "monospace", outline: "none" };
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button onClick={() => setOpen((o) => !o)} style={{ background: "none", border: `1px solid ${WARMUP_COLOR}55`, borderRadius: 4, color: WARMUP_COLOR, cursor: "pointer", fontFamily: "monospace", fontSize: 9, padding: "4px 10px", letterSpacing: 1 }}>
          {open ? "▲ WARMUP" : "▼ WARMUP"} <span style={{ color: doneCount === sets.length ? WARMUP_COLOR : "#707070" }}>{doneCount}/{sets.length}</span>
        </button>
        {open && (
          <button onClick={() => setEditing((e) => !e)} style={{ background: editing ? `${WARMUP_COLOR}18` : "none", border: `1px solid ${editing ? WARMUP_COLOR : "#3c3c3c"}`, borderRadius: 4, color: editing ? WARMUP_COLOR : "#909090", cursor: "pointer", fontFamily: "monospace", fontSize: 9, padding: "4px 10px", letterSpacing: 1 }}>{editing ? "✓ DONE" : "✎ EDIT"}</button>
        )}
        {open && customized && (
          <button onClick={resetWarmup} title="Reset to this exercise's default warmup" style={{ background: "none", border: "1px solid #3c3c3c", borderRadius: 4, color: "#909090", cursor: "pointer", fontFamily: "monospace", fontSize: 9, padding: "4px 8px", letterSpacing: 1 }}>RESET</button>
        )}
      </div>
      {open && editing && (
        <div style={{ fontSize: 9, color: "#707070", fontFamily: "monospace", marginTop: 6, marginBottom: 2 }}>adjust % · weight · reps · sets — applies to this workout only</div>
      )}
      {open && (
        <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 4 }}>
          {sets.map(({ pct, reps, weight, barOnly }, i) => (
            <div key={i} style={{ background: done[i] ? "rgba(244,143,177,0.08)" : "#1d1d1d", border: `1px solid ${done[i] ? WARMUP_COLOR : "#383838"}`, borderLeft: `3px solid ${WARMUP_COLOR}`, borderRadius: 6, padding: "7px 10px 7px 12px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, transition: "all 0.15s" }}>
              {editing ? (
                <>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", minWidth: 0, flexWrap: "wrap" }}>
                    {barOnly
                      ? <span style={{ color: WARMUP_COLOR, fontFamily: "monospace", fontSize: 10, minWidth: 28 }}>BAR</span>
                      : <span style={{ display: "flex", alignItems: "center", gap: 2 }}>
                          <NumberInput integer value={pct != null ? Math.round(pct * 100) : ""} placeholder="—" onChange={(n) => setPct(i, n)} style={{ ...editInp, width: 34 }} />
                          <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10 }}>%</span>
                        </span>}
                    <NumberInput value={weight} onChange={(n) => setWeight(i, n)} style={{ ...editInp, width: 48 }} />
                    <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10 }}>lb×</span>
                    <NumberInput integer value={reps} onChange={(n) => setReps(i, n)} style={{ ...editInp, width: 34 }} />
                    <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10 }}>r</span>
                  </div>
                  <button onClick={() => removeRow(i)} disabled={sets.length <= 1} title="Remove this warmup set" aria-label="Remove warmup set" style={{ width: 28, height: 28, borderRadius: 6, border: "1px solid #3c3c3c", background: "#1e1e1e", color: sets.length <= 1 ? "#3c3c3c" : "#e05252", cursor: sets.length <= 1 ? "default" : "pointer", fontSize: 13, flexShrink: 0 }}>✕</button>
                </>
              ) : (
                <>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", minWidth: 0 }}>
                    <span style={{ color: WARMUP_COLOR, fontFamily: "monospace", fontSize: 10, minWidth: 28 }}>{barOnly ? "BAR" : pct != null ? `${Math.round(pct * 100)}%` : "SET"}</span>
                    <span style={{ color: "#c0c0c0", fontWeight: 700, fontSize: 13 }}>{weight}lb</span>
                    <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10 }}>×</span>
                    <NumberInput integer value={reps} onChange={(n) => setReps(i, n)} style={repInp} />
                    <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10 }}>r</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <PlateLoadingDisplay weight={weight} barWeight={bar.weight} plates={equipment.plates} />
                    <button onClick={() => toggle(i)} aria-label={done[i] ? "Uncheck warmup set" : "Complete warmup set"} style={{ width: 28, height: 28, borderRadius: 6, border: `2px solid ${done[i] ? WARMUP_COLOR : "#4a4a4a"}`, background: done[i] ? WARMUP_COLOR : "transparent", color: done[i] ? "#0a0a0a" : "#4a4a4a", fontSize: 14, cursor: "pointer", transition: "all 0.15s", flexShrink: 0 }}>{done[i] ? "✓" : ""}</button>
                  </div>
                </>
              )}
            </div>
          ))}
          {editing && (
            <button onClick={addRow} style={{ width: "100%", padding: "6px 0", background: "transparent", border: "1px dashed #3c3c3c", borderRadius: 6, color: "#808080", cursor: "pointer", fontFamily: "monospace", fontSize: 10, letterSpacing: 1 }}>+ ADD WARMUP SET</button>
          )}
        </div>
      )}
    </div>
  );
}

function SetTracker({ sets, defaultReps, defaultWeight, onUpdate, initialSets, equipment, targetRestSec }) {
  const bar = equipment?.bars.find((b) => b.name === equipment.activeBar) || equipment?.bars[0];
  const [setsData, setSetsData] = useState(
    () => (initialSets && initialSets.length)
      ? initialSets.map((s) => ({ ...s }))
      : Array.from({ length: sets }, () => ({ weight: defaultWeight, reps: defaultReps, completed: false }))
  );
  // When the working weight or reps change (e.g. +/- buttons or toggling light
  // day), sync them onto sets that aren't completed yet. Adjusting state during
  // render (guarded) is React's recommended alternative to doing this in an
  // effect.
  const [prevWeight, setPrevWeight] = useState(defaultWeight);
  if (prevWeight !== defaultWeight) {
    setPrevWeight(defaultWeight);
    setSetsData((prev) => prev.map((s) => s.completed ? s : { ...s, weight: defaultWeight }));
  }
  const [prevReps, setPrevReps] = useState(defaultReps);
  if (prevReps !== defaultReps) {
    setPrevReps(defaultReps);
    setSetsData((prev) => prev.map((s) => s.completed ? s : { ...s, reps: defaultReps }));
  }

  useEffect(() => {
    onUpdate(setsData.length > 0 && setsData.every((s) => s.completed), setsData);
  }, [setsData, onUpdate]);

  const toggle = (i) => setSetsData((prev) => {
    const now = Date.now();
    const next = prev.map((s, idx) => idx === i ? { ...s, completed: !s.completed, completedAt: !s.completed ? now : null } : s);
    return computeRests(next);
  });
  const updateField = (i, field, val) => setSetsData((prev) => prev.map((s, idx) => idx === i ? { ...s, [field]: val } : s));
  const addSet = () => setSetsData((prev) => {
    const last = prev[prev.length - 1] || { weight: defaultWeight, reps: defaultReps };
    return [...prev, { weight: last.weight, reps: last.reps, completed: false }];
  });
  const removeSet = (i) => setSetsData((prev) => prev.length > 1 ? computeRests(prev.filter((_, idx) => idx !== i)) : prev);

  // Live count-up rest timer: runs from the most recent set completion while
  // there are still sets left to do.
  const lastCompletedAt = setsData.reduce((m, s) => (s.completedAt && s.completedAt > m ? s.completedAt : m), 0);
  const resting = lastCompletedAt > 0 && setsData.some((s) => !s.completed);
  const [nowTs, setNowTs] = useState(() => Date.now());
  useEffect(() => {
    if (!resting) return;
    const id = setInterval(() => setNowTs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [resting, lastCompletedAt]);
  const restElapsed = resting ? Math.max(0, Math.round((nowTs - lastCompletedAt) / 1000)) : null;
  const restReady = restElapsed != null && targetRestSec && restElapsed >= targetRestSec;
  const restColor = restReady ? "#c8f542" : "#7eb8f7";

  const canRemove = setsData.length > 1;
  const inpStyle = { background: "#111", border: "1px solid #3c3c3c", borderRadius: 4, color: "#e0e0e0", textAlign: "center", fontSize: 14, fontWeight: 700, padding: "4px 0", fontFamily: "monospace", outline: "none" };
  return (
    <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 5 }}>
      {restElapsed != null && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: restReady ? "rgba(200,245,66,0.1)" : "rgba(126,184,247,0.08)", border: `1px solid ${restColor}`, borderRadius: 8, padding: "6px 12px" }}>
          <span style={{ color: restColor, fontFamily: "monospace", fontSize: 10, letterSpacing: 1 }}>
            {restReady ? `✓ REST READY · GOAL ${fmtDuration(targetRestSec)}` : targetRestSec ? `⏱ RESTING · GOAL ${fmtDuration(targetRestSec)}` : "⏱ RESTING"}
          </span>
          <span style={{ color: restColor, fontFamily: "monospace", fontSize: 16, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtDuration(restElapsed)}</span>
        </div>
      )}
      {setsData.map((set, i) => (
        <div key={i} style={{ background: set.completed ? "rgba(200,245,66,0.06)" : "#1a1a1a", border: `1px solid ${set.completed ? WORK_COLOR : "#383838"}`, borderLeft: `3px solid ${WORK_COLOR}`, borderRadius: 8, padding: "7px 10px", transition: "all 0.15s" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button onClick={() => removeSet(i)} disabled={!canRemove} aria-label="Remove set" style={{ width: 26, height: 26, borderRadius: 4, border: "1px solid #383838", background: "transparent", color: canRemove ? "#909090" : "#383838", cursor: canRemove ? "pointer" : "default", fontSize: 15, flexShrink: 0, lineHeight: 1 }}>−</button>
            <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10, minWidth: 14, textAlign: "center" }}>{i + 1}</span>
            <NumberInput value={set.weight} onChange={(n) => updateField(i, "weight", n)} style={{ ...inpStyle, width: 56 }} />
            <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10 }}>lb×</span>
            <NumberInput integer value={set.reps} onChange={(n) => updateField(i, "reps", n)} style={{ ...inpStyle, width: 32 }} />
            <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10, flex: 1 }}>r{set.restSec != null && <span style={{ color: "#7eb8f7", marginLeft: 6 }}>· rest {fmtDuration(set.restSec)}</span>}</span>
            <button onClick={() => toggle(i)} aria-label={set.completed ? "Uncheck set" : "Complete set"} style={{ width: 34, height: 34, borderRadius: 6, border: `2px solid ${set.completed ? "#c8f542" : "#4a4a4a"}`, background: set.completed ? "#c8f542" : "transparent", color: set.completed ? "#0a0a0a" : "#4a4a4a", fontSize: 16, cursor: "pointer", transition: "all 0.15s", flexShrink: 0 }}>{set.completed ? "✓" : ""}</button>
          </div>
          {bar && set.weight > 0 && <div style={{ paddingLeft: 46, marginTop: 4 }}><PlateLoadingDisplay weight={set.weight} barWeight={bar.weight} plates={equipment.plates} /></div>}
        </div>
      ))}
      <button onClick={addSet} style={{ width: "100%", padding: "6px 0", background: "transparent", border: "1px dashed #3c3c3c", borderRadius: 6, color: "#808080", cursor: "pointer", fontFamily: "monospace", fontSize: 10, letterSpacing: 1 }}>+ ADD SET</button>
    </div>
  );
}

function ExerciseCard({ exercise, weight, onWeightChange, onComplete, equipment, settings, exerciseList = EXERCISE_LIBRARY, autoIncrement = false, onOpenDetail, allowLightDay, lightDay, onLightDayToggle, initialSets, warmupDone, onWarmupDone, warmupOverride, onWarmupOverride }) {
  const initialDone = !!(initialSets && initialSets.length && initialSets.every((s) => s.completed));
  const [done, setDone] = useState(initialDone);
  const lib = exerciseList.find((e) => e.name === exercise.name);
  const catColor = (lib && CATEGORY_COLORS[lib.category]) || "#888";
  const increment = settings?.increment ?? exercise.increment ?? 5;
  const handleUpdate = useCallback((isDone, setsData) => {
    setDone(isDone);
    onComplete(exercise.name, isDone, setsData);
  }, [onComplete, exercise.name]);
  const handleWarmupDone = useCallback((d) => onWarmupDone(exercise.name, d), [onWarmupDone, exercise.name]);
  const handleWarmupOverride = useCallback((rows) => onWarmupOverride?.(exercise.name, rows), [onWarmupOverride, exercise.name]);

  // Light day: 85% of the top weight, rounded to the exercise's increment, at 5
  // reps — applied to both the work sets and the warmup calculation.
  const unit = increment > 0 ? increment : 2.5;
  const lightWeight = Math.round((Math.round((weight * 0.85) / unit) * unit) * 100) / 100;
  const on = allowLightDay && lightDay;
  const effWeight = on ? lightWeight : weight;
  const effReps = on ? 5 : exercise.reps;
  return (
    <div style={{ background: done ? "rgba(200,245,66,0.04)" : "#1c1c1c", border: `1px solid ${done ? "#c8f542" : on ? "#7eb8f7" : "#383838"}`, borderLeft: `3px solid ${done ? "#c8f542" : catColor}`, borderRadius: 10, padding: "18px 20px", transition: "all 0.3s" }}>
      {allowLightDay && (
        <button onClick={() => onLightDayToggle(exercise.name, !lightDay)} style={{ width: "100%", marginBottom: 14, padding: "7px 12px", borderRadius: 6, border: `1px solid ${on ? "#7eb8f7" : "#3c3c3c"}`, background: on ? "rgba(126,184,247,0.12)" : "transparent", color: on ? "#7eb8f7" : "#909090", cursor: "pointer", fontFamily: "monospace", fontSize: 10, fontWeight: 700, letterSpacing: 1, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span>☀ LIGHT DAY {on ? "ON" : "OFF"}</span>
          <span style={{ color: on ? "#7eb8f7" : "#707070" }}>{on ? `5 × ${lightWeight}lb · 85%` : "tap to enable"}</span>
        </button>
      )}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button onClick={() => onOpenDetail?.(exercise.name)} style={{ background: "none", border: "none", padding: 0, fontSize: 17, fontWeight: 700, color: done ? "#c8f542" : "#f0f0f0", letterSpacing: 1, cursor: onOpenDetail ? "pointer" : "default", textAlign: "left" }}>{exercise.name}</button>
            {onOpenDetail && <button onClick={() => onOpenDetail(exercise.name)} title="History & settings" aria-label={`View history for ${exercise.name}`} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 13, color: "#707070", padding: 0 }}>📊</button>}
            {done && <span style={{ color: "#c8f542" }}>✓</span>}
          </div>
          <div style={{ color: "#808080", fontSize: 11, marginTop: 2, fontFamily: "monospace", display: "flex", flexWrap: "wrap", gap: "2px 8px" }}>
            <span>{exercise.sets}×{exercise.reps}{autoIncrement && increment > 0 ? ` · +${increment}lb` : ""}</span>
            {exercise.rpe && <span style={{ color: "#f7a07e" }}>{exercise.rpe}</span>}
            {exercise.restLabel && <span style={{ color: "#7eb8f7" }}>⏱ {exercise.restLabel}</span>}
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4, flexShrink: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button onClick={() => onWeightChange(Math.max(0, weight - increment))} aria-label="Decrease weight" style={{ width: 32, height: 32, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: "#aaa", cursor: "pointer", fontSize: 18 }}>−</button>
            <div style={{ minWidth: 56, textAlign: "center" }}>
              <div style={{ fontSize: 22, fontWeight: 700, color: "#c8f542" }}>{weight}</div>
              <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace" }}>LBS</div>
            </div>
            <button onClick={() => onWeightChange(weight + increment)} aria-label="Increase weight" style={{ width: 32, height: 32, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: "#aaa", cursor: "pointer", fontSize: 18 }}>+</button>
          </div>
        </div>
      </div>
      {exercise.notes && (
        <div style={{ marginTop: 10, padding: "6px 10px", background: "#151515", border: "1px solid #2c2c2c", borderRadius: 6, color: "#b0b0b0", fontSize: 11, fontFamily: "monospace", lineHeight: 1.5 }}>
          {exercise.notes}
        </div>
      )}
      {equipment && effWeight > 0 && <div style={{ marginTop: 12 }}><WarmupSection key={on ? "light" : "full"} workingWeight={effWeight} equipment={equipment} protocol={settings?.warmup} programmedWarmup={exercise.warmup} rounding={increment} initialDone={warmupDone} onDoneChange={handleWarmupDone} override={warmupOverride} onOverrideChange={handleWarmupOverride} /></div>}
      <SetTracker sets={exercise.sets} defaultReps={effReps} defaultWeight={effWeight} onUpdate={handleUpdate} initialSets={initialSets} equipment={equipment} targetRestSec={exercise.restSec} />
    </div>
  );
}

function ExercisePicker({ usedNames, onAdd, exercises = EXERCISE_LIBRARY }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const q = search.trim().toLowerCase();
  const filtered = exercises.filter((e) => !usedNames.includes(e.name) && e.name.toLowerCase().includes(q));
  const exactMatch = exercises.some((e) => e.name.toLowerCase() === q) || usedNames.some((n) => n.toLowerCase() === q);
  const inp = { background: "#1d1d1d", border: "1px solid #3c3c3c", borderRadius: 6, color: "#f0f0f0", fontFamily: "monospace", fontSize: 12, padding: "7px 10px", outline: "none" };
  const add = (name) => { onAdd(name); setOpen(false); setSearch(""); };
  if (!open) return <button onClick={() => setOpen(true)} style={{ width: "100%", marginTop: 8, padding: 10, background: "transparent", border: "1px dashed #3c3c3c", borderRadius: 6, color: "#808080", cursor: "pointer", fontFamily: "monospace", fontSize: 11 }}>+ ADD EXERCISE</button>;
  return (
    <div style={{ marginTop: 8 }}>
      <input autoFocus value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search or type a new exercise..." style={{ ...inp, width: "100%", marginBottom: 6 }} />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
        {filtered.map((ex) => {
          const c = CATEGORY_COLORS[ex.category] || "#9a9a9a";
          return <button key={ex.name} onClick={() => add(ex.name)} style={{ padding: "6px 12px", borderRadius: 5, border: `1px solid ${c}44`, background: `${c}11`, color: c, fontFamily: "monospace", fontSize: 12, cursor: "pointer" }}>{ex.name}</button>;
        })}
        {q && !exactMatch && <button onClick={() => add(search.trim())} style={{ padding: "6px 12px", borderRadius: 5, border: "1px dashed #c8f542", background: "rgba(200,245,66,0.08)", color: "#c8f542", fontFamily: "monospace", fontSize: 12, cursor: "pointer" }}>+ create “{search.trim()}”</button>}
        {!filtered.length && !q && <span style={{ color: "#707070", fontSize: 12, fontFamily: "monospace" }}>No exercises found</span>}
      </div>
      <button onClick={() => setOpen(false)} style={{ marginTop: 6, background: "none", border: "none", color: "#707070", cursor: "pointer", fontSize: 11, fontFamily: "monospace" }}>cancel</button>
    </div>
  );
}

function ProgramBuilder({ programs, editingName, onSave, onClose, exercises = EXERCISE_LIBRARY }) {
  const existing = editingName && programs[editingName];
  const [name, setName] = useState(editingName || "");
  const [days, setDays] = useState(() => existing ? JSON.parse(JSON.stringify(existing)) : [{ id: uid(), label: "A", exercises: [] }]);
  const addDay = () => setDays((d) => [...d, { id: uid(), label: String.fromCharCode(65 + (d.length % 26)), exercises: [] }]);
  const removeDay = (id) => setDays((d) => d.filter((x) => x.id !== id));
  const updateLabel = (id, label) => setDays((d) => d.map((x) => x.id === id ? { ...x, label: label.slice(0, 24) } : x));
  const addExercise = (dayId, exName) => { const lib = exercises.find((e) => e.name === exName) || { defaultSets: 3, defaultReps: 5, increment: 5 }; setDays((d) => d.map((day) => day.id !== dayId ? day : { ...day, exercises: [...day.exercises, { name: exName, sets: lib.defaultSets, reps: lib.defaultReps, increment: lib.increment }] })); };
  const removeExercise = (dayId, exName) => setDays((d) => d.map((day) => day.id !== dayId ? day : { ...day, exercises: day.exercises.filter((e) => e.name !== exName) }));
  const updateField = (dayId, exName, field, val) => setDays((d) => d.map((day) => day.id !== dayId ? day : { ...day, exercises: day.exercises.map((e) => e.name !== exName ? e : { ...e, [field]: val }) }));
  const moveEx = (dayId, exName, dir) => setDays((d) => d.map((day) => { if (day.id !== dayId) return day; const exes = [...day.exercises]; const idx = exes.findIndex((e) => e.name === exName); const next = idx + dir; if (next < 0 || next >= exes.length) return day; [exes[idx], exes[next]] = [exes[next], exes[idx]]; return { ...day, exercises: exes }; }));
  const handleSave = () => {
    const trimmed = name.trim();
    if (!trimmed) return alert("Enter a program name");
    if (trimmed !== editingName && programs[trimmed] && !confirm(`Replace existing program "${trimmed}"?`)) return;
    if (!days.length) return alert("Add at least one day");
    if (days.some((d) => !d.exercises.length)) return alert("Every day needs at least one exercise");
    onSave(trimmed, days.map((d, i) => ({ ...d, label: d.label.trim() || String.fromCharCode(65 + (i % 26)) })), editingName);
  };
  const inp = (extra = {}) => ({ background: "#080808", border: "1px solid #3c3c3c", borderRadius: 6, color: "#f0f0f0", fontFamily: "monospace", fontSize: 12, padding: "6px 10px", outline: "none", ...extra });
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.97)", zIndex: 100, overflowY: "auto" }}>
      <div style={{ maxWidth: 600, margin: "0 auto", padding: "20px 16px 100px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20 }}>
          <div style={{ fontSize: 20, fontWeight: 900, color: "#c8f542", letterSpacing: 2 }}>{editingName ? "EDIT PROGRAM" : "NEW PROGRAM"}</div>
          <button onClick={onClose} aria-label="Close" style={{ background: "none", border: "none", color: "#909090", cursor: "pointer", fontSize: 24, padding: "4px 8px" }}>✕</button>
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginBottom: 6 }}>PROGRAM NAME</div>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Texas Method, 3-Day Split..." style={{ ...inp({ width: "100%", fontSize: 14, padding: "10px 12px" }) }} />
        </div>
        {days.map((day) => (
          <div key={day.id} style={{ background: "#1d1d1d", border: "1px solid #383838", borderRadius: 10, padding: 14, marginBottom: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flex: 1 }}>
                <span style={{ fontSize: 10, color: "#808080", fontFamily: "monospace" }}>LABEL</span>
                <input value={day.label} onChange={(e) => updateLabel(day.id, e.target.value)} placeholder="A, Upper 1..." style={{ ...inp({ flex: 1, maxWidth: 180, fontSize: 15, color: "#c8f542", fontWeight: 900, padding: "4px 10px" }) }} />
              </div>
              {days.length > 1 && <button onClick={() => removeDay(day.id)} style={{ background: "none", border: "1px solid #3c3c3c", borderRadius: 4, color: "#909090", cursor: "pointer", padding: "5px 10px", fontFamily: "monospace", fontSize: 10 }}>REMOVE</button>}
            </div>
            {day.exercises.map((ex, exIdx) => {
              const lib = exercises.find((e) => e.name === ex.name);
              const c = (lib && CATEGORY_COLORS[lib.category]) || "#9a9a9a";
              return (
                <div key={ex.name} style={{ background: "#1a1a1a", border: "1px solid #383838", borderLeft: `3px solid ${c}`, borderRadius: 6, padding: "10px 12px", marginBottom: 6 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: 14, fontWeight: 700, color: "#ddd" }}>{ex.name}</span>
                    <div style={{ display: "flex", gap: 4 }}>
                      <button onClick={() => moveEx(day.id, ex.name, -1)} disabled={exIdx === 0} style={{ ...inp({ padding: "3px 8px", color: exIdx === 0 ? "#4a4a4a" : "#aaa", cursor: exIdx === 0 ? "default" : "pointer" }) }}>↑</button>
                      <button onClick={() => moveEx(day.id, ex.name, 1)} disabled={exIdx === day.exercises.length - 1} style={{ ...inp({ padding: "3px 8px", color: exIdx === day.exercises.length - 1 ? "#4a4a4a" : "#aaa", cursor: exIdx === day.exercises.length - 1 ? "default" : "pointer" }) }}>↓</button>
                      <button onClick={() => removeExercise(day.id, ex.name)} style={{ ...inp({ padding: "3px 8px", color: "#e05252", cursor: "pointer" }) }}>✕</button>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                    {[["SETS","sets"],["REPS","reps"],["+LB","increment"]].map(([label, field]) => (
                      <div key={field}>
                        <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace", marginBottom: 3 }}>{label}</div>
                        <NumberInput value={ex[field]} integer={field !== "increment"} onChange={(n) => updateField(day.id, ex.name, field, n)} style={{ ...inp({ width: 62, textAlign: "center" }) }} />
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
            <ExercisePicker usedNames={day.exercises.map((e) => e.name)} onAdd={(n) => addExercise(day.id, n)} exercises={exercises} />
          </div>
        ))}
        <button onClick={addDay} style={{ width: "100%", padding: 12, background: "transparent", border: "1px dashed #3c3c3c", borderRadius: 8, color: "#808080", cursor: "pointer", fontFamily: "monospace", fontSize: 11, marginBottom: 12 }}>+ ADD DAY</button>
        <button onClick={handleSave} style={{ width: "100%", padding: 16, background: "#c8f542", border: "none", borderRadius: 8, color: "#0a0a0a", fontWeight: 900, fontSize: 15, letterSpacing: 2, cursor: "pointer" }}>SAVE PROGRAM</button>
      </div>
    </div>
  );
}

function SessionCard({ session: s, prKeys, onSaveAsProgram, onRepeat, onEdit, onDelete }) {
  const [copied, setCopied] = useState(false);
  const copyForAi = async () => {
    const text = buildSessionExport(s, { markWarmups });
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      window.prompt("Copy workout log for your AI:", text);
    }
  };
  const showDay = s.dayLabel && s.dayLabel !== "Custom" && s.dayLabel !== s.programName;
  const actionBtn = (color) => ({ background: "none", border: "1px solid #3c3c3c", borderRadius: 5, color, cursor: "pointer", padding: "3px 7px", fontFamily: "monospace", fontSize: 9, fontWeight: 700, letterSpacing: 0.5 });
  return (
    <div style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 10, padding: "14px 18px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 6, gap: 8 }}>
        <span style={{ color: "#c8f542", fontWeight: 700, fontSize: 14 }}>
          {s.programName}{showDay ? ` — ${formatDayTitle(s.dayLabel)}` : ""}
          {s.imported && <span style={{ color: "#707070", fontSize: 9, fontFamily: "monospace", marginLeft: 6, border: "1px solid #383838", borderRadius: 3, padding: "1px 5px" }}>IMPORTED</span>}
        </span>
        <span style={{ color: "#707070", fontSize: 11, fontFamily: "monospace", flexShrink: 0 }}>{new Date(s.date).toLocaleDateString()}</span>
      </div>
      {s.notes && (
        <div style={{ fontSize: 11, color: "#9a9a9a", fontFamily: "monospace", marginBottom: 8, lineHeight: 1.4 }}>{s.notes}</div>
      )}
      {s.exercises.map((ex, exIdx) => (
        <div key={`${ex.name}-${exIdx}`} style={{ marginBottom: 4 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, fontFamily: "monospace" }}>
            <span style={{ color: "#aaa" }}>{ex.name}</span>
            {!ex.setsData?.length && <span style={{ color: "#808080" }}>{ex.sets}×{ex.reps} @ {ex.weight}lb</span>}
          </div>
          {ex.setsData?.length > 0 && (() => { const wm = markWarmups(ex.setsData); return (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 3 }}>
              {ex.setsData.map((set, si) => {
                const info = prInfo(prKeys.get(`${s.date}|${ex.name}|${si}`));
                const c = info ? info.color : (wm[si] ? WARMUP_COLOR : WORK_COLOR);
                return (
                <span key={si} title={info ? info.label : `${wm[si] ? "warmup" : "work"} set${set.restSec != null ? ` · ${fmtDuration(set.restSec)} rest before` : ""}`} style={{ fontSize: 10, fontFamily: "monospace", color: c, background: `${c}${info ? "22" : "14"}`, border: `1px solid ${info ? c : `${c}33`}`, borderRadius: 4, padding: "2px 6px", fontWeight: info ? 700 : 400, boxShadow: info ? `0 0 ${info.isCur ? 8 : 6}px ${c}${info.isCur ? "99" : "55"}` : "none" }}>{info && (info.isCur ? "🏆 " : "★ ")}{set.weight}lb×{set.reps}{set.restSec != null && <span style={{ color: "#5a7ea6" }}> ⏱{fmtDuration(set.restSec)}</span>}</span>
              ); })}
            </div>
          ); })()}
        </div>
      ))}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10, paddingTop: 8, borderTop: "1px solid #2a2a2a" }}>
        <button onClick={copyForAi} title="Copy workout summary to paste into Gemini / AI" style={{ ...actionBtn(copied ? "#0a0a0a" : "#c8f542"), background: copied ? "#c8f542" : "none", borderColor: copied ? "#c8f542" : "#3c3c3c" }}>{copied ? "✓ COPIED" : "⧉ AI LOG"}</button>
        {onRepeat && <button onClick={() => onRepeat(s)} title="Do this workout again (same exercises & weights)" style={actionBtn("#c8f542")}>↻ REPEAT</button>}
        {onSaveAsProgram && <button onClick={() => onSaveAsProgram(s)} title="Save this workout as a program day" style={actionBtn("#7eb8f7")}>+ PROGRAM</button>}
        {onEdit && <button onClick={() => onEdit(s)} title="Edit sets or notes" style={actionBtn("#aaa")}>✎ EDIT</button>}
        {onDelete && <button onClick={() => onDelete(s)} title="Delete this workout" aria-label="Delete workout" style={{ ...actionBtn("#e05252"), marginLeft: "auto" }}>✕</button>}
      </div>
    </div>
  );
}

const HISTORY_PAGE = 30;
function HistoryView({ history, onSaveAsProgram, onRepeat, onEdit, onDelete }) {
  const prKeys = useMemo(() => computePrSetKeys(history), [history]);
  const [limit, setLimit] = useState(HISTORY_PAGE);
  const reversed = useMemo(() => [...history].reverse(), [history]);
  if (!history.length) return <div style={{ textAlign: "center", color: "#707070", padding: "60px 0", fontFamily: "monospace", fontSize: 12 }}>NO SESSIONS LOGGED YET</div>;
  const visible = reversed.slice(0, limit);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {visible.map((s, i) => <SessionCard key={s.id || s.srcId || `${s.date}-${i}`} session={s} prKeys={prKeys} onSaveAsProgram={onSaveAsProgram} onRepeat={onRepeat} onEdit={onEdit} onDelete={onDelete} />)}
      {reversed.length > limit && (
        <button onClick={() => setLimit((n) => n + HISTORY_PAGE)} style={{ width: "100%", padding: 12, background: "#1c1c1c", border: "1px solid #3c3c3c", borderRadius: 8, color: "#c8f542", fontFamily: "monospace", fontSize: 11, fontWeight: 700, cursor: "pointer", letterSpacing: 1 }}>
          SHOW MORE ({reversed.length - limit} remaining)
        </button>
      )}
    </div>
  );
}

const CAL_WEEKDAYS = ["S", "M", "T", "W", "T", "F", "S"];
const CAL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const calToday = () => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth(), d: d.getDate() }; };

// Month calendar of past workouts. Days with workouts are marked; tapping one
// shows that day's session details below.
function CalendarView({ history, onSaveAsProgram, onRepeat, onEdit, onDelete }) {
  const prKeys = useMemo(() => computePrSetKeys(history), [history]);
  const byDay = useMemo(() => {
    const m = {};
    (history || []).forEach((s) => { const d = new Date(s.date); const k = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; (m[k] = m[k] || []).push(s); });
    return m;
  }, [history]);
  const [today] = useState(calToday);
  const [{ y, m }, setYM] = useState(() => {
    if (history && history.length) { const d = new Date(history[history.length - 1].date); return { y: d.getFullYear(), m: d.getMonth() }; }
    return { y: today.y, m: today.m };
  });
  const [popover, setPopover] = useState(null);

  if (!history.length) return <div style={{ textAlign: "center", color: "#707070", padding: "60px 0", fontFamily: "monospace", fontSize: 12 }}>NO SESSIONS LOGGED YET</div>;

  const move = (dir) => { setPopover(null); setYM(({ y, m }) => { let nm = m + dir, ny = y; if (nm < 0) { nm = 11; ny--; } if (nm > 11) { nm = 0; ny++; } return { y: ny, m: nm }; }); };
  const openDay = (e, k) => {
    if (popover?.key === k) { setPopover(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const width = Math.min(340, vw - 24);
    const left = Math.max(12, Math.min(r.left + r.width / 2 - width / 2, vw - width - 12));
    const below = r.bottom < vh * 0.5;
    setPopover({
      key: k, left, width, below,
      arrowLeft: Math.max(14, Math.min(r.left + r.width / 2 - left, width - 14)),
      ...(below ? { top: r.bottom + 10, maxHeight: vh - r.bottom - 28 } : { bottom: vh - r.top + 10, maxHeight: r.top - 28 }),
    });
  };
  const firstDow = new Date(y, m, 1).getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < firstDow; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <button onClick={() => move(-1)} style={{ background: "#1d1d1d", border: "1px solid #3c3c3c", borderRadius: 6, color: "#aaa", cursor: "pointer", padding: "6px 14px", fontSize: 16 }}>‹</button>
        <div style={{ fontSize: 15, fontWeight: 800, letterSpacing: 1, color: "#e8e8e8" }}>{CAL_MONTHS[m]} {y}</div>
        <button onClick={() => move(1)} style={{ background: "#1d1d1d", border: "1px solid #3c3c3c", borderRadius: 6, color: "#aaa", cursor: "pointer", padding: "6px 14px", fontSize: 16 }}>›</button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4 }}>
        {CAL_WEEKDAYS.map((w, i) => <div key={i} style={{ textAlign: "center", fontSize: 9, color: "#707070", fontFamily: "monospace", paddingBottom: 2 }}>{w}</div>)}
        {cells.map((d, i) => {
          if (d == null) return <div key={i} />;
          const k = `${y}-${m}-${d}`;
          const has = !!byDay[k];
          const isToday = today.y === y && today.m === m && today.d === d;
          const isSel = popover?.key === k;
          return (
            <button key={i} onClick={(e) => has && openDay(e, k)} disabled={!has}
              style={{ aspectRatio: "1", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 2, borderRadius: 8,
                border: `1px solid ${isSel ? "#c8f542" : isToday ? "#7eb8f7" : "#262626"}`,
                background: has ? (isSel ? "rgba(200,245,66,0.16)" : "rgba(200,245,66,0.07)") : "#161616",
                color: has ? "#e8e8e8" : "#555", cursor: has ? "pointer" : "default", fontSize: 13, fontWeight: has ? 700 : 400, fontFamily: "monospace", padding: 0 }}>
              {d}
              {has && <span style={{ display: "flex", gap: 2 }}>{byDay[k].slice(0, 3).map((_, j) => <span key={j} style={{ width: 4, height: 4, borderRadius: "50%", background: "#c8f542" }} />)}</span>}
            </button>
          );
        })}
      </div>

      {popover && (() => { const sessions = byDay[popover.key] || []; return (
        <>
          <div onClick={() => setPopover(null)} style={{ position: "fixed", inset: 0, zIndex: 120 }} />
          <div style={{ position: "fixed", left: popover.left, width: popover.width, ...(popover.below ? { top: popover.top } : { bottom: popover.bottom }), maxHeight: popover.maxHeight, overflowY: "auto", zIndex: 121, background: "#161616", border: "1px solid #c8f542", borderRadius: 12, padding: 10, boxShadow: "0 10px 34px rgba(0,0,0,0.7)", display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ position: "absolute", left: popover.arrowLeft - 7, width: 0, height: 0, borderLeft: "7px solid transparent", borderRight: "7px solid transparent", ...(popover.below ? { top: -7, borderBottom: "7px solid #c8f542" } : { bottom: -7, borderTop: "7px solid #c8f542" }) }} />
            {sessions.map((s, i) => <SessionCard key={s.id || s.srcId || `${s.date}-${i}`} session={s} prKeys={prKeys} onSaveAsProgram={onSaveAsProgram ? (x) => { setPopover(null); onSaveAsProgram(x); } : undefined} onRepeat={onRepeat ? (x) => { setPopover(null); onRepeat(x); } : undefined} onEdit={onEdit ? (x) => { setPopover(null); onEdit(x); } : undefined} onDelete={onDelete ? (x) => { setPopover(null); onDelete(x); } : undefined} />)}
          </div>
        </>
      ); })()}
    </div>
  );
}

function RecordsView({ history, exerciseList = EXERCISE_LIBRARY }) {
  const rows = useMemo(() => MAJOR_LIFTS.map((lift) => {
    let single = null, five = null, catColor = "#9a9a9a";
    lift.names.forEach((nm) => {
      const libCat = exerciseList.find((e) => e.name === nm)?.category;
      if (libCat && CATEGORY_COLORS[libCat]) catColor = CATEGORY_COLORS[libCat];
      const st = getExerciseStats(history, nm);
      if (st.heaviestSingle && (!single || st.heaviestSingle.weight > single.weight)) single = st.heaviestSingle;
      if (st.topFive && (!five || st.topFive.weight > five.weight)) five = st.topFive;
    });
    return { label: lift.label, single, five, catColor };
  }), [history, exerciseList]);
  return (
    <div>
      <div style={{ fontSize: 22, fontWeight: 900, letterSpacing: 2, marginBottom: 6 }}>RECORDS</div>
      <div style={{ fontSize: 11, color: "#707070", fontFamily: "monospace", marginBottom: 18 }}>current single-rep & 5-rep PRs for the major lifts</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {rows.map(({ label, single, five, catColor }) => (
          <div key={label} style={{ background: "#181818", border: "1px solid #383838", borderLeft: `3px solid ${catColor}`, borderRadius: 10, padding: "14px 16px" }}>
            <div style={{ fontSize: 16, fontWeight: 800, color: "#e8e8e8", marginBottom: 10 }}>{label}</div>
            <div style={{ display: "flex", gap: 10 }}>
              <PrCard label="HEAVIEST SINGLE" value={single ? `${single.weight}lb` : ""} sub={single ? new Date(single.date).toLocaleDateString() : "no sets logged yet"} />
              <PrCard label="TOP SET OF 5" value={five ? `${five.weight}lb` : ""} sub={five ? new Date(five.date).toLocaleDateString() : "no 5-rep sets logged"} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function EquipmentView({ equipment, onUpdate, notifPermission, onEnableNotifications, programMode, onToggleProgramMode, autoIncrement, onToggleAutoIncrement }) {
  const updateBar = (name) => onUpdate({ ...equipment, activeBar: name });
  const updateCount = (weight, delta) => onUpdate({
    ...equipment,
    plates: equipment.plates.map((p) => p.weight === weight ? { ...p, count: Math.max(0, p.count + delta) } : p),
  });
  const toggleBtn = (on, onClick, label) => (
    <button role="switch" aria-checked={on} aria-label={label} onClick={onClick} style={{ flexShrink: 0, width: 52, height: 30, borderRadius: 15, border: "none", background: on ? "#c8f542" : "#3a3a3a", cursor: "pointer", position: "relative", transition: "background 0.15s" }}>
      <span style={{ position: "absolute", top: 3, left: on ? 25 : 3, width: 24, height: 24, borderRadius: "50%", background: on ? "#0a0a0a" : "#e0e0e0", transition: "left 0.15s" }} />
    </button>
  );
  return (
    <div>
      <div style={{ fontSize: 22, fontWeight: 900, letterSpacing: 2, marginBottom: 16 }}>SETTINGS</div>

      <div style={{ marginBottom: 24, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1 }}>TRAINING MODE</div>
        <div style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "12px 14px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div>
            <div style={{ fontSize: 12, color: "#d0d0d0", fontWeight: 700 }}>Recurring program</div>
            <div style={{ fontSize: 10, color: "#707070", fontFamily: "monospace", marginTop: 3, lineHeight: 1.5 }}>Follow a program's days in sequence. Off = every session is a custom workout.</div>
          </div>
          {toggleBtn(programMode, () => onToggleProgramMode(!programMode), "Recurring program")}
        </div>
        <div style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "12px 14px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div>
            <div style={{ fontSize: 12, color: "#d0d0d0", fontWeight: 700 }}>Auto-increment weights</div>
            <div style={{ fontSize: 10, color: "#707070", fontFamily: "monospace", marginTop: 3, lineHeight: 1.5 }}>Automatically add each lift's increment on finish. Keep off when using AI-programmed weights.</div>
          </div>
          {toggleBtn(autoIncrement, () => onToggleAutoIncrement(!autoIncrement), "Auto-increment weights")}
        </div>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 }}>BARBELL</div>
        <div style={{ display: "flex", gap: 8 }}>
          {equipment.bars.map((b) => (
            <button key={b.name} onClick={() => updateBar(b.name)} style={{ padding: "10px 16px", borderRadius: 7, border: `1px solid ${b.name === equipment.activeBar ? "#c8f542" : "#1e1e1e"}`, background: b.name === equipment.activeBar ? "rgba(200,245,66,0.08)" : "#1c1c1c", color: b.name === equipment.activeBar ? "#c8f542" : "#909090", fontFamily: "monospace", fontSize: 12, cursor: "pointer", fontWeight: 700 }}>
              {b.name}
            </button>
          ))}
        </div>
      </div>

      <div>
        <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 }}>PLATES — adjust how many you have available</div>
        {equipment.plates.map((p) => (
          <div key={p.weight} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "10px 14px", marginBottom: 6 }}>
            <div>
              <span style={{ color: "#d0d0d0", fontFamily: "monospace", fontSize: 13, fontWeight: 700 }}>{p.weight}lb</span>
              <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10, marginLeft: 10 }}>{Math.floor(p.count / 2)} pair{Math.floor(p.count / 2) !== 1 ? "s" : ""}</span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button onClick={() => updateCount(p.weight, -2)} style={{ width: 30, height: 30, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: "#aaa", cursor: "pointer", fontSize: 16 }}>−</button>
              <span style={{ minWidth: 28, textAlign: "center", color: "#c8f542", fontWeight: 700, fontFamily: "monospace", fontSize: 14 }}>{p.count}</span>
              <button onClick={() => updateCount(p.weight, 2)} style={{ width: 30, height: 30, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: "#aaa", cursor: "pointer", fontSize: 16 }}>+</button>
            </div>
          </div>
        ))}
      </div>

      <div style={{ marginTop: 24 }}>
        <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 }}>WORKOUT NOTIFICATION</div>
        <div style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "12px 14px" }}>
          <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", lineHeight: 1.6, marginBottom: 10 }}>
            Show an ongoing notification with the elapsed time while a workout is in progress. The timer updates while the app is open.
          </div>
          {notifPermission === "unsupported"
            ? <div style={{ fontSize: 11, color: "#707070", fontFamily: "monospace" }}>Not supported on this browser.</div>
            : notifPermission === "granted"
              ? <div style={{ fontSize: 12, color: "#c8f542", fontFamily: "monospace", fontWeight: 700 }}>✓ Enabled</div>
              : notifPermission === "denied"
                ? <div style={{ fontSize: 11, color: "#e0a252", fontFamily: "monospace" }}>Blocked — enable notifications for this site in your browser settings.</div>
                : <button onClick={onEnableNotifications} style={{ padding: "9px 16px", background: "#c8f542", border: "none", borderRadius: 6, color: "#0a0a0a", fontWeight: 900, fontSize: 12, cursor: "pointer", letterSpacing: 1 }}>🔔 ENABLE NOTIFICATIONS</button>}
        </div>
      </div>
    </div>
  );
}

function PrCard({ label, value, sub }) {
  return (
    <div style={{ flex: 1, background: "#1c1c1c", border: "1px solid #383838", borderRadius: 10, padding: "14px 16px" }}>
      <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace", letterSpacing: 1 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 900, color: value ? "#c8f542" : "#4a4a4a", marginTop: 4 }}>{value || "—"}</div>
      {sub && <div style={{ fontSize: 9, color: "#707070", fontFamily: "monospace", marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

const chartDay = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)}`; };
const CHART_RANGES = [["1M", 30], ["3M", 90], ["6M", 180], ["1Y", 365], ["ALL", null]];

// Line graph for one exercise. A metric toggle plots either the heaviest
// weight per session or the top set by weight × reps. Range buttons zoom the
// time frame; tapping the plot selects the nearest node.
const CHART_METRICS = [["weight", "HEAVIEST"], ["volume", "TOP SET (W×R)"]];
function ExerciseChart({ sessions }) {
  const [metric, setMetric] = useState("weight");
  const points = useMemo(() => (
    [...sessions].reverse().map((s) => {
      let top = null;
      s.sets.forEach((set) => {
        const w = set.weight || 0, r = set.reps || 0;
        if (w <= 0) return;
        const score = metric === "volume" ? w * r : w + r / 1000;
        if (!top || score > top.score) top = { weight: w, reps: r, score };
      });
      if (!top) return null;
      return { date: s.date, weight: top.weight, reps: top.reps, value: metric === "volume" ? top.weight * top.reps : top.weight };
    }).filter(Boolean)
  ), [sessions, metric]);

  const [rangeIdx, setRangeIdx] = useState(CHART_RANGES.length - 1);
  const [sel, setSel] = useState(null);

  const maxDate = points.length ? points[points.length - 1].date : 0;
  const days = CHART_RANGES[rangeIdx][1];
  const cutoff = days ? maxDate - days * 86400000 : -Infinity;
  const data = useMemo(() => points.filter((p) => p.date >= cutoff), [points, cutoff]);

  const VBW = 620, VBH = 330, padL = 46, padR = 14, padT = 16, padB = 28;
  const plotW = VBW - padL - padR, plotH = VBH - padT - padB;
  const values = data.map((p) => p.value);
  const vMin = Math.min(...values), vMax = Math.max(...values);
  const span = vMax - vMin || Math.max(vMax * 0.1, 5);
  const yMin = vMin - span * 0.15, yMax = vMax + span * 0.15;
  const dMin = data.length ? data[0].date : 0, dMax = data.length ? data[data.length - 1].date : 1;
  const xOf = (date) => dMax === dMin ? padL + plotW / 2 : padL + ((date - dMin) / (dMax - dMin)) * plotW;
  const yOf = (v) => padT + (1 - (v - yMin) / (yMax - yMin)) * plotH;

  const selPoint = sel != null ? data[sel] : null;
  const dragging = useRef(false);
  const scrub = (e) => {
    if (!data.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const vbX = (e.clientX - rect.left) * (VBW / rect.width);
    let best = 0, bestD = Infinity;
    data.forEach((p, i) => { const d = Math.abs(xOf(p.date) - vbX); if (d < bestD) { bestD = d; best = i; } });
    setSel(best);
  };
  const startScrub = (e) => { dragging.current = true; e.currentTarget.setPointerCapture?.(e.pointerId); scrub(e); };
  const moveScrub = (e) => { if (dragging.current) scrub(e); };
  const endScrub = () => { dragging.current = false; };

  const yTicks = Array.from({ length: 4 }, (_, i) => yMin + (yMax - yMin) * i / 3);
  const xTickCount = Math.min(5, Math.max(data.length, 1));
  const xTicks = data.length <= 1 ? data.map((p) => p.date) : Array.from({ length: xTickCount }, (_, i) => dMin + (dMax - dMin) * i / (xTickCount - 1));

  return (
    <div>
      <div style={{ display: "flex", gap: 5, marginBottom: 8 }}>
        {CHART_METRICS.map(([m, label]) => (
          <button key={m} onClick={() => { setMetric(m); setSel(null); }} style={{ flex: 1, padding: "6px 8px", borderRadius: 5, border: `1px solid ${metric === m ? "#c8f542" : "#3c3c3c"}`, background: metric === m ? "rgba(200,245,66,0.1)" : "#1d1d1d", color: metric === m ? "#c8f542" : "#909090", fontFamily: "monospace", fontSize: 10, fontWeight: 700, cursor: "pointer", letterSpacing: 1 }}>{label}</button>
        ))}
      </div>
      <div style={{ display: "flex", gap: 5, marginBottom: 10, flexWrap: "wrap" }}>
        {CHART_RANGES.map(([label], i) => (
          <button key={label} onClick={() => { setRangeIdx(i); setSel(null); }} style={{ padding: "5px 11px", borderRadius: 5, border: "none", background: rangeIdx === i ? "#c8f542" : "#1d1d1d", color: rangeIdx === i ? "#0a0a0a" : "#909090", fontFamily: "monospace", fontSize: 10, fontWeight: 700, cursor: "pointer", letterSpacing: 1 }}>{label}</button>
        ))}
      </div>

      <div style={{ background: selPoint ? "rgba(200,245,66,0.06)" : "#1c1c1c", border: `1px solid ${selPoint ? "#c8f542" : "#383838"}`, borderRadius: 8, padding: "8px 12px", marginBottom: 8, minHeight: 20, display: "flex", alignItems: "center", gap: 14 }}>
        {selPoint ? <>
          <span style={{ color: "#c8f542", fontWeight: 800, fontSize: 16 }}>{selPoint.weight}lb</span>
          <span style={{ color: "#aaa", fontFamily: "monospace", fontSize: 12 }}>× {selPoint.reps} reps</span>
          {metric === "volume" && <span style={{ color: "#7eb8f7", fontFamily: "monospace", fontSize: 12 }}>= {selPoint.value.toLocaleString()}lb</span>}
          <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 11, marginLeft: "auto" }}>{new Date(selPoint.date).toLocaleDateString()}</span>
        </> : <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 11 }}>tap a point to see weight, reps & date</span>}
      </div>

      {data.length === 0
        ? <div style={{ textAlign: "center", color: "#707070", padding: "30px 0", fontFamily: "monospace", fontSize: 12 }}>NO DATA IN THIS RANGE</div>
        : <svg viewBox={`0 0 ${VBW} ${VBH}`} onPointerDown={startScrub} onPointerMove={moveScrub} onPointerUp={endScrub} onPointerCancel={endScrub} style={{ width: "100%", height: "auto", display: "block", background: "#1c1c1c", border: "1px solid #383838", borderRadius: 10, cursor: "pointer", touchAction: "none", userSelect: "none" }}>
            {yTicks.map((t, i) => (
              <g key={i}>
                <line x1={padL} y1={yOf(t)} x2={VBW - padR} y2={yOf(t)} stroke="#2a2a2a" strokeWidth="1" />
                <text x={padL - 6} y={yOf(t) + 3} textAnchor="end" fontSize="10" fontFamily="monospace" fill="#707070">{Math.round(t).toLocaleString()}</text>
              </g>
            ))}
            {xTicks.map((t, i) => (
              <text key={i} x={xOf(t)} y={VBH - 10} textAnchor="middle" fontSize="9" fontFamily="monospace" fill="#707070">{chartDay(t)}</text>
            ))}
            {data.length > 1 && <polyline points={data.map((p) => `${xOf(p.date)},${yOf(p.value)}`).join(" ")} fill="none" stroke="#c8f542" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />}
            {selPoint && <line x1={xOf(selPoint.date)} y1={padT} x2={xOf(selPoint.date)} y2={padT + plotH} stroke="#c8f542" strokeWidth="1" strokeDasharray="3 3" opacity="0.5" />}
            {data.map((p, i) => (
              <circle key={i} cx={xOf(p.date)} cy={yOf(p.value)} r={sel === i ? 5 : (data.length > 60 ? 1.6 : 3)} fill={sel === i ? "#0a0a0a" : "#c8f542"} stroke="#c8f542" strokeWidth={sel === i ? 2.5 : 0} />
            ))}
          </svg>
      }
    </div>
  );
}

function ExerciseDetailView({ name, history, settings, exerciseList = EXERCISE_LIBRARY, onUpdateSettings, onBack }) {
  const lib = exerciseList.find((e) => e.name === name);
  const catColor = (lib && CATEGORY_COLORS[lib.category]) || "#888";
  const stats = useMemo(() => getExerciseStats(history, name), [history, name]);
  const prKeys = useMemo(() => computePrSetKeys(history), [history]);
  const warmup = settings.warmup;

  const setIncrement = (val) => onUpdateSettings(name, { increment: Math.max(0, val) });
  const updateWarmupRow = (i, field, val) =>
    onUpdateSettings(name, { warmup: warmup.map((w, idx) => idx === i ? { ...w, [field]: val } : w) });
  const addWarmupRow = () => {
    const last = warmup[warmup.length - 1] || { pct: 0.5, reps: 5 };
    onUpdateSettings(name, { warmup: [...warmup, { pct: Math.min(1, last.pct + 0.1), reps: last.reps }] });
  };
  const removeWarmupRow = (i) => onUpdateSettings(name, { warmup: warmup.filter((_, idx) => idx !== i) });
  const resetWarmup = () => onUpdateSettings(name, { warmup: WARMUP_PROTOCOL.map((w) => ({ ...w })) });

  const inp = (extra = {}) => ({ background: "#080808", border: "1px solid #3c3c3c", borderRadius: 6, color: "#f0f0f0", fontFamily: "monospace", fontSize: 13, padding: "6px 10px", outline: "none", textAlign: "center", ...extra });
  const sectionLabel = { fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 };

  return (
    <div>
      <button onClick={onBack} style={{ background: "none", border: "1px solid #383838", borderRadius: 5, color: "#909090", cursor: "pointer", padding: "6px 12px", fontFamily: "monospace", fontSize: 10, marginBottom: 14 }}>← BACK</button>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 4 }}>
        <span style={{ width: 10, height: 10, borderRadius: 3, background: catColor }} />
        <div style={{ fontSize: 24, fontWeight: 900, letterSpacing: 1 }}>{name}</div>
      </div>
      {lib?.category && <div style={{ fontSize: 11, color: "#707070", fontFamily: "monospace", marginBottom: 18 }}>{lib.category.toUpperCase()}</div>}

      {/* PRs */}
      <div style={sectionLabel}>PERSONAL RECORDS</div>
      <div style={{ display: "flex", gap: 8, marginBottom: 24 }}>
        <PrCard
          label="HEAVIEST SINGLE"
          value={stats.heaviestSingle ? `${stats.heaviestSingle.weight}lb` : ""}
          sub={stats.heaviestSingle ? new Date(stats.heaviestSingle.date).toLocaleDateString() : "no sets logged yet"}
        />
        <PrCard
          label="TOP SET OF 5"
          value={stats.topFive ? `${stats.topFive.weight}lb` : ""}
          sub={stats.topFive ? new Date(stats.topFive.date).toLocaleDateString() : "no 5-rep sets logged"}
        />
      </div>

      {/* Progress over time */}
      <div style={sectionLabel}>PROGRESS OVER TIME</div>
      <div style={{ marginBottom: 24 }}>
        <ExerciseChart sessions={stats.sessions} />
      </div>

      {/* Settings */}
      <div style={sectionLabel}>SETTINGS</div>
      <div style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 10, padding: "16px 18px", marginBottom: 24 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <div>
            <div style={{ fontSize: 12, color: "#d0d0d0", fontWeight: 700 }}>Smallest weight increment</div>
            <div style={{ fontSize: 10, color: "#707070", fontFamily: "monospace", marginTop: 2 }}>step for +/− buttons & auto-progression</div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button onClick={() => setIncrement(Math.round((settings.increment - 1.25) * 100) / 100)} style={{ width: 30, height: 30, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: "#aaa", cursor: "pointer", fontSize: 16 }}>−</button>
            <NumberInput value={settings.increment} onChange={(n) => setIncrement(n)} style={{ ...inp({ width: 64, fontWeight: 700, color: "#c8f542" }) }} />
            <button onClick={() => setIncrement(Math.round((settings.increment + 1.25) * 100) / 100)} style={{ width: 30, height: 30, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: "#aaa", cursor: "pointer", fontSize: 16 }}>+</button>
          </div>
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div style={{ fontSize: 12, color: "#d0d0d0", fontWeight: 700 }}>Warmup sets</div>
          <button onClick={resetWarmup} style={{ background: "none", border: "1px solid #3c3c3c", borderRadius: 4, color: "#909090", cursor: "pointer", padding: "4px 10px", fontFamily: "monospace", fontSize: 9 }}>RESET</button>
        </div>
        <div style={{ fontSize: 10, color: "#707070", fontFamily: "monospace", marginBottom: 10 }}>an empty-bar set of 10 reps is always added first, then these percentage sets</div>
        <div style={{ display: "flex", gap: 8, padding: "0 4px 6px", fontSize: 9, color: "#707070", fontFamily: "monospace" }}>
          <span style={{ width: 32 }}>#</span>
          <span style={{ flex: 1 }}>% OF WORK SET</span>
          <span style={{ flex: 1 }}>REPS</span>
          <span style={{ width: 30 }} />
        </div>
        {warmup.map((w, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
            <span style={{ width: 32, textAlign: "center", color: "#707070", fontFamily: "monospace", fontSize: 11 }}>{i + 1}</span>
            <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 4 }}>
              <NumberInput integer value={Math.round(w.pct * 100)} onChange={(n) => updateWarmupRow(i, "pct", n / 100)} style={{ ...inp({ width: "100%" }) }} />
              <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 11 }}>%</span>
            </div>
            <div style={{ flex: 1 }}>
              <NumberInput integer value={w.reps} onChange={(n) => updateWarmupRow(i, "reps", n)} style={{ ...inp({ width: "100%" }) }} />
            </div>
            <button onClick={() => removeWarmupRow(i)} disabled={warmup.length <= 1} style={{ width: 30, height: 30, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: warmup.length <= 1 ? "#3c3c3c" : "#e05252", cursor: warmup.length <= 1 ? "default" : "pointer", fontSize: 13 }}>✕</button>
          </div>
        ))}
        <button onClick={addWarmupRow} style={{ width: "100%", padding: "6px 0", marginTop: 4, background: "transparent", border: "1px dashed #3c3c3c", borderRadius: 6, color: "#808080", cursor: "pointer", fontFamily: "monospace", fontSize: 10, letterSpacing: 1 }}>+ ADD WARMUP SET</button>
      </div>

      {/* History */}
      <div style={{ ...sectionLabel, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span>LIFT HISTORY</span>
        <span style={{ display: "flex", gap: 10, fontSize: 9, flexWrap: "wrap" }}>
          <span style={{ color: WORK_COLOR }}>● work</span>
          <span style={{ color: WARMUP_COLOR }}>● warmup</span>
          <span style={{ color: PR_COLOR }}>★ PR</span>
          <span style={{ color: CUR_PR_COLOR }}>🏆 current</span>
        </span>
      </div>
      {!stats.sessions.length
        ? <div style={{ textAlign: "center", color: "#707070", padding: "40px 0", fontFamily: "monospace", fontSize: 12 }}>NO SESSIONS LOGGED YET</div>
        : <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {stats.sessions.map((s, i) => (
              <div key={i} style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 10, padding: "12px 16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
                  <span style={{ color: "#c0c0c0", fontFamily: "monospace", fontSize: 11 }}>{new Date(s.date).toLocaleDateString()}</span>
                  <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10 }}>
                    {(() => { const r = s.sets.map((x) => x.restSec).filter((x) => x != null); return r.length ? `⏱ ${fmtDuration(r.reduce((a, b) => a + b, 0) / r.length)} avg · ` : ""; })()}
                    vol {s.volume.toLocaleString()}lb
                  </span>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {(() => { const wm = markWarmups(s.sets); return s.sets.map((set, si) => {
                    const info = prInfo(prKeys.get(`${s.date}|${name}|${si}`));
                    const c = info ? info.color : (wm[si] ? WARMUP_COLOR : WORK_COLOR);
                    return (
                    <span key={si} title={info ? info.label : `${wm[si] ? "warmup" : "work"} set${set.restSec != null ? ` · ${fmtDuration(set.restSec)} rest before` : ""}`} style={{ fontSize: 11, fontFamily: "monospace", color: c, background: `${c}${info ? "22" : "14"}`, border: `1px solid ${info ? c : `${c}33`}`, borderRadius: 4, padding: "3px 8px", fontWeight: info ? 700 : 400, boxShadow: info ? `0 0 ${info.isCur ? 8 : 6}px ${c}${info.isCur ? "99" : "55"}` : "none" }}>{info && (info.isCur ? "🏆 " : "★ ")}{set.weight}lb×{set.reps}{set.restSec != null && <span style={{ color: "#7eb8f7" }}> ⏱{fmtDuration(set.restSec)}</span>}</span>
                  ); }); })()}
                </div>
              </div>
            ))}
          </div>
      }
    </div>
  );
}

function ImportModal({ existingHistory, onConfirm, onClose }) {
  const [parsed, setParsed] = useState(null);
  const [mapping, setMapping] = useState({});
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState("");
  const fileRef = useRef(null);

  const handleFile = (file) => {
    if (!file) return;
    setFileName(file.name); setError("");
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const p = parseStrongCsv(String(e.target.result));
        setParsed(p);
        const m = {};
        Object.keys(p.exerciseCounts).forEach((src) => { m[src] = autoMapExerciseName(src); });
        setMapping(m);
      } catch (err) { setParsed(null); setError(err.message || "Could not parse the file."); }
    };
    reader.onerror = () => setError("Could not read the file.");
    reader.readAsText(file);
  };

  const existingIds = useMemo(() => new Set((existingHistory || []).filter((s) => s.srcId).map((s) => s.srcId)), [existingHistory]);
  const result = useMemo(() => {
    if (!parsed) return null;
    const all = buildImportSessions(parsed, mapping);
    const fresh = all.filter((s) => !existingIds.has(s.srcId));
    const latestWeights = {};
    fresh.forEach((s) => s.exercises.forEach((ex) => { latestWeights[ex.name] = ex.weight; }));
    return { fresh, dupes: all.length - fresh.length, latestWeights };
  }, [parsed, mapping, existingIds]);

  const fmtDate = (ms) => (ms ? new Date(ms).toLocaleDateString() : "—");
  const inp = { background: "#080808", border: "1px solid #3c3c3c", borderRadius: 6, color: "#f0f0f0", fontFamily: "monospace", fontSize: 12, padding: "6px 9px", outline: "none" };
  const libNames = EXERCISE_LIBRARY.map((e) => e.name);

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.97)", zIndex: 100, overflowY: "auto" }}>
      <div style={{ maxWidth: 600, margin: "0 auto", padding: "20px 16px 100px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20 }}>
          <div style={{ fontSize: 20, fontWeight: 900, color: "#c8f542", letterSpacing: 2 }}>IMPORT HISTORY</div>
          <button onClick={onClose} style={{ background: "none", border: "none", color: "#909090", cursor: "pointer", fontSize: 24, padding: "4px 8px" }}>✕</button>
        </div>

        <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", lineHeight: 1.6, marginBottom: 16 }}>
          Export your history from the Strong app (Settings → Export Data) and select the <span style={{ color: "#c8f542" }}>.csv</span> file. Weights are converted from kg to lb automatically.
        </div>

        <datalist id="lib-exercises">{libNames.map((n) => <option key={n} value={n} />)}</datalist>

        <input ref={fileRef} type="file" accept=".csv,text/csv" style={{ display: "none" }} onChange={(e) => handleFile(e.target.files?.[0])} />
        <button onClick={() => fileRef.current?.click()} style={{ width: "100%", padding: 16, background: "transparent", border: "1px dashed #4a4a4a", borderRadius: 8, color: "#c0c0c0", cursor: "pointer", fontFamily: "monospace", fontSize: 12, marginBottom: 14 }}>
          {fileName ? `📄 ${fileName} — choose a different file` : "📂 CHOOSE STRONG .CSV FILE"}
        </button>

        {error && <div style={{ background: "rgba(224,82,82,0.1)", border: "1px solid #e05252", borderRadius: 8, padding: "10px 14px", color: "#e05252", fontFamily: "monospace", fontSize: 11, marginBottom: 14 }}>{error}</div>}

        {parsed && result && <>
          <div style={{ display: "flex", gap: 8, marginBottom: 20, flexWrap: "wrap" }}>
            {[["WORKOUTS", parsed.summary.workouts], ["SETS", parsed.summary.sets.toLocaleString()], ["EXERCISES", parsed.summary.exercises], ["RANGE", `${fmtDate(parsed.summary.from)} → ${fmtDate(parsed.summary.to)}`]].map(([l, v]) => (
              <div key={l} style={{ flex: "1 1 120px", background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "10px 12px" }}>
                <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace", letterSpacing: 1 }}>{l}</div>
                <div style={{ fontSize: 14, fontWeight: 800, color: "#c8f542", marginTop: 3 }}>{v}</div>
              </div>
            ))}
          </div>

          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 6 }}>EXERCISE MAPPING</div>
          <div style={{ fontSize: 10, color: "#707070", fontFamily: "monospace", marginBottom: 10 }}>edit a name to rename or merge lifts — names matching the library link to its page & settings</div>
          {Object.keys(parsed.exerciseCounts).sort((a, b) => parsed.exerciseCounts[b] - parsed.exerciseCounts[a]).map((src) => {
            const mapped = mapping[src];
            const inLib = libNames.includes(mapped);
            return (
              <div key={src} style={{ display: "flex", alignItems: "center", gap: 8, background: "#1a1a1a", border: "1px solid #383838", borderRadius: 8, padding: "8px 10px", marginBottom: 5 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12, color: "#d0d0d0", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{src}</div>
                  <div style={{ fontSize: 9, color: "#707070", fontFamily: "monospace" }}>{parsed.exerciseCounts[src]} sets</div>
                </div>
                <span style={{ color: "#707070", fontSize: 14 }}>→</span>
                <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
                  <input list="lib-exercises" value={mapped} onChange={(e) => setMapping((m) => ({ ...m, [src]: e.target.value }))} style={{ ...inp, width: "100%", textAlign: "right" }} />
                  <span style={{ fontSize: 8, fontFamily: "monospace", color: inLib ? "#c8f542" : "#707070" }}>{inLib ? "✓ library" : "custom"}</span>
                </div>
              </div>
            );
          })}

          <div style={{ marginTop: 18, fontSize: 11, color: "#909090", fontFamily: "monospace", lineHeight: 1.6 }}>
            <span style={{ color: "#c8f542", fontWeight: 700 }}>{result.fresh.length}</span> new session{result.fresh.length !== 1 ? "s" : ""} will be added.
            {result.dupes > 0 && <> <span style={{ color: "#f7a07e" }}>{result.dupes}</span> already imported (skipped).</>}
          </div>
          <button onClick={() => onConfirm(result.fresh, result.latestWeights)} disabled={!result.fresh.length} style={{ width: "100%", marginTop: 14, padding: 16, background: result.fresh.length ? "#c8f542" : "#161616", border: "none", borderRadius: 8, color: result.fresh.length ? "#0a0a0a" : "#777", fontWeight: 900, fontSize: 14, letterSpacing: 2, cursor: result.fresh.length ? "pointer" : "not-allowed" }}>
            {result.fresh.length ? `IMPORT ${result.fresh.length} SESSION${result.fresh.length !== 1 ? "S" : ""}` : "NOTHING NEW TO IMPORT"}
          </button>
        </>}
      </div>
    </div>
  );
}

// One exercise line in the workout-import preview. Shows per-set detail when
// the sets vary, otherwise a compact sets×reps @ weight summary, plus warmups and cues.
function ImportExRow({ ex }) {
  const varied = ex.plan && ex.plan.some((s) => s.weight !== ex.plan[0].weight || s.reps !== ex.plan[0].reps);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 13, color: "#d0d0d0", fontWeight: 600 }}>
          {ex.name}
          {ex.warmup?.length > 0 && <span style={{ color: WARMUP_COLOR, fontFamily: "monospace", fontSize: 9, marginLeft: 6 }}>+{ex.warmup.length} wu</span>}
          {ex.rpe && <span style={{ color: "#f7a07e", fontFamily: "monospace", fontSize: 9, marginLeft: 6 }}>{ex.rpe}</span>}
          {ex.restLabel && <span style={{ color: "#7eb8f7", fontFamily: "monospace", fontSize: 9, marginLeft: 6 }}>⏱{ex.restLabel}</span>}
        </span>
        <span style={{ fontSize: 11, color: "#808080", fontFamily: "monospace", textAlign: "right" }}>
          {varied
            ? ex.plan.map((s) => `${s.weight}×${s.reps}`).join(" · ")
            : `${ex.sets}×${ex.reps}${ex.weight > 0 ? ` @ ${ex.weight}lb` : ""}`}
        </span>
      </div>
      {ex.notes && <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", paddingLeft: 2 }}>{ex.notes}</div>}
    </div>
  );
}

// Import a workout or program built in Gemini (or any AI chat). Provides a
// one-click prompt pre-filled with equipment, PRs, and recent workouts, plus
// one-tap clipboard paste and live preview before loading.
function WorkoutImportModal({ state, onImportWorkout, onImportProgram, onClose }) {
  const [text, setText] = useState("");
  const [copied, setCopied] = useState(false);
  const [pasteHint, setPasteHint] = useState("");
  const [showSpec, setShowSpec] = useState(false);

  const { result, error } = useMemo(() => {
    if (!text.trim()) return { result: null, error: "" };
    try { return { result: parseWorkoutImport(text, { uid, defaultIncrementFor }), error: "" }; }
    catch (e) { return { result: null, error: e.message || "Could not parse." }; }
  }, [text]);

  const prompt = useMemo(
    () => buildAiPrompt(state, { allExerciseNames, getExerciseStats, markWarmups, defaultEquipment: DEFAULT_EQUIPMENT }),
    [state]
  );
  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true); setTimeout(() => setCopied(false), 1800);
    } catch { setShowSpec(true); } // clipboard blocked — reveal it for manual copy
  };
  const pasteFromClipboard = async () => {
    setPasteHint("");
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) setText(clip);
      else setPasteHint("Clipboard is empty.");
    } catch {
      setPasteHint("Tap the box below and paste manually.");
    }
  };
  const confirmImport = () => {
    if (!result) return;
    if (result.type === "program") onImportProgram(result); else onImportWorkout(result);
  };

  const box = { background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "10px 12px" };
  const label = { fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1 };
  const programExists = result?.type === "program" && !!state.programs?.[result.name];

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.97)", zIndex: 100, overflowY: "auto" }}>
      <div style={{ maxWidth: 600, margin: "0 auto", padding: "20px 16px 100px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <div style={{ fontSize: 20, fontWeight: 900, color: "#c8f542", letterSpacing: 2 }}>IMPORT FROM AI</div>
          <button onClick={onClose} aria-label="Close" style={{ background: "none", border: "none", color: "#909090", cursor: "pointer", fontSize: 24, padding: "4px 8px" }}>✕</button>
        </div>

        <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", lineHeight: 1.6, marginBottom: 12 }}>
          Have Gemini (or any AI chat) design a workout or multi-day program, then paste its response below. The prompt already includes your plates, PRs, and recent sessions.
        </div>

        <button onClick={copyPrompt} style={{ width: "100%", padding: 12, background: copied ? "rgba(200,245,66,0.14)" : "#1e1e1e", border: `1px solid ${copied ? "#c8f542" : "#3c3c3c"}`, borderRadius: 8, color: "#c8f542", cursor: "pointer", fontFamily: "monospace", fontSize: 12, fontWeight: 700, letterSpacing: 1, marginBottom: 8 }}>
          {copied ? "✓ COPIED — PASTE IT INTO GEMINI / AI" : "⧉ COPY PROMPT FOR AI"}
        </button>
        <button onClick={() => setShowSpec((v) => !v)} style={{ background: "none", border: "none", color: "#707070", cursor: "pointer", fontFamily: "monospace", fontSize: 10, marginBottom: 14, padding: 0 }}>{showSpec ? "▲ hide prompt" : "▼ view / copy the prompt manually"}</button>
        {showSpec && (
          <textarea readOnly value={prompt} onFocus={(e) => e.target.select()} style={{ width: "100%", height: 180, background: "#080808", border: "1px solid #3c3c3c", borderRadius: 8, color: "#b0b0b0", fontFamily: "monospace", fontSize: 10, padding: 10, marginBottom: 14, outline: "none", resize: "vertical", boxSizing: "border-box" }} />
        )}

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
          <div style={label}>PASTE WORKOUT JSON</div>
          <div style={{ display: "flex", gap: 6 }}>
            {text && <button onClick={() => { setText(""); setPasteHint(""); }} style={{ background: "none", border: "1px solid #3c3c3c", borderRadius: 5, color: "#909090", cursor: "pointer", padding: "4px 8px", fontFamily: "monospace", fontSize: 10 }}>CLEAR</button>}
            <button onClick={pasteFromClipboard} style={{ background: "#1e1e1e", border: "1px solid #3c3c3c", borderRadius: 5, color: "#c8f542", cursor: "pointer", padding: "4px 10px", fontFamily: "monospace", fontSize: 10, fontWeight: 700 }}>📋 PASTE</button>
          </div>
        </div>
        {pasteHint && <div style={{ fontSize: 10, color: "#f7a07e", fontFamily: "monospace", marginBottom: 6 }}>{pasteHint}</div>}
        <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={'Paste Gemini\'s response (plain JSON or fenced ```json block)...'} style={{ width: "100%", height: 150, background: "#080808", border: `1px solid ${error ? "#e05252" : "#3c3c3c"}`, borderRadius: 8, color: "#e0e0e0", fontFamily: "monospace", fontSize: 12, padding: 10, outline: "none", resize: "vertical", boxSizing: "border-box" }} />

        {error && <div style={{ background: "rgba(224,82,82,0.1)", border: "1px solid #e05252", borderRadius: 8, padding: "10px 14px", color: "#e05252", fontFamily: "monospace", fontSize: 11, marginTop: 10 }}>{error}</div>}

        {result && <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "16px 0 6px" }}>
            <span style={{ fontSize: 9, fontFamily: "monospace", color: "#0a0a0a", background: "#c8f542", borderRadius: 3, padding: "2px 7px", fontWeight: 700, letterSpacing: 1 }}>{result.type === "program" ? "PROGRAM" : "WORKOUT"}</span>
            <span style={{ fontSize: 15, fontWeight: 800, color: "#e8e8e8" }}>{result.name}</span>
          </div>
          {result.notes && <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", marginBottom: 10 }}>{result.notes}</div>}

          {result.type === "workout"
            ? <div style={{ ...box, display: "flex", flexDirection: "column", gap: 8 }}>
                {result.exercises.map((ex) => <ImportExRow key={ex.name} ex={ex} />)}
              </div>
            : <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {result.days.map((d) => (
                  <div key={d.id} style={box}>
                    <div style={{ fontSize: 12, fontWeight: 800, color: "#c8f542", marginBottom: d.notes ? 2 : 6 }}>{formatDayTitle(d.label)}</div>
                    {d.notes && <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginBottom: 6 }}>{d.notes}</div>}
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>{d.exercises.map((ex) => <ImportExRow key={ex.name} ex={ex} />)}</div>
                  </div>
                ))}
              </div>}

          {programExists && <div style={{ fontSize: 10, color: "#f7a07e", fontFamily: "monospace", marginTop: 10 }}>A program named "{result.name}" already exists — importing replaces it.</div>}

          <button onClick={confirmImport} style={{ width: "100%", marginTop: 16, padding: 16, background: "#c8f542", border: "none", borderRadius: 8, color: "#0a0a0a", fontWeight: 900, fontSize: 14, letterSpacing: 2, cursor: "pointer" }}>
            {result.type === "program" ? "LOAD PROGRAM →" : "LOAD WORKOUT →"}
          </button>
          <div style={{ textAlign: "center", marginTop: 6, color: "#707070", fontSize: 10, fontFamily: "monospace" }}>
            {result.type === "program" ? "saves program and opens Day 1, ready to lift" : "loads as today's workout, ready to lift"}
          </div>
        </>}
      </div>
    </div>
  );
}

const FIREWORK_COLORS = ["#c8f542", "#f48fb1", "#7eb8f7", "#f7a07e", "#ffd54f", "#ffffff"];

function makeFireworkBursts() {
  return Array.from({ length: 7 }, (_, b) => ({
    id: b,
    left: 8 + Math.random() * 84,
    top: 12 + Math.random() * 50,
    delay: Math.random() * 2.2,
    particles: Array.from({ length: 16 }, (_, i) => {
      const ang = (i / 16) * Math.PI * 2;
      const dist = 46 + Math.random() * 34;
      return { tx: Math.cos(ang) * dist, ty: Math.sin(ang) * dist, color: FIREWORK_COLORS[(i + b) % FIREWORK_COLORS.length] };
    }),
  }));
}

// Configure an exercise before adding it to a custom workout: number of work
// sets, plus weight & reps per set. Shows the last 5 sessions and PRs to help
// decide what to program.
function ExerciseConfigurator({ name, history, defaultReps, lastWeight, onAdd, onClose }) {
  const stats = useMemo(() => getExerciseStats(history, name), [history, name]);
  const [plan, setPlan] = useState(() => {
    const recent = stats.sessions[0];
    if (recent) {
      const wm = markWarmups(recent.sets);
      const work = recent.sets.filter((_, i) => !wm[i]);
      if (work.length) return work.map((s) => ({ weight: s.weight || 0, reps: s.reps || defaultReps }));
    }
    return Array.from({ length: 3 }, () => ({ weight: lastWeight || 0, reps: defaultReps }));
  });

  const setCount = (n) => setPlan((p) => {
    n = Math.max(1, n);
    if (n <= p.length) return p.slice(0, n);
    const last = p[p.length - 1] || { weight: lastWeight || 0, reps: defaultReps };
    return [...p, ...Array.from({ length: n - p.length }, () => ({ ...last }))];
  });
  const updateSet = (i, field, val) => setPlan((p) => p.map((s, idx) => idx === i ? { ...s, [field]: val } : s));

  const inpStyle = { background: "#111", border: "1px solid #3c3c3c", borderRadius: 4, color: "#e0e0e0", textAlign: "center", fontSize: 14, fontWeight: 700, padding: "5px 0", fontFamily: "monospace", outline: "none" };
  const stepBtn = { width: 34, height: 34, borderRadius: 6, border: "1px solid #3c3c3c", background: "#1e1e1e", color: "#aaa", cursor: "pointer", fontSize: 18 };
  const sectionLabel = { fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 };
  const lastFive = stats.sessions.slice(0, 5);

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.97)", zIndex: 115, overflowY: "auto" }}>
      <div style={{ maxWidth: 560, margin: "0 auto", padding: "20px 16px 110px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <div style={{ fontSize: 20, fontWeight: 900, letterSpacing: 1, color: "#c8f542" }}>{name}</div>
          <button onClick={onClose} style={{ background: "none", border: "none", color: "#909090", cursor: "pointer", fontSize: 24 }}>✕</button>
        </div>

        {/* PRs */}
        <div style={sectionLabel}>PERSONAL RECORDS</div>
        <div style={{ display: "flex", gap: 8, marginBottom: 22 }}>
          <PrCard label="SINGLE" value={stats.heaviestSingle ? `${stats.heaviestSingle.weight}lb` : ""} sub={stats.heaviestSingle ? new Date(stats.heaviestSingle.date).toLocaleDateString() : "—"} />
          <PrCard label="SET OF 3" value={stats.topThree ? `${stats.topThree.weight}lb` : ""} sub={stats.topThree ? new Date(stats.topThree.date).toLocaleDateString() : "—"} />
          <PrCard label="SET OF 5" value={stats.topFive ? `${stats.topFive.weight}lb` : ""} sub={stats.topFive ? new Date(stats.topFive.date).toLocaleDateString() : "—"} />
        </div>

        {/* Last 5 sessions */}
        <div style={sectionLabel}>LAST 5 SESSIONS</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 22 }}>
          {lastFive.length === 0
            ? <div style={{ color: "#707070", fontFamily: "monospace", fontSize: 11, padding: "10px 0" }}>never done before — no history yet</div>
            : lastFive.map((sess, i) => {
                const wm = markWarmups(sess.sets);
                const work = sess.sets.filter((_, j) => !wm[j]);
                return (
                  <div key={i} style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "8px 12px" }}>
                    <div style={{ color: "#909090", fontFamily: "monospace", fontSize: 10, marginBottom: 4 }}>{new Date(sess.date).toLocaleDateString()}</div>
                    <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                      {work.map((s, j) => <span key={j} style={{ fontSize: 11, fontFamily: "monospace", color: WORK_COLOR, background: `${WORK_COLOR}14`, border: `1px solid ${WORK_COLOR}33`, borderRadius: 4, padding: "2px 7px" }}>{s.weight}lb×{s.reps}</span>)}
                    </div>
                  </div>
                );
              })}
        </div>

        {/* Configure */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <div style={sectionLabel}>WORK SETS</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button onClick={() => setCount(plan.length - 1)} style={stepBtn}>−</button>
            <span style={{ minWidth: 24, textAlign: "center", color: "#c8f542", fontWeight: 800, fontFamily: "monospace", fontSize: 18 }}>{plan.length}</span>
            <button onClick={() => setCount(plan.length + 1)} style={stepBtn}>+</button>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, padding: "0 4px 6px", fontSize: 9, color: "#707070", fontFamily: "monospace" }}>
          <span style={{ width: 24 }}>#</span>
          <span style={{ flex: 1 }}>WEIGHT (LB)</span>
          <span style={{ flex: 1 }}>REPS</span>
        </div>
        {plan.map((s, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
            <span style={{ width: 24, textAlign: "center", color: "#707070", fontFamily: "monospace", fontSize: 12 }}>{i + 1}</span>
            <div style={{ flex: 1 }}><NumberInput value={s.weight} onChange={(n) => updateSet(i, "weight", n)} style={{ ...inpStyle, width: "100%" }} /></div>
            <div style={{ flex: 1 }}><NumberInput integer value={s.reps} onChange={(n) => updateSet(i, "reps", n)} style={{ ...inpStyle, width: "100%" }} /></div>
          </div>
        ))}

        <button onClick={() => onAdd(plan)} style={{ width: "100%", marginTop: 18, padding: 16, background: "#c8f542", border: "none", borderRadius: 10, color: "#0a0a0a", fontWeight: 900, fontSize: 15, letterSpacing: 1, cursor: "pointer" }}>ADD TO WORKOUT</button>
      </div>
    </div>
  );
}

// Modal to add a new custom exercise (name, category, defaults) to the library.
function AddExerciseModal({ existingNames, onSave, onClose }) {
  const [name, setName] = useState("");
  const [category, setCategory] = useState("Upper");
  const [sets, setSets] = useState(3);
  const [reps, setReps] = useState(5);
  const [increment, setIncrement] = useState(5);

  const inp = { background: "#080808", border: "1px solid #3c3c3c", borderRadius: 6, color: "#f0f0f0", fontFamily: "monospace", fontSize: 13, padding: "9px 12px", outline: "none", width: "100%" };
  const fieldStyle = { ...inp, width: 72, textAlign: "center" };
  const handleSave = () => {
    const nm = name.trim();
    if (!nm) return alert("Enter an exercise name");
    if (existingNames.some((n) => n.toLowerCase() === nm.toLowerCase())) return alert("An exercise with that name already exists.");
    onSave({ name: nm, category, defaultSets: sets || 3, defaultReps: reps || 5, increment: increment || 5 });
  };

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.92)", zIndex: 110, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: "#161616", border: "1px solid #383838", borderRadius: 14, padding: 22, width: "100%", maxWidth: 400 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <div style={{ fontSize: 18, fontWeight: 900, letterSpacing: 1, color: "#c8f542" }}>ADD EXERCISE</div>
          <button onClick={onClose} style={{ background: "none", border: "none", color: "#909090", cursor: "pointer", fontSize: 22 }}>✕</button>
        </div>

        <div style={{ marginBottom: 14 }}>
          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginBottom: 6 }}>NAME</div>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Face Pull" style={inp} />
        </div>

        <div style={{ marginBottom: 14 }}>
          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginBottom: 6 }}>CATEGORY</div>
          <div style={{ display: "flex", gap: 6 }}>
            {["Upper", "Lower", "Power"].map((cat) => (
              <button key={cat} onClick={() => setCategory(cat)} style={{ flex: 1, padding: "8px 6px", borderRadius: 6, border: `1px solid ${category === cat ? CATEGORY_COLORS[cat] : "#3c3c3c"}`, background: category === cat ? `${CATEGORY_COLORS[cat]}1a` : "#1d1d1d", color: category === cat ? CATEGORY_COLORS[cat] : "#909090", fontFamily: "monospace", fontSize: 11, fontWeight: 700, cursor: "pointer" }}>{cat}</button>
            ))}
          </div>
        </div>

        <div style={{ display: "flex", gap: 10, marginBottom: 20 }}>
          {[["SETS", sets, setSets, true], ["REPS", reps, setReps, true], ["+LB/SESSION", increment, setIncrement, false]].map(([label, val, setter, isInt]) => (
            <div key={label}>
              <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace", marginBottom: 4 }}>{label}</div>
              <NumberInput value={val} integer={isInt} onChange={setter} style={fieldStyle} />
            </div>
          ))}
        </div>

        <button onClick={handleSave} style={{ width: "100%", padding: 14, background: "#c8f542", border: "none", borderRadius: 10, color: "#0a0a0a", fontWeight: 900, fontSize: 14, letterSpacing: 1, cursor: "pointer" }}>ADD EXERCISE</button>
      </div>
    </div>
  );
}

// Modal to save a logged session as a program day — into a new program or
// appended to an existing one.
function SaveWorkoutModal({ session, exercises, programs, onSave, onClose }) {
  const names = Object.keys(programs);
  const [mode, setMode] = useState(names.length ? "existing" : "new");
  const [targetProgram, setTargetProgram] = useState(names[0] || "");
  const [newName, setNewName] = useState("");
  const startLabel = session.dayLabel && !["Custom", ""].includes(session.dayLabel) ? session.dayLabel : "A";
  const [label, setLabel] = useState(startLabel);

  const inp = { background: "#080808", border: "1px solid #3c3c3c", borderRadius: 6, color: "#f0f0f0", fontFamily: "monospace", fontSize: 13, padding: "9px 12px", outline: "none", width: "100%" };
  const handleSave = () => {
    const lab = (label.trim() || "A").slice(0, 24);
    if (mode === "new") {
      const nm = newName.trim();
      if (!nm) return alert("Enter a program name");
      if (names.includes(nm)) return alert("A program with that name already exists — pick 'existing program' or another name.");
      onSave({ isNew: true, programName: nm, label: lab });
    } else {
      if (!targetProgram) return alert("Select a program");
      onSave({ isNew: false, programName: targetProgram, label: lab });
    }
  };

  const tab = (m, text) => (
    <button onClick={() => setMode(m)} style={{ flex: 1, padding: "8px 6px", borderRadius: 6, border: `1px solid ${mode === m ? "#c8f542" : "#3c3c3c"}`, background: mode === m ? "rgba(200,245,66,0.1)" : "#1d1d1d", color: mode === m ? "#c8f542" : "#909090", fontFamily: "monospace", fontSize: 11, fontWeight: 700, cursor: "pointer", letterSpacing: 1 }}>{text}</button>
  );

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.92)", zIndex: 110, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: "#161616", border: "1px solid #383838", borderRadius: 14, padding: 22, width: "100%", maxWidth: 420, maxHeight: "85vh", overflowY: "auto" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <div style={{ fontSize: 18, fontWeight: 900, letterSpacing: 1, color: "#c8f542" }}>SAVE AS PROGRAM</div>
          <button onClick={onClose} style={{ background: "none", border: "none", color: "#909090", cursor: "pointer", fontSize: 22 }}>✕</button>
        </div>

        <div style={{ display: "flex", gap: 6, marginBottom: 14 }}>
          {names.length > 0 && tab("existing", "ADD TO PROGRAM")}
          {tab("new", "NEW PROGRAM")}
        </div>

        {mode === "existing"
          ? <div style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginBottom: 6 }}>PROGRAM</div>
              <select value={targetProgram} onChange={(e) => setTargetProgram(e.target.value)} style={inp}>
                {names.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </div>
          : <div style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginBottom: 6 }}>NEW PROGRAM NAME</div>
              <input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="e.g. My Split" style={inp} />
            </div>
        }

        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginBottom: 6 }}>DAY LABEL</div>
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="A, Upper 1..." style={{ ...inp, maxWidth: 200, fontSize: 15, color: "#c8f542", fontWeight: 900 }} />
        </div>

        <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 }}>THIS DAY ({exercises.length} exercise{exercises.length !== 1 ? "s" : ""})</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 5, marginBottom: 20 }}>
          {exercises.map((ex) => (
            <div key={ex.name} style={{ display: "flex", justifyContent: "space-between", background: "#1c1c1c", border: "1px solid #383838", borderRadius: 6, padding: "8px 12px" }}>
              <span style={{ fontSize: 13, color: "#ddd", fontWeight: 600 }}>{ex.name}</span>
              <span style={{ fontSize: 11, color: "#808080", fontFamily: "monospace" }}>{ex.sets}×{ex.reps}</span>
            </div>
          ))}
        </div>

        <button onClick={handleSave} style={{ width: "100%", padding: 14, background: "#c8f542", border: "none", borderRadius: 10, color: "#0a0a0a", fontWeight: 900, fontSize: 14, letterSpacing: 1, cursor: "pointer" }}>SAVE PROGRAM</button>
      </div>
    </div>
  );
}

// Modal to edit a logged history session (title, notes, weights, reps, sets).
function EditSessionModal({ session, onSave, onDelete, onClose }) {
  const [title, setTitle] = useState(session.programName || "");
  const [notes, setNotes] = useState(session.notes || "");
  const [exercises, setExercises] = useState(() =>
    (session.exercises || []).map((ex) => {
      const sets = ex.setsData?.length
        ? ex.setsData.map((s) => ({ ...s }))
        : Array.from({ length: ex.sets || 1 }, () => ({ weight: ex.weight || 0, reps: ex.reps || 5, completed: true }));
      return { ...ex, setsData: sets };
    })
  );

  const updateSet = (ei, si, field, val) => setExercises((prev) => prev.map((ex, i) => i !== ei ? ex : {
    ...ex,
    setsData: ex.setsData.map((s, j) => j === si ? { ...s, [field]: val } : s),
  }));
  const addSet = (ei) => setExercises((prev) => prev.map((ex, i) => {
    if (i !== ei) return ex;
    const last = ex.setsData[ex.setsData.length - 1] || { weight: ex.weight || 0, reps: ex.reps || 5 };
    return { ...ex, setsData: [...ex.setsData, { weight: last.weight, reps: last.reps, completed: true }] };
  }));
  const removeSet = (ei, si) => setExercises((prev) => prev.map((ex, i) => i !== ei ? ex : {
    ...ex,
    setsData: ex.setsData.filter((_, j) => j !== si),
  }).filter((ex) => ex.setsData.length > 0));
  const removeEx = (ei) => setExercises((prev) => prev.filter((_, i) => i !== ei));

  const handleSave = () => {
    if (!exercises.length) {
      if (confirm("This session has no exercises left. Delete it?")) onDelete();
      return;
    }
    const updatedEx = exercises.map((ex) => {
      const wm = markWarmups(ex.setsData);
      const work = ex.setsData.filter((_, i) => !wm[i]);
      const ref = (work.length ? work : ex.setsData).reduce((a, b) => ((b.weight || 0) > (a.weight || 0) ? b : a));
      return { ...ex, sets: work.length || ex.setsData.length, reps: ref.reps, weight: ref.weight };
    });
    onSave({
      ...session,
      programName: title.trim() || "Workout",
      notes: notes.trim() || undefined,
      exercises: updatedEx,
    });
  };

  const inp = { background: "#080808", border: "1px solid #3c3c3c", borderRadius: 6, color: "#f0f0f0", fontFamily: "monospace", fontSize: 12, padding: "7px 10px", outline: "none", width: "100%" };
  const numInp = { background: "#111", border: "1px solid #3c3c3c", borderRadius: 4, color: "#e0e0e0", textAlign: "center", fontSize: 13, fontWeight: 700, padding: "4px 0", fontFamily: "monospace", outline: "none" };
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.97)", zIndex: 115, overflowY: "auto" }}>
      <div style={{ maxWidth: 560, margin: "0 auto", padding: "20px 16px 100px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <div style={{ fontSize: 20, fontWeight: 900, color: "#c8f542", letterSpacing: 2 }}>EDIT SESSION</div>
          <button onClick={onClose} aria-label="Close" style={{ background: "none", border: "none", color: "#909090", cursor: "pointer", fontSize: 24 }}>✕</button>
        </div>

        <div style={{ marginBottom: 12 }}>
          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginBottom: 5 }}>WORKOUT NAME</div>
          <input value={title} onChange={(e) => setTitle(e.target.value)} style={inp} />
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginBottom: 5 }}>SESSION NOTES (included when copying for AI)</div>
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Felt strong, knees a bit tight, slept 6h..." style={{ ...inp, height: 64, resize: "vertical", boxSizing: "border-box" }} />
        </div>

        {exercises.map((ex, ei) => (
          <div key={`${ex.name}-${ei}`} style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: 12, marginBottom: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <span style={{ fontSize: 14, fontWeight: 700, color: "#e0e0e0" }}>{ex.name}</span>
              <button onClick={() => removeEx(ei)} style={{ background: "none", border: "1px solid #3c3c3c", borderRadius: 4, color: "#e05252", cursor: "pointer", padding: "2px 8px", fontFamily: "monospace", fontSize: 10 }}>REMOVE</button>
            </div>
            {ex.setsData.map((set, si) => (
              <div key={si} style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
                <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10, width: 16, textAlign: "center" }}>{si + 1}</span>
                <NumberInput value={set.weight} onChange={(n) => updateSet(ei, si, "weight", n)} style={{ ...numInp, width: 60 }} />
                <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 10 }}>lb×</span>
                <NumberInput integer value={set.reps} onChange={(n) => updateSet(ei, si, "reps", n)} style={{ ...numInp, width: 38 }} />
                <button onClick={() => updateSet(ei, si, "warmup", !set.warmup)} style={{ marginLeft: "auto", background: set.warmup ? `${WARMUP_COLOR}22` : "none", border: `1px solid ${set.warmup ? WARMUP_COLOR : "#3c3c3c"}`, borderRadius: 4, color: set.warmup ? WARMUP_COLOR : "#707070", cursor: "pointer", padding: "3px 6px", fontFamily: "monospace", fontSize: 9 }}>
                  {set.warmup ? "WARMUP" : "WORK"}
                </button>
                <button onClick={() => removeSet(ei, si)} aria-label="Remove set" style={{ width: 26, height: 26, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1a1a1a", color: "#e05252", cursor: "pointer", fontSize: 12 }}>✕</button>
              </div>
            ))}
            <button onClick={() => addSet(ei)} style={{ width: "100%", marginTop: 4, padding: "5px 0", background: "transparent", border: "1px dashed #3c3c3c", borderRadius: 5, color: "#808080", cursor: "pointer", fontFamily: "monospace", fontSize: 10 }}>+ ADD SET</button>
          </div>
        ))}

        <button onClick={handleSave} style={{ width: "100%", marginTop: 10, padding: 15, background: "#c8f542", border: "none", borderRadius: 8, color: "#0a0a0a", fontWeight: 900, fontSize: 14, letterSpacing: 2, cursor: "pointer" }}>SAVE CHANGES</button>
      </div>
    </div>
  );
}

// Celebratory overlay shown when a workout sets a new PR. Renders looping CSS
// firework bursts behind a card listing each new record.
function PrCelebration({ prs, session, onClose }) {
  const [bursts] = useState(makeFireworkBursts);
  const [copied, setCopied] = useState(false);
  const copySummary = async () => {
    if (!session) return;
    const text = buildSessionExport(session, { markWarmups, prs });
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1800); }
    catch { window.prompt("Copy workout log for your AI:", text); }
  };

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.9)", zIndex: 200, display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
      {bursts.map((burst) => (
        <div key={burst.id} style={{ position: "absolute", left: `${burst.left}%`, top: `${burst.top}%` }}>
          {burst.particles.map((p, i) => (
            <span key={i} className="pr-particle" style={{ background: p.color, "--tx": `${p.tx}px`, "--ty": `${p.ty}px`, animationDelay: `${burst.delay}s` }} />
          ))}
        </div>
      ))}

      <div onClick={(e) => e.stopPropagation()} style={{ position: "relative", zIndex: 1, background: "#141414", border: "2px solid #c8f542", borderRadius: 16, padding: "28px 24px", width: "90%", maxWidth: 420, textAlign: "center", boxShadow: "0 0 40px rgba(200,245,66,0.25)" }}>
        <div style={{ fontSize: 40, marginBottom: 4 }}>🎆</div>
        <div style={{ fontSize: 22, fontWeight: 900, letterSpacing: 2, color: "#c8f542" }}>NEW PERSONAL RECORD{prs.length > 1 ? "S" : ""}!</div>
        <div style={{ fontSize: 11, color: "#808080", fontFamily: "monospace", marginTop: 4, marginBottom: 18 }}>{prs.length} record{prs.length > 1 ? "s" : ""} smashed this workout</div>

        <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 20 }}>
          {prs.map((pr, i) => (
            <div key={i} style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 10, padding: "12px 16px", textAlign: "left" }}>
              <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace", letterSpacing: 1 }}>{pr.type === "single" ? "HEAVIEST SINGLE" : "TOP SET OF 5"}</div>
              <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 2 }}>
                <span style={{ fontSize: 18, fontWeight: 800, color: "#f0f0f0" }}>{pr.name}</span>
                <span style={{ fontSize: 20, fontWeight: 900, color: "#c8f542" }}>{pr.weight}lb</span>
              </div>
              <div style={{ fontSize: 10, color: "#909090", fontFamily: "monospace", marginTop: 4 }}>
                {pr.prevWeight != null
                  ? <>↑ {pr.weight - pr.prevWeight > 0 ? `+${Math.round((pr.weight - pr.prevWeight) * 100) / 100}lb over ` : ""}previous {pr.prevWeight}lb · set {new Date(pr.prevDate).toLocaleDateString()}</>
                  : <span style={{ color: "#c8f542" }}>your first record for this lift! 🎉</span>}
              </div>
            </div>
          ))}
        </div>

        {session && (
          <button onClick={copySummary} style={{ width: "100%", marginBottom: 8, padding: 11, background: "#1e1e1e", border: "1px solid #c8f542", borderRadius: 10, color: "#c8f542", fontFamily: "monospace", fontWeight: 700, fontSize: 12, letterSpacing: 1, cursor: "pointer" }}>
            {copied ? "✓ COPIED LOG FOR AI" : "⧉ COPY WORKOUT LOG FOR AI"}
          </button>
        )}
        <button onClick={onClose} style={{ width: "100%", padding: 14, background: "#c8f542", border: "none", borderRadius: 10, color: "#0a0a0a", fontWeight: 900, fontSize: 14, letterSpacing: 2, cursor: "pointer" }}>LET'S GO 💪</button>
      </div>
    </div>
  );
}

// ---- Data safety UI ---------------------------------------------------------

const BACKUP_NUDGE_KEY = "strengthtracker_backup_nudge_until";
const DAY_MS = 86400000;
const fmtWhen = (ms) => new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const bannerStyle = (color) => ({ background: "#1c1c1c", border: `1px solid ${color}`, borderRadius: 8, padding: "12px 14px", marginBottom: 14, fontSize: 11, color: "#d0d0d0", fontFamily: "monospace", lineHeight: 1.6 });
const smallBtn = (primary) => ({ padding: "7px 12px", marginTop: 8, marginRight: 6, background: primary ? "#c8f542" : "#1e1e1e", border: primary ? "none" : "1px solid #3c3c3c", borderRadius: 6, color: primary ? "#0a0a0a" : "#c8f542", fontFamily: "monospace", fontSize: 11, fontWeight: 700, cursor: "pointer", letterSpacing: 1 });

// Top-of-page warnings: unreadable data, failed saves, a recoverable backup,
// or a reminder to export a backup file.
function DataBanner({ saveBlocked, saveError, recoverable, onRestore, onStartFresh, onDismiss, onOpenSettings, historyCount, lastExport }) {
  const [now] = useState(() => Date.now());
  const [nudgeHidden, setNudgeHidden] = useState(() => {
    try { return Number(localStorage.getItem(BACKUP_NUDGE_KEY)) > now; } catch { return false; }
  });
  if (recoverable) {
    return (
      <div style={bannerStyle("#c8f542")}>
        {saveBlocked ? "Your saved data couldn't be read." : "No workout data was found in this browser."} A recovery copy with <b style={{ color: "#c8f542" }}>{recoverable.sessions} workouts</b> from {fmtWhen(recoverable.savedAt)} is available.
        <div>
          <button onClick={() => onRestore(recoverable.state)} style={smallBtn(true)}>RESTORE</button>
          {saveBlocked ? <button onClick={onStartFresh} style={smallBtn(false)}>START FRESH</button> : <button onClick={onDismiss} style={smallBtn(false)}>NOT NOW</button>}
        </div>
      </div>
    );
  }
  if (saveBlocked) {
    return (
      <div style={bannerStyle("#f7a07e")}>
        Your saved data couldn't be read, so the app isn't saving changes (to avoid overwriting it). Restore a backup file in Settings, or start fresh.
        <div>
          <button onClick={onOpenSettings} style={smallBtn(true)}>RESTORE BACKUP</button>
          <button onClick={onStartFresh} style={smallBtn(false)}>START FRESH</button>
        </div>
      </div>
    );
  }
  if (saveError) {
    return (
      <div style={bannerStyle("#f7a07e")}>
        ⚠ Changes are NOT being saved: {saveError} Export a backup now from Settings so nothing is lost.
        <div><button onClick={onOpenSettings} style={smallBtn(true)}>GO TO SETTINGS</button></div>
      </div>
    );
  }
  const last = lastExport;
  if (!nudgeHidden && historyCount >= 3 && (!last || now - last > 30 * DAY_MS)) {
    const snooze = () => {
      try { localStorage.setItem(BACKUP_NUDGE_KEY, String(now + 7 * DAY_MS)); } catch { /* ignore */ }
      setNudgeHidden(true);
    };
    return (
      <div style={bannerStyle("#383838")}>
        {last ? `Last backup: ${fmtWhen(last)}.` : "You haven't backed up your workouts yet."} Your data only lives in this browser. Save a backup file somewhere safe (Files, iCloud, Drive).
        <div>
          <button onClick={onOpenSettings} style={smallBtn(true)}>BACK UP</button>
          <button onClick={snooze} style={smallBtn(false)}>LATER</button>
        </div>
      </div>
    );
  }
  return null;
}

// Settings section: export/restore a backup file and recover from the
// automatic daily snapshots kept in IndexedDB.
function DataSection({ state, persisted, onRestore, lastExport, onExported }) {
  const fileRef = useRef(null);
  const [backups, setBackups] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { listBackups().then(setBackups); }, []);

  const doExport = () => { exportBackup(state); onExported(lastExportTime()); };
  const confirmRestore = (restored, label) => {
    const n = restored.history?.length || 0;
    if (!confirm(`Replace your current data (${state.history.length} workouts) with ${label} (${n} workouts)?\n\nTip: export a backup first if you're unsure.`)) return;
    onRestore(restored);
  };
  const onFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    try { confirmRestore(parseBackup(await file.text()), `the backup file`); }
    catch (err) { setError(err.message); }
  };

  return (
    <div style={{ marginTop: 24 }}>
      <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 }}>YOUR DATA</div>
      <div style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "12px 14px" }}>
        <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", lineHeight: 1.6 }}>
          {state.history.length} workouts stored in this browser. Export a backup file regularly and keep it somewhere safe. It's the only copy that survives clearing site data, uninstalling the app, or switching devices.
        </div>
        <div style={{ fontSize: 10, color: "#707070", fontFamily: "monospace", marginTop: 6 }}>
          Last backup: {lastExport ? fmtWhen(lastExport) : "never"}
          {persisted === "granted" && <> · <span style={{ color: "#c8f542" }}>persistent storage on</span></>}
          {persisted === "denied" && <> · browser may clear storage. Install the app to your home screen for more protection</>}
        </div>
        <button onClick={doExport} style={smallBtn(true)}>⬇ EXPORT BACKUP</button>
        <button onClick={() => fileRef.current?.click()} style={smallBtn(false)}>⬆ RESTORE FROM FILE</button>
        <input ref={fileRef} type="file" accept="application/json,.json" onChange={onFile} style={{ display: "none" }} />
        {error && <div style={{ fontSize: 11, color: "#f7a07e", fontFamily: "monospace", marginTop: 8 }}>{error}</div>}

        {backups?.length > 0 && <>
          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginTop: 16, marginBottom: 6 }}>AUTOMATIC SNAPSHOTS (THIS BROWSER)</div>
          {backups.map((b) => (
            <div key={b.key} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 0", borderTop: "1px solid #2a2a2a" }}>
              <span style={{ fontSize: 11, color: "#c0c0c0", fontFamily: "monospace" }}>{fmtWhen(b.savedAt)} · {b.sessions} workouts{b.key === "latest" ? " · latest" : ""}</span>
              <button onClick={() => confirmRestore(b.state, `the snapshot from ${fmtWhen(b.savedAt)}`)} style={{ ...smallBtn(false), marginTop: 0, marginRight: 0, padding: "4px 10px", fontSize: 10 }}>RESTORE</button>
            </div>
          ))}
        </>}
      </div>
    </div>
  );
}

// Settings section: show running build ID, check for a newer PWA release, or
// safely force-refresh cached app files without touching saved workouts.
function AppVersionSection({ updateReady }) {
  const [status, setStatus] = useState(null); // null | "checking" | "current" | "update" | "offline"
  const [refreshing, setRefreshing] = useState(false);

  const onCheck = async () => {
    setStatus("checking");
    const res = await checkForUpdates();
    setStatus(res);
  };
  const onForceRefresh = async () => {
    setRefreshing(true);
    await forceRefreshApp();
  };
  const hasUpdate = updateReady || status === "update";

  return (
    <div style={{ marginTop: 24 }}>
      <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 }}>APP UPDATES</div>
      <div style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "12px 14px" }}>
        <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", lineHeight: 1.6 }}>
          Running build <span style={{ color: "#d0d0d0", fontWeight: 700 }}>{APP_BUILD}</span>. Updating or force-refreshing only reloads app files and never deletes your workouts.
        </div>
        {status && status !== "checking" && (
          <div style={{ fontSize: 10, fontFamily: "monospace", marginTop: 6, color: hasUpdate ? "#c8f542" : status === "offline" ? "#f7a07e" : "#808080" }}>
            {hasUpdate ? "✓ New version available — tap Update Now to load it." : status === "offline" ? "Couldn't reach the server (offline?)." : "✓ You're on the latest version."}
          </div>
        )}
        <div>
          {hasUpdate
            ? <button onClick={applyUpdate} style={smallBtn(true)}>↻ UPDATE NOW</button>
            : <button onClick={onCheck} disabled={status === "checking"} style={smallBtn(true)}>{status === "checking" ? "CHECKING…" : "↻ CHECK FOR UPDATES"}</button>}
          <button onClick={onForceRefresh} disabled={refreshing} style={smallBtn(false)}>{refreshing ? "REFRESHING…" : "⟳ FORCE REFRESH APP"}</button>
        </div>
      </div>
    </div>
  );
}

const LOCAL_PROFILE_TS_KEY = "strengthtracker_profile_ts";
function readProfileTs() {
  try { return Number(localStorage.getItem(LOCAL_PROFILE_TS_KEY)) || 0; } catch { return 0; }
}
function writeProfileTs(ts) {
  try { localStorage.setItem(LOCAL_PROFILE_TS_KEY, String(ts)); } catch { /* ignore */ }
}
function cloudErrText(err) {
  const raw = err?.message || String(err || "Sync failed");
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.error) return parsed.error;
  } catch { /* plain message */ }
  return raw;
}

// Settings section: optional Google Sign-In for automatic cross-device cloud
// backup & sync via Firebase Auth + Cloud Firestore.
function CloudSyncSection({ user, status, workoutCount, onSyncNow }) {
  const [busy, setBusy] = useState(false);
  const [authFeedback, setAuthFeedback] = useState(null);

  const onSignIn = async () => {
    setBusy(true);
    setAuthFeedback(null);
    const res = await signInGoogle();
    setBusy(false);
    if (!res.ok && !res.redirecting) {
      setAuthFeedback({
        message: res.message || "Couldn't sign in with Google.",
        showOpenInBrowser: !!res.showOpenInBrowser,
        standaloneUrl: res.standaloneUrl || getStandaloneSignInUrl(),
      });
    }
  };

  const onSignOut = async () => {
    setBusy(true);
    setAuthFeedback(null);
    try { await signOutGoogle(); }
    catch (err) { setAuthFeedback({ message: err?.message || "Couldn't sign out.", showOpenInBrowser: false }); }
    setBusy(false);
  };

  const syncTime = status.at ? new Date(status.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;

  return (
    <div style={{ marginTop: 24 }}>
      <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 }}>CLOUD SYNC</div>
      <div style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 8, padding: "12px 14px" }}>
        {!user ? (
          <>
            <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", lineHeight: 1.6 }}>
              Sign in with Google to back up your workouts, programs, and settings to the cloud and sync across your phone and desktop. Your local workouts merge automatically on sign-in.
            </div>
            {authFeedback && (
              <div style={{ fontSize: 10, color: "#f7a07e", fontFamily: "monospace", marginTop: 8, lineHeight: 1.5 }}>
                {authFeedback.message}
                {authFeedback.showOpenInBrowser && (
                  <div style={{ marginTop: 6 }}>
                    <a
                      href={authFeedback.standaloneUrl || getStandaloneSignInUrl()}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: "#c8f542", textDecoration: "underline", fontWeight: 700 }}
                    >
                      Open in Browser to Sign In ↗
                    </a>
                  </div>
                )}
              </div>
            )}
            <div>
              <button onClick={onSignIn} disabled={busy} style={smallBtn(true)}>
                {busy ? "SIGNING IN…" : "SIGN IN WITH GOOGLE"}
              </button>
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: 12, color: "#e0e0e0", fontWeight: 700 }}>
              {user.displayName || user.email}
            </div>
            {user.displayName && user.email && (
              <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", marginTop: 2 }}>{user.email}</div>
            )}
            <div style={{
              fontSize: 10,
              fontFamily: "monospace",
              marginTop: 6,
              lineHeight: 1.5,
              color: status.state === "error" ? "#f7a07e" : status.state === "synced" ? "#c8f542" : "#909090",
            }}>
              {status.state === "syncing"
                ? "Syncing with cloud…"
                : status.state === "error"
                  ? `Sync error: ${status.error}`
                  : status.state === "synced"
                    ? `✓ Synced · ${workoutCount} workout${workoutCount === 1 ? "" : "s"}${syncTime ? ` · ${syncTime}` : ""}`
                    : "Connected to cloud sync."}
            </div>
            {authFeedback && (
              <div style={{ fontSize: 10, color: "#f7a07e", fontFamily: "monospace", marginTop: 6 }}>{authFeedback.message}</div>
            )}
            <div>
              <button onClick={onSyncNow} disabled={busy || status.state === "syncing"} style={smallBtn(true)}>
                {status.state === "syncing" ? "SYNCING…" : "↻ SYNC NOW"}
              </button>
              <button onClick={onSignOut} disabled={busy} style={smallBtn(false)}>SIGN OUT</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const [load] = useState(initialLoad);
  const [state, setState] = useState(load.state);
  const [saveBlocked, setSaveBlocked] = useState(load.loadFailed);
  const [saveError, setSaveError] = useState(null);
  const [recoverable, setRecoverable] = useState(null);
  const [persisted, setPersisted] = useState(null);
  const [lastExport, setLastExport] = useState(lastExportTime);
  const [updateReady, setUpdateReady] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  useEffect(() => subscribeUpdateReady(setUpdateReady), []);
  const [cloudUser, setCloudUser] = useState(null);
  const [cloudStatus, setCloudStatus] = useState({ state: "idle", at: null, error: null });
  const cloudReadyRef = useRef(false);
  const lastProfileSyncAtRef = useRef(0);
  const lastSyncedProfileJsonRef = useRef(null);
  const profileMountRef = useRef(true);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [view, setView] = useState("workout");
  const [initActive] = useState(loadActive);
  const [completedSets, setCompletedSets] = useState(initActive.completedSets);
  const [warmupDone, setWarmupDone] = useState(initActive.warmupDone);
  const [warmupOverrides, setWarmupOverrides] = useState(initActive.warmupOverrides || {});
  const [lightDays, setLightDays] = useState(initActive.lightDays);
  const [sessionKey, setSessionKey] = useState(0);
  const [showBuilder, setShowBuilder] = useState(false);
  const [editingProgram, setEditingProgram] = useState(null);
  const [showPicker, setShowPicker] = useState(false);
  const [isCustomMode, setIsCustomMode] = useState(initActive.isCustomMode);
  const [selectedExercise, setSelectedExercise] = useState(null);
  const [showImport, setShowImport] = useState(false);
  const [showWorkoutImport, setShowWorkoutImport] = useState(false);
  const [prCelebration, setPrCelebration] = useState(null);
  const [saveSession, setSaveSession] = useState(null);
  const [editingSession, setEditingSession] = useState(null);
  const [justFinished, setJustFinished] = useState(null);
  const [copiedJustFinished, setCopiedJustFinished] = useState(false);
  const [copiedRecent, setCopiedRecent] = useState(false);
  const [historyMode, setHistoryMode] = useState("list");
  const [showAddExercise, setShowAddExercise] = useState(false);
  const [configExercise, setConfigExercise] = useState(null);
  const [notifPermission, setNotifPermission] = useState(() => (typeof Notification !== "undefined" ? Notification.permission : "unsupported"));
  const enableNotifications = async () => {
    if (typeof Notification === "undefined") return;
    try { setNotifPermission(await Notification.requestPermission()); } catch { /* ignore */ }
  };

  const syncCloudWorkouts = useCallback((fn) => {
    if (!cloudUser) return;
    setCloudStatus((prev) => ({ ...prev, state: "syncing", error: null }));
    Promise.resolve()
      .then(() => fn(cloudUser.uid))
      .then(() => setCloudStatus({ state: "synced", at: Date.now(), error: null }))
      .catch((err) => setCloudStatus((prev) => ({ ...prev, state: "error", error: cloudErrText(err) })));
  }, [cloudUser]);

  // Firebase Auth + realtime Cloud Firestore sync (optional — no login wall).
  useEffect(() => {
    let active = true;
    let unsubCloud = null;
    const unsubAuth = subscribeAuth(async (user) => {
      unsubCloud?.();
      unsubCloud = null;
      cloudReadyRef.current = false;
      setCloudUser(user || null);
      if (!user) {
        setCloudStatus({ state: "idle", at: null, error: null });
        return;
      }
      setCloudStatus({ state: "syncing", at: null, error: null });
      try {
        const res = await initialCloudSync(user.uid, stateRef.current, readProfileTs());
        if (!active) return;
        lastProfileSyncAtRef.current = res.profileUpdatedAt;
        writeProfileTs(res.profileUpdatedAt);
        const mergedState = normalizeState({
          ...(res.nextProfileFields ? { ...stateRef.current, ...res.nextProfileFields } : stateRef.current),
          history: res.mergedHistory,
        });
        lastSyncedProfileJsonRef.current = JSON.stringify(extractProfileFields(mergedState));
        setState(mergedState);
        cloudReadyRef.current = true;
        setCloudStatus({ state: "synced", at: Date.now(), error: null });

        unsubCloud = subscribeCloud(user.uid, {
          onProfile: ({ fields, updatedAt }) => {
            if (!active || updatedAt <= lastProfileSyncAtRef.current) return;
            lastProfileSyncAtRef.current = updatedAt;
            writeProfileTs(updatedAt);
            setState((s) => {
              const next = normalizeState({ ...s, ...fields, history: s.history });
              lastSyncedProfileJsonRef.current = JSON.stringify(extractProfileFields(next));
              return next;
            });
            setCloudStatus({ state: "synced", at: Date.now(), error: null });
          },
          onWorkouts: (remoteHistory) => {
            if (!active) return;
            setState((s) => {
              if (JSON.stringify(s.history) === JSON.stringify(remoteHistory)) return s;
              return { ...s, history: remoteHistory };
            });
            setCloudStatus({ state: "synced", at: Date.now(), error: null });
          },
          onError: (err) => {
            if (!active) return;
            setCloudStatus((prev) => ({ ...prev, state: "error", error: cloudErrText(err) }));
          },
        });
      } catch (err) {
        if (!active) return;
        setCloudStatus({ state: "error", at: null, error: cloudErrText(err) });
      }
    });
    return () => {
      active = false;
      unsubCloud?.();
      unsubAuth();
    };
  }, []);

  const manualCloudSync = useCallback(async () => {
    if (!cloudUser) return;
    setCloudStatus((prev) => ({ ...prev, state: "syncing", error: null }));
    try {
      const res = await initialCloudSync(cloudUser.uid, stateRef.current, readProfileTs());
      lastProfileSyncAtRef.current = res.profileUpdatedAt;
      writeProfileTs(res.profileUpdatedAt);
      const mergedState = normalizeState({
        ...(res.nextProfileFields ? { ...stateRef.current, ...res.nextProfileFields } : stateRef.current),
        history: res.mergedHistory,
      });
      lastSyncedProfileJsonRef.current = JSON.stringify(extractProfileFields(mergedState));
      setState(mergedState);
      cloudReadyRef.current = true;
      setCloudStatus({ state: "synced", at: Date.now(), error: null });
    } catch (err) {
      setCloudStatus((prev) => ({ ...prev, state: "error", error: cloudErrText(err) }));
    }
  }, [cloudUser]);

  // Track local profile changes and debounce writes to /profiles/{uid}.
  const profileJson = useMemo(() => JSON.stringify(extractProfileFields(state)), [state]);
  useEffect(() => {
    if (profileMountRef.current) { profileMountRef.current = false; return; }
    if (saveBlocked) return;
    if (profileJson === lastSyncedProfileJsonRef.current) return;
    const changedAt = Date.now();
    writeProfileTs(changedAt);
    if (!cloudUser || !cloudReadyRef.current) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      const now = Date.now();
      try {
        await saveCloudProfile(cloudUser.uid, stateRef.current, now);
        if (cancelled) return;
        lastProfileSyncAtRef.current = now;
        lastSyncedProfileJsonRef.current = profileJson;
        writeProfileTs(now);
        setCloudStatus({ state: "synced", at: now, error: null });
      } catch (err) {
        if (!cancelled) setCloudStatus((prev) => ({ ...prev, state: "error", error: cloudErrText(err) }));
      }
    }, 1500);
    return () => { cancelled = true; clearTimeout(t); };
  }, [profileJson, cloudUser, saveBlocked]);

  const importHistory = (sessions, latestWeights) => {
    setState((s) => ({
      ...s,
      history: [...s.history, ...sessions].sort((a, b) => a.date - b.date),
      weights: { ...s.weights, ...latestWeights },
    }));
    syncCloudWorkouts((uid) => upsertCloudWorkouts(uid, sessions));
    setShowImport(false);
    setView("history");
  };

  // Load a single workout built in Gemini / AI as a fresh workout, keeping its
  // title, notes, per-set plans, custom warmups, and cues.
  const importCustomWorkout = (result) => {
    if (workoutInProgress && !confirm("Discard your current in-progress workout and load this one?")) return;
    const exercises = result.exercises.map(toStoredExercise);
    setState((s) => ({
      ...s,
      customWorkout: { name: result.name, ...(result.notes ? { notes: result.notes } : {}), exercises },
      weights: { ...s.weights, ...result.weights },
      exerciseSettings: seedImportedIncrements(s, result.exercises),
    }));
    resetActiveWorkout();
    setIsCustomMode(true);
    setShowWorkoutImport(false);
    setView("workout");
  };

  // Save a multi-day program built in Gemini / AI, preserving each day's exact
  // per-set plans, day-specific weights, custom warmups, and cues, and open
  // Day 1 immediately.
  const importAiProgram = (result) => {
    if (workoutInProgress && !confirm("Discard your current in-progress workout and load this program?")) return;
    setState((s) => ({
      ...s,
      programs: {
        ...s.programs,
        [result.name]: result.days.map((d) => ({
          id: d.id,
          label: d.label,
          ...(d.notes ? { notes: d.notes } : {}),
          exercises: d.exercises.map(toStoredExercise),
        })),
      },
      activeProgram: result.name,
      currentDayIndex: 0,
      programMode: true,
      weights: { ...s.weights, ...result.weights },
      exerciseSettings: seedImportedIncrements(s, result.days.flatMap((d) => d.exercises)),
    }));
    resetActiveWorkout();
    setIsCustomMode(false);
    setShowWorkoutImport(false);
    setView("workout");
  };

  const openSaveWorkout = (session) => setSaveSession({ session, exercises: sessionToProgramExercises(session, state) });
  const saveWorkoutAsProgram = ({ isNew, programName, label }) => {
    const day = { id: uid(), label, exercises: saveSession.exercises };
    setState((s) => {
      const days = isNew ? [day] : [...(s.programs[programName] || []), day];
      return { ...s, programs: { ...s.programs, [programName]: days }, ...(isNew ? { activeProgram: programName, currentDayIndex: 0 } : {}) };
    });
    setSaveSession(null);
    setView("programs");
  };

  const matchSession = (a, b) => (a.id && b.id ? a.id === b.id : a === b || (a.date === b.date && a.programName === b.programName));
  const saveEditedSession = (updated) => {
    const prevSession = editingSession;
    setState((s) => ({ ...s, history: s.history.map((item) => (matchSession(item, prevSession) ? updated : item)) }));
    setJustFinished((jf) => (jf && matchSession(jf.session, prevSession) ? { ...jf, session: updated } : jf));
    setEditingSession(null);
    syncCloudWorkouts(async (uid) => {
      await upsertCloudWorkouts(uid, [updated]);
      if (prevSession && sessionKeyFor(prevSession) !== sessionKeyFor(updated)) {
        await deleteCloudWorkout(uid, prevSession);
      }
    });
  };
  const deleteSession = (target) => {
    if (!confirm(`Delete "${target.programName}" from ${new Date(target.date).toLocaleDateString()}?`)) return;
    setState((s) => ({ ...s, history: s.history.filter((item) => !matchSession(item, target)) }));
    setJustFinished((jf) => (jf && matchSession(jf.session, target) ? null : jf));
    setEditingSession((cur) => (cur && matchSession(cur, target) ? null : cur));
    syncCloudWorkouts((uid) => deleteCloudWorkout(uid, target));
  };

  // Load a past session as a fresh custom workout (same exercises and weights),
  // ready to perform and adjust.
  const repeatWorkout = (session) => {
    if (workoutInProgress && !confirm("Discard your current in-progress workout and load this one?")) return;
    const exercises = sessionToProgramExercises(session, state);
    const weightOverrides = {};
    session.exercises.forEach((ex) => {
      const sets = ex.setsData?.length ? ex.setsData : [];
      const wm = sets.length ? markWarmups(sets) : [];
      const work = sets.filter((_, i) => !wm[i]);
      weightOverrides[ex.name] = work.length ? Math.max(...work.map((s) => s.weight || 0)) : (ex.weight ?? state.weights[ex.name] ?? 0);
    });
    const title = session.programName && session.programName !== "Custom" ? session.programName : undefined;
    setState((s) => ({ ...s, customWorkout: { ...(title ? { name: title } : {}), exercises }, weights: { ...s.weights, ...weightOverrides } }));
    resetActiveWorkout();
    setIsCustomMode(true);
    setView("workout");
  };

  const openExerciseDetail = (name) => { setSelectedExercise(name); setView("exercises"); };
  const updateExerciseSettings = (name, patch) => setState((s) => ({
    ...s,
    exerciseSettings: { ...s.exerciseSettings, [name]: { ...getExerciseSettings(s, name), ...patch } },
  }));
  const addExerciseToLibrary = (ex) => {
    setState((s) => ({
      ...s,
      customExercises: [...(s.customExercises || []), ex],
      exerciseSettings: { ...s.exerciseSettings, [ex.name]: { ...getExerciseSettings(s, ex.name), increment: ex.increment } },
    }));
    setShowAddExercise(false);
    setSelectedExercise(ex.name);
    setView("exercises");
  };

  // Save to localStorage, then mirror to IndexedDB (debounced) as a recovery
  // copy. Nothing is written while the stored data couldn't be read.
  const fromOtherTab = useRef(false);
  useEffect(() => {
    if (saveBlocked) return;
    if (fromOtherTab.current) { fromOtherTab.current = false; return; }
    setSaveError(writeLocalState(state));
    const t = setTimeout(() => mirrorState(state), 1000);
    return () => clearTimeout(t);
  }, [state, saveBlocked]);

  // Ask the browser not to evict our data, and offer to recover from the
  // IndexedDB mirror if localStorage was wiped or couldn't be read.
  useEffect(() => {
    requestPersistence().then(setPersisted);
    if (!load.fresh && !load.loadFailed) return;
    listBackups().then((list) => {
      const best = list.find((b) => b.sessions > 0);
      if (best) setRecoverable(best);
    });
  }, [load]);

  // Keep tabs in sync so a stale tab can't save older data over newer data.
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key !== STORAGE_KEY || !e.newValue) return;
      try {
        fromOtherTab.current = true;
        const next = normalizeState(JSON.parse(e.newValue));
        lastSyncedProfileJsonRef.current = JSON.stringify(extractProfileFields(next));
        setState(next);
      } catch { fromOtherTab.current = false; }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const restoreState = (restored) => {
    const normalized = normalizeState(restored);
    lastSyncedProfileJsonRef.current = JSON.stringify(extractProfileFields(normalized));
    setState(normalized);
    setSaveBlocked(false);
    setRecoverable(null);
    if (cloudUser) {
      syncCloudWorkouts(async (uid) => {
        const now = await replaceCloudState(uid, normalized);
        lastProfileSyncAtRef.current = now;
        writeProfileTs(now);
      });
    } else {
      writeProfileTs(Date.now());
    }
  };
  const startFresh = () => {
    if (!confirm("Start with empty data? Your unreadable data stays saved separately in this browser, but the app will stop using it.")) return;
    setSaveBlocked(false);
  };

  // Persist the in-progress workout so completed sets survive navigation/reload.
  useEffect(() => {
    try { localStorage.setItem(ACTIVE_KEY, JSON.stringify({ completedSets, warmupDone, warmupOverrides, lightDays, isCustomMode })); } catch { /* ignore */ }
  }, [completedSets, warmupDone, warmupOverrides, lightDays, isCustomMode]);

  const workoutInProgress = hasActiveProgress(completedSets, warmupDone);

  // Ongoing Android notification while a workout is in progress. The elapsed
  // time updates while the app is alive (browsers can't tick it in the
  // background); tapping the notification reopens the app.
  const workoutStart = workoutInProgress ? workoutStartTime(completedSets) : null;
  useEffect(() => {
    if (!("serviceWorker" in navigator) || typeof Notification === "undefined" || notifPermission !== "granted") return;
    const closeNotif = () => navigator.serviceWorker.ready.then((reg) => reg.getNotifications({ tag: "active-workout" }).then((ns) => ns.forEach((n) => n.close()))).catch(() => {});
    if (!workoutInProgress) { closeNotif(); return; }
    let cancelled = false;
    const show = () => navigator.serviceWorker.ready.then((reg) => {
      if (cancelled) return;
      const elapsed = workoutStart ? Math.floor((Date.now() - workoutStart) / 1000) : null;
      const clock = workoutStart ? new Date(workoutStart).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
      reg.showNotification("💪 Workout in progress", {
        tag: "active-workout", renotify: false, silent: true, requireInteraction: true,
        icon: "/icon-192.png", badge: "/icon-192.png",
        body: workoutStart ? `Started ${clock} · ${fmtDuration(elapsed)} elapsed` : "Tap to return to your workout",
      });
    }).catch(() => {});
    show();
    const id = setInterval(show, 30000);
    return () => { cancelled = true; clearInterval(id); };
  }, [workoutInProgress, workoutStart, notifPermission]);

  // Back-button / swipe-back / Escape navigation. Each open overlay (and being
  // off the home tab) is a "layer"; we mirror the layer count into browser
  // history so Android back / swipe unwinds them instead of closing the app.
  const navLayers = [
    prCelebration, editingSession, configExercise, saveSession, showAddExercise, showImport, showWorkoutImport, showBuilder, showPicker,
    view === "exercises" && !!selectedExercise, view !== "workout",
  ];
  const navDepth = navLayers.filter(Boolean).length;
  const closeTopRef = useRef(null);
  closeTopRef.current = () => {
    if (prCelebration) return setPrCelebration(null);
    if (editingSession) return setEditingSession(null);
    if (configExercise) return setConfigExercise(null);
    if (saveSession) return setSaveSession(null);
    if (showAddExercise) return setShowAddExercise(false);
    if (showImport) return setShowImport(false);
    if (showWorkoutImport) return setShowWorkoutImport(false);
    if (showBuilder) { setShowBuilder(false); setEditingProgram(null); return; }
    if (showPicker) return setShowPicker(false);
    if (view === "exercises" && selectedExercise) return setSelectedExercise(null);
    if (view !== "workout") return setView("workout");
  };
  const hasModalRef = useRef(false);
  hasModalRef.current = !!(prCelebration || editingSession || configExercise || saveSession || showAddExercise || showImport || showWorkoutImport || showBuilder || showPicker);
  const histDepthRef = useRef(0);
  const suppressPopRef = useRef(0);
  useEffect(() => {
    const cur = histDepthRef.current;
    if (navDepth > cur) {
      for (let i = 0; i < navDepth - cur; i++) window.history.pushState({ st: true }, "");
      histDepthRef.current = navDepth;
    } else if (navDepth < cur) {
      const n = cur - navDepth;
      // window.history.go(-n) dispatches a single popstate event regardless of n.
      suppressPopRef.current += 1;
      histDepthRef.current = navDepth;
      window.history.go(-n);
    }
  }, [navDepth]);
  useEffect(() => {
    const onPop = () => {
      if (suppressPopRef.current > 0) { suppressPopRef.current -= 1; return; }
      if (histDepthRef.current > 0) { histDepthRef.current -= 1; closeTopRef.current?.(); }
    };
    const onKey = (e) => {
      if (e.key === "Escape" && hasModalRef.current) closeTopRef.current?.();
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("popstate", onPop); window.removeEventListener("keydown", onKey); };
  }, []);

  // Reset all in-progress workout state (used when switching/finishing).
  const resetActiveWorkout = useCallback(() => {
    setCompletedSets({}); setWarmupDone({}); setWarmupOverrides({}); setLightDays({}); setSessionKey((k) => k + 1);
  }, []);
  const toggleLightDay = useCallback((name, value) => {
    setLightDays((p) => ({ ...p, [name]: value }));
    setWarmupDone((p) => ({ ...p, [name]: {} })); // warmup weights change, so reset its checkmarks
  }, []);
  const setWarmup = useCallback((name, d) => setWarmupDone((p) => (p[name] === d ? p : { ...p, [name]: d })), []);
  // Per-exercise warmup adjustments for the current workout only (cleared when
  // the workout is finished, switched, or reset). Passing null removes them.
  const setWarmupOverride = useCallback((name, rows) => setWarmupOverrides((p) => {
    if (rows == null) { if (!(name in p)) return p; const next = { ...p }; delete next[name]; return next; }
    return { ...p, [name]: rows };
  }), []);

  const exerciseList = useMemo(() => buildExerciseList(state), [state]);
  // Exercises for the custom-workout picker, ordered by how often each has been
  // used (sessions logged) so the most-used lifts are at the top.
  const pickerExercises = useMemo(() => {
    const usage = {};
    (state.history || []).forEach((s) => s.exercises.forEach((e) => { usage[e.name] = (usage[e.name] || 0) + 1; }));
    return [...exerciseList].sort((a, b) => (usage[b.name] || 0) - (usage[a.name] || 0) || a.name.localeCompare(b.name));
  }, [exerciseList, state.history]);
  const exerciseStatsList = useMemo(() => (
    allExerciseNames(state)
      .map((exName) => ({ name: exName, st: getExerciseStats(state.history, exName) }))
      .sort((a, b) => b.st.sessions.length - a.st.sessions.length || a.name.localeCompare(b.name))
  ), [state]);

  const program = state.programs[state.activeProgram] || [];
  const day = program[state.currentDayIndex] || program[0];
  const programExercises = day?.exercises || NO_EXERCISES;
  // Custom is the default mode; program (recurring) mode only applies when the
  // user has enabled it in settings.
  const inCustom = !state.programMode || isCustomMode;
  const activeExercises = inCustom ? (state.customWorkout?.exercises || NO_EXERCISES) : programExercises;
  const allDone = activeExercises.length > 0 && activeExercises.every((ex) => completedSets[ex.name]?.done);
  const { completedCount, totalSetCount } = useMemo(() => {
    let done = 0, total = 0;
    activeExercises.forEach((ex) => {
      const sets = completedSets[ex.name]?.sets;
      if (sets?.length) {
        total += sets.length;
        done += sets.filter((s) => s.completed).length;
      } else {
        total += ex.sets || 0;
      }
    });
    return { completedCount: done, totalSetCount: total };
  }, [activeExercises, completedSets]);

  // ---- TV dashboard link: publish the live workout to a paired TV. --------
  const [tvCode, setTvCode] = useState(() => { try { return localStorage.getItem(TV_CODE_KEY) || null; } catch { return null; } });
  const [tvStatus, setTvStatus] = useState({ at: null, error: null });
  const [tvPing, setTvPing] = useState(0);
  const pairTv = (code) => { try { localStorage.setItem(TV_CODE_KEY, code); } catch { /* ignore */ } setTvStatus({ at: null, error: null }); setTvCode(code); };
  const unpairTv = () => { try { localStorage.removeItem(TV_CODE_KEY); } catch { /* ignore */ } setTvCode(null); };
  const customTitle = state.customWorkout?.name || "";
  const tvSnapshotJson = useMemo(() => {
    if (!tvCode) return null;
    const title = inCustom ? (customTitle || "Custom Workout") : (state.activeProgram || "Workout");
    const sub = inCustom ? null : (day ? formatDayTitle(day.label) : null);
    const snapState = { equipment: state.equipment, weights: state.weights, exerciseSettings: state.exerciseSettings };
    return JSON.stringify(fitTvSnapshot(buildTvSnapshot({ state: snapState, exercises: activeExercises, completedSets, warmupDone, warmupOverrides, lightDays, inCustom, title, sub })));
  }, [tvCode, state.equipment, state.weights, state.exerciseSettings, state.activeProgram, customTitle, activeExercises, completedSets, warmupDone, warmupOverrides, lightDays, inCustom, day]);
  // Re-send occasionally and when the app comes back to the foreground, so a
  // TV that missed an update catches up (the relay keeps the latest message).
  useEffect(() => {
    if (!tvCode) return;
    const bump = () => { if (document.visibilityState === "visible") setTvPing((n) => n + 1); };
    const id = setInterval(bump, TV_HEARTBEAT_MS);
    document.addEventListener("visibilitychange", bump);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", bump); };
  }, [tvCode]);
  useEffect(() => {
    if (!tvCode || !tvSnapshotJson || !cryptoAvailable()) return;
    let cancelled = false;
    // Debounced so quick edits (typing a weight) collapse into one message.
    const t = setTimeout(async () => {
      try {
        const { topic, key } = await deriveLink(tvCode);
        const msg = await encryptMessage(key, { ...JSON.parse(tvSnapshotJson), t: Date.now() });
        await publish(topic, msg);
        if (!cancelled) setTvStatus({ at: Date.now(), error: null });
      } catch (e) {
        if (!cancelled) setTvStatus((s) => ({ ...s, error: e?.message || "network error" }));
      }
    }, 700);
    return () => { cancelled = true; clearTimeout(t); };
  }, [tvCode, tvSnapshotJson, tvPing]);

  const updateWeight = (name, val) => {
    const next = Math.max(0, val);
    setState((s) => {
      const base = { ...s, weights: { ...s.weights, [name]: next } };
      if (inCustom) {
        const exes = s.customWorkout?.exercises || [];
        if (exes.some((e) => e.name === name && e.weight != null)) {
          base.customWorkout = { ...s.customWorkout, exercises: exes.map((e) => e.name === name ? { ...e, weight: next } : e) };
        }
      } else if (s.activeProgram && s.programs[s.activeProgram]) {
        const days = s.programs[s.activeProgram];
        const di = days[s.currentDayIndex] ? s.currentDayIndex : 0;
        if (days[di]?.exercises?.some((e) => e.name === name && e.weight != null)) {
          base.programs = {
            ...s.programs,
            [s.activeProgram]: days.map((d, idx) => idx !== di ? d : { ...d, exercises: d.exercises.map((e) => e.name === name ? { ...e, weight: next } : e) }),
          };
        }
      }
      return base;
    });
  };
  const markComplete = useCallback((name, isDone, setsData) => setCompletedSets((p) => ({ ...p, [name]: { done: isDone, sets: setsData } })), []);

  const finishWorkout = () => {
    if (!inCustom && !day) return;
    if (completedCount === 0) return;
    if (!allDone && !confirm(`Finish with ${completedCount} of ${totalSetCount} sets completed?\n\nOnly completed sets will be logged.`)) return;

    const exes = inCustom ? (state.customWorkout?.exercises || []) : programExercises;
    const loggedExercises = exes.map((ex) => {
      const doneSets = (completedSets[ex.name]?.sets || [])
        .filter((s) => s.completed)
        .map(({ weight, reps, completed, restSec }) => ({ weight, reps, completed, ...(restSec != null ? { restSec } : {}) }));
      if (!doneSets.length) return null;
      const topW = Math.max(0, ...doneSets.map((s) => s.weight || 0));
      return {
        name: ex.name,
        sets: doneSets.length,
        reps: doneSets[0]?.reps ?? ex.reps,
        weight: topW || (ex.weight ?? state.weights[ex.name] ?? 0),
        ...(ex.rpe ? { rpe: ex.rpe } : {}),
        ...(ex.notes ? { notes: ex.notes } : {}),
        setsData: doneSets,
      };
    }).filter(Boolean);
    if (!loggedExercises.length) return;

    const sessionNotes = inCustom ? state.customWorkout?.notes : day?.notes;
    const session = {
      id: uid(),
      date: Date.now(),
      programName: inCustom ? (state.customWorkout?.name || "Custom") : state.activeProgram,
      dayLabel: inCustom ? "" : day.label,
      ...(sessionNotes ? { notes: sessionNotes } : {}),
      exercises: loggedExercises,
    };

    const newWeights = { ...state.weights };
    if (state.autoIncrement) {
      exes.forEach((ex) => {
        if (inCustom && lightDays[ex.name]) return;
        const doneSets = (completedSets[ex.name]?.sets || []).filter((s) => s.completed);
        if (!doneSets.length) return;
        const baseW = ex.weight != null ? ex.weight : (state.weights[ex.name] ?? 0);
        newWeights[ex.name] = baseW + getExerciseSettings(state, ex.name, ex.increment).increment;
      });
    }

    // Detect new PRs (heaviest single-rep set and heaviest 5-rep set) against
    // the history that existed before logging this session.
    const prs = [];
    loggedExercises.forEach((ex) => {
      let newSingle = 0, newFive = 0;
      ex.setsData.forEach((s) => {
        const w = s.weight || 0, r = s.reps || 0;
        if (r >= 1 && w > newSingle) newSingle = w;
        if (r === 5 && w > newFive) newFive = w;
      });
      const prior = getExerciseStats(state.history, ex.name);
      if (newSingle > 0 && (!prior.heaviestSingle || newSingle > prior.heaviestSingle.weight))
        prs.push({ name: ex.name, type: "single", weight: newSingle, prevWeight: prior.heaviestSingle?.weight ?? null, prevDate: prior.heaviestSingle?.date ?? null });
      if (newFive > 0 && (!prior.topFive || newFive > prior.topFive.weight))
        prs.push({ name: ex.name, type: "five", weight: newFive, prevWeight: prior.topFive?.weight ?? null, prevDate: prior.topFive?.date ?? null });
    });

    setState((s) => ({
      ...s,
      weights: newWeights,
      history: [...s.history, session],
      ...(inCustom ? { customWorkout: { exercises: [] } } : { currentDayIndex: (state.currentDayIndex + 1) % program.length }),
    }));
    syncCloudWorkouts((uid) => upsertCloudWorkouts(uid, [session]));
    resetActiveWorkout();
    if (inCustom && state.programMode) setIsCustomMode(false);
    setJustFinished({ session, prs });
    setCopiedJustFinished(false);
    setView("history");
    if (prs.length) setPrCelebration({ prs, session });
  };

  const addConfiguredExercise = (exName, plan) => {
    const lib = exerciseList.find((e) => e.name === exName) || { defaultReps: 5, increment: 5 };
    const reps = plan[0]?.reps ?? lib.defaultReps ?? 5;
    const topWeight = Math.max(0, ...plan.map((p) => p.weight || 0));
    setState((s) => ({
      ...s,
      customWorkout: { ...s.customWorkout, exercises: [...(s.customWorkout?.exercises || []), { name: exName, sets: plan.length, reps, increment: lib.increment, plan }] },
      weights: { ...s.weights, [exName]: topWeight },
    }));
    setConfigExercise(null);
  };
  const removeCustomExercise = (exName) => {
    setState((s) => ({ ...s, customWorkout: { ...s.customWorkout, exercises: (s.customWorkout?.exercises || []).filter((e) => e.name !== exName) } }));
    setCompletedSets((p) => { const next = { ...p }; delete next[exName]; return next; });
  };
  const moveCustomExercise = (exName, dir) => {
    setState((s) => {
      const exes = [...(s.customWorkout?.exercises || [])];
      const idx = exes.findIndex((e) => e.name === exName);
      const next = idx + dir;
      if (next < 0 || next >= exes.length) return s;
      [exes[idx], exes[next]] = [exes[next], exes[idx]];
      return { ...s, customWorkout: { ...s.customWorkout, exercises: exes } };
    });
  };
  const saveProgram = (name, days, oldName) => {
    setState((s) => {
      const nextPrograms = { ...s.programs };
      if (oldName && oldName !== name) delete nextPrograms[oldName];
      nextPrograms[name] = days;
      return { ...s, programs: nextPrograms, activeProgram: name, currentDayIndex: 0 };
    });
    setShowBuilder(false); setEditingProgram(null); resetActiveWorkout();
  };
  const deleteProgram = (pname) => { if (!confirm(`Delete "${pname}"?`)) return; setState((s) => { const { [pname]: _, ...rest } = s.programs; return { ...s, programs: rest, activeProgram: Object.keys(rest)[0] || null, currentDayIndex: 0 }; }); };
  const selectProgram = (pname) => { setState((s) => ({ ...s, activeProgram: pname, currentDayIndex: 0, programMode: true })); setIsCustomMode(false); resetActiveWorkout(); setShowPicker(false); };
  const updateEquipment = (eq) => setState((s) => ({ ...s, equipment: eq }));
  const setProgramMode = (on) => { setState((s) => ({ ...s, programMode: on })); if (!on) setIsCustomMode(true); };
  const setAutoIncrement = (on) => setState((s) => ({ ...s, autoIncrement: on }));
  const copyRecentForAi = async () => {
    const text = buildRecentExport(state.history, { markWarmups, count: 5 });
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setCopiedRecent(true); setTimeout(() => setCopiedRecent(false), 1800); }
    catch { window.prompt("Copy recent workouts for your AI:", text); }
  };
  const copyJustFinishedForAi = async () => {
    if (!justFinished) return;
    const text = buildSessionExport(justFinished.session, { markWarmups, prs: justFinished.prs });
    try { await navigator.clipboard.writeText(text); setCopiedJustFinished(true); setTimeout(() => setCopiedJustFinished(false), 1800); }
    catch { window.prompt("Copy workout log for your AI:", text); }
  };
  const nav = (label, active, onClick) => <button onClick={onClick} style={{ padding: "7px 13px", borderRadius: 6, border: "none", background: active ? "#c8f542" : "#1d1d1d", color: active ? "#0a0a0a" : "#909090", fontFamily: "monospace", fontSize: 11, fontWeight: 700, cursor: "pointer", textTransform: "uppercase", letterSpacing: 1 }}>{label}</button>;

  return (
    <div style={{ minHeight: "100vh", background: "#080808", color: "#f0f0f0" }}>
      <div className="app-header">
        <div>
          <div style={{ fontSize: 18, fontWeight: 900, letterSpacing: 3, color: "#c8f542" }}>STRENGTH TRACKER</div>
          <div style={{ fontSize: 9, color: "#707070", fontFamily: "monospace", letterSpacing: 2 }}>WORKOUT LOG &amp; AI IMPORT</div>
        </div>
        <div className="app-nav">
          {nav("Workout", view === "workout", () => setView("workout"))}
          {nav("Exercises", view === "exercises", () => { setSelectedExercise(null); setView("exercises"); })}
          {nav("Records", view === "records", () => setView("records"))}
          {nav("History", view === "history", () => setView("history"))}
          {nav("Programs", view === "programs", () => setView("programs"))}
          {nav("Settings", view === "equipment", () => setView("equipment"))}
        </div>
      </div>

      <div style={{ maxWidth: 580, margin: "0 auto", padding: "16px 14px 80px" }}>
        {updateReady && !updateDismissed && (
          <div style={bannerStyle("#c8f542")}>
            A new version of StrengthTracker is ready. Your workout progress is saved.
            <div>
              <button onClick={applyUpdate} style={smallBtn(true)}>↻ UPDATE NOW</button>
              <button onClick={() => setUpdateDismissed(true)} style={smallBtn(false)}>LATER</button>
            </div>
          </div>
        )}
        <DataBanner saveBlocked={saveBlocked} saveError={saveError} recoverable={recoverable} onRestore={restoreState} onStartFresh={startFresh} onDismiss={() => setRecoverable(null)} onOpenSettings={() => setView("equipment")} historyCount={state.history.length} lastExport={lastExport} />
        {view === "workout" && <>
          {inCustom ? (
            <div style={{ background: "#181818", border: "1px solid #383838", borderRadius: 10, padding: "12px 16px", marginBottom: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: state.customWorkout?.notes ? 4 : 10, gap: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 800, letterSpacing: 1.5, color: "#c8f542", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {(state.customWorkout?.name || "WORKOUT").toUpperCase()}
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  <button onClick={() => setShowWorkoutImport(true)} title="Import a workout or program from Gemini / AI" style={{ background: "none", border: "1px solid #383838", borderRadius: 5, color: "#c8f542", cursor: "pointer", padding: "5px 10px", fontFamily: "monospace", fontSize: 10, fontWeight: 700, letterSpacing: 1 }}>↓ AI IMPORT</button>
                  {state.programMode && <button onClick={() => { setIsCustomMode(false); resetActiveWorkout(); }} style={{ background: "none", border: "1px solid #383838", borderRadius: 5, color: "#909090", cursor: "pointer", padding: "5px 10px", fontFamily: "monospace", fontSize: 10 }}>← PROGRAM</button>}
                </div>
              </div>
              {state.customWorkout?.notes && (
                <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", marginBottom: 10, lineHeight: 1.5 }}>{state.customWorkout.notes}</div>
              )}
              {(state.customWorkout?.exercises || []).map((ex, idx) => {
                const lib = exerciseList.find((e) => e.name === ex.name);
                const c = (lib && CATEGORY_COLORS[lib.category]) || "#9a9a9a";
                const last = idx === (state.customWorkout?.exercises || []).length - 1;
                return (
                  <div key={ex.name} style={{ display: "flex", alignItems: "center", gap: 6, background: "#1a1a1a", border: "1px solid #383838", borderLeft: `3px solid ${c}`, borderRadius: 6, padding: "8px 10px", marginBottom: 5 }}>
                    <span style={{ flex: 1, fontSize: 13, color: "#d0d0d0", fontWeight: 600 }}>{ex.name}</span>
                    <span style={{ fontSize: 10, color: "#808080", fontFamily: "monospace" }}>{ex.sets}×{ex.reps}</span>
                    <button onClick={() => moveCustomExercise(ex.name, -1)} disabled={idx === 0} aria-label="Move up" style={{ width: 28, height: 28, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: idx === 0 ? "#4a4a4a" : "#aaa", cursor: idx === 0 ? "default" : "pointer", fontSize: 13 }}>↑</button>
                    <button onClick={() => moveCustomExercise(ex.name, 1)} disabled={last} aria-label="Move down" style={{ width: 28, height: 28, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: last ? "#4a4a4a" : "#aaa", cursor: last ? "default" : "pointer", fontSize: 13 }}>↓</button>
                    <button onClick={() => removeCustomExercise(ex.name)} aria-label={`Remove ${ex.name}`} style={{ width: 28, height: 28, borderRadius: 4, border: "1px solid #3c3c3c", background: "#1e1e1e", color: "#e05252", cursor: "pointer", fontSize: 13 }}>✕</button>
                  </div>
                );
              })}
              <ExercisePicker usedNames={(state.customWorkout?.exercises || []).map((e) => e.name)} onAdd={(n) => setConfigExercise(n)} exercises={pickerExercises} />
            </div>
          ) : (
            <div style={{ background: "#181818", border: "1px solid #383838", borderRadius: 10, padding: "12px 16px", marginBottom: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 9, color: "#707070", fontFamily: "monospace", letterSpacing: 1, marginBottom: 2 }}>ACTIVE PROGRAM</div>
                  <div style={{ fontSize: 17, fontWeight: 800, color: "#e0e0e0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{state.activeProgram || "—"}</div>
                </div>
                <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
                  <button onClick={() => setShowWorkoutImport(true)} title="Import a workout or program from Gemini / AI" style={{ background: "none", border: "1px solid #383838", borderRadius: 5, color: "#c8f542", cursor: "pointer", padding: "6px 10px", fontFamily: "monospace", fontSize: 10, fontWeight: 700 }}>↓ AI</button>
                  <button onClick={() => { setIsCustomMode(true); resetActiveWorkout(); }} style={{ background: "none", border: "1px solid #383838", borderRadius: 5, color: "#909090", cursor: "pointer", padding: "6px 10px", fontFamily: "monospace", fontSize: 10 }}>CUSTOM</button>
                  <button onClick={() => setShowPicker(true)} style={{ background: "none", border: "1px solid #383838", borderRadius: 5, color: "#909090", cursor: "pointer", padding: "6px 10px", fontFamily: "monospace", fontSize: 10 }}>SWITCH</button>
                </div>
              </div>
              {program.length > 1 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 10 }}>
                  {program.map((d, i) => (
                    <button key={d.id} onClick={() => { setState((s) => ({ ...s, currentDayIndex: i })); resetActiveWorkout(); }} style={{ padding: "5px 12px", borderRadius: 5, border: `1px solid ${state.currentDayIndex === i ? "#c8f542" : "#2c2c2c"}`, background: state.currentDayIndex === i ? "#c8f542" : "#141414", color: state.currentDayIndex === i ? "#0a0a0a" : "#909090", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>{formatDayTitle(d.label)}</button>
                  ))}
                </div>
              )}
              {day?.notes && (
                <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", marginTop: 10, lineHeight: 1.5 }}>{day.notes}</div>
              )}
            </div>
          )}
          {activeExercises.length === 0
            ? <div style={{ textAlign: "center", color: "#707070", padding: "60px 0", fontFamily: "monospace", fontSize: 12 }}>{inCustom ? "IMPORT FROM AI OR ADD EXERCISES ABOVE" : "NO EXERCISES — GO TO PROGRAMS TAB"}</div>
            : <div style={{ display: "flex", flexDirection: "column", gap: 10 }} key={`${sessionKey}-${inCustom ? "custom" : `${state.activeProgram}-${day?.id}`}`}>
                {activeExercises.map((ex) => (
                  <ExerciseCard
                    key={ex.name}
                    exercise={ex}
                    weight={ex.weight != null ? ex.weight : (state.weights[ex.name] ?? 0)}
                    onWeightChange={(val) => updateWeight(ex.name, val)}
                    onComplete={markComplete}
                    equipment={state.equipment}
                    settings={getExerciseSettings(state, ex.name, ex.increment)}
                    exerciseList={exerciseList}
                    autoIncrement={state.autoIncrement}
                    onOpenDetail={openExerciseDetail}
                    allowLightDay={inCustom}
                    lightDay={!!lightDays[ex.name]}
                    onLightDayToggle={toggleLightDay}
                    initialSets={completedSets[ex.name]?.sets || ex.plan}
                    warmupDone={warmupDone[ex.name]}
                    onWarmupDone={setWarmup}
                    warmupOverride={warmupOverrides[ex.name]}
                    onWarmupOverride={setWarmupOverride}
                  />
                ))}
              </div>
          }
          <button
            onClick={finishWorkout}
            disabled={completedCount === 0}
            style={{
              width: "100%", marginTop: 16, padding: 15,
              background: allDone ? "#c8f542" : completedCount > 0 ? "#1c1c1c" : "#161616",
              color: allDone ? "#0a0a0a" : completedCount > 0 ? "#c8f542" : "#777",
              border: `1px solid ${allDone || completedCount > 0 ? "#c8f542" : "#181818"}`,
              borderRadius: 10, fontWeight: 900, fontSize: 14, letterSpacing: 2,
              cursor: completedCount > 0 ? "pointer" : "not-allowed", transition: "all 0.2s",
            }}
          >
            {allDone ? "✓ FINISH & LOG WORKOUT" : completedCount > 0 ? `FINISH WORKOUT (${completedCount}/${totalSetCount} SETS)` : "COMPLETE A SET TO FINISH"}
          </button>
          {completedCount > 0 && state.autoIncrement && <div style={{ textAlign: "center", marginTop: 6, color: "#707070", fontSize: 10, fontFamily: "monospace" }}>weights auto-increment on save</div>}
        </>}

        {view === "history" && <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 6 }}>
            <div style={{ fontSize: 22, fontWeight: 900, letterSpacing: 2 }}>HISTORY</div>
            <div style={{ display: "flex", gap: 6 }}>
              {state.history.length > 0 && (
                <button onClick={copyRecentForAi} title="Copy your last 5 workouts to paste into Gemini / AI" style={{ padding: "8px 11px", background: copiedRecent ? "#c8f542" : "#1e1e1e", border: `1px solid ${copiedRecent ? "#c8f542" : "#3c3c3c"}`, borderRadius: 6, color: copiedRecent ? "#0a0a0a" : "#c8f542", fontFamily: "monospace", fontSize: 10, fontWeight: 700, cursor: "pointer", letterSpacing: 0.5 }}>{copiedRecent ? "✓ COPIED" : "⧉ AI SUMMARY"}</button>
              )}
              <button onClick={() => setShowImport(true)} style={{ padding: "8px 12px", background: "#1e1e1e", border: "1px solid #3c3c3c", borderRadius: 6, color: "#c8f542", fontFamily: "monospace", fontSize: 10, fontWeight: 700, cursor: "pointer", letterSpacing: 1 }}>↓ CSV</button>
            </div>
          </div>
          {justFinished && (
            <div style={bannerStyle("#c8f542")}>
              <div style={{ fontWeight: 700, color: "#c8f542" }}>✓ Workout logged: {justFinished.session.programName}</div>
              <div style={{ color: "#9a9a9a", marginTop: 2 }}>Send it back to Gemini to track progress or generate your next session.</div>
              <div>
                <button onClick={copyJustFinishedForAi} style={smallBtn(true)}>{copiedJustFinished ? "✓ COPIED LOG" : "⧉ COPY LOG FOR AI"}</button>
                <button onClick={() => setEditingSession(justFinished.session)} style={smallBtn(false)}>✎ ADD NOTES</button>
                <button onClick={() => setJustFinished(null)} style={{ ...smallBtn(false), color: "#808080" }}>DISMISS</button>
              </div>
            </div>
          )}
          <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
            {[["list", "LIST"], ["calendar", "CALENDAR"]].map(([mode, label]) => (
              <button key={mode} onClick={() => setHistoryMode(mode)} style={{ flex: 1, padding: "7px 8px", borderRadius: 6, border: `1px solid ${historyMode === mode ? "#c8f542" : "#3c3c3c"}`, background: historyMode === mode ? "rgba(200,245,66,0.1)" : "#1d1d1d", color: historyMode === mode ? "#c8f542" : "#909090", fontFamily: "monospace", fontSize: 11, fontWeight: 700, cursor: "pointer", letterSpacing: 1 }}>{label}</button>
            ))}
          </div>
          <div style={{ fontSize: 9, color: "#707070", fontFamily: "monospace", marginBottom: 14 }}><span style={{ color: PR_COLOR }}>★ gold</span> = a PR when set · <span style={{ color: CUR_PR_COLOR }}>🏆 orange</span> = current record for that lift</div>
          {historyMode === "calendar"
            ? <CalendarView history={state.history} onSaveAsProgram={openSaveWorkout} onRepeat={repeatWorkout} onEdit={setEditingSession} onDelete={deleteSession} />
            : <HistoryView history={state.history} onSaveAsProgram={openSaveWorkout} onRepeat={repeatWorkout} onEdit={setEditingSession} onDelete={deleteSession} />}
        </>}

        {view === "exercises" && (
          selectedExercise
            ? <ExerciseDetailView name={selectedExercise} history={state.history} settings={getExerciseSettings(state, selectedExercise)} exerciseList={exerciseList} onUpdateSettings={updateExerciseSettings} onBack={() => setSelectedExercise(null)} />
            : <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                  <div style={{ fontSize: 22, fontWeight: 900, letterSpacing: 2 }}>EXERCISES</div>
                  <button onClick={() => setShowAddExercise(true)} style={{ padding: "8px 14px", background: "#c8f542", border: "none", borderRadius: 6, color: "#0a0a0a", fontWeight: 900, fontSize: 12, cursor: "pointer", letterSpacing: 1 }}>+ ADD</button>
                </div>
                <div style={{ fontSize: 11, color: "#707070", fontFamily: "monospace", marginBottom: 16 }}>tap an exercise for history, PRs & settings</div>
                {exerciseStatsList.map(({ name: exName, st }) => {
                  const lib = exerciseList.find((e) => e.name === exName);
                  const c = (lib && CATEGORY_COLORS[lib.category]) || "#888";
                  return (
                    <button key={exName} onClick={() => setSelectedExercise(exName)} style={{ display: "flex", width: "100%", justifyContent: "space-between", alignItems: "center", background: "#1c1c1c", border: "1px solid #383838", borderLeft: `3px solid ${c}`, borderRadius: 10, padding: "12px 16px", marginBottom: 8, cursor: "pointer", textAlign: "left" }}>
                      <div>
                        <div style={{ fontSize: 15, fontWeight: 700, color: "#e0e0e0" }}>{exName}</div>
                        <div style={{ fontSize: 10, color: "#707070", fontFamily: "monospace", marginTop: 2 }}>{st.sessions.length} session{st.sessions.length !== 1 ? "s" : ""}{st.heaviestSingle ? ` · single ${st.heaviestSingle.weight}lb` : ""}</div>
                      </div>
                      <span style={{ color: "#707070", fontSize: 18 }}>›</span>
                    </button>
                  );
                })}
              </>
        )}

        {view === "records" && <RecordsView history={state.history} exerciseList={exerciseList} />}

        {view === "equipment" && <>
          <EquipmentView equipment={state.equipment} onUpdate={updateEquipment} notifPermission={notifPermission} onEnableNotifications={enableNotifications} programMode={state.programMode} onToggleProgramMode={setProgramMode} autoIncrement={state.autoIncrement} onToggleAutoIncrement={setAutoIncrement} />
          <TvLinkSection code={tvCode} status={tvStatus} onPair={pairTv} onUnpair={unpairTv} />
          <CloudSyncSection user={cloudUser} status={cloudStatus} workoutCount={state.history.length} onSyncNow={manualCloudSync} />
          <DataSection state={state} persisted={persisted} onRestore={restoreState} lastExport={lastExport} onExported={setLastExport} />
          <AppVersionSection updateReady={updateReady} />
        </>}

        {view === "programs" && <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 22, fontWeight: 900, letterSpacing: 2 }}>MY PROGRAMS</div>
            <div style={{ display: "flex", gap: 6 }}>
              <button onClick={() => setShowWorkoutImport(true)} title="Import a program from Gemini / AI" style={{ padding: "8px 14px", background: "#1e1e1e", border: "1px solid #3c3c3c", borderRadius: 6, color: "#c8f542", fontFamily: "monospace", fontSize: 11, fontWeight: 700, cursor: "pointer", letterSpacing: 1 }}>↓ AI IMPORT</button>
              <button onClick={() => { setEditingProgram(null); setShowBuilder(true); }} style={{ padding: "8px 16px", background: "#c8f542", border: "none", borderRadius: 6, color: "#0a0a0a", fontWeight: 900, fontSize: 13, cursor: "pointer" }}>+ NEW</button>
            </div>
          </div>
          {Object.entries(state.programs).map(([pname, days]) => (
            <div key={pname} style={{ background: pname === state.activeProgram ? "rgba(200,245,66,0.03)" : "#181818", border: `1px solid ${pname === state.activeProgram ? "#c8f542" : "#181818"}`, borderRadius: 10, padding: "14px 16px", marginBottom: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                <div>
                  <div style={{ fontSize: 16, fontWeight: 800, color: pname === state.activeProgram ? "#c8f542" : "#d0d0d0" }}>
                    {pname} {pname === state.activeProgram && <span style={{ fontSize: 10, fontFamily: "monospace", marginLeft: 6 }}>ACTIVE</span>}
                  </div>
                  <div style={{ fontSize: 10, color: "#707070", fontFamily: "monospace" }}>{days.length} day{days.length !== 1 ? "s" : ""}</div>
                </div>
                <div style={{ display: "flex", gap: 5 }}>
                  {(pname !== state.activeProgram || !state.programMode || isCustomMode) && <button onClick={() => { selectProgram(pname); setView("workout"); }} style={{ padding: "5px 10px", background: "#1e1e1e", border: "1px solid #3c3c3c", borderRadius: 5, color: "#c8f542", cursor: "pointer", fontFamily: "monospace", fontSize: 10 }}>USE</button>}
                  <button onClick={() => { setEditingProgram(pname); setShowBuilder(true); }} style={{ padding: "5px 10px", background: "#1e1e1e", border: "1px solid #3c3c3c", borderRadius: 5, color: "#aaa", cursor: "pointer", fontFamily: "monospace", fontSize: 10 }}>EDIT</button>
                  {Object.keys(state.programs).length > 1 && <button onClick={() => deleteProgram(pname)} style={{ padding: "5px 10px", background: "#1e1e1e", border: "1px solid #3c3c3c", borderRadius: 5, color: "#e05252", cursor: "pointer", fontFamily: "monospace", fontSize: 10 }}>DEL</button>}
                </div>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {days.map((d) => (
                  <div key={d.id} style={{ background: "#1a1a1a", border: "1px solid #383838", borderRadius: 6, padding: "8px 12px", minWidth: 90 }}>
                    <div style={{ fontSize: 12, fontWeight: 800, color: "#c8f542", marginBottom: 4 }}>{formatDayTitle(d.label)}</div>
                    {d.exercises.map((ex) => { const lib = exerciseList.find((e) => e.name === ex.name); const c = (lib && CATEGORY_COLORS[lib.category]) || "#9a9a9a"; return <div key={ex.name} style={{ fontSize: 10, color: c, fontFamily: "monospace", marginBottom: 1 }}>{ex.name} {ex.sets}×{ex.reps}{ex.weight > 0 ? ` @ ${ex.weight}lb` : ""}</div>; })}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </>}
      </div>

      {showPicker && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.88)", zIndex: 90, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div style={{ background: "#1c1c1c", border: "1px solid #383838", borderRadius: 12, padding: 24, width: "90%", maxWidth: 360 }}>
            <div style={{ fontSize: 18, fontWeight: 900, letterSpacing: 2, marginBottom: 14 }}>SELECT PROGRAM</div>
            {Object.keys(state.programs).map((pname) => (
              <button key={pname} onClick={() => selectProgram(pname)} style={{ display: "block", width: "100%", padding: "12px 14px", marginBottom: 6, borderRadius: 7, textAlign: "left", background: pname === state.activeProgram ? "#c8f542" : "#1d1d1d", border: `1px solid ${pname === state.activeProgram ? "#c8f542" : "#1e1e1e"}`, color: pname === state.activeProgram ? "#0a0a0a" : "#aaa", fontFamily: "monospace", fontSize: 13, cursor: "pointer" }}>{pname}</button>
            ))}
            <button onClick={() => setShowPicker(false)} style={{ marginTop: 6, background: "none", border: "none", color: "#707070", cursor: "pointer", fontFamily: "monospace", fontSize: 11 }}>cancel</button>
          </div>
        </div>
      )}

      {showBuilder && <ProgramBuilder programs={state.programs} editingName={editingProgram} onSave={saveProgram} onClose={() => { setShowBuilder(false); setEditingProgram(null); }} exercises={exerciseList} />}

      {showImport && <ImportModal existingHistory={state.history} onConfirm={importHistory} onClose={() => setShowImport(false)} />}

      {showWorkoutImport && <WorkoutImportModal state={state} onImportWorkout={importCustomWorkout} onImportProgram={importAiProgram} onClose={() => setShowWorkoutImport(false)} />}

      {prCelebration && <PrCelebration prs={prCelebration.prs} session={prCelebration.session} onClose={() => setPrCelebration(null)} />}

      {saveSession && <SaveWorkoutModal session={saveSession.session} exercises={saveSession.exercises} programs={state.programs} onSave={saveWorkoutAsProgram} onClose={() => setSaveSession(null)} />}

      {editingSession && <EditSessionModal session={editingSession} onSave={saveEditedSession} onDelete={() => deleteSession(editingSession)} onClose={() => setEditingSession(null)} />}

      {showAddExercise && <AddExerciseModal existingNames={allExerciseNames(state)} onSave={addExerciseToLibrary} onClose={() => setShowAddExercise(false)} />}

      {configExercise && <ExerciseConfigurator name={configExercise} history={state.history} defaultReps={exerciseList.find((e) => e.name === configExercise)?.defaultReps ?? 5} lastWeight={state.weights[configExercise] ?? 0} onAdd={(plan) => addConfiguredExercise(configExercise, plan)} onClose={() => setConfigExercise(null)} />}
    </div>
  );
}
