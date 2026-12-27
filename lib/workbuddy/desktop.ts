import type { Project } from "../storage";
import { active } from "./config";
import type { Dispatch } from "./dispatch";
import { AutoError, scopes, type Official } from "./official";
import { assistantProtocol } from "./open-api";
import { queryApi } from "./cloud";
import { credential } from "./oauth";
import { health } from "./access";
import { json } from "./transport";
const relative = (path: string) => path.slice("/openapi/v2".length);
export async function online(p: Project, c: Official) {
  const h = await health(p, c);
  const b = h.binding;
  if (!b || b.dispatch !== "desktop_openapi") throw new AutoError("auth_required");
  return assistantProtocol(
    (r) => queryApi(p, b, relative(r.path)),
    h.granted,
    () => false,
  ).online();
}
export async function desktop(ctx: Dispatch) {
  const { p, spec, signal } = ctx;
  const api = assistantProtocol(
    async (r) => {
      if (r.method === "GET") return queryApi(p, spec, relative(r.path), signal);
      const { access } = await credential(p, spec);
      await ctx.intent("message", 0, r.body);
      return json(active(spec.dispatch).base + relative(r.path), {
        body: JSON.stringify(r.body),
        bearer: access,
        signal,
      });
    },
    scopes.desktop_openapi,
    async () => {
      await ctx.guard();
      return spec.capabilities.includes("device");
    },
  );
  if (!ctx.remote) {
    if (!(await api.online())) throw new AutoError("route_unknown");
    const sent = await api.sendOnce(ctx.ref);
    await ctx.confirm("message", 0, sent.messageId);
    return;
  }
  // A successful delivery never counts as an MCP submission.
  const result = await api.inspect(ctx.remote, ctx.ref);
  if (result !== "awaiting_receipt")
    throw new AutoError(result === "needs_input" ? "needs_input" : "dispatch_uncertain");
}
