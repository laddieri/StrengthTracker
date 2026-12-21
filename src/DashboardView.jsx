import { useState, useMemo, useRef } from "react";
import {
  DAY_MS,
  PROJECTION_HORIZONS,
  buildDashboardData,
  projectStrength,
} from "./analytics.js";

const LIME = "#c8f542";
const CYAN = "#56ccf2";
const GOLD = "#ffd54f";
const CORAL = "#f7a07e";
const CATEGORY_COLORS = { Lower: "#7eb8f7", Upper: "#c8f542", Power: "#f7a07e", Other: "#9a9a9a" };

const HISTORY_RANGES = [
  ["3M", 90],
  ["6M", 180],
  ["1Y", 365],
  ["ALL", null],
];

const METRICS = [
  ["e1rm", "EST. 1RM"],
  ["heaviest", "HEAVIEST"],
  ["volume", "VOLUME"],
];

const TREND_META = {
  climbing: { label: "▲ CLIMBING", color: LIME, bg: "rgba(200,245,66,0.12)" },
  steady: { label: "● STEADY", color: CYAN, bg: "rgba(86,204,242,0.12)" },
  plateau: { label: "◆ PLATEAU", color: GOLD, bg: "rgba(255,213,79,0.12)" },
  dip: { label: "▼ DELOAD / DIP", color: CORAL, bg: "rgba(247,160,126,0.12)" },
  insufficient: { label: "NEED MORE DATA", color: "#808080", bg: "rgba(128,128,128,0.12)" },
};

function fmtShortDate(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtAxisDate(ms) {
  const d = new Date(ms);
  const mon = d.toLocaleString("en-US", { month: "short" });
  return `${mon} '${String(d.getFullYear()).slice(2)}`;
}

function fmtMonthYear(ms) {
  return new Date(ms).toLocaleDateString("en-US", { month: "short", year: "numeric" });
}

function fmtVol(v) {
  if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
  if (v >= 10000) return `${(v / 1000).toFixed(1)}k`;
  return Math.round(v).toLocaleString();
}

function fmtSigned(n, suffix = "lb") {
  if (n == null || Number.isNaN(n)) return "—";
  const sign = n > 0 ? "+" : "";
  const val = Math.abs(n) >= 100 ? Math.round(n).toLocaleString() : (Math.round(n * 10) / 10);
  return `${sign}${val}${suffix ? ` ${suffix}` : ""}`;
}

function daysAgoLabel(ms) {
  const days = Math.max(0, Math.floor((Date.now() - ms) / DAY_MS));
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days}d ago`;
  if (days < 60) return `${Math.floor(days / 7)}w ago`;
  return new Date(ms).toLocaleDateString();
}

// Compact sparkline showing recent actual performance + dashed projected tail.
function MiniSparkline({ series, projection, width = 112, height = 34 }) {
  const recent = series.slice(-16);
  if (recent.length < 2) {
    return (
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ display: "block", flexShrink: 0 }}>
        <line x1={4} y1={height / 2} x2={width - 4} y2={height / 2} stroke="#2f2f2f" strokeWidth="1.5" strokeDasharray="3 3" />
        {recent.length === 1 && <circle cx={width / 2} cy={height / 2} r={3} fill={LIME} />}
      </svg>
    );
  }
  const projPts = projection.hasEnoughData ? projection.forecastPoints : [];
  const allVals = [
    ...recent.map((p) => p.e1rm),
    ...projPts.map((p) => p.value),
  ];
  const minV = Math.min(...allVals);
  const maxV = Math.max(...allVals);
  const span = maxV - minV || Math.max(maxV * 0.1, 5);
  const yMin = minV - span * 0.15;
  const yMax = maxV + span * 0.15;

  const pad = 3;
  const splitX = projPts.length > 1 ? width * 0.7 : width - pad;
  const xAct = (i) => pad + (i / (recent.length - 1)) * (splitX - pad);
  const xProj = (i) => splitX + (i / Math.max(projPts.length - 1, 1)) * (width - pad - splitX);
  const yOf = (v) => pad + (1 - (v - yMin) / (yMax - yMin)) * (height - pad * 2);

  const actPoints = recent.map((p, i) => `${xAct(i).toFixed(1)},${yOf(p.e1rm).toFixed(1)}`).join(" ");
  const projPoints = projPts.length > 1
    ? projPts.map((p, i) => `${xProj(i).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(" ")
    : "";

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ display: "block", flexShrink: 0 }}>
      <polyline points={actPoints} fill="none" stroke={LIME} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      {projPoints && (
        <>
          <polyline points={projPoints} fill="none" stroke={CYAN} strokeWidth="1.8" strokeDasharray="3 2.5" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx={xProj(projPts.length - 1)} cy={yOf(projPts[projPts.length - 1].value)} r={2.5} fill={CYAN} />
        </>
      )}
    </svg>
  );
}

