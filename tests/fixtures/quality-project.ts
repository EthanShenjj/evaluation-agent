import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProject } from "../../lib/store";
import { qualityCommand, qualityQuery } from "../../lib/quality-store";
import { cleanupFixture } from "../cleanup";
import { draftPolicy, qualityTrace } from "./quality-traces";
import { saveTraces } from "../../lib/trace-store";
import { processQuality } from "../../lib/quality-worker";
import type { QualityPolicy } from "../../lib/quality";
export async function setup() {
  const dir = (process.env.EVAL_DATA_DIR = mkdtempSync(join(tmpdir(), "evalkit-storage-")));
  const p = await openProject("local");
  const send = (type: string, a: object = {}) => qualityCommand(p, { type, ...a }) as Promise<any>;
  const get = (view: string, a: Record<string, string> = {}) =>
    qualityQuery(p, new URLSearchParams({ view, ...a })) as Promise<any>;
  async function activate(
    config: QualityPolicy = { ...draftPolicy, rate: 100 },
    option: object = {},
  ) {
    const d = await send("saveQualityPolicy", { config });
    return send("activateQualityPolicy", { ...d, ...option });
  }
  async function ingest(n: number, send = false) {
    const t = qualityTrace(n, 0, send);
    const offset = Date.now() - 2000;
    const spans = t.spans.map((s) => ({
      ...s,
      startMs: s.startMs + offset,
      endMs: s.endMs! + offset,
    }));
    await saveTraces(p.id, [{ traceId: t.traceId, spans }]);
    return { ...t, spans };
  }
  const tick = () => processQuality(p, Date.now() + 31000);
  return {
    p,
    send,
    get,
    activate,
    ingest,
    tick,
    close: async () => {
      await cleanupFixture(dir);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
