// Phóng to ảnh trong note như Obsidian: bấm ảnh (hoặc nút 🔍 trên ảnh) → lớp phủ
// tối, ảnh vừa khung nhìn. Lăn chuột = zoom quanh con trỏ, kéo = di chuyển,
// +/−/0 = zoom bằng phím, bấm (không kéo) hoặc Esc = đóng.
// DOM thuần (gọi từ widget CodeMirror, không phải JSX). Mỗi lúc chỉ một lightbox.

const MIN_SCALE = 0.05;
const MAX_SCALE = 20;
/** Ảnh chiếm tối đa chừng này của khung nhìn khi vừa mở. */
const FIT_RATIO = 0.9;
/** Kéo quá ngần này px thì là kéo, không phải bấm (bấm = đóng). */
const CLICK_SLOP = 4;

let closeCurrent: (() => void) | null = null;

export function closeLightbox() {
  closeCurrent?.();
}

export function openLightbox(src: string, alt = "") {
  closeLightbox();
  const prevFocus = document.activeElement as HTMLElement | null;

  const back = document.createElement("div");
  back.className = "lightbox";
  back.setAttribute("role", "dialog");
  back.setAttribute("aria-label", alt || "Xem ảnh");
  back.tabIndex = -1;

  const img = document.createElement("img");
  img.className = "lightbox-img";
  img.alt = alt;
  img.draggable = false;

  const badge = document.createElement("div");
  badge.className = "lightbox-zoom";

  back.append(img, badge);
  document.body.append(back);
  back.focus();

  // Toạ độ: ảnh đặt ở (0,0) với transform-origin 0 0, rồi translate(x,y) scale(s).
  let nw = 0;
  let nh = 0;
  let scale = 1;
  let fit = 1;
  let x = 0;
  let y = 0;

  const apply = () => {
    img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    badge.textContent = `${Math.round(scale * 100)}%`;
  };

  /** Vừa khung nhìn, căn giữa. Ảnh nhỏ hơn khung thì giữ 100%, không phóng vỡ. */
  const reset = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    fit = Math.min(1, (vw * FIT_RATIO) / nw, (vh * FIT_RATIO) / nh);
    scale = fit;
    x = (vw - nw * scale) / 2;
    y = (vh - nh * scale) / 2;
    apply();
  };

  /** Zoom giữ nguyên điểm (cx, cy) của khung nhìn dưới con trỏ. */
  const zoomAt = (next: number, cx: number, cy: number) => {
    next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
    x = cx - ((cx - x) * next) / scale;
    y = cy - ((cy - y) * next) / scale;
    scale = next;
    apply();
  };
  const zoomCenter = (factor: number) =>
    zoomAt(scale * factor, window.innerWidth / 2, window.innerHeight / 2);

  img.addEventListener("load", () => {
    nw = img.naturalWidth || 1;
    nh = img.naturalHeight || 1;
    img.style.width = `${nw}px`;
    img.style.height = `${nh}px`;
    reset();
    back.classList.add("ready");
  });
  img.addEventListener("error", () => {
    badge.textContent = "không tải được ảnh";
    back.classList.add("ready");
  });
  img.src = src;

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    if (!nw) return;
    // deltaMode 1 = theo dòng (chuột thường trên vài máy) → quy ra px.
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    zoomAt(scale * Math.exp(-dy * 0.0015), e.clientX, e.clientY);
  };
  back.addEventListener("wheel", onWheel, { passive: false });

  // Kéo ở bất kỳ đâu trên lớp phủ = di chuyển ảnh; nhả mà gần như không nhích = đóng.
  let drag: { id: number; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null =
    null;
  back.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: x, oy: y, moved: false };
    back.setPointerCapture(e.pointerId);
  });
  back.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < CLICK_SLOP) return;
    drag.moved = true;
    back.classList.add("dragging");
    x = drag.ox + dx;
    y = drag.oy + dy;
    apply();
  });
  const endDrag = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = drag.moved;
    drag = null;
    back.classList.remove("dragging");
    if (!moved && e.type === "pointerup") close();
  };
  back.addEventListener("pointerup", endDrag);
  back.addEventListener("pointercancel", endDrag);
  back.addEventListener("dblclick", (e) => e.preventDefault());

  // Bắt phím ở pha capture của window: Esc không được lọt xuống editor / app
  // (đóng tab, thoát pane…) khi đang xem ảnh.
  // Mọi phím khác cũng nuốt luôn — lightbox đang che hết, gõ vào note sau lưng
  // mà không thấy gì là sửa mù.
  const onKey = (e: KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") close();
    else if (e.key === "+" || e.key === "=") zoomCenter(1.25);
    else if (e.key === "-" || e.key === "_") zoomCenter(0.8);
    else if (e.key === "0" && nw) reset();
  };
  window.addEventListener("keydown", onKey, true);

  const onResize = () => {
    if (nw && scale === fit) reset();
  };
  window.addEventListener("resize", onResize);

  function close() {
    if (closeCurrent !== close) return;
    closeCurrent = null;
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", onResize);
    back.remove();
    prevFocus?.focus?.({ preventScroll: true });
  }
  closeCurrent = close;
}
