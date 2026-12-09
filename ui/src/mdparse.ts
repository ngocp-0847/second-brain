// Parser markdown CHỈ ĐỌC, thuần TS (không JSX) để kiểm thử thẳng bằng node.
// Dùng cho card canvas và tin nhắn agent trong panel chat — những chỗ không
// dựng CodeMirror. Phủ tập GFM hay gặp trong câu trả lời của agent: heading,
// đoạn văn, list lồng nhau + checkbox, trích dẫn lồng block, code fence có tên
// ngôn ngữ, bảng (có căn lề), đường kẻ ngang, cùng inline đậm/nghiêng/gạch/code,
// escape và <br>. Link (wikilink, URL, [label](url)) để `LinkifiedText` xử lý.

// ---- inline ----

export type Span =
  | { t: "plain"; s: string }
  | { t: "strong" | "em" | "code" | "del"; s: string }
  | { t: "br" };

// Thứ tự alternation = độ ưu tiên khi hai cú pháp bắt đầu cùng một chỗ:
// escape → code (code span gắn chặt nhất) → <br> → ** → __ → ~~ → * → _.
// `_` chỉ tính ở ranh giới từ, để `snake_case_name` không bị nghiêng.
const INLINE = new RegExp(
  [
    "\\\\([\\\\`*_{}\\[\\]()#+\\-.!|~<>])", // 1 escape
    "(`+)([^`]|[^`][\\s\\S]*?[^`])\\2(?!`)", // 2,3 code
    "<br\\s*/?>", // br
    "\\*\\*(?![\\s*])([\\s\\S]+?)(?<!\\s)\\*\\*", // 4 strong
    "(?<!\\w)__(?![\\s_])([\\s\\S]+?)(?<!\\s)__(?!\\w)", // 5 strong
    "~~(?!\\s)([\\s\\S]+?)(?<!\\s)~~", // 6 del
    "\\*(?![\\s*])([\\s\\S]+?)(?<![\\s*])\\*", // 7 em
    "(?<!\\w)_(?![\\s_])([\\s\\S]+?)(?<![\\s_])_(?!\\w)", // 8 em
  ].join("|"),
  "g",
);

export function inlineSpans(text: string): Span[] {
  const out: Span[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ t: "plain", s: buf });
    buf = "";
  };
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    buf += text.slice(last, m.index);
    last = m.index! + m[0].length;
    if (m[1] !== undefined) {
      buf += m[1]; // escape: giữ ký tự, bỏ dấu \
      continue;
    }
    flush();
    if (m[3] !== undefined) {
      // CommonMark: code span bọc 1 dấu cách hai đầu thì bỏ đi (`` `x` ``).
      const s = m[3];
      out.push({ t: "code", s: /^ .* $/.test(s) && s.trim() ? s.slice(1, -1) : s });
    } else if (m[4] !== undefined || m[5] !== undefined) {
      out.push({ t: "strong", s: m[4] ?? m[5] });
    } else if (m[6] !== undefined) out.push({ t: "del", s: m[6] });
    else if (m[7] !== undefined || m[8] !== undefined) out.push({ t: "em", s: m[7] ?? m[8] });
    else out.push({ t: "br" });
  }
  buf += text.slice(last);
  flush();
  return out;
}

// ---- block ----

export interface ListItem {
  s: string;
  /** undefined = không phải checkbox. */
  done?: boolean;
  /** Block con thụt lề dưới item: list lồng, code fence, đoạn văn tiếp theo. */
  children: Block[];
}

export type Align = "left" | "center" | "right" | null;

export type Block =
  | { t: "h"; level: number; s: string }
  | { t: "p"; s: string }
  | { t: "quote"; children: Block[] }
  | { t: "fence"; lang: string; s: string }
  | { t: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { t: "table"; align: Align[]; head: string[]; rows: string[][] }
  | { t: "hr" };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/;
// Chuỗi # đóng chỉ tính khi có dấu cách trước nó ("# C#" giữ nguyên "C#").
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const LIST = /^( *)([-*+]|\d{1,9}[.)])(?:\s+(.*)|$)/;
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const indentOf = (l: string) => l.length - l.trimStart().length;
const blank = (l: string | undefined) => l === undefined || !l.trim();

/** Tách một dòng bảng thành ô. Bỏ qua `|` nằm trong code span, trong [[wikilink|alias]]
 *  và `\|` đã escape (giữ nguyên `\|` để inline bỏ dấu \ sau). */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let tick = 0; // độ dài chuỗi backtick đang mở
  let wiki = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") {
      cur += "\\|";
      i++;
      continue;
    }
    if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      if (!tick) tick = n;
      else if (tick === n) tick = 0;
      cur += s.slice(i, i + n);
      i += n - 1;
      continue;
    }
    if (!tick && c === "[" && s[i + 1] === "[") wiki++;
    if (!tick && c === "]" && s[i + 1] === "]" && wiki) wiki--;
    if (c === "|" && !tick && !wiki) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

const isTableStart = (lines: string[], i: number) =>
  lines[i].includes("|") &&
  i + 1 < lines.length &&
  TABLE_SEP.test(lines[i + 1]) &&
  (lines[i + 1].includes("|") || lines[i + 1].includes("-")) &&
  splitRow(lines[i]).length === splitRow(lines[i + 1]).length;

/** Dòng này mở một block mới → đoạn văn đang gom phải dừng. */
function startsBlock(lines: string[], i: number) {
  const l = lines[i];
  return (
    FENCE.test(l) ||
    HEADING.test(l) ||
    QUOTE.test(l) ||
    HR.test(l) ||
    (LIST.test(l) && !!l.match(LIST)![3]) ||
    isTableStart(lines, i)
  );
}

