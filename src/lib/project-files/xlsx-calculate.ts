// Numeric subset only. Never execute a workbook, follow links, or use a
// formula's saved value as a substitute for an unsupported dependency.
type Input = { value: unknown; type: string; formula?: string | null };
type Reason = "unsupported" | "cycle" | "limit" | "division-by-zero" | "invalid-reference";
class Failure extends Error { constructor(readonly reason: Reason) { super(reason); } }
const fail = (reason: Reason): never => { throw new Failure(reason); };
const finite = (value: number) => Number.isFinite(value) ? value : fail("unsupported");
const token = /\s*(?:('(?:[^']|'')+'|[\p{L}_][\p{L}\d_.]*)!|(\$?[a-z]{1,3}\$?[1-9]\d{0,6})\b|((?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?)|([a-z]+)|([-+*/^%():,]))/iuy;
type Point = { sheet: string; row: number; column: number };
export function calculator(lookup: (point: Point) => Input | undefined | "invalid" | "limit") {
  let budget = 50_000;
  const active = new Set<Input>(), memo = new Map<Input, number>();
  function read(point: Point, depth: number): number | null {
    if (--budget < 0 || depth > 48) fail("limit");
    const cell = lookup(point);
    if (cell === "invalid") return fail("invalid-reference");
    if (cell === "limit") return fail("limit");
    if (!cell) return null;
    if (cell.formula === undefined) {
      if (cell.type === "blank") return null;
      if (typeof cell.value === "number") return cell.value;
      return fail("unsupported");
    }
    if (memo.has(cell)) return memo.get(cell)!;
    if (active.has(cell)) fail("cycle");
    const source = cell.formula?.trim() || fail("unsupported");
    if (source.length > 2048) fail("limit");
    active.add(cell);
    try {
      let offset = 0, nesting = 0;
      function advance() {
        if (--budget < 0) fail("limit");
        if (offset === source.length) return null;
        token.lastIndex = offset;
        const item = token.exec(source) ?? fail("unsupported");
        offset = token.lastIndex;
        return item;
      }
      let item = advance();
      function take(symbol: string) {
        if (item?.[5] !== symbol) return false;
        item = advance();
        return true;
      }
      function ref(sheet: string): Point {
        if (item?.[1]) {
          const name = item[1];
          sheet = name.startsWith("'") ? name.slice(1,-1).replaceAll("''", "'") : name;
          item = advance();
        }
        const addr = item?.[2]?.toUpperCase().replaceAll("$", "") ?? fail("unsupported");
        const letters = /^[A-Z]+/.exec(addr)![0];
        let column = 0;
        for (const c of letters) column = column * 26 + c.charCodeAt(0) - 64;
        const row = Number(addr.slice(letters.length));
        if (row > 1048576 || column > 16384) fail("invalid-reference");
        item = advance();
        return { sheet, row, column };
      }
      function aggregate(name: string) {
        if (!["SUM","AVERAGE","MIN","MAX","COUNT"].includes(name) || !take("(")) fail("unsupported");
        let count = 0, sum = 0, min = Infinity, max = -Infinity;
        function add(value: number | null) {
          if (value === null) return;
          count++; sum += value; min = Math.min(min,value); max = Math.max(max,value);
        }
        do {
          if (item?.[1] || item?.[2]) {
            const a = ref(point.sheet);
            if (!take(":")) {
              // A bare blank reference is ignored, but arithmetic coerces it to zero.
              const value = read(a, depth + 1);
              add(item?.[5] === "," || item?.[5] === ")" ? value : expression(0, value ?? 0));
            }
            else {
              const b = ref(a.sheet);
              if (b.sheet !== a.sheet || b.row < a.row || b.column < a.column) fail("unsupported");
              for (let row = a.row; row <= b.row; row++) for (let column = a.column; column <= b.column; column++)
                add(read({ sheet: a.sheet, row, column }, depth + 1));
            }
          } else add(expression(0));
        } while (take(","));
        if (!take(")")) fail("unsupported");
        if (name === "AVERAGE") return count ? sum / count : fail("division-by-zero");
        return name === "COUNT" ? count : !count ? 0 : name === "MIN" ? min : name === "MAX" ? max : sum;
      }
      function expression(priority: number, initial?: number): number {
        if (++nesting > 48) fail("limit");
        let n: number;
        if (initial !== undefined) n = initial;
        else if (take("-")) n = -expression(5);
        else if (take("+")) n = expression(5);
        else if (take("(")) { n = expression(0); if (!take(")")) fail("unsupported"); }
        else if (item?.[3]) { n = finite(Number(item[3])); item = advance(); }
        else if (item?.[4]) { const name = item[4].toUpperCase(); item = advance(); n = aggregate(name); }
        else n = read(ref(point.sheet), depth + 1) ?? 0;
        while (priority <= 4 && take("%")) n /= 100;
        while (item?.[5]) {
          const op = item[5];
          const rank = op === "^" ? 3 : "*/".includes(op) ? 2 : "+-".includes(op) ? 1 : -1;
          if (rank < priority) break;
          item = advance();
          const b = expression(rank + 1);
          if (op === "/" && b === 0) fail("division-by-zero");
          if (op === "^" && n === 0 && b === 0) fail("unsupported");
          n = finite(op === "+" ? n+b : op === "-" ? n-b : op === "*" ? n*b : op === "/" ? n/b : n**b);
        }
        nesting--;
        return finite(n);
      }
      const result = expression(0);
      if (item) fail("unsupported");
      memo.set(cell, result);
      return result;
    } finally { active.delete(cell); }
  }
  return (point: Point, cached: unknown) => {
    try {
      const value = read(point, 0) ?? fail("invalid-reference");
      const cache = cached == null ? "missing" : typeof cached === "number" &&
        Math.abs(cached - value) <= Number.EPSILON * 4 * Math.max(Math.abs(cached), Math.abs(value)) ? "matches" : "differs";
      return { status: "calculated" as const, value, cache };
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      return { status: error.reason };
    }
  };
}
