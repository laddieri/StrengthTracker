// AI workout/program import & export helpers (Gemini, Claude, etc.).
//
// Keeps the JSON parsing, prompt generation, and post-workout summary export
// self-contained and unit-testable.

export const fmtDuration = (sec) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const toFiniteNum = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
};

// Parse rest cues like 180, "180s", "3 min", "2-3 min", "2:30" into
// { restSec, restLabel }. restSec is the target seconds (midpoint for ranges)
// used by the rest timer; restLabel is shown on the exercise card.
export function parseRest(raw) {
  const val = raw.restSec ?? raw.restSeconds ?? raw.rest_sec ?? raw.rest_seconds ?? raw.rest;
  if (val == null || val === "") return { restSec: null, restLabel: null };
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    const sec = Math.round(val);
    return { restSec: sec, restLabel: fmtDuration(sec) };
  }
  const str = String(val).trim();
  if (!str) return { restSec: null, restLabel: null };

  // Pure numeric string -> seconds.
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const sec = Math.round(Number(str));
    return sec > 0 ? { restSec: sec, restLabel: fmtDuration(sec) } : { restSec: null, restLabel: null };
  }

  // m:ss format (e.g. "2:30").
  const mmss = str.match(/^(\d+):(\d{1,2})$/);
  if (mmss) {
    const sec = Number(mmss[1]) * 60 + Number(mmss[2]);
    return sec > 0 ? { restSec: sec, restLabel: fmtDuration(sec) } : { restSec: null, restLabel: null };
  }

  // Range with units (e.g. "2-3 min", "90-120s").
  const range = str.match(/^(\d+(?:\.\d+)?)\s*[-–—to]+\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)?$/i);
  if (range) {
    const a = Number(range[1]), b = Number(range[2]);
    const unit = (range[3] || "s").toLowerCase();
    const mult = unit.startsWith("m") ? 60 : 1;
    const sec = Math.round(((a + b) / 2) * mult);
    return sec > 0 ? { restSec: sec, restLabel: str } : { restSec: null, restLabel: null };
  }

  // Single value with unit (e.g. "3 min", "90s", "1.5m").
  const single = str.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)$/i);
  if (single) {
    const n = Number(single[1]);
    const mult = single[2].toLowerCase().startsWith("m") ? 60 : 1;
    const sec = Math.round(n * mult);
    return sec > 0 ? { restSec: sec, restLabel: fmtDuration(sec) } : { restSec: null, restLabel: null };
  }

  // Unrecognized free-text rest note (e.g. "as needed") — keep as label only.
  return { restSec: null, restLabel: str.slice(0, 32) };
}

function parseRpe(raw) {
  if (raw.rpe != null && String(raw.rpe).trim() !== "") {
    const s = String(raw.rpe).trim();
    return /^rpe/i.test(s) ? s.toUpperCase() : `RPE ${s}`;
  }
  if (raw.rir != null && String(raw.rir).trim() !== "") {
    const s = String(raw.rir).trim();
    return /rir/i.test(s) ? s.toUpperCase() : `${s} RIR`;
  }
  return null;
}

function parseNotes(raw) {
  const s = raw.notes ?? raw.note ?? raw.cue ?? raw.cues ?? "";
  const trimmed = String(s).trim();
  return trimmed || null;
}

// Extract JSON from raw pasted text: supports fenced code blocks, prose
// wrapping a JSON object/array, and minor trailing-comma slips from LLMs.
function tryParseJson(candidate) {
  try { return JSON.parse(candidate); } catch { /* retry without trailing commas */ }
  const cleaned = candidate.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(cleaned);
}

function extractBalanced(text, startIdx) {
  const open = text[startIdx];
  const close = open === "{" ? "}" : "]";
  let depth = 0, inStr = false, escape = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(startIdx, i + 1);
    }
  }
  return null;
}

