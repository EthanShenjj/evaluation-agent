import { z } from "zod";
import { local } from "../../../lib/local-request";
import { listProjects, ProjectError, saveProject } from "../../../lib/projects";

async function projects(req: Request) {
  const reply = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  if (!local(req)) return reply({ error: "仅接受本机同源请求" }, 403);
  try {
    if (req.method === "GET") return reply({ projects: await listProjects() });
    if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
      return reply({ error: "仅接受 JSON" }, 415);
    const raw = await req.text();
    if (Buffer.byteLength(raw) > 4096) return reply({ error: "请求过大" }, 413);
    const project = await saveProject(JSON.parse(raw), req.method === "PATCH");
    return reply({ project }, req.method === "POST" ? 201 : 200);
  } catch (e) {
    if (e instanceof ProjectError) return reply({ error: e.message }, 400);
    if (e instanceof z.ZodError || e instanceof SyntaxError)
      return reply({ error: "请检查项目标识与名称，名称应为 1 至 48 个字符且不能与内置项目重名" }, 400);
    return reply({ error: "项目存储不可用，请检查本机服务" }, 503);
  }
}
export { projects as GET, projects as POST, projects as PATCH };
