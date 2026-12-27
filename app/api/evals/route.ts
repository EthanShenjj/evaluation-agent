import { expertActions, expertCommand, expertQuery } from "../../../lib/expert-store";
import { ExpertConflict } from "../../../lib/expert-tasks";
import {
  qualityActions,
  qualityQuery,
  qualityCommand,
  QualityConflict,
} from "../../../lib/quality-store";
import { connection as officialConnection, disconnect } from "../../../lib/workbuddy/oauth";
import { health } from "../../../lib/workbuddy/access";
import { online } from "../../../lib/workbuddy/desktop";
import { deviceAction } from "../../../lib/workbuddy/devices";
import { reconcile } from "../../../lib/workbuddy/attempts";
import { refSchema } from "../../../lib/workbuddy/contracts";
import { previewTrajectory } from "../../../lib/trajectory-preview";
import { issueCoverage } from "../../../lib/issue-coverage";
import {
  verificationCommand,
  verificationActions,
  verifications,
} from "../../../lib/issue-verifications";
import { issueQuery, issueCommand, issueActions, IssueConflict } from "../../../lib/issues";
import { z } from "zod";
import { checkCommand, checkQuery } from "../../../lib/gate-checks";
import { GateConflict, gateActions, gateCommand, gateQuery } from "../../../lib/gates";
import {
  calibrationQuery,
  calibrationCommand,
  calibrationActions,
  CalibrationConflict,
} from "../../../lib/calibrations";
import { scheduleFeed, scheduleCommand } from "../../../lib/schedules";
import { historyPage } from "../../../lib/plan-history";
import { datasetById } from "../../../lib/storage";
import { jobs, jobCommand } from "../../../lib/jobs";
import { load, mutate, openProject } from "../../../lib/store";
import { traceKey, traceQuery } from "../../../lib/trace-store";
import { difyConnections, difyCommand } from "../../../lib/dify";

