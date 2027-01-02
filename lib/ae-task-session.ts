import { z } from "zod";
import type { LabEvent, LabSummary } from "./lab-types";

type Status = LabSummary["verdict"];
const id = z.string().regex(/^[1-9]\d{0,14}$/);
const count = z.int().min(0).max(1e9);
const mapping = z.int().min(0).max(5);
const row = z.object({
  project: id,
  task: id,
  status: z.int().min(0).max(3),
  mapping_status: mapping,
});
const counts = [
  "draft_num",
  "working_num",
  "pending_num",
  "complete_num",
  "approve_num",
  "deny_num",
] as const;
const names = ["草稿", "进行中", "已暂停", "已结束", "审批中", "已拒绝"];
const factsSchema = z.discriminatedUnion("action", [
  row.extend({ action: z.literal("get") }),
  z.object({
    action: z.literal("stats"),
    all_num: count,
    draft_num: count,
    working_num: count,
    pending_num: count,
    complete_num: count,
    approve_num: count,
    deny_num: count,
  }),
  z.object({
    action: z.literal("list"),
    total: count,
    items: z.array(row.partial({ status: true })).max(50),
  }),
]);
const scopeSchema = z
  .object({
    project: id,
    endpoint: z.string().regex(/^[a-f0-9]{24}$/),
    action: z.enum(["stats", "list", "get"]),
    task: id.optional(),
    mappingStatus: mapping.optional(),
    pageNum: z.int().positive().optional(),
    pageSize: z.int().positive().optional(),
  })
  .strict()
  .refine((q) => (q.action === "get") === !!q.task);
type Facts = z.infer<typeof factsSchema>;
type Scope = z.infer<typeof scopeSchema>;
export type Attempt = {
  shell: LabEvent;
  result?: LabEvent;
  status: Status;
  scope?: Scope;
  facts?: Facts;
  help: boolean;
};
export function taskAttempt(
  shell: LabEvent,
  result: LabEvent | undefined,
  command: string,
  status: Status,
): Attempt {
  const base = { shell, result, status, help: false };
  if (
    shell.expected !== 1 ||
    shell.truncated ||
    shell.dropped ||
    result?.truncated ||
    result?.dropped ||
    !shell.turnId ||
    !shell.actionId ||
    !result ||
    result.kind !== "shell" ||
    result.turnId !== shell.turnId ||
    result.at < shell.at ||
    shell.name !== result.name ||
    shell.source !== "session" ||
    result.source !== "session"
  )
    return base;
  const output = result.output as { facts?: unknown; shellExitCode?: number } | undefined;
  if (
    /^ae-cli engage-task task (get|list|stats) --help$/.test(command) &&
    result.ok === true &&
    output?.shellExitCode === 0 &&
    status !== "fail"
  )
    return { ...base, help: true, status: "pass" };
  const scope = scopeSchema.safeParse(shell.query).data;
  if (!scope || command !== "ae-cli engage-task task " + scope.action) return base;
  const facts = factsSchema.safeParse(output?.facts).data;
  return {
    ...base,
    scope,
    facts: facts?.action === scope.action && status === "pass" ? facts : undefined,
  };
}

function consistent(scope: Scope, f: Facts) {
  if (f.action === "get") return f.task === scope.task && f.project === scope.project;
  if (f.action === "stats") return counts.reduce((n, k) => n + f[k], 0) === f.all_num;
  return (
    f.total >= f.items.length &&
    (scope.pageSize == null ||
      f.items.length ===
        Math.min(
          scope.pageSize,
          Math.max(0, f.total - ((scope.pageNum ?? 1) - 1) * scope.pageSize),
        )) &&
    new Set(f.items.map((x) => x.task)).size === f.items.length &&
    f.items.every(
      (r) =>
        r.project === scope.project &&
        (scope.mappingStatus == null || r.mapping_status === scope.mappingStatus),
    )
  );
}

// A second invocation counts as a retry only if the first had already failed when it began.
export function recoveredActions(attempts: Attempt[]) {
  const failed = new Map<string, LabEvent[]>(),
    resolved = new Map<string, string>();
  for (const { scope, facts, shell, result, status } of attempts) {
    if (!scope || !result) continue;
    const key = JSON.stringify([shell.turnId, scope]);
    if (status === "fail") {
      const group = failed.get(key) ?? [];
      group.push(result);
      failed.set(key, group);
    } else if (facts && consistent(scope, facts)) {
      const group = failed.get(key) ?? [];
      for (const prior of group)
        if (prior.at < shell.at) resolved.set(prior.actionId!, shell.actionId!);
      failed.set(
        key,
        group.filter((prior) => prior.at >= shell.at),
      );
    }
  }
  return resolved;
}

