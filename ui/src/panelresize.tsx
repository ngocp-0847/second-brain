// Kéo mép để đổi độ rộng sidebar / panel Agent (như Obsidian, VS Code). Độ rộng
// nhớ qua localStorage; đúp chuột vào thanh kéo = về mặc định.
import { createSignal } from "solid-js";

/** Bề ngang tối thiểu chừa lại cho vùng soạn thảo khi kéo panel to ra. */
const EDITOR_MIN = 320;

export interface PanelWidth {
  get: () => number;
  set: (w: number) => void;
  reset: () => void;
  /** Đang kéo — để tắt transition / chặn bôi đen chữ. */
  dragging: () => boolean;
  setDragging: (v: boolean) => void;
  min: number;
  max: number;
  def: number;
}

export function persistedWidth(key: string, def: number, min: number, max: number): PanelWidth {
  const saved = Number(localStorage.getItem(key));
  const clamp = (w: number) => Math.round(Math.min(max, Math.max(min, w)));
  const [w, setW] = createSignal(saved ? clamp(saved) : def);
  const [dragging, setDragging] = createSignal(false);
  const set = (v: number) => {
    setW(clamp(v));
    localStorage.setItem(key, String(w()));
  };
  return {
    get: w,
    set,
    reset: () => {
      setW(def);
      localStorage.removeItem(key);
    },
    dragging,
    setDragging,
    min,
    max,
    def,
  };
}

/**
 * Thanh kéo mảnh nằm đè lên một mép của panel (panel phải `position: relative`).
 * `edge="right"`: panel nằm bên trái thanh (sidebar) — kéo sang phải là to ra.
 * `edge="left"`: panel nằm bên phải thanh (Agent) — kéo sang trái là to ra.
 */
export function PanelResizer(props: { edge: "left" | "right"; width: PanelWidth; label: string }) {
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    const startX = e.clientX;
    const startW = props.width.get();
    // Không cho panel ăn hết chỗ của vùng soạn thảo: phần còn lại của cửa sổ
    // ngoài panel này phải còn ít nhất EDITOR_MIN cho editor.
    const panel = el.parentElement!;
    const app = panel.closest(".app") as HTMLElement | null;
    const editor = app?.querySelector<HTMLElement>(".main");
    const room = editor ? editor.getBoundingClientRect().width - EDITOR_MIN : Infinity;
    const cap = startW + Math.max(0, room);
    props.width.setDragging(true);
    document.body.classList.add("col-resizing");
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const next = props.edge === "right" ? startW + dx : startW - dx;
      props.width.set(Math.min(next, cap));
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      props.width.setDragging(false);
      document.body.classList.remove("col-resizing");
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  return (
    <div
      class={`panel-resizer ${props.edge}`}
      classList={{ active: props.width.dragging() }}
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      aria-valuenow={props.width.get()}
      aria-valuemin={props.width.min}
      aria-valuemax={props.width.max}
      title={`Kéo để đổi độ rộng ${props.label} · đúp chuột để về mặc định`}
      onPointerDown={onDown}
      onDblClick={() => props.width.reset()}
    />
  );
}
