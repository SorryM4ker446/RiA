import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import { readTable, tableRange } from "@/lib/project-files/table";
import { xlsxDisplay } from "@/lib/project-files/xlsx-format";

const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageRel = "http://schemas.openxmlformats.org/package/2006/relationships";
const range = tableRange.parse({});

async function workbook(rows: string, styles: string, options: { date1904?: boolean; columns?: string; external?: boolean } = {}) {
  const book = new JSZip();
  book.file("_rels/.rels", '<Relationships xmlns="' + packageRel + '"><Relationship Id="w" Type="' + rel + '/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  book.file("xl/workbook.xml", '<workbook xmlns="' + main + '" xmlns:r="' + rel + '"><workbookPr date1904="' + Number(!!options.date1904) +
    '"/><sheets><sheet name="Sales" sheetId="1" r:id="a"/></sheets></workbook>');
  book.file("xl/_rels/workbook.xml.rels", '<Relationships xmlns="' + packageRel + '"><Relationship Id="a" Type="' + rel +
    '/worksheet" Target="worksheets/sales.xml"/><Relationship Id="s" Type="' + rel + '/styles" ' +
    (options.external ? 'TargetMode="External" Target="https://example.invalid/styles.xml"' : 'Target="/xl/theme/formats.xml"') + '/></Relationships>');
  book.file("xl/worksheets/sales.xml", '<worksheet xmlns="' + main + '">' + (options.columns ?? "") + '<sheetData>' + rows + '</sheetData></worksheet>');
  book.file("xl/theme/formats.xml", '<styleSheet xmlns="' + main + '">' + styles + '</styleSheet>');
  return book.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

test("table reads keep stored numbers, formula cache evidence and independent formatted text", async () => {
  const bytes = await workbook(
    '<row><c><v>10</v></c><c s="1"><v>45292.5</v></c><c s="2"><f>A1/80</f><v>0.125</v></c>' +
      '<c s="3"><v>-12345.6</v></c><c s="3"><f>A1*2</f></c><c s="2" t="str"><v>001</v></c></row>',
    '<numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/>' +
      '<numFmt numFmtId="165" formatCode="[$¥-804]#,##0.00;[Red]([$¥-804]#,##0.00)"/></numFmts>' +
      '<cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="10"/><xf numFmtId="165"/></cellXfs>');
  const result = await readTable(bytes, "xlsx", range);
  assert.equal(result.complete, true);
  assert.deepEqual(result.cells, [
    { type: "number", address: "A1", value: 10 },
    { type: "number", address: "B1", value: 45292.5, display: "2024-01-01 12:00:00" },
    { type: "number", address: "C1", value: 0.125, formula: "A1/80", cached: true, display: "12.50%" },
    { type: "number", address: "D1", value: -12345.6, display: "(¥12,345.60)" },
    { type: "blank", address: "E1", value: null, formula: "A1*2", cached: false },
    { type: "string", address: "F1", value: "001" },
  ]);
});

test("Excel calendar systems preserve the 1900 leap-day convention, elapsed hours and midnight", async () => {
  const codes = new Map([[164, 'yyyy"年"mm"月"dd"日"'], [165, "hh:mm:ss.000"]]);
  const date = (value: number) => xlsxDisplay(value, 164, codes, false);
  assert.equal(date(59), "1900年02月28日");
  assert.equal(date(60), "1900年02月29日");
  assert.equal(date(61), "1900年03月01日");
  assert.equal(date(-1), null);
  assert.equal(xlsxDisplay(0, 19, codes, false), "12:00:00 AM");
  assert.equal(xlsxDisplay(1.5, 46, codes, false), "36:00:00");
  assert.equal(xlsxDisplay(45292.9999999, 164, codes, false), "2024年01月01日");
  assert.equal(xlsxDisplay(45292 + 3661.321 / 86400, 165, codes, false), "01:01:01.321");
  const table = await readTable(await workbook('<row><c s="1"><v>0</v></c><c s="1"><v>43830</v></c></row>',
    '<cellXfs><xf/><xf numFmtId="14"/></cellXfs>', { date1904: true }), "xlsx", range);
  assert.deepEqual(table.cells.map(c => c.display), ["01-01-04", "01-01-24"]);
});

test("ISO calendar cells retain their original spelling and never depend on the host timezone", async () => {
  const cells = '<row><c s="1" t="d"><v>2024-02-29T22:43:55</v></c><c s="1" t="d"><v>2023-02-29</v></c></row>';
  const styles = '<numFmts><numFmt numFmtId="164" formatCode="[$-409]ddd, mmm d, yyyy hh:mm:ss"/></numFmts>' +
    '<cellXfs><xf/><xf numFmtId="164"/></cellXfs>';
  for (const date1904 of [false, true]) {
    const table = await readTable(await workbook(cells, styles, { date1904 }), "xlsx", range);
    assert.equal(table.cells[0].value, "2024-02-29T22:43:55");
    assert.equal(table.cells[0].display, "Thu, Feb 29, 2024 22:43:55");
    assert.equal(table.cells[1].display, null);
  }
});

test("cell, row, column and named styles respect precedence inside a requested range", async () => {
  const data = await workbook(
    '<row r="2" customFormat="true" s="1"><c r="B2"><v>0.2</v></c><c s="0"><v>42</v></c></row>' +
      '<row><c r="B3"><v>1234</v></c><c s="3"><v>1.25</v></c></row>',
    '<cellStyleXfs><xf numFmtId="7"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="9"/>' +
      '<xf numFmtId="3"/><xf applyNumberFormat="0" xfId="0" numFmtId="10"/></cellXfs>',
    { columns: '<cols><col min="1" max="16384" style="2"/></cols>' });
  const table = await readTable(data, "xlsx", tableRange.parse({ startRow: 2, startColumn: 2, rowCount: 2, columnCount: 2 }));
  assert.deepEqual(table.cells.map(c => c.display), ["20%", undefined, "1,234", "$1.25"]);
});

test("custom numeric patterns preserve literals, scaling, mandatory digits, sign sections and hidden values", () => {
  function render(value: number, code: string) { return xlsxDisplay(value, 164, new Map([[164, code]]), false); }
  assert.equal(render(1.005, "0.00"), "1.01");
  assert.equal(render(123, '"ID;"00000'), "ID;00123");
  assert.equal(render(0, '0.00;[Red](0.00);"—";@'), "—");
  assert.equal(render(0, '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)'), "-");
  assert.equal(render(1, ";;;"), "");
  assert.equal(render(0.5, "0.00\\%"), "0.50%");
  assert.equal(render(1234567, '0.0,,"M"'), "1.2M");
  assert.equal(render(-1234.5, '"USD "#,##0.0##'), "-USD 1,234.5");
  for (const code of ['"bad', "[>50]0;0", "# ?/?", "0".repeat(256), "0.00000000000000000000", "yyyy-ss0"]) {
    assert.equal(render(12, code), null, code);
  }
});

test("unknown styles preserve raw data and style XML retains workbook safety limits", async () => {
  const rows = '<row><c s="1"><v>2</v></c><c s="4"><v>3</v></c></row>';
  const styles = '<cellXfs><xf/><xf numFmtId="167"/></cellXfs>';
  const result = await readTable(await workbook(rows, styles), "xlsx", range);
  assert.deepEqual(result.cells.map(c => [c.value, c.display]), [[2, null], [3, null]]);
  await assert.rejects(readTable(await workbook(rows, styles, { external: true }), "xlsx", range), { code: "UNSUPPORTED_MEDIA_TYPE" });
  await assert.rejects(readTable(await workbook(rows, styles + " ".repeat(2 * 1024 * 1024)), "xlsx", range), { code: "PAYLOAD_TOO_LARGE" });
});

test("display text counts against the result budget", async () => {
  const rows = ('<row>' + '<c s="1"><v>42</v></c>'.repeat(12) + '</row>').repeat(20);
  const styles = '<numFmts><numFmt numFmtId="164" formatCode="0&quot;' + "单".repeat(200) + '&quot;"/></numFmts>' +
    '<cellXfs><xf/><xf numFmtId="164"/></cellXfs>';
  const table = await readTable(await workbook(rows, styles), "xlsx", range);
  assert.equal(table.complete, false);
  assert.ok(table.cells.length && table.cells.length < 240);
  assert.ok(Buffer.byteLength(JSON.stringify(table.cells)) <= 32768);
});

test("aggregate arguments distinguish bare references from arithmetic starting with a reference", async () => {
  const bytes = await workbook('<row><c><v>3</v></c><c><f>SUM(A1*2+1,A1:A1)</f></c>' +
    '<c><f>AVERAGE(A2,A1,A2+1)</f></c><c><f>SUM(A1/0)</f></c></row>', "");
  const { cells } = await readTable(bytes, "xlsx", { ...range, recalculate: true });
  assert.deepEqual(cells.slice(1).map(cell => cell.calculation), [
    { status: "calculated", value: 10, cache: "missing" },
    { status: "calculated", value: 2, cache: "missing" },
    { status: "division-by-zero" },
  ]);
});

test("numeric formula recalculation follows sheet references without reusing stale caches", async () => {
  const zip = await JSZip.loadAsync(await workbook(
    '<row><c><f>SUM(\'Prior year\'!$A$1:B1)*2</f><v>1</v></c><c><f>A1/4</f></c><c><f>C1</f></c>' +
    '<c><f>IF(1,2,3)</f><v>42</v></c><c><f>D1+1</f></c><c><f>1/0</f></c><c><f>2+3*4</f><v>14</v></c>' +
    '<c><f>Unknown!A1</f></c><c><f>SUM(A2:XFD9999)</f></c></row>', ""));
  for (const [file, tag, addition] of [
    ["xl/workbook.xml", "</sheets>", '<sheet name="Prior year" sheetId="2" r:id="b"/>'],
    ["xl/_rels/workbook.xml.rels", "</Relationships>", '<Relationship Id="b" Type="' + rel + '/worksheet" Target="worksheets/b.xml"/>'],
  ]) zip.file(file, (await zip.file(file)!.async("string")).replace(tag, addition + tag));
  zip.file("xl/worksheets/b.xml", '<worksheet xmlns="' + main + '"><sheetData><row><c><v>2</v></c><c><f>3+5</f></c></row></sheetData></worksheet>');
  const bytes = await zip.generateAsync({ type: "nodebuffer" });
  assert.ok((await readTable(bytes,"xlsx",range)).cells.every(c => !c.calculation));
  const { cells } = await readTable(bytes, "xlsx", { ...range, recalculate: true });
  assert.equal(cells[0].value, 1);
  assert.equal(cells[1].cached, false);
  assert.deepEqual(cells.map(c => c.calculation), [
    { status: "calculated", value: 20, cache: "differs" }, { status: "calculated", value: 5, cache: "missing" },
    { status: "cycle" }, { status: "unsupported" }, { status: "unsupported" }, { status: "division-by-zero" },
    { status: "calculated", value: 14, cache: "matches" }, { status: "invalid-reference" }, { status: "limit" },
  ]);
});

test("array caches never become fresh dependencies and floating point rounding does not flag stale values", async () => {
  const bytes = await workbook('<row><c><f t="array" ref="A1:B1">1</f><v>1</v></c><c><v>2</v></c>' +
    '<c><f>B1+1</f></c><c><f>0.1+0.2</f><v>0.3</v></c></row>', "");
  const { cells } = await readTable(bytes, "xlsx", { ...range, recalculate:true });
  assert.equal(cells[2].calculation?.status,"unsupported");
  assert.equal(cells[3].calculation?.cache,"matches");
});
