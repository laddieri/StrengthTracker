// Pure strength analytics, progress tracking, and projection engine.
//
// Key design choices:
// - Estimated 1RM (e1RM) normalizes different rep schemes (e.g. 5x5 vs 3x8 vs
//   heavy singles) onto a single strength curve using the Epley formula,
//   dampened above 12 reps so high-rep burnout sets don't inflate 1RM.
// - Projections fit a recency-weighted, outlier-resistant (Huber IRLS) linear
//   trend over the recent training window (up to 180 days, or all sessions when
//   fewer than 6 fall in that window), then apply gentle diminishing-returns
//   tapering past 4 weeks so long-horizon (12W–24W) forecasts stay realistic.

export const DAY_MS = 86400000;
export const WEEK_MS = 7 * DAY_MS;

export const MAJOR_LIFTS = [
  { label: "Squat", names: ["Squat"], category: "Lower" },
  { label: "Bench Press", names: ["Bench Press"], category: "Upper" },
  { label: "Deadlift", names: ["Deadlift"], category: "Lower" },
  { label: "Strict Press", names: ["Overhead Press", "Strict Military Press", "Strict Press", "Military Press"], category: "Upper" },
];

export const PROJECTION_HORIZONS = [4, 8, 12, 24];

// Standard motivating weight milestones (lbs) for barbell & dumbbell lifts.
const PLATE_MILESTONES = [45, 65, 95, 115, 135, 155, 185, 205, 225, 250, 275, 300, 315, 340, 365, 385, 405, 455, 495, 545, 585, 635, 675];

// Same warmup heuristic used across StrengthTracker: uses stored `warmup` flag
// when present, otherwise treats leading sets lighter than the first top-weight
// set as warmups.
export function markWarmups(sets) {
  if (!sets?.length) return [];
  if (sets.some((s) => "warmup" in s)) return sets.map((s) => !!s.warmup);
  const maxW = Math.max(0, ...sets.map((s) => s.weight || 0));
  const firstTop = sets.findIndex((s) => (s.weight || 0) >= maxW);
  return sets.map((_, i) => i < firstTop);
}

// Estimated 1-rep max via Epley formula, exact for singles and gently dampened
// above 12 reps to avoid overestimating 1RM on high-rep pump sets.
export function calcE1RM(weight, reps) {
  const w = Number(weight) || 0;
  const r = Number(reps) || 0;
  if (w <= 0 || r <= 0) return 0;
  if (r === 1) return w;
  if (r <= 12) return w * (1 + r / 30);
  return w * (1 + 12 / 30 + (r - 12) * 0.01);
}

export function round1(n) {
  return Math.round(n * 10) / 10;
}

export function roundHalf(n) {
  return Math.round(n * 2) / 2;
}

// Extract chronological working-set performance points for one exercise (or a
// group of aliased exercise names, such as Strict Press variants).
export function buildExerciseSeries(history, namesOrName) {
  const nameSet = new Set(Array.isArray(namesOrName) ? namesOrName : [namesOrName]);
  const sorted = [...(history || [])].sort((a, b) => (a.date || 0) - (b.date || 0));
  const points = [];

  for (const session of sorted) {
    const matching = (session.exercises || []).filter((e) => nameSet.has(e.name));
    if (!matching.length) continue;

    let bestE1RM = 0;
    let bestE1RMSet = null;
    let heaviest = 0;
    let heaviestReps = 0;
    let topFive = 0;
    let volume = 0;
    let workSets = 0;

    for (const ex of matching) {
      const sets = ex.setsData?.length
        ? ex.setsData
        : (ex.weight ? [{ weight: ex.weight, reps: ex.reps || 1 }] : []);
      if (!sets.length) continue;
      const wm = markWarmups(sets);
      sets.forEach((set, idx) => {
        if (wm[idx]) return;
        const w = Number(set.weight) || 0;
        const r = Number(set.reps) || 0;
        if (w <= 0 || r <= 0) return;
        workSets += 1;
        volume += w * r;
        const e1rm = calcE1RM(w, r);
        if (e1rm > bestE1RM) {
          bestE1RM = e1rm;
          bestE1RMSet = { weight: w, reps: r };
        }
        if (w > heaviest || (w === heaviest && r > heaviestReps)) {
          heaviest = w;
          heaviestReps = r;
        }
        if (r === 5 && w > topFive) topFive = w;
      });
    }

    if (bestE1RM > 0) {
      points.push({
        date: session.date,
        e1rm: round1(bestE1RM),
        heaviest,
        heaviestReps,
        topSetWeight: bestE1RMSet.weight,
        topSetReps: bestE1RMSet.reps,
        topFive,
        volume: Math.round(volume),
        workSets,
      });
    }
  }

  return points;
}

