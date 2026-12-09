// Cây thư mục dựng từ danh sách path phẳng của vault (kèm folder rỗng từ dirs).
// Note (.md) và canvas (.canvas) nằm CHUNG một cây — canvas chỉ khác ở cái badge.
import { createMemo, createSignal, For, Show } from "solid-js";
import type { NoteMeta } from "./api";
import { beginDrag, consumeDragClick, dragPath, dropDir } from "./dnd";
import { IconDirArrow } from "./icons";
import { ByKey } from "./keyed";
import { REL_MAX_DEPTH, type Rel } from "./relations";
import {
  dirCompare,
  fileCompare,
  fileName,
  manualCompare,
  orderEntry,
  rangeBetween,
  type FileTimes,
  type TreeOrder,
  type TreeSort,
} from "./treesort";

export interface TreeEditing {
  path: string;
  kind: "note" | "dir";
}

/** Một file trong cây. `canvas`/`image` để hiện badge và mở đúng view. */
export interface TreeFile extends NoteMeta {
  canvas?: boolean;
  image?: boolean;
}

interface DirNode {
  name: string;
  path: string;
  dirs: DirNode[];
  files: TreeFile[];
}

function sortTree(root: DirNode, sort: TreeSort, times: FileTimes, order: TreeOrder) {
  const dc = dirCompare(sort);
  const dirCmp = (a: DirNode, b: DirNode) => dc(a.name, b.name);
  const fileCmp = fileCompare<TreeFile>(sort, times);
  const dirEntry = (d: DirNode) => `${d.name}/`;
  const fileEntry = (f: TreeFile) => orderEntry(f.path, false);
  const walk = (d: DirNode) => {
    // Thủ công: folder nào chưa từng kéo thì không có mảng → về A → Z.
    const list = sort === "manual" ? order[d.path] : undefined;
    d.dirs.sort(manualCompare(list, dirEntry, dirCmp));
    d.files.sort(manualCompare(list, fileEntry, fileCmp));
    d.dirs.forEach(walk);
  };
  walk(root);
}

/** Folder `path` trong cây đã dựng (null nếu không có / đang bị lọc mất). */
function findDir(root: DirNode, path: string): DirNode | null {
  let node: DirNode | undefined = root;
  if (!path) return root;
  let acc = "";
  for (const seg of path.split("/")) {
    acc = acc ? `${acc}/${seg}` : seg;
    node = node.dirs.find((d) => d.path === acc);
    if (!node) return null;
  }
  return node;
}

function buildTree(
  notes: TreeFile[],
  dirs: string[],
  sort: TreeSort,
  times: FileTimes,
  order: TreeOrder,
): DirNode {
  const root: DirNode = { name: "", path: "", dirs: [], files: [] };
  const dirMap = new Map<string, DirNode>([["", root]]);

  const getDir = (path: string): DirNode => {
    const found = dirMap.get(path);
    if (found) return found;
    const idx = path.lastIndexOf("/");
    const parent = getDir(idx >= 0 ? path.slice(0, idx) : "");
    const node: DirNode = { name: path.slice(idx + 1), path, dirs: [], files: [] };
    parent.dirs.push(node);
    dirMap.set(path, node);
    return node;
  };

  for (const d of dirs) getDir(d);
  for (const n of notes) {
    const idx = n.path.lastIndexOf("/");
    getDir(idx >= 0 ? n.path.slice(0, idx) : "").files.push(n);
  }
  sortTree(root, sort, times, order);
  return root;
}

const dirKey = (d: DirNode) => d.path;
const fileKey = (f: TreeFile) => f.path;

/** Thư mục cha của một path ("" = gốc vault). */
export const parentDir = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** Ô nhập tên inline khi vừa tạo note/folder: Enter/blur xác nhận, Esc giữ tên hiện tại. */
function RenameInput(props: { value: string; onCommit: (v: string) => void }) {
  let committed = false;
  const commit = (v: string) => {
    if (committed) return;
    committed = true;
    props.onCommit(v);
  };
  return (
    <input
      class="tree-rename"
      value={props.value}
      ref={(el) => queueMicrotask(() => { el.focus(); el.select(); })}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          commit(e.currentTarget.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          commit(props.value);
        }
      }}
      onBlur={(e) => commit(e.currentTarget.value)}
      onClick={(e) => e.stopPropagation()}
    />
  );
}

