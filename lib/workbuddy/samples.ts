import examples from "../../doc/workbuddy/cases.json";
export const cloudCases = [
  ...examples.map((c, i) => ({
    ...c,
    id: "WB-C0" + (i + 1),
    taskEnvironment: { version: 1, template: "draft" },
  })),
  {
    id: "WB-C03",
    input: "筛选 orders.csv 中的 paid 订单，按区域升序汇总订单数和金额（分），不含合计行。",
    taskEnvironment: { version: 1, template: "orders", variant: "a" },
    expected: { valid: true },
  },
];
export const nativeCase = {
  ...cloudCases[2],
  id: "WB-N03",
  taskEnvironment: { version: 1, template: "native_xlsx", variant: "a" },
};
