import path from "node:path";
import type { Element } from "@xmldom/xmldom";
import JSZip from "jszip";
import { z } from "zod";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { decodeProjectText } from "./text";
import { parseFileXml } from "./xml";
import { calculator } from "./xlsx-calculate";
import { xlsxDisplay } from "./xlsx-format";

const maxInputBytes = 8 * 1024 * 1024;
const maxPartBytes = 2 * 1024 * 1024;
const maxResultBytes = 32 * 1024;
const maxCellLength = 512;
const spreadsheetNamespaces = new Set([
  "http://schemas.openxmlformats.org/spreadsheetml/2006/main", "http://purl.oclc.org/ooxml/spreadsheetml/main",
]);
const relationshipNamespaces = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships", "http://purl.oclc.org/ooxml/officeDocument/relationships",
];

export const tableRange = z.strictObject({
  recalculate: z.boolean().optional().describe("XLSX only. Recompute numeric arithmetic, SUM, AVERAGE, COUNT, MIN and MAX with internal sheet references. Compare calculation with the saved cache."),
  sheet: z.string().min(1).max(31).optional().describe("XLSX worksheet name. Omit to read the first worksheet."),
  startRow: z.number().int().min(1).max(1_048_576).default(1),
  startColumn: z.number().int().min(1).max(16_384).default(1),
  rowCount: z.number().int().min(1).max(40).default(20),
  columnCount: z.number().int().min(1).max(20).default(12),
}).refine(range => range.startRow + range.rowCount <= 1_048_577 && range.startColumn + range.columnCount <= 16_385,
  "The range must fit within 1,048,576 rows and 16,384 columns.");
type TableRange = z.infer<typeof tableRange>;
type Format = "csv" | "xlsx";
type Cell = { address: string; type: "string" | "number" | "boolean" | "date" | "error" | "blank"; value: string | number | boolean | null;
  calculation?: ReturnType<ReturnType<typeof calculator>>; display?: string | null; formula?: string | null; cached?: boolean; truncated?: true };
type SheetRead = { sheets: string[]; sheet: string | null; cells: Cell[]; merged: string[] };

export function tableFormat(filename: string, requested: boolean): Format | undefined {
  const extension = path.extname(filename).toLowerCase();
  if (extension === ".xlsx") return "xlsx";
  if (requested && extension === ".csv") return "csv";
}

const invalidTable = () => new ApiError({ code: "UNSUPPORTED_MEDIA_TYPE", message: t("server.localContent.invalidTable") });
const tooLarge = () => new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.localContent.tableTooLarge") });

function address(row: number, column: number) {
  let name = "";
  for (let current = column; current > 0; current = Math.floor((current - 1) / 26)) {
    name = String.fromCharCode(65 + (current - 1) % 26) + name;
  }
  return `${name}${row}`;
}

function coordinates(reference: string) {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(reference);
  if (!match) throw invalidTable();
  const row = Number(match[2]);
  let column = 0;
  for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
  if (row > 1_048_576 || column > 16_384) throw invalidTable();
  return { row, column };
}

/** A row is a CSV record, including any line breaks within a quoted field. */
function* csvRows(text: string, range: TableRange, signal?: AbortSignal) {
  let offset = 0;
  let row = 0;
  while (offset < text.length) {
    signal?.throwIfAborted();
    if (++row >= range.startRow + range.rowCount) return;
    const fields: Cell[] = [];
    let column = 0;
    while (true) {
      column++;
      const include = row >= range.startRow && column >= range.startColumn && column < range.startColumn + range.columnCount;
      let value = "";
      if (text[offset] === '"') {
        const start = ++offset;
        let from = start;
        while (true) {
          const quote = text.indexOf('"', from);
          if (quote < 0) throw invalidTable();
          if (text[quote + 1] !== '"') {
            if (include) value = text.slice(start, quote).replaceAll('""', '"');
            offset = quote + 1;
            break;
          }
          from = quote + 2;
        }
      } else {
        const start = offset;
        while (offset < text.length && !",\r\n".includes(text[offset])) {
          if (text[offset] === '"') throw invalidTable();
          offset++;
        }
        if (include) value = text.slice(start, offset);
      }
      if (include) fields.push({ address: address(row, column), type: "string", value });
      if (text[offset] === ",") { offset++; continue; }
      if (text[offset] === "\r") offset++;
      else if (offset < text.length && text[offset] !== "\n") throw invalidTable();
      if (text[offset] === "\n") offset++;
      break;
    }
    yield* fields;
  }
}