export function extractJsonPayload(text) {
  const trimmed = (text || "").trim();
  if (!trimmed) throw new Error("Paste the workout JSON to preview it.");

  // 1. Try any markdown fenced blocks first (there may be multiple).
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(trimmed)) !== null) {
    try { return tryParseJson(m[1].trim()); } catch { /* try next */ }
  }

  // 2. Try the whole trimmed text directly.
  try { return tryParseJson(trimmed); } catch { /* fall through */ }

  // 3. Scan for the first balanced { ... } or [ ... ] block inside prose.
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "{" || trimmed[i] === "[") {
      const slice = extractBalanced(trimmed, i);
      if (slice) {
        try { return tryParseJson(slice); } catch { /* keep scanning */ }
      }
    }
  }

  throw new Error("Couldn't find valid JSON — copy the { … } block your AI generated.");
}

// Disambiguate duplicate exercise names inside the same workout/day so React
// keys and per-exercise workout state never collide.
function dedupeExerciseNames(exercises) {
  const seen = new Map();
  return exercises.map((ex) => {
    const count = (seen.get(ex.name) || 0) + 1;
    seen.set(ex.name, count);
    return count === 1 ? ex : { ...ex, name: `${ex.name} (${count})` };
  });
}

export function normalizeImportExercise(raw, idx, defaultIncrementFor = () => 5) {
  if (typeof raw === "string") raw = { name: raw };
  if (!raw || typeof raw !== "object") throw new Error(`Exercise #${idx + 1} isn't valid.`);
  const name = String(raw.name ?? raw.exercise ?? raw.lift ?? "").trim();
  if (!name) throw new Error(`Exercise #${idx + 1} is missing a "name".`);

  // Optional explicit per-set list. `sets` may itself be that list.
  const detail = raw.setDetails || raw.setsData || raw.plan || (Array.isArray(raw.sets) ? raw.sets : null);
  let plan = null;
  if (Array.isArray(detail) && detail.length && typeof detail[0] === "object") {
    plan = detail.map((s) => ({
      weight: Math.max(0, toFiniteNum(s.weight ?? s.lbs ?? s.load) ?? 0),
      reps: Math.max(1, Math.round(toFiniteNum(s.reps ?? s.rep) ?? 5)),
    }));
  }

  let reps = Math.max(1, Math.round(toFiniteNum(raw.reps ?? raw.rep) ?? 5));
  if (plan) {
    const freq = {};
    plan.forEach((s) => { freq[s.reps] = (freq[s.reps] || 0) + 1; });
    reps = Number(Object.entries(freq).sort((a, b) => b[1] - a[1])[0][0]);
  }
  const weight = Math.max(0, toFiniteNum(raw.weight ?? raw.lbs ?? raw.load) ?? (plan ? Math.max(...plan.map((s) => s.weight)) : 0));
  const setCount = plan ? plan.length : Math.max(1, Math.round(toFiniteNum(Array.isArray(raw.sets) ? null : raw.sets) ?? 3));
  const increment = Math.max(0, toFiniteNum(raw.increment ?? raw.step) ?? defaultIncrementFor(name));
  if (!plan) plan = Array.from({ length: setCount }, () => ({ weight, reps }));

  // Optional custom warmup rows (applied for both single workouts and program days).
  let warmup = null;
  const wRaw = raw.warmup || raw.warmups || raw.warmupSets;
  if (Array.isArray(wRaw) && wRaw.length) {
    warmup = wRaw.map((w) => {
      if (typeof w === "string") w = String(w).toLowerCase() === "bar" ? { bar: true } : { pct: toFiniteNum(w) };
      if (!w || typeof w !== "object") return null;
      const wReps = Math.max(1, Math.round(toFiniteNum(w.reps ?? w.rep) ?? 5));
      if (w.barOnly === true || w.bar === true || String(w.pct ?? w.percent ?? "").toLowerCase() === "bar")
        return { pct: null, reps: wReps, weight: null, barOnly: true };
      const explicit = toFiniteNum(w.weight ?? w.lbs ?? w.load);
      if (explicit != null) return { pct: null, reps: wReps, weight: Math.max(0, explicit) };
      let pct = toFiniteNum(w.pct ?? w.percent ?? w.percentage);
      if (pct == null) return null;
      if (pct > 2) pct = pct / 100; // accept 40 or 0.4
      return { pct: Math.max(0, pct), reps: wReps, weight: null };
    }).filter(Boolean);
    if (!warmup.length) warmup = null;
  }

  const notes = parseNotes(raw);
  const rpe = parseRpe(raw);
  const { restSec, restLabel } = parseRest(raw);

  return {
    name, sets: plan.length, reps, increment, weight, plan, warmup,
    ...(notes ? { notes } : {}),
    ...(rpe ? { rpe } : {}),
    ...(restSec ? { restSec } : {}),
    ...(restLabel ? { restLabel } : {}),
  };
}

