// Synthetic, CPU-only benchmark. No database, Agent or model calls.
import { performance } from "node:perf_hooks";
import { grade, summarize } from "../lib/engine";
import { matchTrajectory } from "../lib/trajectory-match";
import { onlineEvidence } from "../lib/trajectory-evidence";
import { trajectorySchema } from "../lib/trajectory";
import { paired, sampleCase, sampleRecord, draftConstraints } from "../tests/fixtures/trajectory";

const config = trajectorySchema.parse({
  ...draftConstraints,
  clock: true,
  rules: [
    ...draftConstraints.rules,
    ...Array.from({ length: 8 }, (_, i) => ({
      kind: "count",
      id: "limit-" + i,
      target: { tool: "lookup-" + i },
      max: 25,
    })),
  ],
});
const small = paired(sampleRecord("test-A"));
while (small.spans.length < 101)
  small.spans.push({
    ...small.spans[1],
    spanId: String(small.spans.length + 10).padStart(16, "0"),
    name: "lookup-" + (small.spans.length % 8),
  });
const large = {
  ...small,
  spans: Array.from({ length: 1024 }, (_, i) => ({
    ...small.spans[1 + (i % 3)],
    spanId: (i + 1).toString(16).padStart(16, "0"),
    startMs: 500,
    endMs: 600,
  })),
};
function measure(trace: typeof small) {
  const times: number[] = [];
  for (let i = 0; i < 130; i++) {
    const start = performance.now();
    const result = matchTrajectory(config, onlineEvidence(trace, config, true));
    if (i >= 10) times.push(performance.now() - start);
    if (trace === small ? result.state !== "pass" : result.checks[0].code !== "MATCH_LIMIT")
      throw Error("unexpected result");
  }
  return Number(times.sort((a, b) => a - b)[Math.ceil(0.95 * times.length) - 1].toFixed(3));
}
const record = sampleRecord("test-A");
while (record.trace.length < 60)
  record.trace.push({
    tool: "lookup-" + (record.trace.length % 8),
    args: "",
    result: "",
    ok: true,
  });
const cases = Array.from({ length: 100 }, (_, i) => ({
  ...sampleCase,
  id: "C" + i,
  trajectory: { ...config, clock: undefined },
}));
function batch() {
  const start = performance.now();
  const trials = cases.flatMap((c) =>
    Array.from({ length: 5 }, (_, i) => grade(c, { ...record, caseId: c.id, attempt: i + 1 })),
  );
  if (summarize(trials).passed !== 500) throw Error("unexpected batch");
  return Number((performance.now() - start).toFixed(2));
}
batch();
for (let i = 1; i <= 3; i++)
  console.log({
    round: i,
    normalP95: measure(small),
    denseP95: measure(large),
    batchMs: batch(),
    peakRSSKiB: process.resourceUsage().maxRSS,
  });