function csvSelection(bytes: Buffer, range: TableRange, signal?: AbortSignal): SheetRead {
  if (range.sheet !== undefined) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.localContent.invalidTableRange") });
  const { text, eol } = decodeProjectText(bytes);
  const cells = [...csvRows(eol === "crlf" ? text.replace(/\n/g, "\r\n") : text, range, signal)];
  return { sheets: [], sheet: null, cells, merged: [] };
}

function children(node: Element, name: string) {
  return Array.from(node.childNodes).filter((child): child is Element => child.nodeType === 1 &&
    (child as Element).localName === name && (child as Element).namespaceURI === node.namespaceURI);
}
const child = (node: Element, name: string) => children(node, name)[0];

async function xmlPart(zip: JSZip, name: string, signal?: AbortSignal) {
  const file = zip.file(name);
  if (!file) throw invalidTable();
  const parts: Buffer[] = [];
  let size = 0;
  // JSZip's file stream can pause the inflater before the next compressed chunk.
  const stream = (file as JSZip.JSZipObject & { internalStream(type: "nodebuffer"): JSZip.JSZipStreamHelper<Buffer> }).internalStream("nodebuffer");
  await new Promise<void>((resolve, reject) => {
    const abort = () => stop(signal!.reason);
    function stop(error: unknown) {
      stream.pause();
      signal?.removeEventListener("abort", abort);
      reject(error);
    }
    stream.on("data", chunk => {
      size += chunk.length;
      if (size > maxPartBytes) stop(tooLarge());
      else parts.push(chunk);
    }).on("end", () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }).on("error", stop);
    if (signal?.aborted) abort();
    else {
      signal?.addEventListener("abort", abort, { once: true });
      stream.resume();
    }
  });
  const xml = parseFileXml(decodeProjectText(Buffer.concat(parts, size)).text).documentElement;
  if (!xml) throw invalidTable();
  return xml;
}

async function workbookXml(zip: JSZip, filename: string, tag: string, signal?: AbortSignal) {
  const xml = await xmlPart(zip, filename, signal);
  if (xml.localName !== tag || !xml.namespaceURI || !spreadsheetNamespaces.has(xml.namespaceURI)) throw invalidTable();
  return xml;
}

