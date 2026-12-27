import { z } from "zod";
import { checkedUrl, json, collect, exchange, readOnly } from "./transport";
import { verifyFile } from "./artifacts";
import { AutoError } from "./official";
import type { Ticket } from "./acp";

const snapshot = z.object({
  code: z.literal(0),
  data: z.object({
    sessionId: z.string(),
    pagination: z.object({ hasMore: z.literal(false) }).optional(),
    artifacts: z
      .array(
        z.object({
          sessionId: z.string(),
          event: z.enum(["created", "updated", "deleted"]),
          artifact: z.object({ type: z.literal("media"), uri: z.string().max(1024) }),
          url: z.string().nullish(),
        }),
      )
      .max(100),
  }),
});
export async function nativeFile(
  t: Ticket,
  signal: AbortSignal,
  variant?: "a" | "b",
  reported: string[] = [],
) {
  const link = checkedUrl(t.link, "acp");
  if (!link.pathname.endsWith("/acp") || link.search) throw new AutoError("route_unknown");
  const base = link.origin + link.pathname.slice(0, -4);
  const url =
    base +
    "/api/session/artifacts?sessionId=" +
    encodeURIComponent(t.sessionId) +
    "&type=media&limit=100";
  const auth = { kind: "acp" as const, bearer: t.token, signal };
  const result = snapshot.safeParse(await readOnly(() => json(url, auth), signal));
  if (!result.success || result.data.data.sessionId !== t.sessionId)
    throw new AutoError("evidence_gap");
  const items = new Map<string, string | undefined>();
  for (const entry of result.data.data.artifacts) {
    if (entry.sessionId !== t.sessionId) throw new AutoError("evidence_gap");
    const { uri } = entry.artifact;
    if (!/^agent:\/\/\/artifacts\/(?:[\w-]+\/)*summary\.xlsx$/.test(uri)) continue;
    if (entry.event === "deleted") items.delete(uri);
    else items.set(uri, entry.url || undefined);
  }
  const [[uri, signed] = []] = items;
  if (!uri || items.size !== 1 || reported.some((x) => x.endsWith("/summary.xlsx") && x !== uri))
    throw new AutoError("evidence_gap");
  const bytes = await readOnly(
    async () =>
      collect(
        await (signed
          ? exchange(signed, { kind: "media", signal })
          : exchange(base + "/" + uri.slice(9), auth)),
        5242880,
      ),
    signal,
  );
  return verifyFile(bytes, variant);
}