// Weighted least squares fit for y = intercept + slope * x.
function weightedLinearFit(xs, ys, ws) {
  let sumW = 0, sumWX = 0, sumWY = 0;
  for (let i = 0; i < xs.length; i++) {
    sumW += ws[i];
    sumWX += ws[i] * xs[i];
    sumWY += ws[i] * ys[i];
  }
  if (sumW <= 0) return { slope: 0, intercept: ys[ys.length - 1] || 0, r2: 0, rmse: 0 };
  const meanX = sumWX / sumW;
  const meanY = sumWY / sumW;

  let cov = 0, varX = 0, varY = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    cov += ws[i] * dx * dy;
    varX += ws[i] * dx * dx;
    varY += ws[i] * dy * dy;
  }

  const slope = varX > 1e-9 ? cov / varX : 0;
  const intercept = meanY - slope * meanX;

  let sse = 0;
  for (let i = 0; i < xs.length; i++) {
    const resid = ys[i] - (intercept + slope * xs[i]);
    sse += ws[i] * resid * resid;
  }
  const rmse = Math.sqrt(sse / sumW);
  const r2 = varY > 1e-9 ? Math.max(0, Math.min(1, 1 - sse / varY)) : 0;
  return { slope, intercept, r2, rmse };
}

// Tapered effective-weeks multiplier:
// - Positive slopes remain linear for the first 4 weeks, then taper gently
//   (k = 0.035) to reflect natural diminishing returns over 3–6 months.
// - Negative slopes taper much faster (k = 0.15) so a short deload or tough
//   fortnight levels off rather than projecting an endless collapse.
function taperedWeeks(weeks, isPositive) {
  if (weeks <= 0) return 0;
  if (isPositive) {
    if (weeks <= 4) return weeks;
    const k = 0.035;
    return 4 + (1 - Math.exp(-k * (weeks - 4))) / k;
  }
  const kNeg = 0.15;
  return (1 - Math.exp(-kNeg * weeks)) / kNeg;
}

export function nextMilestoneFor(value) {
  if (!value || value <= 0) return null;
  for (const m of PLATE_MILESTONES) {
    if (m > value + 2) return m;
  }
  return Math.ceil((value + 5) / 25) * 25;
}

