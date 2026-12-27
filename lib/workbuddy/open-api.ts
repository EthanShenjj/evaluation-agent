import { z } from "zod";
import { instruction, refSchema } from "./contracts";

// Transport is injected. Device identity and consent are resolved on the server before sending.
export const requiredScopes = ["user.localassistant.readable", "user.localassistant.invokable"];
const envelope = z.object({ code: z.literal(0), data: z.unknown() });
const message = z.object({
  message_id: z.string().min(1),
  role: z.enum(["user", "assistant"]),
  msg_type: z.string(),
  content: z.array(z.unknown()),
});
type Exchange = (req: {
  method: "GET" | "POST";
  path: string;
  body?: { msg_type: "text"; content: string };
}) => Promise<unknown>;
const path = "/openapi/v2/localassistant";
export function assistantProtocol(
  exchange: Exchange,
  granted: string[],
  verify: () => boolean | Promise<boolean>,
) {
  async function call(req: Parameters<Exchange>[0]) {
    if (!requiredScopes.every((s) => granted.includes(s))) throw Error("未取得全部本地助理权限");
    return envelope.parse(await exchange(req)).data;
  }
  return {
    async online() {
      return z.object({ online: z.boolean() }).parse(await call({ path, method: "GET" })).online;
    },
    async sendOnce(ref: string) {
      if (!(await verify())) throw Error("无法核实目标设备");
      const content = instruction(refSchema.parse(ref));
      const result = await call({
        path: path + "/message",
        method: "POST",
        body: { msg_type: "text", content },
      });
      return {
        state: "sent" as const,
        messageId: z.object({ message_id: z.string().min(1).max(256) }).parse(result).message_id,
      };
    },
    async inspect(messageId: string, ref: string) {
      if (!messageId || !(await verify())) throw Error("缺少明确的起始回执");
      refSchema.parse(ref);
      const data = await call({
        path: path + "/message?message_id=" + encodeURIComponent(messageId),
        method: "GET",
      });
      const { messages } = z.object({ messages: z.array(message).max(100) }).parse(data);
      const seen = new Set<string>();
      for (const m of messages) {
        if (m.message_id === messageId || seen.has(m.message_id)) continue;
        seen.add(m.message_id);
        if (
          m.role !== "assistant" ||
          !m.content.some((x) => typeof x === "string" && x.includes(ref))
        )
          return "uncertain";
        if (m.msg_type !== "text") return "needs_input";
      }
      return "awaiting_receipt";
    },
  };
}
