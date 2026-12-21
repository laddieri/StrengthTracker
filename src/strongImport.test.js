import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  autoMapExerciseName,
  parseStrongDate,
  parseStrongCsv,
  buildImportSessions,
} from "./strongImport.js";

describe("strongImport helpers", () => {
  it("maps Strong exercise names onto StrengthTracker library names", () => {
    assert.equal(autoMapExerciseName("Squat (Barbell)"), "Squat");
    assert.equal(autoMapExerciseName("Bench Press (Barbell)"), "Bench Press");
    assert.equal(autoMapExerciseName("Deadlift (Barbell)"), "Deadlift");
    assert.equal(autoMapExerciseName("Overhead Press (Barbell)"), "Overhead Press");
    assert.equal(autoMapExerciseName("Strict Military Press (Barbell)"), "Overhead Press");
    assert.equal(autoMapExerciseName("Chin Up"), "Chin-Up");
    assert.equal(autoMapExerciseName("Bicep Curl (Barbell)"), "Barbell Curl");
    assert.equal(autoMapExerciseName("Skullcrusher (Barbell)"), "Skull Crusher");
    assert.equal(autoMapExerciseName("Bench Press - Close Grip (Barbell)"), "Close-Grip Bench Press");
    assert.equal(autoMapExerciseName("EZ Bar French Press"), "EZ Bar French Press");
  });

  it("parses dates with explicit timezone offsets from the Timezone column", () => {
    const edt = parseStrongDate("2023-05-02 05:17:11", "America/New_York (-04:00)");
    assert.equal(edt, Date.parse("2023-05-02T05:17:11-04:00"));

    const estDevice = parseStrongDate("2024-01-15 05:59:24", "America/New_York (-05:00) [device]");
    assert.equal(estDevice, Date.parse("2024-01-15T05:59:24-05:00"));
  });

  it("parses newer comma-delimited Strong CSV format (Workout/Exercise/Set/Timezone)", () => {
    const csv = [
      "Date,Timezone,Workout,Workout Duration (s),Group,Exercise,Set,Weight (lb),Reps,RPE,Distance (ft),Duration (s),Rest Timer (s),Workout Notes,Exercise Notes",
      "2023-05-02 05:17:11,America/New_York (-04:00),Workout A,3575,,Squat (Barbell),W,45,10,,,,,,",
      "2023-05-02 05:17:11,America/New_York (-04:00),Workout A,3575,,Squat (Barbell),1,197.5,5,,,,,,",
      "2023-05-02 05:17:11,America/New_York (-04:00),Workout A,3575,,Strict Military Press (Barbell),1,115,5,,,,,Great day,Beltless",
      "2023-05-02 05:17:11,America/New_York (-04:00),Workout A,3575,,Rowing (Machine),1,,, ,16404.2,1485,,,",
    ].join("\r\n");

    const parsed = parseStrongCsv(csv);
    assert.equal(parsed.summary.workouts, 1);
    assert.equal(parsed.summary.sets, 3);
    assert.equal(parsed.summary.exercises, 2);

    const mapping = {};
    Object.keys(parsed.exerciseCounts).forEach((k) => { mapping[k] = autoMapExerciseName(k); });
    const sessions = buildImportSessions(parsed, mapping);

    assert.equal(sessions.length, 1);
    const s = sessions[0];
    assert.equal(s.date, Date.parse("2023-05-02T05:17:11-04:00"));
    assert.equal(s.programName, "Workout A");
    assert.equal(s.dayLabel, "");
    assert.equal(s.imported, true);
    assert.equal(s.srcId, `strong:${s.date}:${s.date}`);
    assert.equal(s.notes, "Great day · Overhead Press: Beltless");
    assert.deepEqual(
      s.exercises.map((e) => e.name),
      ["Squat", "Overhead Press"]
    );
    assert.deepEqual(s.exercises[0].setsData, [
      { weight: 45, reps: 10, completed: true, warmup: true },
      { weight: 197.5, reps: 5, completed: true, warmup: false },
    ]);
    assert.equal(s.exercises[0].weight, 197.5);
    assert.equal(s.exercises[0].reps, 5);
  });

  it("still parses legacy semicolon-delimited Strong CSV format with kg conversion", () => {
    const csv = [
      "Workout #;Date;Workout Name;Duration;Exercise Name;Set Order;Weight (kg);Reps",
      "12;2023-06-01 07:00:00;Push Day;45m;Bench Press (Barbell);W;20;10",
      "12;2023-06-01 07:00:00;Push Day;45m;Bench Press (Barbell);1;100;5",
      "12;2023-06-01 07:00:00;Push Day;45m;Bench Press (Barbell);Rest Timer;;",
    ].join("\n");

    const parsed = parseStrongCsv(csv);
    assert.equal(parsed.summary.workouts, 1);
    assert.equal(parsed.summary.sets, 2);
    assert.equal(parsed.sets[1].weight, 220.5); // 100 kg -> 220.462 lb rounded to 0.25
    assert.equal(parsed.sets[0].setType, "warmup");
    assert.equal(parsed.sets[1].setType, "work");

    const sessions = buildImportSessions(parsed, { "Bench Press (Barbell)": "Bench Press" });
    assert.equal(sessions[0].srcId.startsWith("strong:12:"), true);
  });
});