export function parseWorkoutImport(text, { uid = () => Math.random().toString(36).slice(2, 9), defaultIncrementFor = () => 5 } = {}) {
  let data = extractJsonPayload(text);

  // Unwrap optional top-level `{ workout: {...} }` or `{ program: {...} }`.
  if (data && typeof data === "object" && !Array.isArray(data)) {
    if (data.workout && typeof data.workout === "object" && !Array.isArray(data.workout) && !data.exercises && !data.days) {
      data = data.workout;
    } else if (data.program && typeof data.program === "object" && !Array.isArray(data.program) && !data.exercises && !data.days) {
      data = data.program;
    }
  }

  if (Array.isArray(data)) data = { exercises: data };
  if (!data || typeof data !== "object") throw new Error("Expected a JSON object.");

  const rawDays = data.days || data.workouts || data.sessions;
  if (Array.isArray(rawDays)) {
    if (!rawDays.length) throw new Error("This program has no days.");
    const name = String(data.name ?? data.program ?? data.title ?? "Imported Program").trim() || "Imported Program";
    const notes = parseNotes(data);
    const weights = {};
    const days = rawDays.map((d, di) => {
      const fallback = String.fromCharCode(65 + (di % 26));
      const rawLabel = d.label ?? d.day ?? d.name ?? d.title ?? fallback;
      const label = String(rawLabel).trim().slice(0, 24) || fallback;
      const dayNotes = parseNotes(d);
      const exRaw = d.exercises || d.lifts || [];
      if (!Array.isArray(exRaw) || !exRaw.length) throw new Error(`Day "${label}" has no exercises.`);
      const exercises = dedupeExerciseNames(exRaw.map((e, ei) => normalizeImportExercise(e, ei, defaultIncrementFor)));
      // Keep the first day's weight per lift as fallback in state.weights
      // (each day also keeps its own exact weight/plan so days never clobber each other).
      exercises.forEach((e) => { if (e.weight > 0 && weights[e.name] == null) weights[e.name] = e.weight; });
      return { id: uid(), label, ...(dayNotes ? { notes: dayNotes } : {}), exercises };
    });
    return { type: "program", name, ...(notes ? { notes } : {}), days, weights };
  }

  const exRaw = data.exercises || data.lifts;
  if (!Array.isArray(exRaw) || !exRaw.length) {
    throw new Error('Expected an "exercises" array — or a "days" array for a multi-day program.');
  }
  const name = String(data.name ?? data.title ?? "Imported Workout").trim() || "Imported Workout";
  const notes = parseNotes(data);
  const exercises = dedupeExerciseNames(exRaw.map((e, ei) => normalizeImportExercise(e, ei, defaultIncrementFor)));
  const weights = {};
  exercises.forEach((e) => { if (e.weight > 0) weights[e.name] = e.weight; });
  return { type: "workout", name, ...(notes ? { notes } : {}), exercises, weights };
}

