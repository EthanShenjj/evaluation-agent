import { z } from "zod";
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

function failure(e: unknown) {
  if (e instanceof CalibrationConflict) return { error: e.message, status: 409 };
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