/** Những thứ mọi dòng file cần — truyền nguyên cụm cho Dir/FileRow khỏi kê từng prop. */
interface RowCtx {
  current: string | null;
  editing: TreeEditing | null;
  /** File đang được chọn nhiều (Shift+click). */
  selected: Set<string>;
  /** Chế độ phẳng: hiện folder cha bên phải tên, không cho kéo-thả. */
  flat: boolean;
  onOpen: (p: string) => void;
  onOpenNewTab?: (p: string) => void;
  onShiftClick: (p: string) => void;
  onRename: (v: string) => void;
  onContextNote?: (e: MouseEvent, path: string) => void;
  /** File liên quan (link đi + backlink, cả ảnh nhúng). Không truyền = tắt cây con. */
  relations?: (path: string) => Rel[];
  /** Khoá các dòng đang bung cây liên quan (chuỗi path từ dòng gốc xuống). */
  expanded: Set<string>;
  onToggleRel: (key: string) => void;
}

/** Nối khoá cây liên quan: dòng gốc là path, mỗi tầng con nối thêm path của nó. */
const relKey = (parent: string, path: string) => `${parent}\u0000${path}`;
const REL_MARK: Record<Rel["dir"], string> = { out: "→", in: "←", both: "↔" };
const REL_TITLE: Record<Rel["dir"], string> = {
  out: "link tới",
  in: "backlink — link về đây",
  both: "link qua lại hai chiều",
};

/** Con hiển thị được của `path`: bỏ các file đã nằm trên đường từ gốc xuống
 *  (A → B thì dưới B khỏi hiện lại A). */
const relChildren = (ctx: RowCtx, path: string, ancestors: string[]) =>
  (ctx.relations?.(path) ?? []).filter((r) => !ancestors.includes(r.path));

/** Mũi tên bung/thu cây liên quan; ô trống giữ thẳng hàng khi không có gì để bung. */
function RelToggle(props: { open: boolean; count: number; onToggle: () => void }) {
  return (
    <Show when={props.count > 0} fallback={<span class="tree-rel-toggle empty" />}>
      <span
        class="tree-rel-toggle"
        classList={{ open: props.open }}
        title={`${props.count} note/ảnh liên quan`}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          props.onToggle();
        }}
      >
        <IconDirArrow class="tree-rel-arrow" />
      </span>
    </Show>
  );
}

/** Cây con "liên quan" dưới một dòng: mỗi tầng là link đi + backlink của file
 *  cha, bung tiếp được tới REL_MAX_DEPTH tầng. */
function RelList(props: RowCtx & { parentKey: string; path: string; depth: number; ancestors: string[] }) {
  return (
    <div class="tree-rel-list">
      <For each={relChildren(props, props.path, props.ancestors)}>
        {(r) => {
          const key = relKey(props.parentKey, r.path);
          const chain = [...props.ancestors, r.path];
          const kids = () => (props.depth < REL_MAX_DEPTH ? relChildren(props, r.path, chain).length : 0);
          const open = () => props.expanded.has(key);
          const isImage = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(r.path);
          return (
            <>
              <div
                class="tree-rel"
                classList={{ active: props.current === r.path }}
                style={{ "padding-left": `${props.depth * 14 + 4}px` }}
                title={`${REL_TITLE[r.dir]}: ${r.path}`}
                onClick={(e) => {
                  if (e.ctrlKey && props.onOpenNewTab) props.onOpenNewTab(r.path);
                  else props.onOpen(r.path);
                }}
                onAuxClick={(e) => e.button === 1 && props.onOpenNewTab?.(r.path)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  props.onContextNote?.(e, r.path);
                }}
              >
                <RelToggle open={open()} count={kids()} onToggle={() => props.onToggleRel(key)} />
                <span class={`tree-rel-mark ${r.dir}`}>{REL_MARK[r.dir]}</span>
                <span class="tree-file-name">{fileName(r.path)}</span>
                <Show when={isImage}>
                  <span class="canvas-badge">ẢNH</span>
                </Show>
                <Show when={parentDir(r.path)}>
                  <span class="tree-file-dir">{parentDir(r.path)}</span>
                </Show>
              </div>
              <Show when={open() && kids() > 0}>
                <RelList {...props} parentKey={key} path={r.path} depth={props.depth + 1} ancestors={chain} />
              </Show>
            </>
          );
        }}
      </For>
    </div>
  );
}

