// Strong app CSV export parser and session builder.
//
// Supports both legacy Strong exports (semicolon-delimited:
// Workout #, Date, Workout Name, Exercise Name, Set Order, Weight, Reps)
// and newer Strong exports (comma-delimited:
// Date, Timezone, Workout, Workout Duration (s), Group, Exercise, Set,
// Weight (lb), Reps, RPE, Distance (ft), Duration (s), Rest Timer (s),
// Workout Notes, Exercise Notes).

const KG_TO_LB = 1 / 0.45359237;
const roundWeight = (lb) => Math.round((Math.round(lb / 0.25) * 0.25) * 100) / 100;

// Map Strong's exercise names onto this app's library where they correspond.
export const STRONG_ALIASES = {
  "Squat": "Squat",
  "Bench Press": "Bench Press",
  "Deadlift": "Deadlift",
  "Overhead Press": "Overhead Press",
  "Strict Military Press": "Overhead Press",
  "Strict Press": "Overhead Press",
  "Military Press": "Overhead Press",
  "Chin Up": "Chin-Up",
  "Bicep Curl": "Barbell Curl",
  "Skullcrusher": "Skull Crusher",
  "Bench Press - Close Grip": "Close-Grip Bench Press",
};

export function autoMapExerciseName(raw) {
  const base = String(raw || "")
    .replace(/\s*\((?:Barbell|Dumbbell|Machine|Cable|Smith Machine|Bodyweight|Plate Loaded|Weighted)\)\s*$/i, "")
    .trim();
  return STRONG_ALIASES[base] || base;
}

// Character-level CSV parser: handles quoted fields, escaped quotes, and
// newlines inside quotes. Delimiter is configurable (Strong uses ';' or ',').
export function parseCSV(text, delim) {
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

// Parse a Strong Date string plus optional Timezone column (e.g. "America/New_York (-04:00)")
// into epoch milliseconds.
export function parseStrongDate(dateStr, tzStr = "") {
  const cleanDate = String(dateStr || "").trim().replace(" ", "T");
  if (!cleanDate) return 0;
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(cleanDate) && tzStr) {
    const m = String(tzStr).match(/([+-]\d{2}:\d{2})/);
    if (m) {
      const withTz = Date.parse(`${cleanDate}${m[1]}`);
      if (Number.isFinite(withTz)) return withTz;
    }
  }
  const ms = Date.parse(cleanDate);
  return Number.isFinite(ms) ? ms : 0;
}

