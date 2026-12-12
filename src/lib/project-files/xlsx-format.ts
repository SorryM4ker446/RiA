// Deterministic English month/day names and separators. Locale-specific built-ins
// without an unambiguous mapping are left unformatted.
const builtIn = new Map<number, string>([
  [0, "General"], [1, "0"], [2, "0.00"], [3, "#,##0"], [4, "#,##0.00"],
  [5, "$#,##0;($#,##0)"], [6, "$#,##0;($#,##0)"],
  [7, "$#,##0.00;($#,##0.00)"], [8, "$#,##0.00;($#,##0.00)"],
  [9, "0%"], [10, "0.00%"],
  [14, "mm-dd-yy"], [15, "d-mmm-yy"], [16, "d-mmm"], [17, "mmm-yy"],
  [18, "h:mm AM/PM"], [19, "h:mm:ss AM/PM"], [20, "h:mm"], [21, "h:mm:ss"], [22, "m/d/yy h:mm"],
  [37, "#,##0;(#,##0)"], [38, "#,##0;(#,##0)"], [39, "#,##0.00;(#,##0.00)"], [40, "#,##0.00;(#,##0.00)"],
  [41, "#,##0;(#,##0);-"], [42, "$#,##0;($#,##0);$-"],
  [43, "#,##0.00;(#,##0.00);-"], [44, "$#,##0.00;($#,##0.00);$-"],
  [45, "mm:ss"], [46, "[h]:mm:ss"], [47, "mmss.0"], [49, "General"],
]);

type Token = { literal: string } | { field: string };

