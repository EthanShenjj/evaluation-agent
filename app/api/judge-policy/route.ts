import { z } from "zod";
import { local } from "../../../lib/local-request";
import { getJudgePolicy, saveJudgePolicy } from "../../../lib/judge-policy";
import { openProject } from "../../../lib/store";
import { storage } from "../../../lib/storage";

async function handle(req: Request, saving: boolean) {
  if (!local(req) || (saving && !req.headers.get("content-type")?.startsWith("application/json")))
    return Response.json({ error: "仅接受本机同源请求" }, { status: 403 });
  try {
    const p = await openProject(new URL(req.url).searchParams.get("space"));
    const { db } = storage();
    if (saving) {
      const raw = await req.text();
      if (Buffer.byteLength(raw) > 4096)
        return Response.json({ error: "配置过大" }, { status: 413 });
      const data = z
        .object({ revision: z.int().nonnegative(), policy: z.unknown() })
        .strict()
        .parse(JSON.parse(raw));
      await saveJudgePolicy(p, data.policy, data.revision);
    }
    const [policy, audit] = await Promise.all([
      getJudgePolicy(p.id),
      db.query(
        "SELECT recorded,detail FROM ek_judge_audit WHERE space=$1 ORDER BY seq DESC LIMIT 15",
        [p.id],
      ),
    ]);
    const { binding, space, ...publicPolicy } = policy;
    return Response.json(
      { policy: publicPolicy, audit: audit.rows },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const message =
      error instanceof Error &&
      !(error instanceof z.ZodError) &&
      !(error instanceof SyntaxError) &&
      !("code" in error)
        ? error.message
        : "请检查项目、存储服务和策略字段";
    return Response.json({ error: message }, { status: 400 });
  }
}
export const GET = (req: Request) => handle(req, false);
export const POST = (req: Request) => handle(req, true);
