import { findNodeAtLocation, parseTree, type Node, type ParseError } from "jsonc-parser";
import { z } from "zod";
import { ApiError } from "@/lib/server/api-error";

const index = z.number().int().min(1).max(10_000);
export const notebookRange = z.strictObject({ startCell: index.default(1), count: z.number().int().min(1).max(30).default(10) });
export const cellEdits = z.array(z.strictObject({ cell: index, source: z.string() })).min(1).max(30);
const invalid = (message: string) => new ApiError({ code: "VALIDATION_ERROR", message });
const field = (node: Node, name: string) => {
  const keys = node.children?.filter(pair => pair.children?.[0]?.value === name);
  if (keys && keys.length > 1) throw invalid("Ambiguous notebook field: " + name);
  return findNodeAtLocation(node, [name]);
};
function parse(path: string, text: string) {
  if (!/\.ipynb$/i.test(path) || text.length > 2_000_000) throw invalid("Choose an .ipynb file up to two million characters.");
  const errors: ParseError[] = [];
  let root: Node | undefined;
  try { root = parseTree(text, errors, { disallowComments: true }); } catch { throw invalid("Notebook nesting is too deep."); }
  const cells = root && field(root, "cells");
  if (errors.length || !root || field(root, "nbformat")?.value !== 4 || cells?.type !== "array" || !cells.children || cells.children.length > 10_000)
    throw invalid("Expected a valid nbformat 4 notebook with at most 10,000 cells.");
  return cells.children;
}
function inspect(cell: Node | undefined) {
  if (!cell || cell.type !== "object") throw invalid("Invalid notebook cell index or structure.");
  const node = field(cell, "source");
  const type = field(cell, "cell_type")?.value;
  if (!["code", "markdown", "raw"].includes(type) || !node ||
    !(node.type === "string" || (node.type === "array" && node.children?.every(child => child.type === "string"))))
    throw invalid("Invalid notebook cell type or source.");
  return { node, type, source: node.type === "string" ? String(node.value) : node.children!.map(child => child.value).join("") };
}

export function readCells(path: string, text: string, range: z.infer<typeof notebookRange>) {
  const all = parse(path, text);
  const start = range.startCell - 1;
  const cells = all.slice(start, start + range.count).map((cell, i) => {
    const { type, source } = inspect(cell);
    return { cell: start + i + 1, type, source, savedOutputs: field(cell, "outputs")?.children?.length ?? 0 };
  });
  if (Buffer.byteLength(JSON.stringify(cells)) > 32_768) throw invalid("Notebook preview exceeds 32 KiB. Request fewer cells or read raw lines.");
  return { totalCells: all.length, cells, nextCell: start + cells.length < all.length ? start + cells.length + 1 : null };
}

// Replace only the source JSON token. Re-serializing the whole notebook can
// round large metadata integers or rewrite unrelated output and attachments.
export function replaceCells(path: string, text: string, edits: z.infer<typeof cellEdits>) {
  const all = parse(path, text);
  if (new Set(edits.map(e => e.cell)).size !== edits.length) throw invalid("Each notebook cell may be edited once per request.");
  let cursor = 0, next = "";
  const regions = edits.slice().sort((a,b) => a.cell - b.cell).flatMap(edit => {
    const { node, source } = inspect(all[edit.cell - 1]);
    if (edit.source === source) return [];
    if (/\0|[\uD800-\uDFFF]/u.test(edit.source)) throw invalid("Cell source must be valid Unicode without NUL.");
    const start = node.offset, end = start + node.length;
    const value = JSON.stringify(node.type === "array" ? edit.source.match(/[^\n]*\n|[^\n]+$/g) ?? [] : edit.source);
    next += text.slice(cursor, start) + value;
    cursor = end;
    return [{ start, end, text: value }];
  });
  const result = next + text.slice(cursor);
  if (result.length > 2_000_000) throw invalid("Notebook exceeds two million characters after editing.");
  return { text: result, regions };
}
