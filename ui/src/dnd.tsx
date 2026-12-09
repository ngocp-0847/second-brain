// Kéo note/canvas từ sidebar bằng POINTER EVENT, không dùng HTML5 drag-and-drop.
//
// Vì sao không dùng dataTransfer: WebView2 trong app này không khởi động vòng
// drag của OS, nên `dragstart` không bao giờ bắn — cả kéo note vào folder lẫn
// kéo note vào canvas đều chết. Pointer event thì chỉ là chuột thuần, chạy ở
// mọi WebView và test được bằng input tổng hợp.
//
// Vùng nhận thả tự khai báo bằng data-attribute, module này tìm bằng
// elementFromPoint lúc con trỏ di chuyển:
//   data-drop-dir="<đường/dẫn/folder>"   ("" = gốc vault)
//   data-drop-canvas                      (thả để chèn card vào canvas)
//   data-slot="<path>" data-slot-kind="file|dir"
//                                         (dòng của cây: thả TRƯỚC/SAU dòng đó để
//                                          sắp thứ tự; chỉ bật trong [data-slots])
import { createSignal, Show } from "solid-js";
import { IconCanvas, IconNoteCard } from "./icons";

/** Ngưỡng px phải vượt qua mới coi là kéo — dưới ngưỡng vẫn là click mở note. */
const THRESHOLD = 5;

export type DropTarget =
  | { kind: "dir"; dir: string }
  /** Thả cạnh dòng `ref` (cùng folder `dir`) — sắp thứ tự. `line*` là toạ độ
   *  viewport của vạch chỉ vị trí. */
  | {
      kind: "slot";
      dir: string;
      ref: string;
      refIsDir: boolean;
      after: boolean;
      lineY: number;
      lineX: number;
      lineW: number;
    }
  | { kind: "canvas"; x: number; y: number }
  | null;

interface Drag {
  path: string;
  /** Đang kéo một folder (không phải file). */
  isDir: boolean;
  /** Nhãn hiện trên "bóng" đi theo con trỏ. */
  label: string;
  x: number;
  y: number;
}

/** Rê lên folder đang đóng bao lâu thì tự bung ra. */
const OPEN_DELAY = 600;
/** Cách mép trên/dưới vùng cuộn bao nhiêu px thì tự cuộn. */
const EDGE = 32;

const [drag, setDrag] = createSignal<Drag | null>(null);
const [target, setTarget] = createSignal<DropTarget>(null);

/** Folder đang được rê qua — tree dùng để tô sáng. null = không có. */
export const dropDir = () => {
  const t = target();
  return t?.kind === "dir" ? t.dir : null;
};

/** Vị trí thả kiểu "trước/sau một dòng" — để vẽ vạch chỉ vị trí. */
export const dropSlot = () => {
  const t = target();
  return t?.kind === "slot" ? t : null;
};

/** File đang được nhấc lên — tree dùng để tô sáng đúng dòng nguồn. */
export const dragPath = () => drag()?.path ?? null;

export const dragging = () => drag() !== null;

// Chỗ nhận thả đăng ký ở đây; module không biết gì về tree hay canvas.
type DirDrop = (from: string, toDir: string, isDir: boolean) => void;
type SlotDrop = (
  from: string,
  isDir: boolean,
  slot: { dir: string; ref: string; refIsDir: boolean; after: boolean },
) => void;
type CanvasDrop = (from: string, clientX: number, clientY: number) => void;
let onDirDrop: DirDrop | undefined;
let onSlotDrop: SlotDrop | undefined;
let onCanvasDrop: CanvasDrop | undefined;

export function setDirDropHandler(h?: DirDrop) {
  onDirDrop = h;
}
export function setSlotDropHandler(h?: SlotDrop) {
  onSlotDrop = h;
}
export function setCanvasDropHandler(h?: CanvasDrop) {
  onCanvasDrop = h;
}

/** Vừa kéo xong → chặn cú click phát sinh sau pointerup, khỏi mở note ngoài ý. */
let dragged = false;
export const consumeDragClick = () => {
  const d = dragged;
  dragged = false;
  return d;
};

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
/** `p` là `dir` hoặc nằm bên trong nó. */
const within = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);

function resolve(x: number, y: number, d: Drag): DropTarget {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  const t = resolveRaw(el, x, y, d);
  // Folder không được vào chính nó hay folder con của nó.
  if (d.isDir && t && (t.kind === "dir" || t.kind === "slot") && within(t.dir, d.path)) return null;
  return t;
}

