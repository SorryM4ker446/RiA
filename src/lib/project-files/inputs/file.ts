import { z } from "zod";
import { DOCUMENT_LIMITS } from "@/lib/documents/types";
import { LOCAL_FILE_LIMITS } from "@/lib/local-files/limits";
import { workspacePathKey } from "../relative-name";

export const PROJECT_FILE_LIMITS = {
  readLines: 2000,
  defaultLines: 400,
  readBytes: 64 * 1024,
  lineCharacters: 2000,
  edits: 50,
  editCharacters: 1_000_000,
  diffCharacters: 60_000,
  fileListPreviewCharacters: 4000,
} as const;

const hashSchema = z.string().regex(/^[0-9a-f]{16}$/);
export const projectGrantId = z.string().min(1).max(200).describe("ID of the conversation's granted workspace.");
export const artifactPath = z.string().trim().min(1).max(4000).refine(value =>
  !/^[\\/]|[:\0\r\n]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value) &&
  workspacePathKey(value).split("/").every(segment => segment && segment !== "."));
export const requiredFiles = z.array(artifactPath).min(1).max(100);

// Preserve whole paths in reminders and model-facing exit receipts. Evidence
// checks always use the original declaration, even for very long lists.
export function fileListPreview(paths: string[]) {
  let remaining: number = PROJECT_FILE_LIMITS.fileListPreviewCharacters;
  const shown: string[] = [];
  for (const path of paths) {
    remaining -= JSON.stringify(path).length + 1;
    if (remaining < 0) break;
    shown.push(path);
  }
  return { paths: shown, omitted: paths.length - shown.length || undefined };
}

export const projectPath = z.string().min(1).max(2000).describe("Workspace-relative path (an initial ./ or .\\ is optional), or an absolute path inside the workspace. Do not use .. or an interior . segment.");

const encodingField = z.enum(["utf-8", "utf-16le", "utf-16be", "gbk", "windows-1252", "shift_jis"]).optional()
  .describe("Explicit text encoding for ambiguous or legacy files. Repeat on edit. BOM must match.");

export const localContentFormats = z.enum(["png", "jpeg", "webp", "gif", "pdf", "docx"]);
export const documentReadFields = {
  startPage: z.number().int().min(1).max(DOCUMENT_LIMITS.pages).optional().describe("First PDF page (1-based). Omit for DOCX."),
  startOffset: z.number().int().min(0).max(DOCUMENT_LIMITS.characters).optional().describe("Character offset returned by the previous excerpt, within the selected page or the DOCX text."),
};

const cellIndex = z.number().int().min(1).max(10_000);
export const notebookRange = z.strictObject({ startCell: cellIndex.default(1), count: z.number().int().min(1).max(30).default(10) });
export const cellEdits = z.array(z.strictObject({ cell: cellIndex, source: z.string() })).min(1).max(30);

export const tableRange = z.strictObject({
  recalculate: z.boolean().optional().describe("XLSX only. Recompute numeric arithmetic, SUM, AVERAGE, COUNT, MIN and MAX with internal sheet references. Compare calculation with the saved cache."),
  sheet: z.string().min(1).max(31).optional().describe("XLSX worksheet name. Omit to read the first worksheet."),
  startRow: z.number().int().min(1).max(1_048_576).default(1),
  startColumn: z.number().int().min(1).max(16_384).default(1),
  rowCount: z.number().int().min(1).max(40).default(20),
  columnCount: z.number().int().min(1).max(20).default(12),
}).refine(range => range.startRow + range.rowCount <= 1_048_577 && range.startColumn + range.columnCount <= 16_385,
  "The range must fit within 1,048,576 rows and 16,384 columns.");

export const readProjectFileInputSchema = z.strictObject({
  grantId: projectGrantId,
  path: projectPath,
  startLine: z.number().int().min(1).default(1).describe("First 1-based line to return."),
  lineCount: z.number().int().min(1).max(PROJECT_FILE_LIMITS.readLines).default(PROJECT_FILE_LIMITS.defaultLines),
});
export type ReadProjectFileInput = z.infer<typeof readProjectFileInputSchema>;

export const textColumnFields = {
  encoding: encodingField,
  notebook: notebookRange.optional().describe("Read .ipynb sources by 1-based cell range. Outputs are counted, never executed."),
  startColumn: z.number().int().min(1).max(LOCAL_FILE_LIMITS.fileBytes + 1).optional().describe("Read only startLine from this 1-based UTF-16 column. Use a search result column or a line's nextColumn."),
  expectedHash: hashSchema.optional().describe("Hash from the search or previous read. Refuses if the file changed."),
};