import { AutoError } from "../../../lib/workbuddy/official";
function failure(e: unknown) {
  if (e instanceof AutoError) return { error: e.message, status: 409 };
  if (
    e instanceof ExpertConflict ||
    e instanceof QualityConflict ||
    e instanceof IssueConflict ||
    e instanceof GateConflict ||
    e instanceof CalibrationConflict
  )
    return { error: e.message, status: 409 };
  if (e instanceof z.ZodError) {
    const issue = e.issues[0],
      field = issue.path.join(".");
    return {
      error: field.includes("apiKey") ? "API Key 格式不正确" : field + " " + issue.message,
      status: 400,
    };
  }
  if (e instanceof Error && !("code" in e) && !(e instanceof SyntaxError))
    return { error: e.message, status: 400 };
  return {
    error: "本地存储不可用，请检查 PostgreSQL 和对象存储，或运行 npm run storage:up。",
    status: 500,
  };
}
async function respond(fn: () => unknown) {
  try {
    return Response.json(await fn(), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    const { error, status } = failure(e);
    return Response.json({ error }, { status });
  }
}
function local(req: Request) {
  const host = req.headers.get("host") ?? "";
  const origin = req.headers.get("origin");
  return (
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) &&
    (!origin || origin === "http://" + host || origin === "https://" + host) &&
    !["cross-site", "same-site"].includes(req.headers.get("sec-fetch-site") ?? "")
  );
}
const forbidden = () => Response.json({ error: "仅接受本机同源请求" }, { status: 403 });
export function GET(req: Request) {
  if (!local(req)) return forbidden();
  const p = new URL(req.url).searchParams;
  if (p.get("view")?.startsWith("expert"))
    return respond(async () => expertQuery(await openProject(p.get("space")), p));
  if (p.get("view")?.startsWith("quality"))
    return respond(async () => qualityQuery(await openProject(p.get("space")), p));
  if (p.get("view") === "issueCoverage")
    return respond(async () => issueCoverage(await openProject(p.get("space")), p.get("id")));
  if (p.get("view") === "issueVerification")
    return respond(async () => verifications(await openProject(p.get("space")), p.get("id")));
  if (p.get("view")?.startsWith("issue"))
    return respond(async () => issueQuery(await openProject(p.get("space")), p));
  if (p.get("view") === "dify")
    return respond(async () => difyConnections(await openProject(p.get("space"))));
  if (p.get("view") === "traces" || p.get("view") === "traceKey")
    return respond(async () => traceQuery((await openProject(p.get("space"))).id, p));
  if (p.get("view") === "gateChecks" || p.get("view") === "gateCheck")
    return respond(async () => checkQuery(await openProject(p.get("space")), p));
  if (p.get("view")?.startsWith("gate"))
    return respond(async () => gateQuery(await openProject(p.get("space")), p));
  if (p.get("view")?.startsWith("calibration"))
    return respond(async () => calibrationQuery(await openProject(p.get("space")), p));
  if (p.get("view") === "history")
    return respond(async () =>
      historyPage(await openProject(p.get("space")), p.get("id"), p.get("before")),
    );
  if (p.get("view") === "schedules")
    return respond(async () => scheduleFeed(await openProject(p.get("space"))));
  if (p.get("view") === "dataset")
    return respond(async () => {
      const project = await openProject(p.get("space"));
      const dataset = await datasetById(project.id, p.get("id") ?? "");
      if (!dataset) throw Error("评测集不存在");
      return dataset;
    });
  if (p.get("view") === "jobs")
    return respond(async () => jobs(await openProject(p.get("space")), p.get("id")));
  return respond(() => load(p.get("space"), p.get("id"), p.get("view"), p.get("index")));
}
export async function POST(req: Request) {
  if (!local(req) || !req.headers.get("content-type")?.startsWith("application/json"))
    return forbidden();
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024)
    return Response.json({ error: "请求不能超过 4 MB" }, { status: 413 });
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "JSON 格式错误" }, { status: 400 });
  }
  const space = new URL(req.url).searchParams.get("space");
  if (expertActions.includes(body?.type))
    return respond(async () => expertCommand(await openProject(space), body));
  if (["workbuddyStatus", "workbuddyDisconnect", "workbuddyOnline"].includes(body?.type))
    return respond(async () => {
      const p = await openProject(space);
      const id = z.uuid().parse(body.id);
      const c = await officialConnection(p, id);
      if (body.type === "workbuddyDisconnect") await disconnect(p, id);
      return {
        ...(await health(p, c)),
        online: body.type === "workbuddyOnline" ? await online(p, c) : undefined,
      };
    });
  if (["workbuddyPair", "workbuddyProbe", "workbuddyRevoke"].includes(body?.type))
    return respond(async () =>
      deviceAction(await openProject(space), body, Number(new URL(req.url).port || 80)),
    );
  if (body?.type === "workbuddyResolve")
    return respond(async () =>
      reconcile(
        await openProject(space),
        refSchema.parse(body.ref),
        z.enum(["ack", "extend"]).parse(body.action),
      ),
    );
  if (body?.type === "previewTrajectory")
    return respond(async () => previewTrajectory((await openProject(space)).id, body));
  if (qualityActions.includes(body?.type))
    return respond(async () => qualityCommand(await openProject(space), body));
  if (verificationActions.includes(body?.type))
    return respond(async () => verificationCommand(await openProject(space), body));
  if (issueActions.includes(body?.type))
    return respond(async () => issueCommand(await openProject(space), body));
  if (body?.type === "dify")
    return respond(async () => difyCommand(await openProject(space), body));
  if (body?.type === "traceKey")
    return respond(async () => traceKey((await openProject(space)).id, body));
  if (body?.type === "runGate" || body?.type === "verifyGate")
    return respond(async () => checkCommand(await openProject(space), body));
  if (gateActions.includes(body?.type))
    return respond(async () => gateCommand(await openProject(space), body));
  if (calibrationActions.includes(body?.type))
    return respond(async () => calibrationCommand(await openProject(space), body));
  if (["schedule", "scheduleAction", "readNotice"].includes(body?.type))
    return respond(async () => scheduleCommand(await openProject(space), body));
  if (body?.type === "enqueue" || body?.type === "job")
    return respond(async () => jobCommand(await openProject(space), body));
  if (
    req.headers.get("accept") === "application/x-ndjson" &&
    ["run", "batch", "retry"].includes(body?.type)
  ) {
    const controller = new AbortController(),
      signal = AbortSignal.any([req.signal, controller.signal]);
    const stream = new ReadableStream({
      async start(output) {
        const send = (value: unknown) => {
          if (!signal.aborted)
            output.enqueue(new TextEncoder().encode(JSON.stringify(value) + "\n"));
        };
        try {
          const result = await mutate(space, body, signal, (_done, _total, event) => send(event));
          send(result);
        } catch (e) {
          send(failure(e));
        } finally {
          if (!controller.signal.aborted) output.close();
        }
      },
      cancel() {
        controller.abort();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  }
  return respond(async () => {
    const result = await mutate(space, body, req.signal);
    // Older clients expect the complete report after a review.
    if (body?.type === "review" && new URL(req.url).searchParams.get("view") !== "index")
      return { run: await load(space, body.id) };
    return result;
  });
}
