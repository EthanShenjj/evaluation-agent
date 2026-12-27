import test from "node:test";
import assert from "node:assert/strict";
import { assistantProtocol, requiredScopes } from "../lib/workbuddy/open-api";
test("官方下发模拟协议只发送一次短引用，权限、混入消息及超时保持关闭", async () => {
  const ref = "WB-1234567812345678",
    sent: string[] = [];
  const message = {
    message_id: "m2",
    msg_type: "text",
    role: "assistant",
    content: [ref + " 已完成"],
  };
  const api = assistantProtocol(
    async (req) => {
      sent.push(req.path);
      if (req.body) {
        assert.ok(req.body.content.includes(ref));
        assert.equal(req.body.msg_type, "text");
        return { code: 0, data: { message_id: "msg 1" } };
      }
      return {
        code: 0,
        data: req.path.endsWith("localassistant")
          ? { online: true }
          : { messages: [message, message] },
      };
    },
    requiredScopes,
    () => true,
  );
  assert.ok(await api.online());
  const receipt = await api.sendOnce(ref);
  assert.equal(receipt.state, "sent");
  assert.equal(await api.inspect(receipt.messageId, ref), "awaiting_receipt");
  assert.ok(sent.at(-1)?.endsWith("?message_id=msg%201"));
  message.msg_type = "permission";
  assert.equal(await api.inspect(receipt.messageId, ref), "needs_input");
  message.content = ["unrelated"];
  assert.equal(await api.inspect(receipt.messageId, ref), "uncertain");
  let n = 0;
  const timeout = async () => {
    n++;
    throw Error("timeout");
  };
  await assert.rejects(assistantProtocol(timeout, [], () => true).sendOnce(ref), /权限/);
  await assert.rejects(
    assistantProtocol(timeout, requiredScopes, () => false).sendOnce(ref),
    /设备/,
  );
  assert.equal(n, 0);
  await assert.rejects(
    assistantProtocol(timeout, requiredScopes, () => true).sendOnce(ref),
    /timeout/,
  );
  assert.equal(n, 1);
});