// Compute strength trajectory & projections for a series of session points.
// `metric`: "e1rm" | "heaviest" | "volume"
export function projectStrength(points, metric = "e1rm", horizonWeeks = 12, nowMs = null) {
  const valid = (points || []).filter((p) => (p[metric] || 0) > 0);
  if (!valid.length) {
    return {
      hasEnoughData: false,
      reason: "No logged working sets yet.",
      current: 0,
      allTimeBest: 0,
      recentDelta30d: null,
      slopePerWeek: 0,
      slopePerMonth: 0,
      trend: "insufficient",
      r2: 0,
      sigma: 0,
      projected: 0,
      low: 0,
      high: 0,
      deltaProjected: 0,
      forecastPoints: [],
      nextMilestone: null,
      fitWindowCount: 0,
    };
  }

  const last = valid[valid.length - 1];
  const anchorMs = nowMs && nowMs > last.date ? Math.min(nowMs, last.date + 45 * DAY_MS) : last.date;
  const current = last[metric];
  const allTimeBest = Math.max(...valid.map((p) => p[metric]));

  // 30-day delta compared to the session closest to 30 days before the latest.
  const target30 = last.date - 30 * DAY_MS;
  let ref30 = null;
  for (const p of valid) {
    if (p.date <= target30 + 7 * DAY_MS && p.date < last.date) ref30 = p;
  }
  const recentDelta30d = ref30 ? round1(current - ref30[metric]) : null;

  // Choose the fitting window: recent 180 days, expanding to all points if
  // fewer than 6 sessions fall inside the recent 180-day block.
  const cutoff180 = last.date - 180 * DAY_MS;
  const recentWindow = valid.filter((p) => p.date >= cutoff180);
  const fitPts = recentWindow.length >= 6 ? recentWindow : valid;
  const spanDays = (fitPts[fitPts.length - 1].date - fitPts[0].date) / DAY_MS;

  if (fitPts.length < 2 || spanDays < 7) {
    return {
      hasEnoughData: false,
      reason: fitPts.length < 2
        ? "Log at least 2 sessions across 7+ days to unlock strength projections."
        : "Sessions span less than 7 days — log another week to project gains.",
      current: round1(current),
      allTimeBest: round1(allTimeBest),
      recentDelta30d,
      slopePerWeek: 0,
      slopePerMonth: 0,
      trend: "insufficient",
      r2: 0,
      sigma: 0,
      projected: round1(current),
      low: round1(current),
      high: round1(current),
      deltaProjected: 0,
      forecastPoints: [],
      nextMilestone: null,
      fitWindowCount: fitPts.length,
    };
  }

  // Express time x in weeks relative to the latest session (x <= 0, last x = 0).
  const xs = fitPts.map((p) => (p.date - last.date) / WEEK_MS);
  const ys = fitPts.map((p) => p[metric]);

  // Exponential recency weights (60-day half-life) so recent blocks matter more.
  const halfLifeWeeks = 60 / 7;
  const baseWeights = xs.map((x) => Math.exp((Math.LN2 * x) / halfLifeWeeks));

  let fit = weightedLinearFit(xs, ys, baseWeights);

  // One pass of Huber-like IRLS downweighting when n >= 5 so a single sick day
  // or deload session doesn't distort the strength trajectory.
  if (fitPts.length >= 5) {
    const absResids = xs.map((x, i) => Math.abs(ys[i] - (fit.intercept + fit.slope * x)));
    const sortedResids = [...absResids].sort((a, b) => a - b);
    const mad = sortedResids[Math.floor(sortedResids.length / 2)] || 1;
    const scale = Math.max(mad * 1.4826, current * 0.02, 2);
    const huberK = 1.5 * scale;
    const robustWeights = baseWeights.map((w, i) => {
      const r = absResids[i];
      return r <= huberK ? w : w * (huberK / r);
    });
    fit = weightedLinearFit(xs, ys, robustWeights);
  }

  // Guard against unrealistic short-burst extrapolation (e.g. returning from
  // layoff or 2-session newbie jump): cap positive slope at +2.5%/wk for
  // strength metrics (+5%/wk for volume), and negative slope at -2%/wk.
  const maxPosRate = metric === "volume" ? Math.max(current * 0.05, 50) : Math.max(current * 0.025, 5);
  const maxNegRate = metric === "volume" ? Math.max(current * 0.03, 50) : Math.max(current * 0.02, 3);
  const slopePerWeek = Math.max(-maxNegRate, Math.min(maxPosRate, fit.slope));
  const slopePerMonth = slopePerWeek * 4.345;

  // Baseline at x = 0 blends fitted intercept (70%) and latest session (30%)
  // so the forecast starts smoothly near current capability without jumping
  // wildly off a single anomalous day.
  const baseline = fit.intercept * 0.7 + current * 0.3;

  const minSigma = metric === "volume" ? Math.max(current * 0.04, 100) : Math.max(current * 0.015, 2.5);
  const sigma = Math.max(fit.rmse, minSigma);

  // Trend classification relative to lift magnitude.
  const relMonthPct = current > 0 ? (slopePerMonth / current) * 100 : 0;
  let trend = "steady";
  if (relMonthPct >= 1.5) trend = "climbing";
  else if (relMonthPct >= 0.35) trend = "steady";
  else if (relMonthPct > -0.75) trend = "plateau";
  else trend = "dip";

  const evalAtWeeks = (w) => {
    const eff = taperedWeeks(w, slopePerWeek >= 0);
    const expected = Math.max(0, baseline + slopePerWeek * eff);
    const band = Math.min(expected * 0.25, sigma * Math.sqrt(Math.max(w, 0.5) / 4));
    return {
      weeks: w,
      date: Math.round(anchorMs + w * WEEK_MS),
      value: round1(expected),
      low: round1(Math.max(0, expected - band)),
      high: round1(expected + band),
    };
  };

  // Sample weekly points from week 0 out to horizonWeeks for smooth SVG rendering.
  const step = horizonWeeks <= 8 ? 1 : 2;
  const forecastPoints = [{
    weeks: 0,
    date: last.date,
    value: round1(current),
    low: round1(current),
    high: round1(current),
  }];
  for (let w = step; w <= horizonWeeks; w += step) {
    forecastPoints.push(evalAtWeeks(w));
  }
  if (forecastPoints[forecastPoints.length - 1].weeks !== horizonWeeks) {
    forecastPoints.push(evalAtWeeks(horizonWeeks));
  }

  const endPt = forecastPoints[forecastPoints.length - 1];

  // Solve next milestone ETA (only for strength metrics with meaningful upward trend).
  let nextMilestone = null;
  if (metric !== "volume") {
    const target = nextMilestoneFor(current);
    if (target) {
      let etaWeeks = null;
      let etaDate = null;
      if (slopePerWeek > 0.1) {
        const neededEff = (target - baseline) / slopePerWeek;
        if (neededEff <= 0) {
          etaWeeks = 1;
        } else if (neededEff <= 4) {
          etaWeeks = Math.ceil(neededEff);
        } else {
          const k = 0.035;
          const inside = 1 - k * (neededEff - 4);
          if (inside > 0.05) {
            const wSolved = 4 - Math.log(inside) / k;
            if (wSolved > 0 && wSolved <= 52) etaWeeks = Math.ceil(wSolved);
          }
        }
        if (etaWeeks != null) {
          etaDate = Math.round(anchorMs + etaWeeks * WEEK_MS);
        }
      }
      nextMilestone = { target, etaWeeks, etaDate };
    }
  }

  return {
    hasEnoughData: true,
    reason: null,
    current: round1(current),
    allTimeBest: round1(allTimeBest),
    recentDelta30d,
    slopePerWeek: round1(slopePerWeek),
    slopePerMonth: round1(slopePerMonth),
    trend,
    r2: Math.round(fit.r2 * 100) / 100,
    sigma: round1(sigma),
    projected: endPt.value,
    low: endPt.low,
    high: endPt.high,
    deltaProjected: round1(endPt.value - current),
    forecastPoints,
    nextMilestone,
    fitWindowCount: fitPts.length,
  };
}

