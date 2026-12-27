// Single-use, memory- and time-limited reader. No host filenames or model-provided commands.
const JSZip = require("jszip");
const ExcelJS = require("exceljs");
const { buffer } = require("node:stream/consumers");
const allowed = new Set([
  "[Content_Types].xml",
  "_rels/.rels",
  "xl/_rels/workbook.xml.rels",
  "xl/worksheets/sheet1.xml",
  "xl/sharedStrings.xml",
  "xl/theme/theme1.xml",
  "xl/styles.xml",
  "docProps/app.xml",
  "docProps/core.xml",
  "xl/workbook.xml",
]);
async function inspect() {
  const bytes = await buffer(process.stdin);
  if (bytes.length > 5242880 || bytes.readUInt32LE(0) !== 0x04034b50) throw Error();
  const archive = await JSZip.loadAsync(bytes);
  let total = 0;
  if (Object.keys(archive.files).length > 32) throw Error();
  for (const f of Object.values(archive.files)) {
    if (f.dir) continue;
    if (f.unsafeOriginalName !== f.name || !allowed.has(f.name)) throw Error();
    const stream = new (require("node:stream").Readable)().wrap(f.nodeStream("nodebuffer"));
    const chunks = [];
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > 25 * 1024 * 1024) throw Error();
      chunks.push(chunk);
    }
    const xml = Buffer.concat(chunks).toString("utf8");
    if (
      xml.includes("\0") ||
      /<!DOCTYPE|<!ENTITY|TargetMode\s*=\s*['"]External|<([\w.-]+:)?(f|hyperlink|externalReference|oleObject|definedName|mergeCell)\b|macroEnabled|vbaProject/i.test(
        xml,
      )
    )
      throw Error();
  }
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(bytes);
  const sheet = book.worksheets[0];
  if (
    book.worksheets.length !== 1 ||
    sheet.state !== "visible" ||
    sheet.rowCount > 10001 ||
    sheet.columnCount !== 3
  )
    throw Error();
  const rows = [];
  for (let n = 1; n <= sheet.rowCount; n++) {
    const r = sheet.getRow(n);
    if (r.hidden || r.actualCellCount !== 3) throw Error();
    const row = [1, 2, 3].map((i) => r.getCell(i).value);
    if (n === 1) {
      if (JSON.stringify(row) !== JSON.stringify(["区域", "订单数", "金额（分）"])) throw Error();
    } else {
      if (
        typeof row[0] !== "string" ||
        !/^\p{Letter}{1,30}$/u.test(row[0]) ||
        !row.slice(1).every(Number.isSafeInteger)
      )
        throw Error();
      rows.push(row);
    }
  }
  return rows;
}
inspect()
  .then((rows) => process.stdout.write(JSON.stringify(rows)))
  .catch(() => process.stdout.write("null"));