interface DirProps extends RowCtx {
  node: DirNode;
  /** Đang lọc thì bung hết folder để thấy kết quả, bỏ qua closedDirs. */
  filtering: boolean;
  closedDirs: Set<string>;
  onToggleDir: (path: string, open: boolean) => void;
  onContextDir?: (e: MouseEvent, path: string) => void;
}

// Kéo-thả đi qua ./dnd (pointer event), không dùng HTML5 drag-and-drop: WebView2
// ở app này không bắn dragstart. Vùng nhận thả chỉ cần đánh dấu data-drop-dir,
// dnd tự tìm bằng elementFromPoint.

function FileRow(props: RowCtx & { f: TreeFile }) {
  const f = () => props.f;
  const relCount = () => relChildren(props, f().path, [f().path]).length;
  const relOpen = () => props.expanded.has(f().path);
  return (
    <>
    <div
      class="tree-file"
      // `dragging`: dòng đang được nhấc lên — nhìn vào là biết bóng theo
      // con trỏ là file nào. `selected`: nằm trong vùng chọn nhiều.
      classList={{
        active: props.current === f().path,
        dragging:
          dragPath() === f().path ||
          (!!dragPath() && props.selected.has(dragPath()!) && props.selected.has(f().path)),
        selected: props.selected.has(f().path),
      }}
      // Dùng cho "Hiện trong sidebar": tìm đúng dòng để cuộn tới.
      data-path={f().path}
      // Vùng thả trước/sau dòng này (dnd chỉ dùng khi cây bật [data-slots]).
      data-slot={props.flat ? undefined : f().path}
      data-slot-kind="file"
      // Shift+click: chặn trình duyệt bôi đen chữ giữa hai lần bấm. preventDefault
      // giữ nguyên focus cũ (editor) nên blur tay, để Delete/Esc sau đó tác động
      // lên vùng chọn chứ không phải lên chữ trong editor.
      onMouseDown={(e) => {
        if (!e.shiftKey) return;
        e.preventDefault();
        (document.activeElement as HTMLElement | null)?.blur();
      }}
      onPointerDown={(e) => {
        // Chế độ phẳng không có folder để thả vào — kéo chỉ gây di chuyển nhầm về gốc.
        if (props.flat || e.shiftKey) return;
        // Kéo một file thuộc vùng chọn nhiều → bóng kéo ghi số file cả nhóm.
        const many = props.selected.size > 1 && props.selected.has(f().path);
        beginDrag(e, f().path, many ? `${props.selected.size} file` : fileName(f().path));
      }}
      onClick={(e) => {
        // Vừa kéo xong thì pointerup vẫn sinh ra click — đừng mở note.
        if (consumeDragClick()) return;
        if (e.shiftKey) props.onShiftClick(f().path);
        else if (e.ctrlKey && props.onOpenNewTab) props.onOpenNewTab(f().path);
        else props.onOpen(f().path);
      }}
      onAuxClick={(e) => e.button === 1 && props.onOpenNewTab?.(f().path)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        props.onContextNote?.(e, f().path);
      }}
      title={f().path}
    >
      <Show when={props.relations}>
        <RelToggle open={relOpen()} count={relCount()} onToggle={() => props.onToggleRel(f().path)} />
      </Show>
      <Show
        when={props.editing?.kind === "note" && props.editing.path === f().path}
        fallback={<span class="tree-file-name">{fileName(f().path)}</span>}
      >
        <RenameInput value={fileName(f().path)} onCommit={props.onRename} />
      </Show>
      <Show when={f().canvas}>
        <span class="canvas-badge">CANVAS</span>
      </Show>
      <Show when={f().image}>
        <span class="canvas-badge">ẢNH</span>
      </Show>
      <Show when={props.flat && parentDir(f().path)}>
        <span class="tree-file-dir">{parentDir(f().path)}</span>
      </Show>
    </div>
    <Show when={props.relations && relOpen() && relCount() > 0}>
      <RelList {...props} parentKey={f().path} path={f().path} depth={1} ancestors={[f().path]} />
    </Show>
    </>
  );
}

