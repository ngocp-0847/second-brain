// Chỉ mục "liên quan" cho cây con ở sidebar: mỗi file → các file nó link tới
// (note, ảnh nhúng, canvas) và các note link ngược về nó (backlink). Thuần TS
// để kiểm thử bằng node; dựng một lần từ `api.linkIndex()` rồi tra O(1).
import type { LinkRow } from "./api";

/** out = file này link tới; in = file kia link về đây; both = cả hai chiều. */
export type RelDir = "out" | "in" | "both";

export interface Rel {
  path: string;
  dir: RelDir;
}

export type RelIndex = Map<string, Rel[]>;

const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

/** Target thô của link (ảnh nhúng, canvas…) → path thật trong vault, theo đúng
 *  cách Obsidian: path đầy đủ trước, không có thì khớp theo tên file (path
 *  ngắn nhất thắng khi trùng tên). */
function makeResolver(files: string[]) {
  const byPath = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const f of files) {
    const low = f.toLowerCase();
    byPath.set(low, f);
    const name = low.slice(low.lastIndexOf("/") + 1);
    const cur = byName.get(name);
    if (!cur || f.length < cur.length) byName.set(name, f);
  }
  return (raw: string): string | null => {
    let t = raw.trim().split("|")[0].split("#")[0].trim();
    try {
      t = decodeURI(t);
    } catch {
      // %-encoding hỏng → dùng nguyên văn
    }
    t = t.replace(/\\/g, "/").replace(/^\.?\//, "").toLowerCase();
    if (!t) return null;
    return byPath.get(t) ?? byName.get(t.slice(t.lastIndexOf("/") + 1)) ?? null;
  };
}

/**
 * `files`: mọi file đang có trong cây (note, canvas, ảnh). Link tới file không
 * còn trong cây (link gãy) bị bỏ qua. Mỗi danh sách con: note trước, ảnh sau,
 * trong từng nhóm sắp theo tên.
 */
export function buildRelIndex(links: LinkRow[], files: string[]): RelIndex {
  const exists = new Set(files);
  const resolve = makeResolver(files.filter((f) => !f.toLowerCase().endsWith(".md")));
  const rel = new Map<string, Map<string, RelDir>>();
  const add = (a: string, b: string, dir: "out" | "in") => {
    let m = rel.get(a);
    if (!m) rel.set(a, (m = new Map()));
    const cur = m.get(b);
    m.set(b, cur && cur !== dir ? "both" : dir);
  };
  for (const l of links) {
    const to = l.note ? l.to : resolve(l.to);
    if (!to || to === l.from || !exists.has(to) || !exists.has(l.from)) continue;
    add(l.from, to, "out");
    add(to, l.from, "in");
  }
  const name = (p: string) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();
  const out: RelIndex = new Map();
  for (const [p, m] of rel) {
    out.set(
      p,
      [...m]
        .map(([path, dir]) => ({ path, dir }))
        .sort(
          (a, b) =>
            Number(IMAGE_RE.test(a.path)) - Number(IMAGE_RE.test(b.path)) ||
            name(a.path).localeCompare(name(b.path)),
        ),
    );
  }
  return out;
}

/** Số tầng con tối đa dưới một dòng của sidebar. */
export const REL_MAX_DEPTH = 3;