function resolveRaw(el: Element, x: number, y: number, d: Drag): DropTarget {
  // Dòng của cây (chỉ khi cây cho phép sắp — không lọc, không ở chế độ phẳng).
  const row = el.closest<HTMLElement>("[data-slot]");
  if (row?.closest("[data-slots]")) {
    const ref = row.dataset.slot!;
    const refIsDir = row.dataset.slotKind === "dir";
    const r = row.getBoundingClientRect();
    const rel = (y - r.top) / r.height;
    const slot = (after: boolean): DropTarget => ({
      kind: "slot",
      dir: parentOf(ref),
      ref,
      refIsDir,
      after,
      lineY: after ? r.bottom : r.top,
      lineX: r.left,
      lineW: r.width,
    });
    if (ref === d.path) return null; // thả lên chính nó: không làm gì
    if (refIsDir) {
      // File chỉ vào được folder (vị trí giữa các folder vô nghĩa vì folder luôn
      // đứng trước file). Folder: 25% trên = trước, 25% dưới = sau (chỉ khi folder
      // đang đóng — mở thì ngay dưới là nội dung của nó), giữa = vào trong.
      const open = (row.parentElement as HTMLDetailsElement | null)?.open ?? false;
      if (d.isDir && rel < 0.25) return slot(false);
      if (d.isDir && rel > 0.75 && !open) return slot(true);
      return { kind: "dir", dir: ref };
    }
    // Dòng file: file thả trước/sau theo nửa trên/dưới; folder thì vào folder cha.
    if (!d.isDir) return slot(rel >= 0.5);
  }
  const dir = el.closest("[data-drop-dir]");
  if (dir) return { kind: "dir", dir: dir.getAttribute("data-drop-dir") ?? "" };
  if (el.closest("[data-drop-canvas]")) return { kind: "canvas", x, y };
  return null;
}

/** Gắn vào onPointerDown của một dòng file trong sidebar. */
export function beginDrag(e: PointerEvent, path: string, label: string, isDir = false) {
  // Chỉ chuột trái; chuột giữa/phải có ý nghĩa khác (mở tab mới / menu).
  if (e.button !== 0) return;
  // Đang đổi tên tại chỗ: bấm trong ô input là để đặt con trỏ / bôi đen chữ.
  if ((e.target as HTMLElement | null)?.closest("input, textarea")) return;
  // Cờ còn sót của lần kéo trước (bị hủy nên không có click để tiêu thụ) sẽ ăn
  // mất cú click này — xóa ngay từ pointerdown.
  dragged = false;
  const startX = e.clientX;
  const startY = e.clientY;
  let active = false;
  // Vùng cuộn của cây — tự cuộn khi rê sát mép.
  const scroller = (e.currentTarget as Element).closest<HTMLElement>("[data-drag-scroll]");
  let lastX = startX;
  let lastY = startY;
  let scrollRaf = 0;
  // Rê lên folder đóng → hẹn giờ bung.
  let hoverDir: string | null = null;
  let openTimer: ReturnType<typeof setTimeout> | undefined;

  // Giữ luồng pointer về đúng dòng này để không phần tử nào giành được giữa
  // đường. Mất pointer giữa lúc kéo chính là thứ làm thả vào folder không ăn.
  try {
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  } catch {
    // Pointer đã biến mất trước khi kịp capture — listener trên window vẫn đủ chạy.
  }

  const move = (ev: PointerEvent) => {
    if (!active) {
      if (Math.abs(ev.clientX - startX) < THRESHOLD && Math.abs(ev.clientY - startY) < THRESHOLD) {
        return;
      }
      active = true;
      dragged = true;
      setDrag({ path, isDir, label, x: ev.clientX, y: ev.clientY });
      scrollRaf = requestAnimationFrame(autoScroll);
    }
    lastX = ev.clientX;
    lastY = ev.clientY;
    setDrag((d) => (d ? { ...d, x: ev.clientX, y: ev.clientY } : d));
    retarget();
  };

  const retarget = () => {
    const d = drag();
    if (!d) return;
    const t = resolve(lastX, lastY, d);
    // Signal chỉ đổi khi đích thật sự đổi — rê trong cùng một vùng không bắt
    // cây tính lại gì.
    if (!sameTarget(t, target())) setTarget(t);
    const dir = t?.kind === "dir" ? t.dir : null;
    if (dir !== hoverDir) {
      hoverDir = dir;
      clearTimeout(openTimer);
      if (dir) {
        openTimer = setTimeout(() => {
          const det = document
            .querySelector(`[data-slot-kind="dir"][data-slot="${CSS.escape(dir)}"]`)
            ?.parentElement as HTMLDetailsElement | null;
          if (det && !det.open) det.open = true;
        }, OPEN_DELAY);
      }
    }
  };

  // Rê sát mép trên/dưới của vùng cuộn → cuộn dần, nhanh hơn khi càng sát.
  const autoScroll = () => {
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      const inX = lastX >= r.left && lastX <= r.right;
      let dy = 0;
      if (inX && lastY < r.top + EDGE) dy = -Math.ceil((r.top + EDGE - lastY) / 4);
      else if (inX && lastY > r.bottom - EDGE) dy = Math.ceil((lastY - (r.bottom - EDGE)) / 4);
      if (dy) {
        scroller.scrollTop += dy;
        retarget(); // nội dung trôi dưới con trỏ đứng yên → đích đổi
      }
    }
    scrollRaf = requestAnimationFrame(autoScroll);
  };

  const key = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    finish(false);
  };

  // Drag native của WebView2 làm mất pointermove và bắn pointercancel → kéo chết
  // giữa đường, con trỏ hiện icon "cấm". CSS đã đặt -webkit-user-drag: none, đây
  // là chốt thứ hai cho mọi phần tử tự nhận drag (ảnh, link) nằm trong dòng file.
  const stopNativeDrag = (ev: Event) => ev.preventDefault();

  // Gọi lại lần hai là vô hại: drag() đã null nên thoát sớm ở dưới. Nhờ vậy mới
  // dám nghe cả pointerup lẫn mouseup — bình thường cả hai đều bắn, cái sau
  // không làm gì thêm.
  const finish = (drop: boolean) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("mouseup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("dragstart", stopNativeDrag);
    window.removeEventListener("keydown", key, true);
    cancelAnimationFrame(scrollRaf);
    clearTimeout(openTimer);
    const t = target();
    const d = drag();
    setDrag(null);
    setTarget(null);
    if (!drop || !active || !d) return;
    if (t?.kind === "dir") onDirDrop?.(d.path, t.dir, d.isDir);
    else if (t?.kind === "slot")
      onSlotDrop?.(d.path, d.isDir, { dir: t.dir, ref: t.ref, refIsDir: t.refIsDir, after: t.after });
    else if (t?.kind === "canvas" && !d.isDir) onCanvasDrop?.(d.path, t.x, t.y);
  };

  const up = () => finish(true);
  // pointercancel KHÔNG được coi là huỷ thao tác. WebView2 thu hồi pointer giữa
  // lúc kéo vì lý do của riêng nó, và coi đó là huỷ chính là lý do thả vào folder
  // không ăn ở bản trước. Đã rê tới được một chỗ thả thì ý người dùng đã rõ — vẫn
  // thả. Chỉ bỏ khi chưa có đích nào, lúc đó không có gì để làm.
  const cancel = () => finish(target() !== null);

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  // Lưới an toàn: nếu WebView2 không bắn pointerup (đã thấy nó ăn bớt sự kiện
  // pointer giữa lúc kéo) thì mouseup vẫn tới, thao tác thả không bị mất.
  window.addEventListener("mouseup", up);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("dragstart", stopNativeDrag);
  // Esc huỷ kéo. Capture để chạy trước phím tắt Esc của app (bỏ vùng chọn…).
  window.addEventListener("keydown", key, true);
}

