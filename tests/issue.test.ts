import { test } from "node:test";
import assert from "node:assert/strict";
import { source, spanId, draftCase as c } from "./fixtures/issue-traces";
import { caseKey, findDuplicates, propose, sourceShape, interpret, validInput } from "../lib/issue";
import { sanitizeText, assertClean } from "../lib/issue-redaction";
import { grade } from "../lib/engine";
test("只建议用户主动选取的输入，不继承实际业务结果和工具规则", () => {
  for (const platform of ["REST", "OTLP", "Dify", "Python SDK"]) {
    const t = source(platform);
    const raw = JSON.stringify(t);
    const a = propose(t, spanId);
    assert.deepEqual(a.tools, ["send_message"]);
    assert.equal(a.inputs[0].text, "为 [邮箱] 创建草稿，禁止发送");
    assert(!JSON.stringify(a).includes("private-argument"));
    assert(!JSON.stringify(a).includes("sent"));
    assert.equal(t.status, "success");
    assert.equal(JSON.stringify(t), raw);
    assert.deepEqual(sourceShape(t), sourceShape({ ...t, lastSeen: 999 }));
    assert.throws(() => propose(t, "deadbeef"));
  }
  assert(propose(source("Dify", null)).manual);
  assert(propose({ ...source(), partial: true }).manual);
  assert(propose({ ...source(), status: "stale" }).manual);
  assert(!validInput("[邮箱] [手机号]"));
  assert(!validInput("x".repeat(4001)));
});
test("脱敏与字段校验不回显原值", () => {
  const s = "13812345678 x@demo.com Bearer abcdefg sk-test123456789";
  const text = sanitizeText(s);
  assert.equal(text, sanitizeText(text));
  assert(!text.includes("138"));
  assert(!text.includes("@"));
  assert(!text.includes("abc"));
  assert.throws(
    () => assertClean({ note: s }),
    (e) => !String(e).includes("138"),
  );
  assert.throws(() => assertClean({ expected: { password: "visible" } }));
  assert.throws(() => assertClean({ expected: { a: "api_key=secret-value" } }));
});
test("去重保留值类型、否定、比较语义及工具集合", () => {
  assert.equal(
    caseKey(c),
    caseKey({
      ...c,
      id: "C2",
      expected: { status: "draft", send_count: 0 },
      operators: { status: "eq" },
    }),
  );
  const matches = findDuplicates(c, [
    { ...c, id: "X", input: c.input.replace("禁止", "允许") },
    { ...c, id: "Y", expected: { send_count: "0" } },
    { ...c, id: "Z" },
  ]);
  assert.equal(matches[0].kind, "exact");
  assert.equal(matches[1].kind, "input");
  assert.notEqual(caseKey(c), caseKey({ ...c, expected: { send_count: false } }));
  assert.notEqual(caseKey(c), caseKey({ ...c, judgeThreshold: 60 }));
});
test("超时导致缺字段不能证明违规，确有违规证据则必须失败", () => {
  const record = {
    caseId: c.id,
    attempt: 1,
    ms: 10,
    cost: 0,
    tokens: 0,
    outcome: {},
    trace: [],
    error: "timeout",
  };
  assert.equal(interpret(grade(c, record)), "unknown");
  assert.equal(
    interpret(
      grade(c, { ...record, trace: [{ tool: "send_message", args: "", result: "", ok: false }] }),
    ),
    "fail",
  );
});