function Dir(props: DirProps) {
  return (
    <>
      <ByKey each={props.node.dirs} key={dirKey}>
        {(d) => (
          // Vùng nhận thả là CẢ khối details (kể cả phần thụt lề bên trong), nên
          // thả vào khoảng trống trong folder cũng vào đúng folder đó. Folder
          // lồng nhau: elementFromPoint trả về element sâu nhất nên closest()
          // tìm ra cái trong cùng.
          <details
            data-drop-dir={d().path}
            open={props.filtering || !props.closedDirs.has(d().path)}
            onToggle={(e) => {
              // Lúc đang lọc, mọi folder bị ép mở — đừng ghi đè lựa chọn của user.
              if (props.filtering) return;
              props.onToggleDir(d().path, e.currentTarget.open);
            }}
          >
            <summary
              class="tree-dir"
              // Cho "bấm breadcrumb → nhảy tới folder" tìm được đúng dòng.
              data-dir={d().path}
              data-slot={d().path}
              data-slot-kind="dir"
              classList={{ "drop-target": dropDir() === d().path, dragging: dragPath() === d().path }}
              // Kéo folder: thả vào folder khác để di chuyển, hoặc cạnh folder
              // khác để sắp thứ tự.
              onPointerDown={(e) => {
                if (e.shiftKey) return;
                beginDrag(e, d().path, d().name, true);
              }}
              // Vừa kéo xong thì click sinh ra sau pointerup đừng bung/thu folder.
              onClick={(e) => {
                if (consumeDragClick()) e.preventDefault();
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                props.onContextDir?.(e, d().path);
              }}
            >
              <IconDirArrow class="tree-dir-arrow" />
              <Show
                when={props.editing?.kind === "dir" && props.editing.path === d().path}
                fallback={d().name}
              >
                <RenameInput value={d().name} onCommit={props.onRename} />
              </Show>
            </summary>
            <div class="tree-indent">
              <Dir {...props} node={d()} />
            </div>
          </details>
        )}
      </ByKey>
      <ByKey each={props.node.files} key={fileKey}>
        {(f) => <FileRow {...props} f={f()} />}
      </ByKey>
    </>
  );
}

/** Thứ tự file ĐANG HIỆN trên màn hình (bỏ qua file trong folder đóng) — để
 *  Shift+click chọn đúng dải người dùng nhìn thấy. */
function visibleOrder(node: DirNode, open: (dir: string) => boolean, out: string[] = []) {
  for (const d of node.dirs) if (open(d.path)) visibleOrder(d, open, out);
  for (const f of node.files) out.push(f.path);
  return out;
}