// Convert a normalized imported exercise into the stored shape used by both
// custom workouts and program days (preserving per-set plans, warmups, and cues).
export function toStoredExercise(e) {
  return {
    name: e.name,
    sets: e.sets,
    reps: e.reps,
    increment: e.increment,
    ...(e.weight > 0 ? { weight: e.weight } : {}),
    ...(e.plan ? { plan: e.plan } : {}),
    ...(e.warmup?.length ? { warmup: e.warmup } : {}),
    ...(e.notes ? { notes: e.notes } : {}),
    ...(e.rpe ? { rpe: e.rpe } : {}),
    ...(e.restSec ? { restSec: e.restSec } : {}),
    ...(e.restLabel ? { restLabel: e.restLabel } : {}),
  };
}

// Format one logged session into a concise plain-text block ready to paste back
// into Gemini or another AI chat.
export function formatSessionSummary(session, { markWarmups }) {
  const dateStr = new Date(session.date).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const heading = session.dayLabel && session.dayLabel !== "Custom" && session.dayLabel !== session.programName
    ? `${session.programName} — ${session.dayLabel}`
    : (session.programName || "Workout");
  const lines = [`### ${heading} (${dateStr})`];
  if (session.notes) lines.push(`Notes: ${session.notes}`);

  (session.exercises || []).forEach((ex) => {
    const sets = ex.setsData?.length ? ex.setsData : [];
    if (!sets.length) {
      lines.push(`- ${ex.name}: ${ex.sets}×${ex.reps} @ ${ex.weight}lb`);
      return;
    }
    const wm = markWarmups(sets);
    const work = sets.filter((s, i) => !wm[i] && s.completed !== false);
    const displaySets = work.length ? work : sets.filter((s) => s.completed !== false);
    if (!displaySets.length) return;

    // Collapse identical sets ("3×5 @ 185lb") or list each ("185×5, 205×5, 225×5").
    const allSame = displaySets.every((s) => s.weight === displaySets[0].weight && s.reps === displaySets[0].reps);
    const setText = allSame
      ? `${displaySets.length}×${displaySets[0].reps} @ ${displaySets[0].weight}lb`
      : displaySets.map((s) => `${s.weight}lb×${s.reps}`).join(", ");
    const rests = displaySets.map((s) => s.restSec).filter((x) => x != null);
    const avgRest = rests.length ? ` (avg rest ${fmtDuration(rests.reduce((a, b) => a + b, 0) / rests.length)})` : "";
    const meta = [ex.rpe, ex.notes].filter(Boolean).join(" · ");
    lines.push(`- ${ex.name}: ${setText}${avgRest}${meta ? ` [${meta}]` : ""}`);
  });
  return lines.join("\n");
}

export function buildSessionExport(session, { markWarmups, prs = [] }) {
  const parts = [
    "Here is the workout I just logged in StrengthTracker:",
    "",
    formatSessionSummary(session, { markWarmups }),
  ];
  if (prs.length) {
    parts.push("", "New PRs hit:");
    prs.forEach((p) => {
      const kind = p.type === "single" ? "1RM" : "5RM";
      const prev = p.prevWeight != null ? ` (prev ${p.prevWeight}lb)` : " (first record)";
      parts.push(`- ${p.name} ${kind}: ${p.weight}lb${prev}`);
    });
  }
  parts.push("", "Use this to review my progress or adjust my next session.");
  return parts.join("\n");
}

export function buildRecentExport(history, { markWarmups, count = 5 }) {
  const recent = [...(history || [])].sort((a, b) => a.date - b.date).slice(-count);
  if (!recent.length) return "";
  const blocks = recent.map((s) => formatSessionSummary(s, { markWarmups }));
  const label = recent.length === 1 ? "last logged workout" : `last ${recent.length} logged workouts`;
  return `Here is my ${label} in StrengthTracker:\n\n${blocks.join("\n\n")}\n\nUse this history to program my next workout or block.`;
}

