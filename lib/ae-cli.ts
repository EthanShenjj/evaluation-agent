import type { LabEvent } from "./lab-types";

export type CliCheck = { label: string; result: "pass" | "fail" | "pending"; detail: string };
export type CliAssessment = {
  command: string;
  verdict: CliCheck["result"];
  exitCode: number;
  process: number;
  checks: CliCheck[];
  phase: "help" | "version" | "validate" | "preview" | "execute";
};

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Only show command words in the index. Option values stay in the redacted evidence.
export function parseAeArgs(argv: string[]) {
  const flags = new Set([
    "--no-update-check",
    "--validate",
    "--dry-run",
    "--help",
    "-h",
    "--version",
    "-V",
  ]);
  const words: string[] = [];
  const options = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "--") break;
    if (!raw.startsWith("-")) {
      if (words.length < 4 && /^[a-z][a-z0-9-]{0,45}$/.test(raw)) words.push(raw);
      continue;
    }
    const equal = raw.indexOf("=");
    const name = equal < 0 ? raw : raw.slice(0, equal);
    let value = equal < 0 ? "" : raw.slice(equal + 1);
    if (equal < 0 && !flags.has(name) && argv[i + 1] && !argv[i + 1].startsWith("-"))
      value = argv[++i];
    options.set(name === "-p" ? "--project-id" : name, value);
  }
  const has = (...flags: string[]) => flags.some((f) => options.has(f));
  const phase: CliAssessment["phase"] = has("--version", "-V")
    ? "version"
    : has("--help", "-h")
      ? "help"
      : has("--validate")
        ? "validate"
        : has("--dry-run")
          ? "preview"
          : "execute";
  const path = words.join(" ");
  const command = [
    "ae-cli",
    path,
    {
      version: "--version",
      help: "--help",
      preview: "--dry-run",
      validate: "--validate",
      execute: "",
    }[phase],
  ]
    .filter(Boolean)
    .join(" ");
  return { options, path, phase, command };
}

export function assessAeCli(events: LabEvent[]): CliAssessment | undefined {
  const calls = events.filter((e) => e.kind === "call");
  const event = calls[0];
  if (
    calls.length !== 1 ||
    event.source !== "workbuddy-path" ||
    event.name !== "ae-cli" ||
    !Number.isInteger(event.exitCode)
  )
    return;
  const raw = event.args?.argv;
  const argv =
    Array.isArray(raw) && raw.every((item) => typeof item === "string") ? raw : undefined;
  const { options, path, phase, command } = parseAeArgs(argv ?? []);
  const checks: CliCheck[] = [];
  const test = (label: string, valid: boolean | null, detail: string) =>
    checks.push({ label, result: valid === null ? "pending" : valid ? "pass" : "fail", detail });
  const exitCode = event.exitCode!;
  test("进程退出", exitCode === 0, exitCode < 0 ? "信号 " + -exitCode : "退出码 " + exitCode);
  if (!argv) test("参数", null, "参数未采集，无法校验");
  const missing = object(event.missing);
  const stdout = object(event.output).stdout;
  const envelope = object(stdout);
  const error =
    envelope.success === false ||
    envelope.ok === false ||
    envelope.isError === true ||
    (!!envelope.error &&
      envelope.error !== "0" &&
      (typeof envelope.error !== "object" || Object.keys(object(envelope.error)).length > 0)) ||
    (envelope.code != null &&
      ![0, "0", 200, "200", "OK", "SUCCESS"].includes(envelope.code as string | number) &&
      ("message" in envelope || "msg" in envelope || "success" in envelope));
  if (phase === "help" || phase === "version") {
    const present =
      typeof stdout === "string" &&
      (phase === "help" ? /usage:|用法[：:]/i : /\b\d+\.\d+\.\d+\b/).test(stdout);
    test(
      "命令输出",
      missing.stdout ? null : present,
      missing.stdout
        ? "未采集完整输出"
        : present
          ? "识别到" + (phase === "help" ? "命令帮助" : "版本号")
          : "无法识别预期输出",
    );
  } else {
    if (error) test("返回状态", false, "命令返回了错误信息");
    else if (
      envelope.ok === true ||
      envelope.success === true ||
      [0, "0", 200, "200", "OK", "SUCCESS"].includes(envelope.code as string | number)
    )
      test("返回状态", true, "CLI 报告成功");
    else test("返回状态", null, missing.stdout ? "未采集完整输出" : "没有可确认的结构化状态");
    const stage = object(object(envelope.data).result).status;
    if (path === "engage-flow flow save" && stage === "need_input")
      test("画布状态", null, "AE 要求补充输入，尚未确认草稿完成");
    const required: Record<string, string[]> = {
      "engage-flow flow list": ["--project-id"],
      "engage-flow flow get": ["--project-id", "--flow-uuid"],
      "engage-flow flow save": ["--project-id", "--req"],
      "engage-flow operation-log query": ["--project-id", "--flow-id"],
    };
    for (const key of Object.hasOwn(required, path) ? required[path] : []) {
      const value = options.get(key)?.trim();
      const valid = !!value && (key !== "--project-id" || /^[1-9]\d*$/.test(value));
      test(
        "参数 " + key,
        valid,
        valid ? "已提供" : key === "--project-id" ? "缺少正整数项目 ID" : "缺少必填值",
      );
      if (key === "--req" && value) {
        let operation: unknown;
        try {
          operation = object(value === "[JSON]" ? event.args?.req : JSON.parse(value)).operation;
        } catch {
          operation = undefined;
        }
        const known =
          typeof operation === "string" && ["build", "preview", "commit"].includes(operation);
        const indeterminate =
          value.startsWith("@") ||
          (value === "[JSON]" && event.args?.req === undefined) ||
          /\[(?:redacted|truncated|隐藏)\]/.test(value);
        test(
          "画布请求",
          known ? true : indeterminate ? null : false,
          known
            ? "operation = " + operation
            : indeterminate
              ? "缺少完整请求正文"
              : "无法识别 operation",
        );
      }
    }
  }
  const verdict = checks.some((c) => c.result === "fail")
    ? "fail"
    : checks.some((c) => c.result === "pending")
      ? "pending"
      : "pass";
  return {
    command,
    phase,
    verdict,
    exitCode,
    checks,
    process: Math.round((100 * checks.filter((c) => c.result === "pass").length) / checks.length),
  };
}