function sameTarget(a: DropTarget, b: DropTarget) {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "dir" && b.kind === "dir") return a.dir === b.dir;
  if (a.kind === "slot" && b.kind === "slot")
    return a.ref === b.ref && a.after === b.after && a.lineY === b.lineY && a.lineX === b.lineX;
  return false; // canvas: toạ độ đổi liên tục, ghost cần vị trí mới
}

/** Dòng phụ trên bóng: thả bây giờ thì chuyện gì xảy ra. */
function dropHint(t: DropTarget): string {
  if (!t) return "Rê vào folder để di chuyển";
  if (t.kind === "canvas") return "Thêm card vào canvas";
  if (t.kind === "slot") {
    const name = t.ref.split("/").pop()!.replace(/\.(md|canvas)$/i, "");
    return `${t.after ? "Đặt sau" : "Đặt trước"} "${name}"`;
  }
  // Tên folder lấy đoạn cuối cho gọn; folder đó đồng thời cũng đang sáng lên
  // trong cây nên không sợ lẫn giữa hai folder trùng tên ở hai nhánh.
  return t.dir ? `Di chuyển vào "${t.dir.split("/").pop()}"` : "Đưa về gốc vault";
}

/** Vạch chỉ vị trí thả: MỘT phần tử duy nhất, chỉ đổi transform/width — không
 *  gắn class lên từng dòng nên rê chuột không gây tính lại style cả cây. */
function DropLine() {
  return (
    <Show when={dropSlot()}>
      {(t) => (
        <div
          class="drop-line"
          style={{
            width: `${t().lineW}px`,
            transform: `translate(${t().lineX}px, ${t().lineY - 1}px)`,
          }}
        />
      )}
    </Show>
  );
}

/** "Bóng" đi theo con trỏ trong lúc kéo. Render một lần ở App. */
export function DragGhost() {
  return (
    <>
    <DropLine />
    <Show when={drag()}>
      {(d) => (
        <div
          class="drag-ghost"
          classList={{ "has-target": target() !== null }}
          style={{ left: `${d().x + 14}px`, top: `${d().y + 14}px` }}
        >
          <Show when={!d().isDir}>
            <Show when={d().path.toLowerCase().endsWith(".canvas")} fallback={<IconNoteCard />}>
              <IconCanvas />
            </Show>
          </Show>
          <div class="drag-ghost-text">
            <div class="drag-ghost-label">{d().label}</div>
            <div class="drag-ghost-hint">{dropHint(target())}</div>
          </div>
        </div>
      )}
    </Show>
    </>
  );
}