export function Tree(props: {
  /** Note và canvas trộn chung; canvas đánh dấu bằng `canvas: true`. */
  notes: TreeFile[];
  dirs: string[];
  filter: string;
  current: string | null;
  editing: TreeEditing | null;
  closedDirs: Set<string>;
  /** Mặc định A → Z. Sort theo thời gian cần `times`. */
  sort?: TreeSort;
  times?: FileTimes;
  /** Danh sách phẳng mọi file (không folder), sắp theo `sort`. */
  flat?: boolean;
  /** Vùng chọn nhiều hiện tại + điểm neo của Shift+click. */
  selected?: Set<string>;
  anchor?: string | null;
  /** Shift+click → dải file từ neo tới file bấm, theo thứ tự đang hiện. */
  onSelect?: (paths: string[]) => void;
  onOpen: (p: string) => void;
  onOpenNewTab?: (p: string) => void;
  onRename: (v: string) => void;
  onToggleDir: (path: string, open: boolean) => void;
  onContextNote?: (e: MouseEvent, path: string) => void;
  onContextDir?: (e: MouseEvent, path: string) => void;
  /** Chuột phải vào khoảng trống của tree = thao tác ở gốc vault. */
  onContextRoot?: (e: MouseEvent) => void;
  /** File liên quan của một path (link đi + backlink + ảnh nhúng) — bật cây con
   *  bung được tới 3 tầng dưới mỗi dòng. */
  relations?: (path: string) => Rel[];
  /** Thứ tự sắp tay (`.brain/order.json`) — chỉ dùng khi sort = "manual". */
  order?: TreeOrder;
  /** Nhận hàm tra thứ tự đang hiện của một folder (để tính thứ tự mới khi thả). */
  onApi?: (api: TreeApi) => void;
}) {
  // Các dòng đang bung cây liên quan. Chỉ sống trong phiên, không lưu.
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set());
  const toggleRel = (key: string) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(key)) {
        // Thu một dòng thì thu luôn mọi tầng con của nó.
        for (const k of s) if (k === key || k.startsWith(`${key}\u0000`)) next.delete(k);
      } else next.add(key);
      return next;
    });
  const filtered = createMemo(() => {
    const q = props.filter.trim().toLowerCase();
    if (!q) return props.notes;
    return props.notes.filter(
      (n) => n.path.toLowerCase().includes(q) || n.title.toLowerCase().includes(q),
    );
  });
  const filtering = () => !!props.filter.trim();
  const sort = () => props.sort ?? "name-asc";
  // Khi đang lọc thì ẩn folder rỗng cho gọn. Chế độ phẳng không cần dựng cây.
  const tree = createMemo(() =>
    props.flat
      ? null
      : buildTree(
          filtered(),
          filtering() ? [] : props.dirs,
          sort(),
          props.times ?? {},
          props.order ?? {},
        ),
  );
  props.onApi?.({
    entriesOf: (dir) => {
      const t = tree();
      const node = t && findDir(t, dir);
      if (!node) return null;
      return [
        ...node.dirs.map((d) => orderEntry(d.path, true)),
        ...node.files.map((f) => orderEntry(f.path, false)),
      ];
    },
  });
  const flatList = createMemo(() =>
    props.flat ? [...filtered()].sort(fileCompare<TreeFile>(sort(), props.times ?? {})) : [],
  );

  const order = () => {
    const t = tree();
    if (!t) return flatList().map((f) => f.path);
    return visibleOrder(t, (d) => filtering() || !props.closedDirs.has(d));
  };
  const shiftClick = (path: string) =>
    props.onSelect?.(rangeBetween(order(), props.anchor ?? null, path));

  // Getter để spread xuống Dir/FileRow mà vẫn reactive (mergeProps giữ getter).
  const ctx: RowCtx = {
    get current() {
      return props.current;
    },
    get editing() {
      return props.editing;
    },
    get selected() {
      return props.selected ?? EMPTY;
    },
    get flat() {
      return !!props.flat;
    },
    onOpen: (p) => props.onOpen(p),
    onOpenNewTab: (p) => props.onOpenNewTab?.(p),
    onShiftClick: shiftClick,
    onRename: (v) => props.onRename(v),
    onContextNote: (e, p) => props.onContextNote?.(e, p),
    get relations() {
      return props.relations;
    },
    get expanded() {
      return expanded();
    },
    onToggleRel: toggleRel,
  };

  return (
    <div
      class="tree"
      // Thả ra vùng trống = đưa file về gốc vault. data-drop-dir="" phải ở
      // NGOÀI cùng để closest() của folder con thắng trước.
      data-drop-dir=""
      // Sắp thứ tự bằng kéo-thả chỉ có nghĩa khi thấy đủ cây: không lọc, không phẳng.
      data-slots={props.flat || filtering() ? undefined : ""}
      classList={{ "drop-target": dropDir() === "", "tree-flat": !!props.flat }}
      // Note/folder đã stopPropagation, nên tới đây chỉ còn chuột phải vào
      // khoảng trống — kể cả khi rơi vào .tree-indent của một folder.
      onContextMenu={(e) => {
        e.preventDefault();
        props.onContextRoot?.(e);
      }}
    >
      <Show when={filtered().length === 0 && (props.flat || props.dirs.length === 0)}>
        <div class="tree-empty">Không có note nào</div>
      </Show>
      <Show
        when={tree()}
        fallback={
          <ByKey each={flatList()} key={fileKey}>
            {(f) => <FileRow {...ctx} f={f()} />}
          </ByKey>
        }
      >
        {(t) => (
          <Dir
            {...ctx}
            node={t()}
            filtering={filtering()}
            closedDirs={props.closedDirs}
            onToggleDir={props.onToggleDir}
            onContextDir={props.onContextDir}
          />
        )}
      </Show>
    </div>
  );
}

const EMPTY = new Set<string>();

export interface TreeApi {
  /** Mục con của folder theo thứ tự đang hiện ("tên/" cho folder, tên file kèm
   *  đuôi cho file). null nếu folder không có trong cây. */
  entriesOf: (dir: string) => string[] | null;
}
