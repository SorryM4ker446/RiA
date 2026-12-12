import { DOMParser, onWarningStopParsing } from "@xmldom/xmldom";

/** Parse source XML without document type declarations or entity definitions. */
export function parseFileXml(text: string) {
  if (/<!doctype\b/i.test(text)) throw new Error("Document type declarations are unsupported");
  return new DOMParser({ onError: onWarningStopParsing }).parseFromString(text, "application/xml");
}