// Build a ready-to-paste prompt for Gemini (or any AI chat): JSON contract +
// available equipment + exercises/PRs + recent workout history.
export function buildAiPrompt(state, { allExerciseNames, getExerciseStats, markWarmups, defaultEquipment }) {
  const eq = state.equipment || defaultEquipment;
  const bar = eq?.bars?.find((b) => b.name === eq.activeBar) || eq?.bars?.[0];
  const plateList = (eq?.plates || [])
    .filter((p) => p.count >= 2)
    .sort((a, b) => b.weight - a.weight)
    .map((p) => `${Math.floor(p.count / 2)} pair${Math.floor(p.count / 2) !== 1 ? "s" : ""} of ${p.weight}lb`)
    .join(", ");
  const smallestPair = (eq?.plates || []).filter((p) => p.count >= 2).reduce((m, p) => Math.min(m, p.weight), Infinity);
  const smallestJump = Number.isFinite(smallestPair) ? `${smallestPair * 2}lb` : "5lb";

  const lifts = allExerciseNames(state).map((n) => {
    const st = getExerciseStats(state.history, n);
    const bits = [];
    const w = state.weights?.[n];
    if (w != null && w > 0) bits.push(`recent ~${w}lb`);
    if (st.heaviestSingle) bits.push(`1RM ${st.heaviestSingle.weight}lb`);
    if (st.topThree) bits.push(`3RM ${st.topThree.weight}lb`);
    if (st.topFive) bits.push(`5RM ${st.topFive.weight}lb`);
    return `- ${n}${bits.length ? ` — ${bits.join(", ")}` : ""}`;
  }).join("\n");

  const recent = [...(state.history || [])].sort((a, b) => a.date - b.date).slice(-6);
  const recentBlock = recent.length
    ? recent.map((s) => formatSessionSummary(s, { markWarmups })).join("\n\n")
    : "- (no recent workouts logged yet)";

  return `I use a strength-training app (StrengthTracker) and want you to program a workout or multi-day program for me to import into it.

Reply with ONE JSON code block and nothing else, in this format:

\`\`\`json
{
  "name": "Upper Body A",
  "notes": "Focus on controlled eccentrics",
  "exercises": [
    {
      "name": "Bench Press",
      "sets": 3, "reps": 5, "weight": 135, "rpe": "8", "restSec": 180,
      "notes": "1s pause on chest",
      "warmup": [ { "bar": true, "reps": 10 }, { "pct": 50, "reps": 5 }, { "weight": 105, "reps": 3 } ]
    },
    {
      "name": "Overhead Press",
      "setDetails": [ { "weight": 95, "reps": 5 }, { "weight": 85, "reps": 8 }, { "weight": 85, "reps": 8 } ],
      "restSec": 150
    },
    { "name": "Barbell Curl", "sets": 3, "reps": 10, "weight": 55, "restSec": 90 }
  ]
}
\`\`\`

Rules:
- Per exercise, "name" is required. "sets", "reps", and "weight" (lb) are optional (sets defaults to 3, reps to 5).
- Use "setDetails" instead of sets/reps/weight whenever sets vary (ramping sets, top set + back-off sets, pyramid sets) — works in both single workouts and multi-day programs.
- Optional "warmup" is a list of warmup sets: { "bar": true, "reps": 10 }, { "pct": 50, "reps": 5 }, or { "weight": 95, "reps": 5 }. Omit it to use the app's automatic warmup ramp.
- Optional coaching fields per exercise: "rpe" (e.g. "8" or "8-9"), "restSec" (seconds, e.g. 180), and "notes" (short cue). Optional "notes" also works on the workout or each day.
- For a multi-day program or multi-week block, use a top-level "days" array:
  { "name": "4-Day Upper/Lower", "days": [ { "label": "Upper A", "exercises": [ … ] }, { "label": "Lower A", "exercises": [ … ] } ] }
  Each day keeps its own exact weights, setDetails, and warmups.
- Any exercise name works; matching my existing names links their history and PRs.
- All weights are in pounds and must be loadable with my plates (smallest increment: ${smallestJump}).

My equipment:
- Barbell: ${bar ? `${bar.name} (${bar.weight}lb)` : "45lb"}
- Plates: ${plateList || "standard lb plates"}

My exercises & PRs:
${lifts || "- (no history yet — pick sensible starting weights)"}

My recent workouts:
${recentBlock}
`;
}