// Never evaluate formulas or let a workbook supply patterns to a regex engine.
// Keep quoted/escaped semicolons separate from sign-based section delimiters.
function tokenize(code: string) {
  if (code.length > 255 || /[\u0000-\u001f]/.test(code)) return;
  const sections: Token[][] = [[]];
  const pattern = /"[^"]*"|\\.|[_*].|\[[^\]]+\]|am\/pm|a\/p|y+|m+|d+|h+|s+|[0#][0#.,]*|\.0+|./giu;
  for (const [part] of code.matchAll(pattern)) {
    const tokens = sections[sections.length - 1];
    if (part === ";") {
      if (sections.length >= 4) return;
      sections.push([]);
    } else if (part.startsWith('"') && part.length >= 2) tokens.push({ literal: part.slice(1, -1) });
    else if (part.startsWith("\\") && part.length >= 2) tokens.push({ literal: part.slice(1) });
    else if (/^[_*]./u.test(part) || /^\[(?:black|blue|cyan|green|magenta|red|white|yellow|color\d+)\]$/i.test(part)) continue;
    else if (part.startsWith("[$")) {
      if (/^\[\$-(?:409|en-US)\]$/i.test(part)) continue;
      const currency = /^\[\$([^\][;-]{1,10})(?:-[a-f0-9]+)?\]$/i.exec(part);
      if (!currency) return;
      tokens.push({ literal: currency[1] });
    } else if (/^(?:\[h{1,2}\]|\[m{1,2}\]|\[s{1,2}\]|am\/pm|a\/p|yy|yyyy|m{1,5}|d{1,4}|h{1,2}|s{1,2}|[0#][0#.,]*|\.0{1,3}|%)$/i.test(part)) {
      tokens.push({ field: part.toLowerCase() });
    } else if (/^[\p{Sc}年月日时分秒元万亿 +\-/:().,]$/u.test(part)) tokens.push({ literal: part });
    else if (part === "?" && sections.length === 3 && tokens.some(t => "literal" in t && t.literal === "-")) continue;
    else if (sections.length !== 4 || part !== "@") return;
  }
  return sections;
}

const months = "January February March April May June July August September October November December".split(" ");
const weekdays = "Sunday Monday Tuesday Wednesday Thursday Friday Saturday".split(" ");
const digits = (value: number, width: number) => String(value).padStart(width, "0");

function dateText(value: number, tokens: Token[], fields: string[], date1904: boolean) {
  if (value < 0 || value >= 2958466 || fields.some(field => /^[0#%]/.test(field))) return null;
  const fraction = fields.find(field => field.startsWith("."));
  const precision = fraction ? fraction.length - 1 : 0;
  const units = 10 ** precision;
  const scale = fields.some(field => /^\[?s/.test(field)) ? units : 1000;
  const seconds = Math.round(value * 86400 * scale) / scale;
  const day = Math.floor(seconds / 86400);
  // Excel preserves a fictitious leap day at serial 60 for compatibility.
  const date = new Date(Date.UTC(1899, 11, 31 + day + (date1904 ? 1461 : day >= 60 ? -1 : 0)));
  if (date.getUTCFullYear() > 9999) return null;
  const year = date1904 || day ? date.getUTCFullYear() : 1900;
  const month = date1904 || day ? date.getUTCMonth() + 1 : 1;
  const dom = !date1904 && day === 60 ? 29 : !date1904 && !day ? 0 : date.getUTCDate();
  const weekday = weekdays[(day + (date1904 ? 5 : 6)) % 7];
  const hours = Math.floor(seconds / 3600) % 24;
  const halfDay = fields.some(field => field === "am/pm" || field === "a/p");
  let output = "", index = 0;
  for (const token of tokens) {
    if ("literal" in token) { output += token.literal; continue; }
    const field = token.field;
    const n = field.length;
    const previous = fields[index - 1] ?? "", next = fields[index + 1] ?? "";
    index++;
    switch (field[0]) {
      case "y": output += digits(n === 2 ? year % 100 : year, n); break;
      case "d": output += n < 3 ? digits(dom, n) : n === 3 ? weekday.slice(0, 3) : weekday; break;
      case "m":
        if (n <= 2 && (/^\[?h/.test(previous) || /^s/.test(next))) output += digits(Math.floor(seconds / 60) % 60, n);
        else if (n <= 2) output += digits(month, n);
        else output += months[month - 1].slice(0, n === 3 ? 3 : n === 5 ? 1 : undefined);
        break;
      case "h": output += digits(halfDay ? hours % 12 || 12 : hours, n); break;
      case "s": output += digits(Math.floor(seconds) % 60, n); break;
      case "a": output += (hours >= 12 ? "PM" : "AM").slice(0, field === "a/p" ? 1 : 2); break;
      case "[": output += digits(Math.floor(seconds / (field[1] === "h" ? 3600 : field[1] === "m" ? 60 : 1)), n - 2); break;
      case ".":
        if (!/^\[?s/.test(previous) || field !== fraction) return null;
        output += "." + digits(Math.round(seconds * units) % units, precision);
        break;
      default: return null;
    }
  }
  return output;
}

function numberText(value: number, tokens: Token[], fields: string[], signed: boolean) {
  const numbers = fields.filter(field => field !== "%");
  if (numbers.length !== 1) return null;
  const mask = numbers[0].replace(/,+$/, "");
  if (!/^[#0]+(?:,[#0]+)*(?:\.0*#*)?$/.test(mask)) return null;
  const [integer, fraction = ""] = mask.split(".");
  const whole = integer.replaceAll(",", "");
  const required = whole.replace(/^#+/, "").length;
  if (/0#/.test(whole) || required > 21 || fraction.length > 15) return null;
  // Shift decimal places without multiplying a rounded binary float by 100.
  const shift = 2 * (fields.length - 1) - 3 * (numbers[0].length - mask.length);
  const [mantissa, exponent] = Math.abs(value).toExponential().split("e");
  const amount = Number(mantissa + "e" + (Number(exponent) + shift));
  if (!Number.isFinite(amount) || (value !== 0 && amount === 0)) return null;
  let formatted = new Intl.NumberFormat("en-US", {
    useGrouping: integer.includes(","), minimumIntegerDigits: Math.max(required, 1),
    minimumFractionDigits: fraction.replace(/#+$/, "").length, maximumFractionDigits: fraction.length,
  }).format(amount);
  if (!required && /^0(\.|$)/.test(formatted)) formatted = formatted.slice(1);
  if (mask.endsWith(".")) formatted += ".";
  const text = tokens.map(t => "literal" in t ? t.literal : t.field === "%" ? "%" : formatted).join("");
  return signed && value < 0 ? "-" + text : text;
}

// ISO date cells carry calendar fields rather than a serial. Interpret them
// without adopting the host timezone or silently normalizing an invalid date.
function dateSerial(iso: string, date1904: boolean) {
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z?)?$/.test(iso)) return NaN;
  const date = new Date(iso.length === 10 || iso.endsWith("Z") ? iso : iso + "Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso.slice(0, 10)) return NaN;
  const start = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  return (date.getTime() - start) / 86400000 + (!date1904 && date.getTime() >= Date.UTC(1900, 2, 1) ? 1 : 0);
}

/** Undefined means General, null means there is a style we cannot reliably render. */
export function xlsxDisplay(raw: number | string, id: number, custom: Map<number, string>, date1904: boolean) {
  const code = custom.get(id) ?? builtIn.get(id);
  if (!code) return null;
  if (/^general$/i.test(code)) return;
  const value = typeof raw === "number" ? raw : dateSerial(raw, date1904);
  if (!Number.isFinite(value)) return null;
  const sections = tokenize(code);
  if (!sections) return null;
  const tokens = sections[value < 0 && sections.length > 1 ? 1 : value === 0 && sections.length > 2 ? 2 : 0];
  const fields = tokens.flatMap(token => "field" in token ? [token.field] : []);
  if (!fields.length) return tokens.map(token => "literal" in token ? token.literal : "").join("");
  if (fields.some(field => /^[a-z[]/.test(field))) return dateText(value, tokens, fields, date1904);
  return numberText(value, tokens, fields, sections.length === 1);
}
