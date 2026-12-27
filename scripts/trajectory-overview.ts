// Synthetic local benchmark. The fixture owns a fresh project and cleans it up.
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { draftPolicy } from "../tests/fixtures/quality-traces";
import { sampleRecord, paired, draftConstraints } from "../tests/fixtures/trajectory";
import { saveTraces } from "../lib/trace-store";
import { setup } from "../tests/fixtures/quality-project";
import { storage } from "../lib/storage";

async function main() {
  const { p, tick, get, activate, close } = await setup();
  try {
    const { id } = await activate({
      ...draftPolicy,
      rate: 100,
      trajectory: { ...draftConstraints, clock: true },
    });
    const seeds = Array.from({ length: 4 }, (_, i) => {
      const { traceId, spans } = paired(sampleRecord(i ? "test-A" : "test-B"), i + 1);
      return { traceId, spans: spans.map((s) => ({ ...s, version: "rc-" + i })) };
    });
    await saveTraces(p.id, seeds);
    await tick();
    // Only the dashboard's input rows are copied. Never synthesize operational results.
    await storage().db.query(
      `INSERT INTO ek_quality_samples(space,trace_id,version_id,version,at,source_rev,
          decision,q_facts,technical,updated,group_id)
       SELECT space,lpad(to_hex(i*4+right(version,1)::int+1),32,'0'),version_id,version,
          at-i*2000,1,decision,q_facts,technical,updated,group_id
       FROM ek_quality_samples,generate_series(1,24999) i WHERE space=$1`,
      [p.id],
    );
    await get("qualityOverview", { id });
    for (let round = 1; round <= 3; round++) {
      const times = [];
      for (let n = 0; n < 12; n++) {
        await pause(550);
        const start = performance.now();
        const x = await get("qualityOverview", { id });
        times.push(performance.now() - start);
        assert.equal(x.metrics.total, 100000);
        assert.equal(x.versions.length, 4);
        assert.equal(x.trajectory.pass, 75000);
        assert.equal(x.trajectory.missed, 25000);
        assert.equal(x.trajectory.rules[0].fail, 25000);
      }
      console.log({ round, ms: times.map(Math.round), p95: Math.round(Math.max(...times)) });
    }
    const subset = { id, version: "rc-0" };
    const only = await get("qualityOverview", subset);
    assert.equal(only.trajectory.fail, 25000);
    const page = await get("qualitySamples", { ...subset, rule: "draft-authorized" });
    assert.equal(page.rows.length, 30);
    for (const row of page.rows) {
      assert.equal(row.version, subset.version);
      assert.equal(row.decision.trajectory.state, "fail");
    }
    console.log("Version and rule drill-down passed");
  } finally {
    await close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
