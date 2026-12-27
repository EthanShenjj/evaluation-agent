import ExcelJS from "exceljs";
import { mkdtemp, readFile, writeFile, unlink, rmdir } from "node:fs/promises";
import { join } from "node:path";

// Only format values selected by WorkBuddy. No access to fixtures, grading rules or user paths.
export async function workbook(ref, rows, dir) {
  if (!/^WB-[A-F0-9]{16}$/.test(ref) || !Array.isArray(rows) || rows.length > 10000)
    throw Error("rows");
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("汇总");
  sheet.addRow(["区域", "订单数", "金额（分）"]);
  for (const row of rows) {
    if (
      typeof row?.region !== "string" ||
      !/^\p{Letter}{1,30}$/u.test(row.region) ||
      ![row.amount, row.count].every(Number.isSafeInteger)
    )
      throw Error("invalid row");
    sheet.addRow([row.region, row.count, row.amount]);
  }
  const bytes = await book.xlsx.writeBuffer();
  const workspace = await mkdtemp(join(dir, ref + "-"));
  const path = join(workspace, "summary.xlsx");
  try {
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    return await readFile(path);
  } finally {
    await unlink(path).catch(() => {});
    await rmdir(workspace).catch(() => {});
  }
}
