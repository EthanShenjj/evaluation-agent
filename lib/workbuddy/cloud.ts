import { prompt, applyReply } from "./controlled";
import { nativeFile } from "./native";
import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import { active } from "./config";
import { AutoError } from "./official";
import { checkedUrl, json, readOnly } from "./transport";
import { credential, type GrantRef } from "./oauth";
import type { Project } from "../storage";
import { connect, type Ticket } from "./acp";
import type { Dispatch } from "./dispatch";

export async function queryApi(p: Project, s: GrantRef, path: string, signal?: AbortSignal) {
  const url = active(s.dispatch).base + path;
  let key = await credential(p, s);
  return readOnly(async () => {
    try {
      return await json(url, { bearer: key.access, signal });
    } catch (e) {
      if (!(e instanceof AutoError) || e.status !== 401) throw e;
      key = await credential(p, s, key.revision);
      return json(url, { bearer: key.access, signal });
    }
  }, signal);
}
const task = z.object({
  task_id: z.string().regex(/^[a-zA-Z0-9_-]{1,168}$/),
  status: z.enum([
    "CREATING",
    "idle",
    "planning",
    "working",
    "pending",
    "completed",
    "failed",
    "archived",
    "deleted",
  ]),
  link: z.string().nullish(),
  token: z.string().max(16384).nullish(),
  expire_at: z.number().nullish(),
});
export async function ticketFor(
  p: Project,
  s: GrantRef,
  id: string,
  parent: AbortSignal,
): Promise<Ticket> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(120000)]);
  for (let i = 0; !signal.aborted; i++) {
    const raw = await queryApi(p, s, "/tasks/" + encodeURIComponent(id), signal);
    const v = task.safeParse(raw);
    if (!v.success || v.data.task_id !== id) throw new AutoError("evidence_gap");
    const { link, token, status, expire_at } = v.data;
    if (status === "pending") throw new AutoError("needs_input");
    if (["failed", "archived", "deleted"].includes(status)) throw new AutoError("provider_failed");
    if (link) checkedUrl(link, "acp");
    if (
      link &&
      token &&
      /^[\x21-\x7e]+$/.test(token) &&
      (!expire_at || expire_at * 1000 > Date.now() + 5000) &&
      ["idle", "completed"].includes(status)
    )
      return { link, token, sessionId: id };
    await sleep(Math.min(30000, 2000 * 2 ** i), undefined, { signal });
  }
  throw new AutoError("timeout");
}
export async function openSession(p: Project, s: GrantRef, id: string, signal: AbortSignal) {
  for (let i = 0; ; i++) {
    const ticket = await ticketFor(p, s, id, signal);
    try {
      return { ticket, rpc: await connect(ticket, signal) };
    } catch (e) {
      if (i > 0 || !(e instanceof AutoError) || (e.status !== 401 && e.code !== "provider_failed"))
        throw e;
    }
  }
}
export function startup(ref: string) {
  return {
    name: ref,
    prompt: "初始化连通性检查。仅回复 READY " + ref + "。无需使用工具、读写文件或执行其他操作。",
  };
}
export async function cloud(ctx: Dispatch) {
  const { p, spec, signal } = ctx;
  if (!ctx.remote) {
    const key = await credential(p, spec);
    const body = startup(ctx.ref);
    await ctx.intent("create", 0, body);
    const response = task.parse(
      await json(active(spec.dispatch).base + "/tasks", {
        body: JSON.stringify(body),
        bearer: key.access,
        signal,
      }),
    );
    await ctx.confirm("create", 0, response.task_id);
  }
  const id = ctx.remote!;
  if (ctx.point.answer == null && !ctx.point.failure) {
    await ctx.guard();
    const { rpc } = await openSession(p, spec, id, signal);
    try {
      while (ctx.point.answer == null && !ctx.point.failure) {
        const round = ctx.point.turns.length + 1;
        const question = ctx.point.next ?? prompt(ctx.task);
        await ctx.intent("prompt", round, question);
        const result = await rpc.prompt(question, round).catch(async (e) => {
          rpc.close();
          if (
            !signal.aborted &&
            e instanceof AutoError &&
            ["auth_required", "provider_failed", "evidence_gap"].includes(e.code)
          ) {
            // Reconnect only to inspect the original task. ACP history has no unique prompt receipt.
            const check = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
            await openSession(p, spec, id, check)
              .then((r) => r.rpc.close())
              .catch(() => {});
          }
          throw e;
        });
        const point = await applyReply(ctx, result).catch(() => ({
          trace: ctx.point.trace,
          turns: [...ctx.point.turns, result.turn],
          failure: "evidence_gap" as const,
        }));
        await ctx.confirm("prompt", round, id, point);
      }
    } finally {
      rpc.close();
    }
  }
  if (!ctx.point.failure && ctx.task.env.template === "native_xlsx") {
    await ctx.guard();
    for (let i = 0; ; i++) {
      try {
        ctx.point.file = await nativeFile(
          await ticketFor(p, spec, id, signal),
          signal,
          ctx.task.env.variant,
          ctx.point.artifacts,
        );
        break;
      } catch (e) {
        if (!i && e instanceof AutoError && e.status === 401) continue;
        throw new AutoError("evidence_gap");
      }
    }
  }
  await ctx.finish(ctx.point.failure);
}