// Interactive Hero Chart: actual history + confidence cone + projected trajectory + milestone line.
function StrengthForecastChart({ exerciseName, series, projection, metric, horizonWeeks }) {
  const [rangeIdx, setRangeIdx] = useState(3); // default ALL
  const [selected, setSelected] = useState(null); // index into combined scrub points
  const dragging = useRef(false);

  const maxDate = series.length ? series[series.length - 1].date : Date.now();
  const rangeDays = HISTORY_RANGES[rangeIdx][1];
  const cutoff = rangeDays ? maxDate - rangeDays * DAY_MS : -Infinity;

  const actualPts = useMemo(() => (
    series
      .filter((p) => p.date >= cutoff && (p[metric] || 0) > 0)
      .map((p) => ({
        kind: "actual",
        date: p.date,
        value: p[metric],
        e1rm: p.e1rm,
        heaviest: p.heaviest,
        topSetWeight: p.topSetWeight,
        topSetReps: p.topSetReps,
        volume: p.volume,
      }))
  ), [series, cutoff, metric]);

  const futurePts = useMemo(() => (
    projection.hasEnoughData
      ? projection.forecastPoints.slice(1).map((p) => ({
          kind: "forecast",
          date: p.date,
          weeks: p.weeks,
          value: p.value,
          low: p.low,
          high: p.high,
        }))
      : []
  ), [projection]);

  const allScrubPts = useMemo(() => [...actualPts, ...futurePts], [actualPts, futurePts]);

  // All-time best point inside visible history for PR star highlight.
  const bestActualIdx = useMemo(() => {
    let best = -1, bestVal = -Infinity;
    actualPts.forEach((p, i) => {
      if (p.value > bestVal) { bestVal = p.value; best = i; }
    });
    return best;
  }, [actualPts]);

  const VBW = 720, VBH = 310, padL = 52, padR = 20, padT = 22, padB = 30;
  const plotW = VBW - padL - padR;
  const plotH = VBH - padT - padB;

  // Include confidence cone + milestone (if close) in Y bounds.
  const yCandidates = [
    ...actualPts.map((p) => p.value),
    ...futurePts.flatMap((p) => [p.low, p.high, p.value]),
  ];
  const milestoneVal = projection.nextMilestone?.etaWeeks && projection.nextMilestone.etaWeeks <= horizonWeeks * 1.35
    ? projection.nextMilestone.target
    : null;
  if (milestoneVal != null) yCandidates.push(milestoneVal);

  const rawMin = yCandidates.length ? Math.min(...yCandidates) : 0;
  const rawMax = yCandidates.length ? Math.max(...yCandidates) : 100;
  const span = rawMax - rawMin || Math.max(rawMax * 0.12, 10);
  const yMin = Math.max(0, rawMin - span * 0.16);
  const yMax = rawMax + span * 0.16;

  const dMin = allScrubPts.length ? allScrubPts[0].date : 0;
  const dMax = allScrubPts.length ? allScrubPts[allScrubPts.length - 1].date : 1;
  const xOf = (date) => (dMax === dMin ? padL + plotW / 2 : padL + ((date - dMin) / (dMax - dMin)) * plotW);
  const yOf = (v) => padT + (1 - (v - yMin) / (yMax - yMin)) * plotH;

  const yTicks = Array.from({ length: 4 }, (_, i) => yMin + ((yMax - yMin) * i) / 3);
  const xTickCount = Math.min(5, Math.max(allScrubPts.length, 1));
  const xTicks = allScrubPts.length <= 1
    ? allScrubPts.map((p) => p.date)
    : Array.from({ length: xTickCount }, (_, i) => dMin + ((dMax - dMin) * i) / (xTickCount - 1));

  const scrub = (e) => {
    if (!allScrubPts.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const vbX = (e.clientX - rect.left) * (VBW / rect.width);
    let best = 0, bestD = Infinity;
    allScrubPts.forEach((p, i) => {
      const d = Math.abs(xOf(p.date) - vbX);
      if (d < bestD) { bestD = d; best = i; }
    });
    setSelected(best);
  };
  const onPointerDown = (e) => { dragging.current = true; e.currentTarget.setPointerCapture?.(e.pointerId); scrub(e); };
  const onPointerMove = (e) => { if (dragging.current) scrub(e); };
  const onPointerUp = () => { dragging.current = false; };

  const activePoint = selected != null && selected < allScrubPts.length ? allScrubPts[selected] : null;
  const lastActual = actualPts.length ? actualPts[actualPts.length - 1] : null;
  const forecastLinePts = lastActual && futurePts.length
    ? [lastActual, ...futurePts]
    : [];

  // Build closed polygon for translucent forecast confidence cone.
  const conePolygon = useMemo(() => {
    if (!lastActual || !futurePts.length) return "";
    const upper = [
      `${xOf(lastActual.date).toFixed(1)},${yOf(lastActual.value).toFixed(1)}`,
      ...futurePts.map((p) => `${xOf(p.date).toFixed(1)},${yOf(p.high).toFixed(1)}`),
    ];
    const lower = [
      ...[...futurePts].reverse().map((p) => `${xOf(p.date).toFixed(1)},${yOf(p.low).toFixed(1)}`),
      `${xOf(lastActual.date).toFixed(1)},${yOf(lastActual.value).toFixed(1)}`,
    ];
    return [...upper, ...lower].join(" ");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastActual, futurePts, dMin, dMax, yMin, yMax]);

  // Gradient area under actual line.
  const actualArea = useMemo(() => {
    if (actualPts.length < 2) return "";
    const top = actualPts.map((p) => `${xOf(p.date).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(" ");
    const baseY = (padT + plotH).toFixed(1);
    const xEnd = xOf(actualPts[actualPts.length - 1].date).toFixed(1);
    const xStart = xOf(actualPts[0].date).toFixed(1);
    return `${top} ${xEnd},${baseY} ${xStart},${baseY}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actualPts, dMin, dMax, yMin, yMax]);

  const gradId = `dash-grad-${exerciseName.replace(/[^a-zA-Z0-9]/g, "")}`;

  return (
    <div>
      {/* Range pills + Legend */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
        <div style={{ display: "flex", gap: 4 }}>
          {HISTORY_RANGES.map(([label], i) => (
            <button
              key={label}
              onClick={() => { setRangeIdx(i); setSelected(null); }}
              style={{
                padding: "4px 10px",
                borderRadius: 5,
                border: "none",
                background: rangeIdx === i ? LIME : "#222",
                color: rangeIdx === i ? "#0a0a0a" : "#909090",
                fontFamily: "monospace",
                fontSize: 10,
                fontWeight: 700,
                cursor: "pointer",
                letterSpacing: 1,
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", gap: 12, fontFamily: "monospace", fontSize: 10, color: "#888", flexWrap: "wrap" }}>
          <span><span style={{ color: LIME }}>━━</span> Actual</span>
          {futurePts.length > 0 && <span><span style={{ color: CYAN }}>╌╌</span> Projected (+{horizonWeeks}w)</span>}
          {milestoneVal != null && <span><span style={{ color: GOLD }}>★</span> Target {milestoneVal}lb</span>}
        </div>
      </div>

      {/* Live scrub readout bar */}
      <div style={{
        background: activePoint
          ? (activePoint.kind === "forecast" ? "rgba(86,204,242,0.08)" : "rgba(200,245,66,0.08)")
          : "#141414",
        border: `1px solid ${activePoint ? (activePoint.kind === "forecast" ? CYAN : LIME) : "#2d2d2d"}`,
        borderRadius: 8,
        padding: "8px 12px",
        marginBottom: 8,
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: 10,
        minHeight: 36,
      }}>
        {activePoint ? (
          activePoint.kind === "forecast" ? (
            <>
              <span style={{ fontSize: 9, fontFamily: "monospace", fontWeight: 800, color: "#0a0a0a", background: CYAN, padding: "2px 6px", borderRadius: 4, letterSpacing: 0.5 }}>
                PROJECTED +{activePoint.weeks}W
              </span>
              <span style={{ color: CYAN, fontWeight: 900, fontSize: 16 }}>
                {metric === "volume" ? `${fmtVol(activePoint.value)} lb` : `${activePoint.value} lb`}
              </span>
              <span style={{ color: "#909090", fontFamily: "monospace", fontSize: 11 }}>
                range {metric === "volume" ? `${fmtVol(activePoint.low)}–${fmtVol(activePoint.high)}` : `${activePoint.low}–${activePoint.high} lb`}
              </span>
              <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 11, marginLeft: "auto" }}>
                ~{new Date(activePoint.date).toLocaleDateString()}
              </span>
            </>
          ) : (
            <>
              <span style={{ fontSize: 9, fontFamily: "monospace", fontWeight: 800, color: "#0a0a0a", background: LIME, padding: "2px 6px", borderRadius: 4, letterSpacing: 0.5 }}>
                LOGGED
              </span>
              <span style={{ color: LIME, fontWeight: 900, fontSize: 16 }}>
                {metric === "volume" ? `${activePoint.value.toLocaleString()} lb` : `${activePoint.value} lb`}
              </span>
              <span style={{ color: "#b0b0b0", fontFamily: "monospace", fontSize: 11 }}>
                top set {activePoint.topSetWeight}lb × {activePoint.topSetReps}
              </span>
              <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 11, marginLeft: "auto" }}>
                {new Date(activePoint.date).toLocaleDateString()}
              </span>
            </>
          )
        ) : (
          <span style={{ color: "#707070", fontFamily: "monospace", fontSize: 11 }}>
            Tap or drag across the chart to inspect past workouts &amp; future projections
          </span>
        )}
      </div>

      {actualPts.length === 0 ? (
        <div style={{ textAlign: "center", color: "#707070", padding: "48px 0", fontFamily: "monospace", fontSize: 12, background: "#141414", border: "1px solid #2d2d2d", borderRadius: 10 }}>
          NO SESSIONS IN THIS TIME RANGE
        </div>
      ) : (
        <svg
          viewBox={`0 0 ${VBW} ${VBH}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          style={{
            width: "100%",
            height: "auto",
            display: "block",
            background: "#131313",
            border: "1px solid #2e2e2e",
            borderRadius: 10,
            cursor: "crosshair",
            touchAction: "none",
            userSelect: "none",
          }}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={LIME} stopOpacity="0.22" />
              <stop offset="100%" stopColor={LIME} stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {/* Horizontal grid lines */}
          {yTicks.map((t, i) => (
            <g key={i}>
              <line x1={padL} y1={yOf(t)} x2={VBW - padR} y2={yOf(t)} stroke="#232323" strokeWidth="1" />
              <text x={padL - 8} y={yOf(t) + 3.5} textAnchor="end" fontSize="10" fontFamily="monospace" fill="#6f6f6f">
                {metric === "volume" ? fmtVol(t) : Math.round(t)}
              </text>
            </g>
          ))}

          {/* X-axis ticks */}
          {xTicks.map((t, i) => (
            <text key={i} x={xOf(t)} y={VBH - 10} textAnchor="middle" fontSize="9.5" fontFamily="monospace" fill="#6f6f6f">
              {fmtAxisDate(t)}
            </text>
          ))}

          {/* Divider between Actual History and Forecast Zone */}
          {lastActual && futurePts.length > 0 && (
            <g>
              <rect
                x={xOf(lastActual.date)}
                y={padT}
                width={Math.max(0, VBW - padR - xOf(lastActual.date))}
                height={plotH}
                fill="rgba(86,204,242,0.035)"
              />
              <line
                x1={xOf(lastActual.date)}
                y1={padT}
                x2={xOf(lastActual.date)}
                y2={padT + plotH}
                stroke="#3a3a3a"
                strokeWidth="1"
                strokeDasharray="3 3"
              />
              <text
                x={Math.min(xOf(lastActual.date) + 6, VBW - padR - 58)}
                y={padT + 12}
                fontSize="8.5"
                fontFamily="monospace"
                fontWeight="700"
                fill="#56ccf2"
                opacity="0.75"
              >
                FORECAST →
              </text>
            </g>
          )}

          {/* Milestone target line */}
          {milestoneVal != null && (
            <g>
              <line
                x1={padL}
                y1={yOf(milestoneVal)}
                x2={VBW - padR}
                y2={yOf(milestoneVal)}
                stroke={GOLD}
                strokeWidth="1"
                strokeDasharray="4 4"
                opacity="0.65"
              />
              <text
                x={VBW - padR - 4}
                y={yOf(milestoneVal) - 5}
                textAnchor="end"
                fontSize="9.5"
                fontFamily="monospace"
                fontWeight="700"
                fill={GOLD}
              >
                ★ {milestoneVal}lb milestone
              </text>
            </g>
          )}

          {/* Actual history gradient fill + line */}
          {actualArea && <polygon points={actualArea} fill={`url(#${gradId})`} />}
          {actualPts.length > 1 && (
            <polyline
              points={actualPts.map((p) => `${xOf(p.date)},${yOf(p.value)}`).join(" ")}
              fill="none"
              stroke={LIME}
              strokeWidth="2.4"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {/* Forecast confidence cone + dashed line */}
          {conePolygon && <polygon points={conePolygon} fill={CYAN} opacity="0.14" />}
          {forecastLinePts.length > 1 && (
            <polyline
              points={forecastLinePts.map((p) => `${xOf(p.date)},${yOf(p.value)}`).join(" ")}
              fill="none"
              stroke={CYAN}
              strokeWidth="2.2"
              strokeDasharray="6 4"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {/* Scrub crosshair */}
          {activePoint && (
            <line
              x1={xOf(activePoint.date)}
              y1={padT}
              x2={xOf(activePoint.date)}
              y2={padT + plotH}
              stroke={activePoint.kind === "forecast" ? CYAN : LIME}
              strokeWidth="1"
              strokeDasharray="3 3"
              opacity="0.6"
            />
          )}

          {/* Actual data dots */}
          {actualPts.map((p, i) => {
            const isSel = selected === i;
            const isBest = i === bestActualIdx && actualPts.length > 1;
            const r = isSel ? 5.5 : isBest ? 4.2 : (actualPts.length > 45 ? 1.8 : 3.2);
            return (
              <circle
                key={`a-${i}`}
                cx={xOf(p.date)}
                cy={yOf(p.value)}
                r={r}
                fill={isSel ? "#0a0a0a" : isBest ? GOLD : LIME}
                stroke={isSel ? LIME : isBest ? "#0a0a0a" : "none"}
                strokeWidth={isSel ? 2.5 : isBest ? 1 : 0}
              />
            );
          })}

          {/* Forecast dots */}
          {futurePts.map((p, idx) => {
            const combIdx = actualPts.length + idx;
            const isSel = selected === combIdx;
            const isEnd = idx === futurePts.length - 1;
            return (
              <circle
                key={`f-${idx}`}
                cx={xOf(p.date)}
                cy={yOf(p.value)}
                r={isSel ? 5.5 : isEnd ? 4.5 : 2.5}
                fill={isSel ? "#0a0a0a" : CYAN}
                stroke={CYAN}
                strokeWidth={isSel ? 2.5 : isEnd ? 1.5 : 0}
              />
            );
          })}
        </svg>
      )}
    </div>
  );
}

// 12-week weekly working volume bar chart with tap-to-inspect.
function WeeklyVolumeChart({ weeklyBars }) {
  const [selIdx, setSelIdx] = useState(null);
  const maxVol = Math.max(1, ...weeklyBars.map((b) => b.volume));
  const peakIdx = weeklyBars.reduce((best, b, i) => (b.volume > weeklyBars[best].volume ? i : best), 0);
  const active = selIdx != null ? weeklyBars[selIdx] : weeklyBars[weeklyBars.length - 1];

  return (
    <div style={{ background: "#181818", border: "1px solid #323232", borderRadius: 10, padding: "14px 16px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 10, gap: 8 }}>
        <div>
          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1 }}>12-WEEK VOLUME</div>
          <div style={{ fontSize: 18, fontWeight: 900, color: "#f0f0f0", marginTop: 2 }}>
            {active.volume > 0 ? `${fmtVol(active.volume)} lb` : "0 lb"}
            <span style={{ fontSize: 11, fontFamily: "monospace", color: "#888", fontWeight: 500, marginLeft: 8 }}>
              {active.workouts} workout{active.workouts === 1 ? "" : "s"} · {active.sets} sets
            </span>
          </div>
        </div>
        <div style={{ fontSize: 10, color: "#707070", fontFamily: "monospace" }}>
          wk of {fmtShortDate(active.weekStart)}
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "flex-end", gap: 5, height: 104, paddingTop: 10 }}>
        {weeklyBars.map((b, i) => {
          const pct = b.volume > 0 ? Math.max(8, Math.round((b.volume / maxVol) * 100)) : 3;
          const isSelected = selIdx === i || (selIdx == null && i === weeklyBars.length - 1);
          const isPeak = i === peakIdx && b.volume > 0;
          const barColor = b.volume === 0 ? "#242424" : isSelected ? LIME : isPeak ? "#9fc435" : "#445222";
          return (
            <button
              key={b.weekStart}
              onClick={() => setSelIdx(i)}
              title={`Week of ${new Date(b.weekStart).toLocaleDateString()}: ${b.volume.toLocaleString()} lb (${b.workouts} sessions)`}
              style={{
                flex: 1,
                height: "100%",
                padding: 0,
                border: "none",
                background: "transparent",
                display: "flex",
                flexDirection: "column",
                justifyContent: "flex-end",
                alignItems: "center",
                gap: 4,
                cursor: "pointer",
              }}
            >
              <div style={{
                width: "100%",
                height: `${pct}%`,
                background: barColor,
                borderRadius: "4px 4px 2px 2px",
                transition: "height 0.2s, background 0.15s",
                border: isSelected ? `1px solid ${LIME}` : "1px solid transparent",
              }} />
              <span style={{ fontSize: 8.5, fontFamily: "monospace", color: isSelected ? LIME : "#666" }}>
                {i % 3 === 0 || i === weeklyBars.length - 1 ? fmtShortDate(b.weekStart) : "·"}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default function DashboardView({ history, exerciseList, onOpenExercise }) {
  const [horizonWeeks, setHorizonWeeks] = useState(12);
  const [metric, setMetric] = useState("e1rm");
  const [selectedName, setSelectedName] = useState(null);
  const [cardFilter, setCardFilter] = useState("all"); // all | climbing | attention | major
  const [search, setSearch] = useState("");
  const [showMethod, setShowMethod] = useState(false);
  const heroRef = useRef(null);

  const dash = useMemo(
    () => buildDashboardData(history, exerciseList, horizonWeeks),
    [history, exerciseList, horizonWeeks]
  );

  // Pick a smart default exercise (first logged Major Lift, else most-logged exercise).
  const activeExerciseName = useMemo(() => {
    if (selectedName && dash.exercises.some((e) => e.name === selectedName)) return selectedName;
    const majorLogged = dash.majorLifts.find((m) => m.sessions > 0);
    if (majorLogged && dash.exercises.some((e) => e.name === majorLogged.primaryName)) {
      return majorLogged.primaryName;
    }
    return dash.exercises[0]?.name || null;
  }, [selectedName, dash]);

  const activeExercise = useMemo(
    () => dash.exercises.find((e) => e.name === activeExerciseName) || null,
    [dash.exercises, activeExerciseName]
  );

  const activeProjection = useMemo(() => {
    if (!activeExercise) return null;
    return projectStrength(activeExercise.series, metric, horizonWeeks);
  }, [activeExercise, metric, horizonWeeks]);

  // Quick-select pills: up to 6 top exercises (prioritizing logged Major Lifts).
  const quickPills = useMemo(() => {
    const names = [];
    dash.majorLifts.forEach((m) => {
      if (m.sessions > 0 && dash.exercises.some((e) => e.name === m.primaryName) && !names.includes(m.primaryName)) {
        names.push(m.primaryName);
      }
    });
    for (const ex of dash.exercises) {
      if (names.length >= 6) break;
      if (!names.includes(ex.name)) names.push(ex.name);
    }
    return names;
  }, [dash]);

  const majorNameSet = useMemo(() => {
    const set = new Set();
    dash.majorLifts.forEach((m) => m.names.forEach((n) => set.add(n)));
    return set;
  }, [dash.majorLifts]);

  const filteredExercises = useMemo(() => {
    const q = search.trim().toLowerCase();
    return dash.exercises.filter((ex) => {
      if (q && !ex.name.toLowerCase().includes(q)) return false;
      if (cardFilter === "climbing") return ex.projection.trend === "climbing" || ex.projection.trend === "steady";
      if (cardFilter === "attention") return ex.projection.trend === "plateau" || ex.projection.trend === "dip";
      if (cardFilter === "major") return majorNameSet.has(ex.name);
      return true;
    });
  }, [dash.exercises, cardFilter, search, majorNameSet]);

  const selectForChart = (name) => {
    setSelectedName(name);
    heroRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // Volume balance split across categories (last 30d).
  const catTotal30d = Object.values(dash.volByCategory).reduce((a, b) => a + b, 0);

  if (dash.totalWorkouts === 0) {
    return (
      <div>
        <div style={{ fontSize: 22, fontWeight: 900, letterSpacing: 2, marginBottom: 6 }}>DASHBOARD</div>
        <div style={{ background: "#181818", border: "1px solid #323232", borderRadius: 12, padding: "36px 20px", textAlign: "center" }}>
          <div style={{ fontSize: 16, fontWeight: 800, color: LIME, marginBottom: 8 }}>NO WORKOUT DATA YET</div>
          <div style={{ fontSize: 12, color: "#909090", fontFamily: "monospace", lineHeight: 1.7, maxWidth: 420, margin: "0 auto" }}>
            Log workouts or import your history (CSV in History tab) to see strength curves, 1RM estimates, and projected gains across your lifts.
          </div>
        </div>
      </div>
    );
  }

  const trendMeta = activeProjection ? (TREND_META[activeProjection.trend] || TREND_META.insufficient) : TREND_META.insufficient;

  return (
    <div>
      {/* Header + Global Forecast Horizon */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", flexWrap: "wrap", gap: 10, marginBottom: 16 }}>
        <div>
          <div style={{ fontSize: 22, fontWeight: 900, letterSpacing: 2 }}>DASHBOARD</div>
          <div style={{ fontSize: 11, color: "#787878", fontFamily: "monospace", marginTop: 2 }}>
            strength trajectory, projected gains &amp; personal records
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 9, color: "#787878", fontFamily: "monospace", letterSpacing: 1 }}>FORECAST</span>
          <div style={{ display: "flex", gap: 3, background: "#161616", border: "1px solid #2e2e2e", borderRadius: 7, padding: 3 }}>
            {PROJECTION_HORIZONS.map((w) => (
              <button
                key={w}
                onClick={() => setHorizonWeeks(w)}
                style={{
                  padding: "4px 9px",
                  borderRadius: 5,
                  border: "none",
                  background: horizonWeeks === w ? CYAN : "transparent",
                  color: horizonWeeks === w ? "#0a0a0a" : "#909090",
                  fontFamily: "monospace",
                  fontSize: 10,
                  fontWeight: 800,
                  cursor: "pointer",
                }}
              >
                +{w}W
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Top 4 KPI Tiles */}
      <div className="dash-kpis" style={{ marginBottom: 16 }}>
        <div style={{ background: "#181818", border: "1px solid #323232", borderTop: `2px solid ${CYAN}`, borderRadius: 10, padding: "12px 14px" }}>
          <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace", letterSpacing: 1 }}>
            {dash.big3.count === 3 ? "BIG 3 EST. TOTAL" : `BIG 3 EST. (${dash.big3.count}/3)`}
          </div>
          <div style={{ fontSize: 24, fontWeight: 900, color: "#f0f0f0", marginTop: 4 }}>
            {dash.big3.current > 0 ? `${dash.big3.current.toLocaleString()}lb` : "—"}
          </div>
          <div style={{ fontSize: 10, fontFamily: "monospace", marginTop: 3, color: dash.big3.hasProjection ? CYAN : "#6f6f6f" }}>
            {dash.big3.hasProjection
              ? `→ ${dash.big3.projected.toLocaleString()}lb (${fmtSigned(dash.big3.delta, "")}) in ${horizonWeeks}w`
              : "Log Squat, Bench & Deadlift"}
          </div>
        </div>

        <div style={{ background: "#181818", border: "1px solid #323232", borderTop: `2px solid ${LIME}`, borderRadius: 10, padding: "12px 14px" }}>
          <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace", letterSpacing: 1 }}>30-DAY VOLUME</div>
          <div style={{ fontSize: 24, fontWeight: 900, color: LIME, marginTop: 4 }}>
            {fmtVol(dash.volume30d)}<span style={{ fontSize: 13, fontWeight: 700, marginLeft: 2 }}>lb</span>
          </div>
          <div style={{ fontSize: 10, fontFamily: "monospace", marginTop: 3, color: dash.volume30dPct == null ? "#6f6f6f" : dash.volume30dPct >= 0 ? LIME : CORAL }}>
            {dash.volume30dPct != null
              ? `${dash.volume30dPct >= 0 ? "+" : ""}${dash.volume30dPct}% vs prior 30d`
              : `${fmtVol(dash.totalVolume)}lb all-time`}
          </div>
        </div>

        <div style={{ background: "#181818", border: "1px solid #323232", borderTop: "2px solid #7eb8f7", borderRadius: 10, padding: "12px 14px" }}>
          <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace", letterSpacing: 1 }}>CADENCE (30D)</div>
          <div style={{ fontSize: 24, fontWeight: 900, color: "#f0f0f0", marginTop: 4 }}>
            {dash.weeklyAvg30d}<span style={{ fontSize: 12, color: "#888", fontWeight: 600 }}> /wk</span>
          </div>
          <div style={{ fontSize: 10, color: "#787878", fontFamily: "monospace", marginTop: 3 }}>
            {dash.workouts30d} in 30d · {dash.totalWorkouts} total
          </div>
        </div>

        <div style={{ background: "#181818", border: "1px solid #323232", borderTop: `2px solid ${GOLD}`, borderRadius: 10, padding: "12px 14px" }}>
          <div style={{ fontSize: 9, color: "#808080", fontFamily: "monospace", letterSpacing: 1 }}>CONSISTENCY</div>
          <div style={{ fontSize: 24, fontWeight: 900, color: GOLD, marginTop: 4 }}>
            {dash.activeWeekStreak}<span style={{ fontSize: 12, color: "#b5a055", fontWeight: 700 }}> wk streak</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 3, marginTop: 6 }}>
            {dash.weeklyBars.map((b) => (
              <span
                key={b.weekStart}
                title={`Week of ${fmtShortDate(b.weekStart)}: ${b.workouts} workouts`}
                style={{
                  flex: 1,
                  height: 5,
                  borderRadius: 2,
                  background: b.workouts >= 3 ? LIME : b.workouts > 0 ? "#7a962a" : "#282828",
                }}
              />
            ))}
          </div>
        </div>
      </div>

      {/* Hero Strength Trajectory & Projection Panel */}
      {activeExercise && activeProjection && (
        <div ref={heroRef} style={{ background: "#181818", border: "1px solid #353535", borderRadius: 12, padding: "16px 16px 14px", marginBottom: 16 }}>
          {/* Exercise selector + Metric toggle */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ width: 9, height: 9, borderRadius: 3, background: CATEGORY_COLORS[activeExercise.category] || "#9a9a9a" }} />
              <span style={{ fontSize: 18, fontWeight: 900, color: "#f2f2f2", letterSpacing: 0.5 }}>{activeExercise.name}</span>
              <span style={{ fontSize: 9.5, fontFamily: "monospace", fontWeight: 800, color: trendMeta.color, background: trendMeta.bg, padding: "3px 7px", borderRadius: 4, letterSpacing: 0.5 }}>
                {trendMeta.label}
              </span>
            </div>
            <button
              onClick={() => onOpenExercise(activeExercise.name)}
              style={{ background: "none", border: "1px solid #383838", borderRadius: 6, color: "#b0b0b0", cursor: "pointer", padding: "5px 10px", fontFamily: "monospace", fontSize: 10, fontWeight: 700 }}
            >
              FULL HISTORY ›
            </button>
          </div>

          {/* Quick-pick exercise pills + dropdown for all exercises */}
          <div style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center", marginBottom: 10 }}>
            {quickPills.map((nm) => (
              <button
                key={nm}
                onClick={() => setSelectedName(nm)}
                style={{
                  padding: "5px 10px",
                  borderRadius: 6,
                  border: `1px solid ${nm === activeExercise.name ? LIME : "#303030"}`,
                  background: nm === activeExercise.name ? "rgba(200,245,66,0.12)" : "#141414",
                  color: nm === activeExercise.name ? LIME : "#9a9a9a",
                  fontFamily: "monospace",
                  fontSize: 10.5,
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                {nm}
              </button>
            ))}
            {dash.exercises.length > quickPills.length && (
              <select
                aria-label="Choose any exercise"
                value={activeExercise.name}
                onChange={(e) => setSelectedName(e.target.value)}
                style={{
                  background: "#141414",
                  border: "1px solid #383838",
                  borderRadius: 6,
                  color: "#d0d0d0",
                  fontFamily: "monospace",
                  fontSize: 10.5,
                  padding: "5px 8px",
                  cursor: "pointer",
                }}
              >
                {dash.exercises.map((e) => (
                  <option key={e.name} value={e.name}>
                    {e.name} ({e.sessions})
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Metric switcher */}
          <div style={{ display: "flex", gap: 5, marginBottom: 12 }}>
            {METRICS.map(([key, label]) => (
              <button
                key={key}
                onClick={() => setMetric(key)}
                style={{
                  flex: 1,
                  padding: "6px 8px",
                  borderRadius: 6,
                  border: `1px solid ${metric === key ? LIME : "#2e2e2e"}`,
                  background: metric === key ? "rgba(200,245,66,0.1)" : "#141414",
                  color: metric === key ? LIME : "#888",
                  fontFamily: "monospace",
                  fontSize: 10,
                  fontWeight: 700,
                  cursor: "pointer",
                  letterSpacing: 1,
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Interactive SVG Chart */}
          <StrengthForecastChart
            key={`${activeExercise.name}-${metric}-${horizonWeeks}`}
            exerciseName={activeExercise.name}
            series={activeExercise.series}
            projection={activeProjection}
            metric={metric}
            horizonWeeks={horizonWeeks}
          />

          {/* 4-Tile Forecast Readout under Chart */}
          {activeProjection.hasEnoughData ? (
            <div className="dash-kpis" style={{ marginTop: 12 }}>
              <div style={{ background: "#141414", border: "1px solid #2b2b2b", borderRadius: 8, padding: "10px 12px" }}>
                <div style={{ fontSize: 9, color: "#787878", fontFamily: "monospace", letterSpacing: 1 }}>
                  CURRENT {metric === "e1rm" ? "EST. 1RM" : metric === "heaviest" ? "HEAVIEST" : "VOLUME"}
                </div>
                <div style={{ fontSize: 20, fontWeight: 900, color: LIME, marginTop: 3 }}>
                  {metric === "volume" ? `${fmtVol(activeProjection.current)}lb` : `${activeProjection.current}lb`}
                </div>
                <div style={{ fontSize: 9.5, color: "#787878", fontFamily: "monospace", marginTop: 2 }}>
                  {activeProjection.recentDelta30d != null
                    ? `${fmtSigned(activeProjection.recentDelta30d)} last 30d`
                    : `best ${metric === "volume" ? fmtVol(activeProjection.allTimeBest) : activeProjection.allTimeBest}lb`}
                </div>
              </div>

              <div style={{ background: "#141414", border: "1px solid #2b2b2b", borderRadius: 8, padding: "10px 12px" }}>
                <div style={{ fontSize: 9, color: "#787878", fontFamily: "monospace", letterSpacing: 1 }}>GAIN RATE</div>
                <div style={{ fontSize: 20, fontWeight: 900, color: trendMeta.color, marginTop: 3 }}>
                  {fmtSigned(activeProjection.slopePerMonth, "")}<span style={{ fontSize: 11, fontWeight: 600 }}> lb/mo</span>
                </div>
                <div style={{ fontSize: 9.5, color: "#787878", fontFamily: "monospace", marginTop: 2 }}>
                  {fmtSigned(activeProjection.slopePerWeek, "lb/wk")} ({activeProjection.fitWindowCount} sessions)
                </div>
              </div>

              <div style={{ background: "#141414", border: `1px solid ${CYAN}44`, borderRadius: 8, padding: "10px 12px" }}>
                <div style={{ fontSize: 9, color: CYAN, fontFamily: "monospace", letterSpacing: 1 }}>PROJECTED +{horizonWeeks}W</div>
                <div style={{ fontSize: 20, fontWeight: 900, color: CYAN, marginTop: 3 }}>
                  {metric === "volume" ? `${fmtVol(activeProjection.projected)}lb` : `${activeProjection.projected}lb`}
                  <span style={{ fontSize: 11, fontWeight: 700, marginLeft: 5 }}>
                    ({fmtSigned(activeProjection.deltaProjected, "")})
                  </span>
                </div>
                <div style={{ fontSize: 9.5, color: "#787878", fontFamily: "monospace", marginTop: 2 }}>
                  range {metric === "volume"
                    ? `${fmtVol(activeProjection.low)}–${fmtVol(activeProjection.high)}lb`
                    : `${activeProjection.low}–${activeProjection.high}lb`}
                </div>
              </div>

              <div style={{ background: "#141414", border: "1px solid #2b2b2b", borderRadius: 8, padding: "10px 12px" }}>
                <div style={{ fontSize: 9, color: "#787878", fontFamily: "monospace", letterSpacing: 1 }}>NEXT MILESTONE</div>
                <div style={{ fontSize: 20, fontWeight: 900, color: GOLD, marginTop: 3 }}>
                  {activeProjection.nextMilestone ? `${activeProjection.nextMilestone.target}lb` : "—"}
                </div>
                <div style={{ fontSize: 9.5, color: "#787878", fontFamily: "monospace", marginTop: 2 }}>
                  {activeProjection.nextMilestone?.etaWeeks
                    ? `~${activeProjection.nextMilestone.etaWeeks}w (${fmtMonthYear(activeProjection.nextMilestone.etaDate)})`
                    : metric === "volume"
                      ? "Switch to Est. 1RM"
                      : "Needs upward trend"}
                </div>
              </div>
            </div>
          ) : (
            <div style={{ marginTop: 10, padding: "10px 12px", background: "#141414", border: "1px dashed #333", borderRadius: 8, fontSize: 11, color: "#909090", fontFamily: "monospace" }}>
              {activeProjection.reason}
            </div>
          )}

          {/* Methodology disclosure toggle */}
          <div style={{ marginTop: 10 }}>
            <button
              onClick={() => setShowMethod((v) => !v)}
              style={{ background: "none", border: "none", padding: 0, color: "#686868", fontFamily: "monospace", fontSize: 10, cursor: "pointer" }}
            >
              {showMethod ? "▾ Hide projection model" : "▸ How are projections calculated?"}
            </button>
            {showMethod && (
              <div style={{ marginTop: 6, fontSize: 10.5, color: "#888", fontFamily: "monospace", lineHeight: 1.6, background: "#121212", border: "1px solid #262626", borderRadius: 6, padding: "8px 10px" }}>
                Working sets (warmups excluded) are normalized to <strong style={{ color: "#ccc" }}>Estimated 1RM</strong> via the Epley formula so 5×5, 3×8, and heavy singles compare cleanly. Recent sessions (60-day half-life) are fit with outlier-resistant regression so a single deload day won&apos;t skew your curve, then gently tapered past 4 weeks for realistic diminishing returns. The shaded band reflects your historical session-to-session variance.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Mid Two-Column Section: 12-Week Volume + Major Lifts PRs & Forecast */}
      <div className="dash-two-col" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <WeeklyVolumeChart weeklyBars={dash.weeklyBars} />

          {/* 30-Day Category Balance */}
          {catTotal30d > 0 && (
            <div style={{ background: "#181818", border: "1px solid #323232", borderRadius: 10, padding: "12px 16px" }}>
              <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 8 }}>30-DAY VOLUME SPLIT</div>
              <div style={{ display: "flex", height: 10, borderRadius: 5, overflow: "hidden", background: "#262626", marginBottom: 8 }}>
                {["Lower", "Upper", "Power", "Other"].map((cat) => {
                  const v = dash.volByCategory[cat] || 0;
                  if (!v) return null;
                  return (
                    <div
                      key={cat}
                      title={`${cat}: ${Math.round(v).toLocaleString()} lb (${Math.round((v / catTotal30d) * 100)}%)`}
                      style={{ width: `${(v / catTotal30d) * 100}%`, background: CATEGORY_COLORS[cat] }}
                    />
                  );
                })}
              </div>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontFamily: "monospace", fontSize: 10, color: "#9a9a9a" }}>
                {["Lower", "Upper", "Power", "Other"].map((cat) => {
                  const v = dash.volByCategory[cat] || 0;
                  if (!v) return null;
                  return (
                    <span key={cat}>
                      <span style={{ color: CATEGORY_COLORS[cat] }}>●</span> {cat} {Math.round((v / catTotal30d) * 100)}%
                    </span>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Major Lifts PRs & Forecast Board (upgrades the former Records tab) */}
        <div style={{ background: "#181818", border: "1px solid #323232", borderRadius: 10, padding: "14px 16px" }}>
          <div style={{ fontSize: 10, color: "#808080", fontFamily: "monospace", letterSpacing: 1, marginBottom: 10 }}>
            MAJOR LIFTS — RECORDS &amp; +{horizonWeeks}W FORECAST
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {dash.majorLifts.map((lift) => {
              const c = CATEGORY_COLORS[lift.category] || "#9a9a9a";
              const proj = lift.projection;
              return (
                <div
                  key={lift.label}
                  onClick={() => lift.sessions > 0 && selectForChart(lift.primaryName)}
                  style={{
                    background: "#131313",
                    border: `1px solid ${activeExerciseName === lift.primaryName ? LIME : "#2c2c2c"}`,
                    borderLeft: `3px solid ${c}`,
                    borderRadius: 8,
                    padding: "10px 12px",
                    cursor: lift.sessions > 0 ? "pointer" : "default",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                    <span style={{ fontSize: 14, fontWeight: 800, color: "#e8e8e8" }}>{lift.label}</span>
                    {proj.hasEnoughData ? (
                      <span style={{ fontSize: 11, fontFamily: "monospace", fontWeight: 700, color: CYAN }}>
                        e1RM {proj.current} → {proj.projected}lb ({fmtSigned(proj.deltaProjected, "")})
                      </span>
                    ) : lift.sessions > 0 ? (
                      <span style={{ fontSize: 10, fontFamily: "monospace", color: "#888" }}>e1RM {proj.current}lb</span>
                    ) : (
                      <span style={{ fontSize: 10, fontFamily: "monospace", color: "#555" }}>no sets yet</span>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 14, fontFamily: "monospace", fontSize: 10.5, color: "#8a8a8a", flexWrap: "wrap" }}>
                    <span>
                      1RM PR: <strong style={{ color: lift.heaviestSingle ? LIME : "#555" }}>
                        {lift.heaviestSingle ? `${lift.heaviestSingle.weight}lb` : "—"}
                      </strong>
                    </span>
                    <span>
                      5RM PR: <strong style={{ color: lift.topFive ? GOLD : "#555" }}>
                        {lift.topFive ? `${lift.topFive.weight}lb` : "—"}
                      </strong>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* All Tracked Exercises Progress & Forecast Grid */}
      <div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
          <div style={{ fontSize: 11, color: "#909090", fontFamily: "monospace", letterSpacing: 1 }}>
            EXERCISE FORECASTS ({filteredExercises.length})
          </div>
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {[
              ["all", "ALL"],
              ["major", "MAJOR"],
              ["climbing", "GAINING"],
              ["attention", "STALLED"],
            ].map(([k, lbl]) => (
              <button
                key={k}
                onClick={() => setCardFilter(k)}
                style={{
                  padding: "4px 9px",
                  borderRadius: 5,
                  border: `1px solid ${cardFilter === k ? LIME : "#303030"}`,
                  background: cardFilter === k ? "rgba(200,245,66,0.1)" : "#181818",
                  color: cardFilter === k ? LIME : "#888",
                  fontFamily: "monospace",
                  fontSize: 9.5,
                  fontWeight: 700,
                  cursor: "pointer",
                  letterSpacing: 0.5,
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {dash.exercises.length > 8 && (
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter exercises…"
            style={{
              width: "100%",
              background: "#141414",
              border: "1px solid #303030",
              borderRadius: 7,
              color: "#f0f0f0",
              fontFamily: "monospace",
              fontSize: 12,
              padding: "8px 12px",
              marginBottom: 10,
              outline: "none",
            }}
          />
        )}

        {filteredExercises.length === 0 ? (
          <div style={{ textAlign: "center", color: "#707070", padding: "28px 0", fontFamily: "monospace", fontSize: 11, background: "#161616", border: "1px solid #2b2b2b", borderRadius: 10 }}>
            NO EXERCISES MATCH THIS FILTER
          </div>
        ) : (
          <div className="dash-grid">
            {filteredExercises.map((ex) => {
              const c = CATEGORY_COLORS[ex.category] || "#9a9a9a";
              const proj = ex.projection;
              const tm = TREND_META[proj.trend] || TREND_META.insufficient;
              const isSelected = ex.name === activeExerciseName;
              return (
                <div
                  key={ex.name}
                  onClick={() => selectForChart(ex.name)}
                  style={{
                    background: isSelected ? "rgba(200,245,66,0.04)" : "#181818",
                    border: `1px solid ${isSelected ? LIME : "#303030"}`,
                    borderLeft: `3px solid ${c}`,
                    borderRadius: 10,
                    padding: "12px 14px",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 800, color: "#e8e8e8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {ex.name}
                      </div>
                      <div style={{ fontSize: 9.5, color: "#707070", fontFamily: "monospace", marginTop: 2 }}>
                        {ex.sessions} session{ex.sessions === 1 ? "" : "s"} · {daysAgoLabel(ex.lastDate)}
                      </div>
                    </div>
                    <MiniSparkline series={ex.series} projection={proj} />
                  </div>

                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
                    <div>
                      <span style={{ fontSize: 17, fontWeight: 900, color: LIME }}>{proj.current}lb</span>
                      <span style={{ fontSize: 9.5, color: "#707070", fontFamily: "monospace", marginLeft: 4 }}>e1RM</span>
                      {proj.hasEnoughData && (
                        <span style={{ fontSize: 11.5, fontFamily: "monospace", fontWeight: 700, color: CYAN, marginLeft: 8 }}>
                          → {proj.projected}lb ({fmtSigned(proj.deltaProjected, "")})
                        </span>
                      )}
                    </div>
                    <span style={{ fontSize: 9, fontFamily: "monospace", fontWeight: 700, color: tm.color, background: tm.bg, padding: "2px 6px", borderRadius: 4 }}>
                      {proj.hasEnoughData ? `${fmtSigned(proj.slopePerMonth, "")}/mo` : "1+ WK NEEDED"}
                    </span>
                  </div>

                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderTop: "1px solid #262626", paddingTop: 7 }}>
                    <div style={{ fontSize: 9.5, color: "#787878", fontFamily: "monospace" }}>
                      PR {ex.heaviestSingle ? `${ex.heaviestSingle.weight}lb` : "—"}
                      {ex.topFive ? ` · 5RM ${ex.topFive.weight}lb` : ""}
                      {proj.nextMilestone?.etaWeeks ? ` · ★${proj.nextMilestone.target} in ~${proj.nextMilestone.etaWeeks}w` : ""}
                    </div>
                    <button
                      onClick={(e) => { e.stopPropagation(); onOpenExercise(ex.name); }}
                      style={{ background: "none", border: "none", padding: "2px 4px", color: "#9a9a9a", fontFamily: "monospace", fontSize: 10, fontWeight: 700, cursor: "pointer" }}
                    >
                      DETAILS ›
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
