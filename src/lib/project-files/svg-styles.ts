import Color from "@img/colour";

// Validate a small static grammar before passing the SVG to the existing
// renderer. The renderer owns cascade order, specificity and inheritance.
const selector = /^(?:[a-zA-Z][\w-]*|\*)?(?:[.#][a-zA-Z_][\w-]*){0,4}$/;
const length = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:px|pt|em|ex|%|in|cm|mm|pc)?$/i;
const opacity = /^(?:\d+(?:\.\d+)?|\.\d+)%?$/;
const colorSyntax = /^(?:[a-z]+|#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|rgba?\([\d.,%\s]+\))$/i;
function color(value: string) {
  if (!colorSyntax.test(value)) return false;
  if (/^(?:transparent|currentcolor)$/i.test(value)) return true;
  // Unknown keywords and malformed RGB tuples otherwise fall back silently.
  try { Color(value); return true; } catch { return false; }
}
const paint = (value: string) => value === "none" || color(value) || fragment.test(value);
const fragment = /^url\(\s*#[\w.-]+\s*\)$/i;
const family = /^(?:[\p{L}_-][\p{L}\d _-]*|"[\p{L}\d _.-]+"|'[\p{L}\d _.-]+')$/u;
const families = (value: string) => value.split(",").every(name => family.test(name.trim()));
function font(value: string) {
  const parts = value.split(/\s+/);
  if (/^(italic|oblique|normal)$/.test(parts[0])) parts.shift();
  if (/^(bold|normal|[1-9]00)$/.test(parts[0])) parts.shift();
  const size = parts.shift();
  return !!size && length.test(size) && families(parts.join(" "));
}

const properties: Record<string, RegExp | ((value: string) => boolean)> = {
  color, "stop-color": color,
  fill: paint,
  stroke: paint,
  "clip-path": value => value === "none" || fragment.test(value),
  opacity, "fill-opacity": opacity, "stroke-opacity": opacity, "stop-opacity": opacity,
  "fill-rule": /^(nonzero|evenodd)$/, "clip-rule": /^(nonzero|evenodd)$/,
  "stroke-width": length, "stroke-dashoffset": length, "stroke-miterlimit": /^\d+(?:\.\d+)?$/,
  "stroke-dasharray": value => value === "none" || value.split(/[\s,]+/).every(n => length.test(n)),
  "stroke-linecap": /^(butt|round|square)$/, "stroke-linejoin": /^(miter|round|bevel)$/,
  font, "font-family": families, "font-size": length, "font-weight": /^(normal|bold|bolder|lighter|[1-9]00)$/,
  "font-style": /^(normal|italic|oblique)$/, "text-anchor": /^(start|middle|end)$/,
  "letter-spacing": value => value === "normal" || length.test(value),
  "dominant-baseline": /^(auto|middle|central|alphabetic|hanging|ideographic|mathematical|text-before-edge|text-after-edge)$/,
  display: /^(none|inline|block)$/, visibility: /^(visible|hidden|collapse)$/,
};

function declarations(text: string) {
  for (const item of text.split(";")) {
    if (!item.trim()) continue;
    const colon = item.indexOf(":");
    const name = item.slice(0, colon).trim().toLowerCase();
    const value = item.slice(colon + 1).trim().replace(/!\s*important$/i, "").trimEnd();
    if (colon < 1 || !Object.hasOwn(properties, name) || !value || value.length > 512) return false;
    const check = properties[name];
    if (value !== "inherit" && !(typeof check === "function" ? check(value) : check.test(value))) return false;
  }
  return true;
}

/** Shared limits across all style elements and inline declarations in one image. */
export function createSvgStyleFilter() {
  let remaining = 32 * 1024;
  let selectors = 0;
  return (source: string, inline: boolean): string | null => {
    remaining -= source.length;
    if (remaining < 0 || /[\\@\u0000-\u0008\u000b\u000e-\u001f]/.test(source)) return null;
    // Keep quoted family names intact. Render only the same text we checked.
    const css = source.replace(/"[^"]*"|'[^']*'|\/\*[\s\S]*?\*\//g, token => token.startsWith("/") ? " " : token);
    if (inline) return declarations(css) ? css : null;
    const rules = css.split("}");
    if (rules.pop()?.trim()) return null;
    for (const rule of rules) {
      const open = rule.indexOf("{");
      if (open < 1 || !declarations(rule.slice(open + 1))) return null;
      for (const part of rule.slice(0, open).split(",")) {
        const name = part.trim();
        if (++selectors > 256 || !name || name.length > 128 || !selector.test(name)) return null;
      }
    }
    return css;
  };
}