/** Bỏ phần thụt lề chung nhỏ nhất của các dòng không trống. */
function dedent(lines: string[]): string[] {
  const n = Math.min(...lines.filter((l) => l.trim()).map(indentOf));
  return lines.map((l) => (l.trim() ? l.slice(n) : ""));
}

export function parseBlocks(src: string): Block[] {
  // Tab đầu dòng = 4 dấu cách, để so thụt lề của list lồng cho đúng.
  const lines = src
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/^[ \t]+/, (ws) => ws.replace(/\t/g, "    ")));
  return parseLines(lines);
}

function parseLines(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }

    // ```lang — gom tới fence đóng cùng loại, dài ít nhất bằng; chưa đóng thì
    // lấy tới hết (agent đang stream dở / người dùng gõ dở).
    const f = line.match(FENCE);
    if (f) {
      const mark = f[1];
      const pad = indentOf(line);
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const close = lines[i].match(/^ {0,3}(`{3,}|~{3,})\s*$/);
        if (close && close[1][0] === mark[0] && close[1].length >= mark.length) break;
        // Fence thụt lề thì bỏ đúng phần thụt lề đó ở thân code.
        body.push(lines[i].slice(Math.min(pad, indentOf(lines[i]))));
        i++;
      }
      i++;
      out.push({ t: "fence", lang: f[2].toLowerCase(), s: body.join("\n") });
      continue;
    }

    const h = line.match(HEADING);
    if (h) {
      out.push({ t: "h", level: h[1].length, s: h[2] ?? "" });
      i++;
      continue;
    }

    if (HR.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(QUOTE, ""));
      out.push({ t: "quote", children: parseLines(body) });
      continue;
    }

    if (isTableStart(lines, i)) {
      const head = splitRow(line);
      const align: Align[] = splitRow(lines[i + 1]).map((c) =>
        c.startsWith(":") && c.endsWith(":")
          ? "center"
          : c.endsWith(":")
            ? "right"
            : c.startsWith(":")
              ? "left"
              : null,
      );
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && !blank(lines[i]) && lines[i].includes("|")) {
        const cells = splitRow(lines[i++]);
        // Thiếu ô thì đệm rỗng, thừa thì cắt — như GFM.
        rows.push(head.map((_, k) => cells[k] ?? ""));
      }
      out.push({ t: "table", align, head, rows });
      continue;
    }

    if (LIST.test(line)) {
      i = parseList(lines, i, out);
      continue;
    }

    // Đoạn văn: gom các dòng liền nhau tới dòng trống hoặc block mới.
    const para = [line.trim()];
    i++;
    while (i < lines.length && !blank(lines[i]) && !startsBlock(lines, i)) {
      para.push(lines[i++].trim());
    }
    out.push({ t: "p", s: para.join("\n") });
  }
  return out;
}

/** Gom một list (kể cả item con thụt lề) bắt đầu ở dòng i; trả về dòng kế tiếp. */
function parseList(lines: string[], i: number, out: Block[]): number {
  const first = lines[i].match(LIST)!;
  const base = first[1].length;
  const ordered = /\d/.test(first[2]);
  const start = ordered ? parseInt(first[2], 10) : 1;
  const items: ListItem[] = [];

  const sibling = (l: string | undefined) => {
    const m = l?.match(LIST);
    return !!m && !HR.test(l!) && m[1].length <= base + 1 && m[1].length >= base - 1 && /\d/.test(m[2]) === ordered;
  };

  while (i < lines.length) {
    if (blank(lines[i])) {
      // Dòng trống giữa hai item cùng cấp vẫn là một list (loose list).
      let j = i;
      while (j < lines.length && blank(lines[j])) j++;
      if (!sibling(lines[j])) break;
      i = j;
    }
    if (!sibling(lines[i])) break;
    const m = lines[i].match(LIST)!;
    let text = m[3] ?? "";
    i++;

    const sub: string[] = [];
    while (i < lines.length) {
      const l = lines[i];
      if (blank(l)) {
        // Dòng trống chỉ thuộc item nếu nội dung sau nó vẫn thụt vào trong item.
        let j = i;
        while (j < lines.length && blank(lines[j])) j++;
        if (j < lines.length && indentOf(lines[j]) > base && !sibling(lines[j])) {
          for (; i < j; i++) sub.push("");
          continue;
        }
        break;
      }
      if (indentOf(l) > base + 1 || (indentOf(l) > base && !sibling(l))) {
        // Dòng thụt lề nối tiếp đoạn chữ đầu của item (chưa có block con nào,
        // dòng trước không trống) → vẫn là chữ của item, không phải block con.
        if (!sub.length && !blank(lines[i - 1]) && !startsBlock(lines, i)) {
          text += "\n" + l.trim();
          i++;
          continue;
        }
        sub.push(l);
        i++;
        continue;
      }
      // "Lazy continuation": dòng không thụt lề nối tiếp chữ của item.
      if (!sub.length && !startsBlock(lines, i)) {
        text += "\n" + l.trim();
        i++;
        continue;
      }
      break;
    }

    const box = text.match(/^\[([ xX])\](?:\s+([\s\S]*)|$)/);
    items.push({
      s: box ? (box[2] ?? "") : text,
      done: box ? box[1] !== " " : undefined,
      children: sub.length ? parseLines(dedent(sub)) : [],
    });
  }
  out.push({ t: "list", ordered, start, items });
  return i;
}
