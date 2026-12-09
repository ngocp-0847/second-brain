// Thứ tự sắp của file explorer — 6 lựa chọn giống nút sort của Obsidian.
// Module thuần (không JSX/Solid) để kiểm thử thẳng bằng node.

/** Thứ tự sắp trong cây. */
export type TreeSort =
  | "name-asc"
  | "name-desc"
  | "mtime-desc"
  | "mtime-asc"
  | "ctime-desc"
  | "ctime-asc"
  /** Thứ tự kéo-thả của người dùng (`.brain/order.json`); phần chưa sắp → A → Z. */
  | "manual";

/** Thứ tự trong menu = thứ tự của Obsidian; cứ 2 mục là một nhóm. */
export const TREE_SORTS: { value: TreeSort; label: string }[] = [
  { value: "name-asc", label: "Tên file (A → Z)" },
  { value: "name-desc", label: "Tên file (Z → A)" },
  { value: "mtime-desc", label: "Ngày sửa (mới → cũ)" },
  { value: "mtime-asc", label: "Ngày sửa (cũ → mới)" },
  { value: "ctime-desc", label: "Ngày tạo (mới → cũ)" },
  { value: "ctime-asc", label: "Ngày tạo (cũ → mới)" },
  { value: "manual", label: "Thủ công (kéo-thả)" },
];

/** Sort cần mtime/ctime từ đĩa. */
export const isTimedSort = (s: TreeSort) => s.startsWith("mtime") || s.startsWith("ctime");

/** Thứ tự sắp tay: path folder ("" = gốc) → tên con theo thứ tự; folder có hậu tố "/". */
export type TreeOrder = Record<string, string[]>;

/** Tên của một mục trong mảng thứ tự: tên file (kèm đuôi) hoặc "tên folder/". */
export const orderEntry = (path: string, isDir: boolean) =>
  `${path.split("/").pop()}${isDir ? "/" : ""}`;

/** Sắp `items` theo mảng thứ tự `list`: mục có trong mảng đứng trước theo đúng
 *  thứ tự đó, mục chưa có (mới tạo, đổi tên ngoài app) xếp sau theo `fallback`.
 *  Tên trong mảng nhưng không còn file thì tự bị bỏ qua. */
export function manualCompare<T>(
  list: string[] | undefined,
  key: (t: T) => string,
  fallback: (a: T, b: T) => number,
): (a: T, b: T) => number {
  if (!list?.length) return fallback;
  const rank = new Map<string, number>();
  list.forEach((e, i) => rank.has(e) || rank.set(e, i));
  return (a, b) => {
    const ra = rank.get(key(a)) ?? Infinity;
    const rb = rank.get(key(b)) ?? Infinity;
    if (ra !== rb) return ra < rb ? -1 : 1;
    return fallback(a, b);
  };
}

/** Thứ tự mới của một folder sau khi thả `moving` trước (hoặc sau) mục `ref`.
 *  `entries` là thứ tự ĐANG HIỆN; mục kéo từ folder khác chưa có trong đó.
 *  `ref` null = đưa xuống cuối. Folder luôn hiện trước file, nên vị trí chỉ
 *  có nghĩa giữa các mục cùng loại (UI chỉ cho thả file cạnh file, folder cạnh folder). */
export function reorderEntries(
  entries: string[],
  moving: string[],
  ref: string | null,
  after: boolean,
): string[] {
  const rest = entries.filter((e) => !moving.includes(e));
  if (ref === null || !rest.includes(ref)) return [...rest, ...moving];
  const i = rest.indexOf(ref) + (after ? 1 : 0);
  return [...rest.slice(0, i), ...moving, ...rest.slice(i)];
}

export const isTreeSort = (v: unknown): v is TreeSort => TREE_SORTS.some((s) => s.value === v);

/** path → [mtime, ctime] (epoch ms), đọc từ đĩa qua `api.fileTimes`. */
export type FileTimes = Record<string, [number, number]>;

/** Tên hiển thị trong cây: bỏ thư mục và đuôi .md/.canvas (ảnh giữ đuôi). */
export function fileName(path: string) {
  return path.split("/").pop()!.replace(/\.(md|canvas)$/i, "");
}

// So tên kiểu Obsidian: không phân biệt hoa/thường, số so theo giá trị
// ("note 2" trước "note 10"). Hòa (chỉ khác hoa/thường) thì so code point cho
// thứ tự luôn ổn định.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export const byName = (a: string, b: string) =>
  collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/** So folder (theo tên thư mục). Folder không có mốc thời gian đáng tin nên
 *  sort theo thời gian vẫn để folder A → Z; chỉ Z → A mới đảo chiều — như Obsidian. */
export const dirCompare = (sort: TreeSort) => (a: string, b: string) =>
  (sort === "name-desc" ? -1 : 1) * byName(a, b);

/** So file. `fallbackMtime` (giây, từ index note) dùng tạm khi `times` chưa có
 *  path đó — vd. lúc vừa đổi sang sort theo thời gian, times còn đang nạp. */
export function fileCompare<F extends { path: string; mtime?: number }>(
  sort: TreeSort,
  times: FileTimes,
): (a: F, b: F) => number {
  const nameCmp = (a: F, b: F) => byName(fileName(a.path), fileName(b.path));
  if (sort === "name-asc" || sort === "manual") return nameCmp;
  if (sort === "name-desc") return (a, b) => -nameCmp(a, b);
  const idx = sort.startsWith("mtime") ? 0 : 1;
  const dir = sort.endsWith("desc") ? -1 : 1;
  const t = (f: F) => times[f.path]?.[idx] ?? (idx === 0 ? (f.mtime ?? 0) * 1000 : 0);
  // Cùng mốc thời gian → theo tên A → Z cho khỏi nhảy lung tung.
  return (a, b) => dir * (t(a) - t(b)) || nameCmp(a, b);
}

/** Shift+click: mọi path từ `anchor` tới `target` (cả hai đầu, chiều nào cũng
 *  được) theo `order` đang hiển thị. Neo không còn hiện (folder đóng, đã xoá…)
 *  thì chỉ chọn mỗi `target`. */
export function rangeBetween(order: string[], anchor: string | null, target: string): string[] {
  const j = order.indexOf(target);
  if (j < 0) return [target];
  const i = anchor ? order.indexOf(anchor) : -1;
  if (i < 0) return [target];
  return order.slice(Math.min(i, j), Math.max(i, j) + 1);
}