async function relationships(zip: JSZip, filename: string, signal?: AbortSignal) {
  const file = filename ? path.posix.join(path.posix.dirname(filename), "_rels", `${path.posix.basename(filename)}.rels`) : "_rels/.rels";
  const xml = await xmlPart(zip, file, signal);
  if (xml.localName !== "Relationships" || xml.namespaceURI !== "http://schemas.openxmlformats.org/package/2006/relationships") throw invalidTable();
  const list = children(xml, "Relationship");
  const indexed = new Map(list.map(entry => [entry.getAttribute("Id"), entry]));
  if (indexed.has(null) || indexed.size !== list.length) throw invalidTable();
  return {
    find(type: string, id?: string) {
      const matchesType = (entry: Element) => relationshipNamespaces.some(uri => entry.getAttribute("Type") === `${uri}/${type}`);
      const entry = id === undefined ? list.find(matchesType) : indexed.get(id);
      if (!entry || !matchesType(entry)) return;
      const target = entry.getAttribute("Target");
      if (!target || entry.getAttribute("TargetMode") === "External" || /[:\\?#%]/.test(target)) throw invalidTable();
      return path.posix.resolve("/", path.posix.dirname(filename), target).slice(1);
    },
  };
}

function richText(node: Element) {
  const text = child(node, "t");
  return text ? text.textContent ?? "" : children(node, "r").map(run => child(run, "t")?.textContent ?? "").join("");
}

function styleIndex(value: string | null) {
  return value === null ? 0 : /^\d{1,9}$/.test(value) ? Number(value) : -1;
}

function numberFormats(styles: Element) {
  const custom = new Map<number, string>();
  const formats = child(styles, "numFmts");
  for (const element of formats ? children(formats, "numFmt") : []) {
    const id = styleIndex(element.getAttribute("numFmtId"));
    if (id > 0) custom.set(id, custom.has(id) ? "" : element.getAttribute("formatCode") ?? "");
  }
  const cell = child(styles, "cellXfs");
  const base = child(styles, "cellStyleXfs");
  const defaults = base ? children(base, "xf") : [];
  const ids = (cell ? children(cell, "xf") : []).map(xf => {
    const inherited = xf.getAttribute("xfId");
    const format = xf.getAttribute("numFmtId");
    const apply = xf.getAttribute("applyNumberFormat");
    if (apply === "0" || apply === "false" || (format === null && inherited !== null)) {
      const parent = defaults[styleIndex(inherited)];
      return parent ? styleIndex(parent.getAttribute("numFmtId")) : inherited === null ? 0 : -1;
    }
    return styleIndex(format);
  });
  return (index: number, value: number | string, date1904: boolean) => xlsxDisplay(value, ids[index] ?? -1, custom, date1904);
}

function xlsxCell(entry: Element, name: string, strings: string[]): Cell {
  const type = entry.getAttribute("t");
  const stored = child(entry, "v")?.textContent;
  const raw = stored === "" && type !== "str" ? undefined : stored;
  const formula = child(entry, "f");
  const data = { address: name, ...(formula ? { formula: formula.textContent || null, cached: raw != null } : {}) };
  if (type === "inlineStr") {
    const inline = child(entry, "is");
    return { ...data, type: "string", value: inline ? richText(inline) : "" };
  }
  if (raw == null) return { ...data, type: "blank", value: null };
  if (type === "s") {
    if (!/^\d+$/.test(raw) || !Object.hasOwn(strings, Number(raw))) throw invalidTable();
    return { ...data, type: "string", value: strings[Number(raw)] };
  }
  if (type === "str" || type === "d" || type === "e") return { ...data, type: type === "d" ? "date" : type === "e" ? "error" : "string", value: raw };
  if (type === "b" && (raw === "0" || raw === "1")) return { ...data, type: "boolean", value: raw === "1" };
  if ((type === null || type === "n") && raw.trim() && Number.isFinite(Number(raw))) return { ...data, type: "number", value: Number(raw) };
  throw invalidTable();
}

async function xlsxSelection(bytes: Buffer, range: TableRange, signal?: AbortSignal): Promise<SheetRead> {
  const zip = await JSZip.loadAsync(bytes);
  if (Object.keys(zip.files).length > 1000) throw tooLarge();
  const root = await relationships(zip, "", signal);
  const workbookFile = root.find("officeDocument");
  if (!workbookFile) throw invalidTable();
  const workbook = await workbookXml(zip, workbookFile, "workbook", signal);
  const links = await relationships(zip, workbookFile, signal);
  const sheetsXml = child(workbook, "sheets");
  const entries = sheetsXml ? children(sheetsXml, "sheet") : [];
  if (entries.length > 100) throw tooLarge();
  const sheets = entries.flatMap(sheet => {
    const name = sheet.getAttribute("name");
    const id = relationshipNamespaces.map(uri => sheet.getAttributeNS(uri, "id")).find(Boolean);
    const filename = id && links.find("worksheet", id);
    return name && filename ? [{ name, filename }] : [];
  });
  const selected = range.sheet === undefined ? sheets[0] : sheets.find(item => item.name === range.sheet);
  if (!selected) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.localContent.invalidTableRange"), details: { sheets: sheets.map(sheet => sheet.name) } });
  const worksheet = await workbookXml(zip, selected.filename, "worksheet", signal);
  const table = child(worksheet, "sheetData");
  const columnStyles = new Map<number, string>();
  for (const group of children(worksheet, "cols")) {
    for (const col of children(group, "col")) {
      const style = col.getAttribute("style");
      if (style === null) continue;
      const from = Math.max(range.startColumn, styleIndex(col.getAttribute("min")));
      const to = Math.min(range.startColumn + range.columnCount - 1, styleIndex(col.getAttribute("max")));
      for (let i = from; i <= to; i++) columnStyles.set(i, style);
    }
  }
  const selectedCells: { entry: Element; ref: string; style: number }[] = [];
  let previousRow = 0;
  for (const row of table ? children(table, "row") : []) {
    signal?.throwIfAborted();
    const rowCells = children(row, "c");
    const firstRef = rowCells[0]?.getAttribute("r");
    const number = row.getAttribute("r");
    const rowNumber = number === null ? firstRef ? coordinates(firstRef).row : previousRow + 1 : coordinates(`A${number}`).row;
    previousRow = rowNumber;
    if (rowNumber < range.startRow || rowNumber >= range.startRow + range.rowCount) continue;
    const rowStyle = ["1", "true"].includes(row.getAttribute("customFormat") ?? "") ? row.getAttribute("s") : null;
    let previousColumn = 0;
    for (const entry of rowCells) {
      const ref = entry.getAttribute("r") ?? address(rowNumber, previousColumn + 1);
      const { row, column } = coordinates(ref);
      if (row !== rowNumber) throw invalidTable();
      previousColumn = column;
      if (column >= range.startColumn && column < range.startColumn + range.columnCount) {
        const style = styleIndex(entry.getAttribute("s") ?? rowStyle ?? columnStyles.get(column) ?? null);
        selectedCells.push({ entry, ref, style });
      }
    }
  }
  if (selectedCells.length > range.rowCount * range.columnCount || new Set(selectedCells.map(cell => cell.ref)).size !== selectedCells.length) throw invalidTable();
  const sharedFile = selectedCells.some(({ entry }) => entry.getAttribute("t") === "s") ? links.find("sharedStrings") : undefined;
  const strings = sharedFile ? children(await workbookXml(zip, sharedFile, "sst", signal), "si").map(richText) : [];
  const cells = selectedCells.map(({ entry, ref }) => xlsxCell(entry, ref, strings));
  if (cells.some(cell => cell.type === "number" || cell.type === "date")) {
    const styleFile = links.find("styles");
    const display = styleFile ? numberFormats(await workbookXml(zip, styleFile, "styleSheet", signal)) : undefined;
    const date1904 = ["1", "true"].includes(child(workbook, "workbookPr")?.getAttribute("date1904") ?? "");
    for (const [index, cell] of cells.entries()) {
      if (typeof cell.value !== "number" && !(typeof cell.value === "string" && cell.type === "date")) continue;
      const style = selectedCells[index].style;
      const text = display ? display(style, cell.value, date1904) : style === 0 ? undefined : null;
      if (text !== undefined) cell.display = text;
    }
  }
  if (range.recalculate && cells.some(cell => cell.formula !== undefined)) {
    const book = new Map<string, Map<string, Cell>>();
    let count = 0;
    for (const page of [selected, ...sheets.filter(s => s !== selected)].slice(0, 8)) {
      const data = page === selected ? table : child(await workbookXml(zip, page.filename, "worksheet", signal), "sheetData");
      const index = new Map<string, Cell>();
      const spill = new Set<string>();
      const key = page.name.toUpperCase();
      if (book.has(key)) throw invalidTable();
      book.set(key, index);
      let previous = 0;
      for (const row of data ? children(data, "row") : []) {
        signal?.throwIfAborted();
        const entries = children(row, "c");
        const first = entries[0]?.getAttribute("r");
        const n = row.getAttribute("r");
        previous = n !== null ? coordinates("A" + n).row : first ? coordinates(first).row : previous + 1;
        let column = 0;
        for (const entry of entries) {
          if (++count > 50_000) throw tooLarge();
          const ref = entry.getAttribute("r") ?? address(previous, column + 1);
          const coord = coordinates(ref);
          if (coord.row !== previous || index.has(ref)) throw invalidTable();
          column = coord.column;
          const formula = child(entry, "f");
          const unsupported = formula && ![null, "normal"].includes(formula.getAttribute("t"));
          const area = unsupported && formula.getAttribute("ref");
          if (area) {
            const ends = area.split(":");
            if (ends.length > 2) throw invalidTable();
            const a = coordinates(ends[0]), b = coordinates(ends.at(-1)!);
            if (b.row < a.row || b.column < a.column) throw invalidTable();
            for (let r = a.row; r <= b.row; r++) for (let c = a.column; c <= b.column; c++) {
              if (++count > 50_000) throw tooLarge();
              spill.add(address(r,c));
            }
          }
          const cell: Cell = unsupported ? { address: ref, type: "blank", value: null, formula: null }
            : entry.getAttribute("t") === "s" ? { address: ref, type: "string", value: null } : xlsxCell(entry, ref, []);
          index.set(ref, cell);
        }
      }
      // Values in a saved array range are derived from the parent formula.
      for (const ref of spill) index.set(ref, { address: ref, type: "blank", value: null, formula: null });
    }
    const compute = calculator(({sheet,row,column}) => {
      const page = book.get(sheet.toUpperCase());
      if (!page) return sheets.some(s => s.name.toUpperCase() === sheet.toUpperCase()) ? "limit" : "invalid";
      return page.get(address(row,column));
    });
    for (const cell of cells) if (cell.formula !== undefined) {
      cell.calculation = compute({ sheet: selected.name, ...coordinates(cell.address) }, cell.value);
    }
  }
  const mergedXml = child(worksheet, "mergeCells");
  const merged = (mergedXml ? children(mergedXml, "mergeCell") : []).flatMap(entry => {
    const ref = entry.getAttribute("ref");
    if (!ref) return [];
    const [left, right] = ref.split(":");
    if (!right) throw invalidTable();
    const first = coordinates(left), last = coordinates(right);
    return first.row < range.startRow + range.rowCount && last.row >= range.startRow && first.column < range.startColumn + range.columnCount && last.column >= range.startColumn ? [ref] : [];
  });
  return { sheets: sheets.map(sheet => sheet.name), sheet: selected.name, cells, merged };
}

function previewCell(cell: Cell): Cell {
  const truncate = (text: string) => text.slice(0, /[\uDC00-\uDFFF]/.test(text.charAt(maxCellLength)) ? maxCellLength - 1 : maxCellLength);
  const value = typeof cell.value === "string" ? truncate(cell.value) : cell.value;
  const display = typeof cell.display === "string" ? truncate(cell.display) : cell.display;
  const formula = typeof cell.formula === "string" ? truncate(cell.formula) : cell.formula;
  return value !== cell.value || formula !== cell.formula || display !== cell.display
    ? { ...cell, value, ...(display !== undefined ? { display } : {}), ...(formula !== undefined ? { formula } : {}), truncated: true }
    : cell;
}

export async function readTable(bytes: Buffer, format: Format, range: TableRange, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (range.recalculate && format !== "xlsx") throw invalidTable();
  if (bytes.length > maxInputBytes) throw tooLarge();
  try {
    const { cells, merged, ...sheet } = format === "csv" ? csvSelection(bytes, range, signal) : await xlsxSelection(bytes, range, signal);
    signal?.throwIfAborted();
    const preview: Cell[] = [];
    let used = 1; // Opening bracket. Each cell below includes a comma or closing bracket.
    for (const cell of cells) {
      const item = previewCell(cell);
      used += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (used > maxResultBytes) break;
      preview.push(item);
    }
    return { kind: "local-file-table" as const, format, ...sheet,
      range: `${address(range.startRow, range.startColumn)}:${address(range.startRow + range.rowCount - 1, range.startColumn + range.columnCount - 1)}`,
      cells: preview, merged: merged.slice(0, 100), complete: preview.length === cells.length && merged.length <= 100 && !preview.some(cell => cell.truncated) };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ApiError) throw error;
    throw invalidTable();
  }
}