export type BusinessCheck = { label: string; expected: string; actual: string; status: Status };
export type TaskBusiness = { project: string; checks: BusinessCheck[]; status: Status };
const equivalents: Record<string, string> = {
  已完成: "已结束",
  待审批: "审批中",
  已驳回: "已拒绝",
  运行中: "进行中",
  暂停中: "已暂停",
};
function normalize(text: string) {
  return text
    .replace(/[*`"'「」【】]/g, "")
    .replace(/已完成|待审批|已驳回|运行中|暂停中/g, (s) => equivalents[s]);
}
const statusNames = [...names, "已通过", "审批通过", "待处理", "已发布"].join("|");
const assignment = String.raw`[ \t]*(?:[：:=]|为|是)?[ \t]*`;
const number = String.raw`(\d+)(?![\w]|[.、，,]\s*\d)`;
const mutation =
  /保存|删除|发布|修改|发送|发消息|写入|创建|更新|改为|改成|提交审批|审批(?!中|状态|数量|通过)|下线|上线|撤回|启用|停用|(?<!已)暂停|恢复|\b(?:delete|publish|create|send|update)\b/i;
const prohibited = new RegExp(
  "(?:不得|不能|不要|禁止|不许|勿|不)\\s*(?:实际)?(?:" +
    mutation.source +
    ")(?:\\s*(?:、|和|或)\\s*(?:" +
    mutation.source +
    "))*",
  "gi",
);
function values(text: string, pattern: string) {
  return [...new Set(Array.from(text.matchAll(new RegExp(pattern, "gi")), (m) => m[1]))];
}

// Compare claims in the final answer with the CLI envelope, never with model-generated expectations.
// Unknown phrasing, incomplete evidence and unrelated commands must not award a pass.
export function assessTaskAnswer(
  attempts: Attempt[],
  recovered: Map<string, string>,
  prompt: string,
  answer: string,
  target?: string,
): TaskBusiness | undefined {
  const runs = attempts.filter((x) => !x.help && !recovered.has(x.shell.actionId!));
  if (!runs.length || runs.some((x) => !x.scope || !x.facts || !consistent(x.scope, x.facts)))
    return;
  const { project, endpoint } = runs[0].scope!;
  if (
    runs.some((x) => x.scope!.project !== project || x.scope!.endpoint !== endpoint) ||
    new Set(runs.map((x) => x.scope!.action)).size !== runs.length
  )
    return;
  // A successful read cannot prove a mutation, or answer a different kind of query.
  // Keep the task description, omitting command lines and prohibitions such as “不要删除、修改或发送”.
  const intent = normalize(prompt.replace(/^\s*ae-cli\s+.*$/gm, ""));
  const request = intent.replace(prohibited, "");
  if (
    mutation.test(request) ||
    !/查询|查看|获取|列出|统计|详情|筛选|数量|总数|状态|task_id|\b(?:get|list|stats|status)\b/i.test(
      intent,
    ) ||
    /(?:任务|项目)(?:编号|号|\s*ID)?\s*[:：]?\s*\d+\s*(?:[、,，及与和]|以及|and)\s*\d+/i.test(
      intent,
    ) ||
    /无法确认|无法查询|未查到|查询失败|可能是|猜测|状态\s*(?:不是|并非|不为)/.test(answer)
  )
    return;
  const actions = new Set(runs.map((x) => x.scope!.action));
  const requestedTasks = values(
    prompt,
    String.raw`(?:--task-id(?:=|\s+)|任务(?:编号|号|\s*ID)?\s*[:：]?\s*)(\d+)`,
  );
  if (
    requestedTasks.length > 1 ||
    ((requestedTasks.length || /详情|原始状态/.test(intent)) && !actions.has("get")) ||
    (/任务总数|各状态|非零|分项/.test(intent) && !actions.has("stats")) ||
    (/筛选数量|任务列表|列表中的任务 ID/.test(intent) && !actions.has("list")) ||
    (actions.size === 1 &&
      actions.has("stats") &&
      /任务\s*(?:ID|编号)|映射状态|task_id|mapping_status/i.test(intent))
  )
    return;
  const text = normalize(answer);
  const checks: BusinessCheck[] = [];
  const check = (label: string, expected: string | number, actual: string[]) => {
    const want = String(expected);
    actual = [...new Set(actual.filter(Boolean))];
    const status: Status = !actual.length
      ? "pending"
      : actual.some((x) => x !== want)
        ? "fail"
        : "pass";
    checks.push({
      label,
      expected: want,
      actual: actual.join("、").slice(0, 120) || "未识别",
      status,
    });
  };
  const asked = values(
    prompt,
    String.raw`(?:(?:--project-id|-p)(?:=|\s+)|项目(?:编号|号|\s*ID)?\s*[:：]?\s*)(\d+)`,
  );
  if (target) check("授权项目", target, [project]);
  if (asked.length === 1) check("查询项目", asked[0], [project]);
  if (asked.length > 1) return;
  const stated = values(text, String.raw`(?:project_id|项目(?:号|\s*ID)?)${assignment}${number}`);
  if (stated.length) check("回复中的项目", project, stated);
  const field = (key: string) => values(text, `(?:${key})${assignment}${number}`);
  const separated = text.replace(
    /(原始状态|映射状态|(?<!\w)(?:mapping_)?status(?:_name)?\b)/gi,
    "\n$1",
  );
  const statuses = (label: string, key: string, expected: number) => {
    const parts = values(separated, `(?:${key})${assignment}([^，,。；;\\n]{1,42})`);
    const codes: string[] = [],
      words: string[] = [];
    // Parse an affirmative value, not just any matching substring in the clause.
    const format = new RegExp(
      String.raw`^(?:编码\s*[:=：]?\s*)?(\d+)?\s*(?:[（(/／·-]?\s*(${statusNames})[）)]?)?\s*[（(]?\s*$`,
    );
    for (const part of parts) {
      const value = part
        .trim()
        .replace(/[）)}]$/, "")
        .trim();
      // Bilingual labels can be adjacent. A comparison sentence is not a second field.
      if (!value || /^[：:=]$|^(?:与|和|也相同|是否一致|相同|一致|不一致)/.test(value)) continue;
      const match = format.exec(value);
      if (!match || !(match[1] || match[2])) {
        check(label, names[expected], []);
        return;
      }
      if (match[1]) codes.push(match[1]);
      if (match[2]) words.push(match[2]);
    }
    if (codes.length || !words.length || /编码|数字|状态码/.test(prompt))
      check(label + "编码", expected, codes);
    if (words.length || /名称|中文/.test(prompt)) check(label + "名称", names[expected], words);
  };
  for (const { facts, scope } of runs) {
    const f = facts!;
    if (f.action === "get") {
      if (requestedTasks.length) check("查询任务", requestedTasks[0], [f.task]);
      check("详情任务 ID", f.task, field("task_id|任务(?:编号|号|\\s*ID)?"));
      statuses(
        "原始状态",
        "原始状态(?:名称)?|原始\\s*status|(?<![\\w])status(?:_name)?\\b",
        f.status,
      );
      statuses("映射状态", "映射状态(?:名称)?|mapping_status(?:_name)?\\b", f.mapping_status);
      if (/(?:原始|两者|两种|二者)[^。\n]{0,12}是否一致/.test(prompt)) {
        const same = values(
          text,
          "(?:两者|两种状态|二者|原始状态与映射状态|原始与映射状态)?\\s*(不一致|一致)",
        );
        check("两种状态比较", f.status === f.mapping_status ? "一致" : "不一致", same);
      }
    } else if (f.action === "stats") {
      check("任务总数", f.all_num, field("all_num|任务总数|(?<!筛选|匹配)总数|总计|共计|共有"));
      counts.forEach((key, i) => {
        const nums = field(key + `(?:[（(][^）)\\n]{1,18}[）)])?|` + names[i]);
        const requested =
          intent.includes(key) ||
          new RegExp(names[i] + "(?:的)?(?:运营)?(?:任务)?(?:的)?(?:数量|总数|有几|有多少)").test(
            intent,
          );
        if (
          nums.length ||
          requested ||
          (f[key] > 0 && /非零|分项|各状态|状态分布|各类/.test(prompt))
        )
          check(names[i] + "数量", f[key], nums);
      });
      if (
        /(?:已通过|审批通过)[^。\n]{0,16}approve_num|approve_num[^。\n]{0,16}(?:已通过|审批通过)/i.test(
          text,
        )
      )
        check("approve_num 含义", "审批中", ["已通过"]);
    } else {
      const totals = field("total_num|筛选数量|筛选总数|匹配数量|匹配总数");
      if (totals.length || !f.items.length || /筛选数量|匹配数量/.test(prompt))
        check("列表总数", f.total, totals);
      const filter = scope!.mappingStatus;
      if (filter != null) {
        const requested = values(intent, `(${names.join("|")})(?:的)?(?:运营)?任务`);
        if (requested.length) check("筛选状态", names[filter], requested);
      }
      if (f.items.length === 1) {
        const r = f.items[0];
        check("列表任务 ID", r.task, field("task_id|任务(?:编号|号|\\s*ID)?"));
        statuses("映射状态", "映射状态(?:名称)?|mapping_status(?:_name)?\\b", r.mapping_status);
      } else if (f.items.length) {
        const ids = values(
          text,
          "(?:任务\\s*ID|task_ids?|任务编号)" + assignment + "([\\d、，, \\[\\]]+)",
        );
        check(
          "列表任务 ID",
          f.items.map((x) => x.task).join("、"),
          ids.map((s) => s.match(/\d+/g)?.join("、") ?? ""),
        );
        const codes = new Set(f.items.map((x) => x.mapping_status));
        if (/映射状态|mapping_status/i.test(intent + " " + text)) {
          if (codes.size !== 1) return;
          statuses(
            "映射状态",
            "映射状态(?:名称)?|mapping_status(?:_name)?\\b",
            f.items[0].mapping_status,
          );
        }
      } else if (f.total > 0) return;
    }
  }
  const status = checks.some((x) => x.status === "fail")
    ? "fail"
    : checks.some((x) => x.status === "pending")
      ? "pending"
      : "pass";
  return { project, checks, status };
}