// Compute the Monday 00:00 UTC-local week start for a timestamp so weekly
// consistency & volume charts align to clean calendar weeks.
function weekStartMs(ms) {
  const d = new Date(ms);
  const day = (d.getDay() + 6) % 7; // Monday = 0
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - day);
  return d.getTime();
}

// Build complete dashboard summary data from history + exerciseList.
export function buildDashboardData(history, exerciseList = [], horizonWeeks = 12, nowMs = Date.now()) {
  const sorted = [...(history || [])].sort((a, b) => (a.date || 0) - (b.date || 0));
  const catByName = new Map(exerciseList.map((e) => [e.name, e.category || "Other"]));

  // Track all exercise names seen in history.
  const seenNames = new Set();
  const volByCategory = { Lower: 0, Upper: 0, Power: 0, Other: 0 };

  const cutoff30 = nowMs - 30 * DAY_MS;
  const cutoff60 = nowMs - 60 * DAY_MS;
  let workouts30d = 0;
  let volume30d = 0;
  let volumePrev30d = 0;
  let totalVolume = 0;

  // 12-week buckets ending on the current week.
  const currentWeek = weekStartMs(nowMs);
  const weeklyMap = new Map();
  for (let i = 11; i >= 0; i--) {
    const start = currentWeek - i * WEEK_MS;
    weeklyMap.set(start, { weekStart: start, workouts: 0, volume: 0, sets: 0 });
  }

  for (const s of sorted) {
    let sessionVol = 0;
    let sessionSets = 0;
    for (const ex of s.exercises || []) {
      seenNames.add(ex.name);
      const sets = ex.setsData?.length
        ? ex.setsData
        : (ex.weight ? [{ weight: ex.weight, reps: ex.reps || 1 }] : []);
      if (!sets.length) continue;
      const wm = markWarmups(sets);
      let exVol = 0;
      sets.forEach((set, idx) => {
        if (wm[idx]) return;
        const w = Number(set.weight) || 0;
        const r = Number(set.reps) || 0;
        if (w <= 0 || r <= 0) return;
        exVol += w * r;
        sessionSets += 1;
      });
      sessionVol += exVol;
      const cat = catByName.get(ex.name) || "Other";
      if (s.date >= cutoff30) {
        volByCategory[cat] = (volByCategory[cat] || 0) + exVol;
      }
    }
    totalVolume += sessionVol;
    if (s.date >= cutoff30) {
      workouts30d += 1;
      volume30d += sessionVol;
    } else if (s.date >= cutoff60) {
      volumePrev30d += sessionVol;
    }
    const wk = weekStartMs(s.date);
    if (weeklyMap.has(wk)) {
      const bucket = weeklyMap.get(wk);
      bucket.workouts += 1;
      bucket.volume += Math.round(sessionVol);
      bucket.sets += sessionSets;
    }
  }

  const weeklyBars = [...weeklyMap.values()];
  // Count active weeks streak from the most recent completed/current week backward.
  let activeWeekStreak = 0;
  for (let i = weeklyBars.length - 1; i >= 0; i--) {
    if (weeklyBars[i].workouts > 0) activeWeekStreak += 1;
    else if (i === weeklyBars.length - 1) continue; // current week still in progress
    else break;
  }
  const activeWeeksOf12 = weeklyBars.filter((b) => b.workouts > 0).length;

  const volume30dPct = volumePrev30d > 0
    ? Math.round(((volume30d - volumePrev30d) / volumePrev30d) * 100)
    : null;

  // Build per-exercise progress & forecast cards.
  const exercises = [];
  for (const name of seenNames) {
    const series = buildExerciseSeries(sorted, name);
    if (!series.length) continue;
    const proj = projectStrength(series, "e1rm", horizonWeeks, nowMs);
    let heaviestSingle = null;
    let topFive = null;
    for (const p of series) {
      if (!heaviestSingle || p.heaviest > heaviestSingle.weight) {
        heaviestSingle = { weight: p.heaviest, date: p.date };
      }
      if (p.topFive > 0 && (!topFive || p.topFive > topFive.weight)) {
        topFive = { weight: p.topFive, date: p.date };
      }
    }
    exercises.push({
      name,
      category: catByName.get(name) || "Other",
      sessions: series.length,
      lastDate: series[series.length - 1].date,
      series,
      projection: proj,
      heaviestSingle,
      topFive,
    });
  }
  exercises.sort((a, b) => b.sessions - a.sessions || b.lastDate - a.lastDate);

  // Major lifts (Squat, Bench Press, Deadlift, Strict Press) with alias support.
  const majorLifts = MAJOR_LIFTS.map((lift) => {
    const series = buildExerciseSeries(sorted, lift.names);
    const proj = projectStrength(series, "e1rm", horizonWeeks, nowMs);
    let heaviestSingle = null;
    let topFive = null;
    for (const p of series) {
      if (!heaviestSingle || p.heaviest > heaviestSingle.weight) {
        heaviestSingle = { weight: p.heaviest, date: p.date };
      }
      if (p.topFive > 0 && (!topFive || p.topFive > topFive.weight)) {
        topFive = { weight: p.topFive, date: p.date };
      }
    }
    // Resolve the user's primary recorded name for navigation to ExerciseDetailView.
    const primaryName = lift.names.find((nm) => seenNames.has(nm)) || lift.names[0];
    return {
      label: lift.label,
      primaryName,
      names: lift.names,
      category: lift.category,
      sessions: series.length,
      series,
      projection: proj,
      heaviestSingle,
      topFive,
    };
  });

  // Big 3 (Squat + Bench + Deadlift) current vs projected e1RM total.
  const big3 = majorLifts.slice(0, 3);
  const big3Logged = big3.filter((l) => l.sessions > 0);
  const big3Current = Math.round(big3Logged.reduce((acc, l) => acc + l.projection.current, 0));
  const big3Projected = Math.round(big3Logged.reduce((acc, l) => acc + (l.projection.hasEnoughData ? l.projection.projected : l.projection.current), 0));
  const big3HasProjection = big3Logged.some((l) => l.projection.hasEnoughData);

  return {
    totalWorkouts: sorted.length,
    workouts30d,
    weeklyAvg30d: round1(workouts30d / 4.28),
    activeWeekStreak,
    activeWeeksOf12,
    volume30d: Math.round(volume30d),
    volume30dPct,
    totalVolume: Math.round(totalVolume),
    volByCategory,
    weeklyBars,
    big3: {
      count: big3Logged.length,
      current: big3Current,
      projected: big3Projected,
      delta: big3Projected - big3Current,
      hasProjection: big3HasProjection,
    },
    majorLifts,
    exercises,
  };
}