// Parse a Strong export into a normalized, flat list of rep-based sets.
export function parseStrongCsv(rawText) {
  const text = String(rawText || "").replace(/^\uFEFF/, "");
  const firstLine = text.split("\n")[0] || "";
  const delim = (firstLine.match(/;/g) || []).length >= (firstLine.match(/,/g) || []).length ? ";" : ",";
  const rows = parseCSV(text, delim).filter((r) => r.some((c) => c.trim() !== ""));
  if (rows.length < 2) throw new Error("File looks empty.");
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (pred) => header.findIndex(pred);
  const idx = {
    workoutNo: col((h) => h.includes("workout") && h.includes("#")),
    date: col((h) => h === "date"),
    timezone: col((h) => h === "timezone"),
    workoutName: col((h) => h === "workout name" || h === "workout"),
    exercise: col((h) => h === "exercise name" || h === "exercise"),
    setOrder: col((h) => h === "set order" || h === "set"),
    weight: col((h) => h.includes("weight")),
    reps: col((h) => h === "reps"),
    workoutNotes: col((h) => h === "workout notes"),
    exerciseNotes: col((h) => h === "exercise notes" || h === "notes"),
  };
  if (idx.exercise < 0 || idx.reps < 0 || idx.weight < 0) {
    throw new Error("This doesn't look like a Strong export (missing Exercise/Weight/Reps columns).");
  }
  const weightIsKg = (header[idx.weight] || "").includes("kg");

  const sets = [];
  const exerciseCounts = {};
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const order = idx.setOrder >= 0 ? (r[idx.setOrder] || "").trim() : "";
    if (order === "Rest Timer" || order === "Note") continue; // metadata rows, not sets
    const reps = parseInt(r[idx.reps], 10);
    if (!Number.isFinite(reps) || reps <= 0) continue; // skip cardio / time-only rows
    const rawWeight = parseFloat(r[idx.weight]) || 0;
    const setType = order === "W" ? "warmup" : order === "D" ? "drop" : "work";
    const srcExercise = (r[idx.exercise] || "Unknown").trim();
    const dateMs = parseStrongDate(
      idx.date >= 0 ? r[idx.date] : "",
      idx.timezone >= 0 ? r[idx.timezone] : ""
    );
    const workoutNo = (idx.workoutNo >= 0 ? (r[idx.workoutNo] || "").trim() : "") || String(dateMs);
    const workoutNotes = idx.workoutNotes >= 0 ? (r[idx.workoutNotes] || "").trim() : "";
    const exerciseNotes = idx.exerciseNotes >= 0 ? (r[idx.exerciseNotes] || "").trim() : "";
    sets.push({
      workoutNo,
      dateMs,
      workoutName: (idx.workoutName >= 0 ? r[idx.workoutName] : "")?.trim() || "Workout",
      srcExercise,
      setType,
      weight: roundWeight(weightIsKg ? rawWeight * KG_TO_LB : rawWeight),
      reps,
      ...(workoutNotes ? { workoutNotes } : {}),
      ...(exerciseNotes ? { exerciseNotes } : {}),
    });
    exerciseCounts[srcExercise] = (exerciseCounts[srcExercise] || 0) + 1;
  }
  if (!sets.length) throw new Error("No logged sets found in the file.");
  const dates = sets.map((s) => s.dateMs).filter(Boolean).sort((a, b) => a - b);
  const workouts = new Set(sets.map((s) => s.workoutNo));
  return {
    sets,
    exerciseCounts,
    summary: {
      sets: sets.length,
      workouts: workouts.size,
      exercises: Object.keys(exerciseCounts).length,
      from: dates[0],
      to: dates[dates.length - 1],
    },
  };
}

// Turn parsed sets + a source→target name mapping into app-format sessions.
export function buildImportSessions(parsed, mapping) {
  const groups = new Map(); // workoutNo -> { dateMs, workoutName, exercises: Map, notes: Set }
  for (const s of parsed.sets) {
    if (!groups.has(s.workoutNo)) {
      groups.set(s.workoutNo, { dateMs: s.dateMs, workoutName: s.workoutName, exercises: new Map(), notes: new Set() });
    }
    const g = groups.get(s.workoutNo);
    const target = (mapping[s.srcExercise] || s.srcExercise).trim();
    if (!target) continue;
    if (!g.exercises.has(target)) g.exercises.set(target, []);
    g.exercises.get(target).push({ weight: s.weight, reps: s.reps, completed: true, _type: s.setType });
    if (s.workoutNotes) g.notes.add(s.workoutNotes);
    if (s.exerciseNotes) g.notes.add(`${target}: ${s.exerciseNotes}`);
  }
  const sessions = [];
  for (const [workoutNo, g] of groups) {
    const exercises = [...g.exercises].map(([name, items]) => {
      const work = items.filter((it) => it._type !== "warmup");
      const ref = (work.length ? work : items).reduce((a, b) => (b.weight > a.weight ? b : a));
      return {
        name,
        sets: items.length,
        reps: ref.reps,
        weight: ref.weight,
        setsData: items.map(({ weight, reps, completed, _type }) => ({
          weight,
          reps,
          completed,
          warmup: _type === "warmup",
        })),
      };
    });
    const notes = [...g.notes].join(" · ");
    sessions.push({
      date: g.dateMs,
      programName: g.workoutName,
      dayLabel: "",
      exercises,
      ...(notes ? { notes } : {}),
      imported: true,
      srcId: `strong:${workoutNo}:${g.dateMs}`,
    });
  }
  return sessions.sort((a, b) => a.date - b.date);
}
