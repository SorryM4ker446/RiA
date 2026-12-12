import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { localCacheDirectory } from "@/lib/local/data-directory";

const runtimeRequire = process.getBuiltinModule("module").createRequire(join(/* turbopackIgnore: true */ process.cwd(), "package.json"));

// Tesseract.js loads both languages when English is listed first.
export const OCR_LANGUAGES = "eng+chi_sim";
export const OCR_RENDER_SCALE = 200 / 72;
export const OCR_MAX_PIXELS = 12_000_000;
export const OCR_PAGE_TIMEOUT_MS = 180_000;

export async function ocrLanguageDirectory() {
  const directory = join(localCacheDirectory("Document OCR"), "ocr", "languages");
  await mkdir(directory, { recursive: true });
  for (const language of OCR_LANGUAGES.split("+")) {
    const source = join(dirname(runtimeRequire.resolve(`@tesseract.js-data/${language}/package.json`)), "4.0.0_best_int", `${language}.traineddata.gz`);
    const target = join(directory, `${language}.traineddata.gz`);
    const [from, to] = await Promise.all([stat(source), stat(target).catch(() => null)]);
    if (to?.size === from.size) continue;
    const partial = `${target}.${randomUUID()}.partial`;
    try {
      await copyFile(source, partial);
      await rename(partial, target);
    } catch (error) {
      // Another request may finish preparing the same language first.
      if ((await stat(target).catch(() => null))?.size !== from.size) throw error;
    } finally { await rm(partial, { force: true }); }
  }
  return directory;
}

/** Remove spacing between Chinese glyphs while preserving mixed text and line breaks. */
export function cleanOcrText(text: string) {
  const wide = "\\p{Script=Han}\\u3000-\\u303f\\uff00-\\uffef";
  return text.replace(new RegExp(`(?<=[${wide}])[ \\t]+(?=[${wide}])`, "gu"), "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