export const readProjectFileToolInput = readProjectFileInputSchema.extend({ ...documentReadFields, ...textColumnFields,
  pdfView: z.enum(["image", "ocr"]).optional().describe("Render one PDF page as a picture or read a scanned page with OCR. Choose startPage (default 1). Omit pdfView for embedded text."),
  svgView: z.literal("image").optional().describe("Render a static SVG as a picture. Omit svgView to read the SVG source."),
  table: tableRange.optional().describe("Read a bounded CSV or XLSX range as cells. XLSX defaults to the first sheet and range A1:L20. CSV defaults to raw text when table is omitted."),
});

export type FileEdit = { oldText: string; newText: string; replaceAll?: boolean; contextBefore?: string; contextAfter?: string };
export function editSize(edit: FileEdit) {
  return edit.oldText.length + edit.newText.length + (edit.contextBefore?.length ?? 0) + (edit.contextAfter?.length ?? 0);
}

export function validEdit(edit: FileEdit) {
  if (!edit.contextBefore && !edit.contextAfter) return !!edit.oldText;
  return !edit.replaceAll && !!(edit.oldText || edit.newText) &&
    ![edit.contextBefore, edit.contextAfter, edit.oldText, edit.newText].some(value => value && /[\uD800-\uDFFF]/u.test(value));
}

export const projectEditBindingSchema = z.strictObject({
  grantId: z.string().min(1), revision: z.string().min(1), cwd: z.string().min(1), path: z.string().min(1),
  beforeHash: hashSchema.nullable(), afterHash: hashSchema,
  diff: z.string(), added: z.number().int().nonnegative(), removed: z.number().int().nonnegative(), created: z.boolean(),
  instructionsVersion: hashSchema.nullable().optional(),
  fileVersion: z.string().max(200).nullable().optional(),
  /** Set when the file no longer matches what was proposed; execution refuses. */
  stale: z.boolean().optional(),
});
export type ProjectEditBinding = z.infer<typeof projectEditBindingSchema>;

export const editProjectFileFields = z.strictObject({
  grantId: projectGrantId,
  path: projectPath,
  expectedHash: hashSchema.optional().describe("Hash returned by readProjectFile for this file. Required when the file exists; omit to create a new file."),
  edits: z.array(z.strictObject({
    oldText: z.string().describe("Exact text to replace. Empty only for insertion with unique surrounding context."),
    newText: z.string().describe("Replacement text; empty deletes oldText."),
    contextBefore: z.string().min(1).optional().describe("Exact unchanged text immediately before oldText, including whitespace."),
    contextAfter: z.string().min(1).optional().describe("Exact unchanged text immediately after oldText, including whitespace."),
    replaceAll: z.boolean().optional().describe("Replace every occurrence instead of requiring exactly one."),
  }).refine(validEdit, "Use unique context for insertions. Do not combine context with replaceAll.")).min(1).max(PROJECT_FILE_LIMITS.edits).optional(),
  encoding: encodingField,
  cells: cellEdits.optional().describe("Replace source in existing .ipynb cells by 1-based cell number. Keep metadata and saved outputs, which may be stale."),
  format: z.literal("typescript").optional().describe("Format an existing JS or TS file with the bundled formatter (two spaces). Use alone with expectedHash."),
  content: z.string().optional().describe("Complete file content, to create a new file or rewrite an existing one."),
  instructionsVersion: hashSchema.optional().describe("When the target directory has scoped AGENTS.md instructions, use the version returned with them by listProjectDirectory or readProjectFile."),
  binding: projectEditBindingSchema.optional(),
});
export const singleEditMode = (input: { edits?: unknown; content?: string; format?: string; cells?: unknown }) =>
  [input.edits, input.content, input.format, input.cells].filter(value => value !== undefined).length === 1;
export const editModeMessage = "Provide either edits or content, or format or cells alone.";
export const singleEditFields = editProjectFileFields.extend({
  deferDiagnostics: z.boolean().optional().describe("JS/TS saves run diagnostics by default. Set true for intermediate edits when checking affected files together later. Nothing is queued. Use navigateProjectCode for that check if available."),
});
export const editProjectFileInputSchema = singleEditFields.refine(singleEditMode, editModeMessage);
export type EditProjectFileInput = z.infer<typeof editProjectFileInputSchema>;
