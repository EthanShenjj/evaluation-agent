import { setup } from "./remote";
import { health, certify } from "../../../lib/workbuddy/access";
import { connection } from "../../../lib/workbuddy/oauth";
import { jobCommand, jobs, drain } from "../../../lib/jobs";
import { load } from "../../../lib/store";
import type { Run } from "../../../lib/engine";
import type { TestContext } from "node:test";
import type { Dispatch } from "../../../lib/workbuddy/official";

export async function fixture(
  t: TestContext,
  cases: unknown[] = [{ id: "Q", input: "say OK", expected: { answer: "OK" } }],
  dispatch: Dispatch = "cloud_acp",
  k = 1,
) {
  const f = await setup(t, dispatch),
    { p, id, authorize, save } = f;
  await authorize();
  const c = await connection(p, id);
  const binding = (await health(p, c)).binding!;
  async function attest() {
    await certify(p, id, {
      account: binding.account,
      generation: binding.generation,
      capabilities:
        dispatch === "cloud_acp"
          ? ["text", "controlled", "native", "batch", "schedule"]
          : ["device"],
      evidence: {
        P1: "mock",
        P2: "mock",
        P3: "mock",
        P4: "mock",
        P5: "mock",
        P6: "mock",
        pilot: "mock",
      },
    });
  }
  if (dispatch === "cloud_acp") await attest();
  const agentId = await save("agent", {
    connectionId: id,
    name: "Eval",
    model: "m",
    version: "a1",
  });
  const datasetId = await save("dataset", { name: "fixture", cases });
  const data = {
    type: "run" as const,
    data: {
      agentId,
      datasetId,
      name: "trial",
      k,
      mode: "live" as const,
      automation: { dispatch, external: true as const, maxTurns: 8, maxTasks: k * cases.length },
    },
  };
  const enqueue = async () => (await jobCommand(p, { type: "enqueue", data })).job;
  const control = async (action: string) =>
    jobCommand(p, { type: "job", action, id: (await jobs(p))[0].id });
  const current = async () => (await jobs(p))[0];
  const report = async () => {
    await drain(p);
    const j = await current();
    if (j.state !== "completed") throw Error(JSON.stringify(j));
    return (await load("local", j.versions[0].reportId)) as Run;
  };
  return { ...f, attest, c, enqueue, control, current, report, data };
}
