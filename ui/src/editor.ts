// Editor CodeMirror 6 với live-preview kiểu Obsidian:
// - cú pháp Markdown (##, **, `, >) ẩn đi trừ khi con trỏ đứng trên dòng đó
// - [[wikilink]] render gọn (ẩn ngoặc, hiện alias), Ctrl+Click để mở
// - gõ [[ gợi ý note trong vault

import {
  autocompletion,
  completionKeymap,
  CompletionContext,
  CompletionResult,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import {
  defaultHighlightStyle,
  HighlightStyle,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from "@codemirror/search";
import {
  Compartment,
  EditorState,
  Facet,
  Range,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  drawSelection,
  dropCursor,
  EditorView,
  highlightSpecialChars,
  keymap,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { SyntaxNode } from "@lezer/common";
import { api, type NoteMeta } from "./api";
import {
  imageFilesOf,
  isImagePath,
  parseImageAlt,
  resolveImageSrc,
  saveImageFile,
} from "./assets";
import { bulletsToMarkdown, htmlToMarkdown } from "./htmlmd";
import { openLightbox } from "./lightbox";

/** Ba chế độ xem một note, đúng bộ của Obsidian:
 *  - `live`   — Live Preview: cú pháp ẩn trừ dòng đang có con trỏ (mặc định)
 *  - `source` — Source mode: markdown thô, không ẩn gì, không render khối
 *  - `reading`— Reading view: render hết, không sửa được, không có con trỏ */
export type EditorMode = "live" | "source" | "reading";

/** Vùng chọn hiện tại + toạ độ màn hình để neo toolbar nổi ("Sửa bằng AI"). */
export interface SelectionInfo {
  text: string;
  from: number;
  to: number;
  /** Toạ độ viewport (px) của vùng chọn — dùng position: fixed. */
  top: number;
  bottom: number;
  left: number;
}

export interface EditorHandle {
  view: EditorView;
  setContent(text: string): void;
  /** Thay nội dung nhưng GIỮ undo history (mở lại cùng file sau khi agent/tool ngoài
   *  sửa) — Ctrl+Z revert được thay đổi đó, giống Obsidian. */
  updateContent(text: string): void;
  getContent(): string;
  /** Thay một khoảng bằng text mới rồi chọn lại kết quả — transaction nên Ctrl+Z hoàn tác được. */
  replaceRange(from: number, to: number, text: string): void;
  /** Tên note hiện ở đầu trang (inline title); null = không hiện. */
  setTitle(name: string | null): void;
  /** Lưu ngay nếu đang có thay đổi chưa flush. */
  flush(): void;
  /** Đổi theme sáng/tối: reconfigure cờ dark của CM và render lại diagram mermaid. */
  setDark(dark: boolean): void;
  /** Live Preview ↔ Source mode ↔ Reading view. */
  setMode(mode: EditorMode): void;
  getMode(): EditorMode;
  /** Mở panel tìm kiếm của CodeMirror; `replace` = nhảy thẳng vào ô thay thế. */
  openFind(replace?: boolean): void;
  /** Đưa con trỏ về editor (sau khi bấm menu, mở pane…). */
  focus(): void;
  destroy(): void;
}

interface EditorOpts {
  parent: HTMLElement;
  getNotes: () => NoteMeta[];
  onSave: (content: string) => void;
  onOpenLink: (target: string) => void;
  /** Vùng chọn đổi (null = không còn chọn gì) — App dùng để hiện nút "Sửa bằng AI". */
  onSelection?: (sel: SelectionInfo | null) => void;
  /** Vừa lưu một ảnh dán vào vault — App nạp lại cây file cho ảnh hiện ra. */
  onAssetAdded?: (path: string) => void;
  /** Đổi tên note từ inline title (Enter / rời ô). */
  onRenameTitle?: (name: string) => void;
  /** Theme lúc khởi tạo; đổi sau bằng handle.setDark(). Mặc định dark. */
  dark?: boolean;
  /** Chế độ xem lúc khởi tạo; đổi sau bằng handle.setMode(). Mặc định live. */
  mode?: EditorMode;
  /** Path note đang hiện — để tìm ảnh nhúng theo thư mục của note như Obsidian. */
  getPath?: () => string | null;
}

const WIKILINK = /(!?)\[\[([^\[\]]+?)\]\]/g;
const hideMark = Decoration.replace({});

// ---- mermaid: render ```mermaid thành diagram khi con trỏ ở ngoài block ----
// Lib nặng (~1.5MB) nên lazy-load lần đầu gặp block; SVG cache theo code.
let mermaidMod: Promise<typeof import("mermaid")> | null = null;
let mermaidDark = true;
const loadMermaid = () => {
  if (!mermaidMod) {
    mermaidMod = import("mermaid").then((m) => {
      m.default.initialize({ startOnLoad: false, theme: mermaidDark ? "dark" : "default" });
      return m;
    });
  }
  return mermaidMod;
};

const mermaidCache = new Map<string, string>(); // code → svg
const MERMAID_CACHE_MAX = 40;

/** Block mermaid (hay bảng) kết thúc ở đúng dòng cuối file thì widget chiếm trọn
 *  dòng cuối và KHÔNG còn vị trí nào phía dưới để đặt con trỏ — CodeMirror sẽ đẩy con
 *  trỏ ngược lên trên block mỗi lần bấm xuống dưới. Thêm một dòng trống để thoát. */
const ensureRoomAfterBlock = (text: string) =>
  /```[ \t]*$|\|[ \t]*$/.test(text) ? `${text}\n` : text;

/** Khoảng của block ```mermaid chứa `pos`, hoặc null. Quét bằng text nên không
 *  phụ thuộc syntax tree (có thể chưa parse xong ngay sau khi dán). */
const mermaidBlockAt = (state: EditorState, pos: number) => {
  const doc = state.doc;
  const cur = doc.lineAt(pos).number;
  let open = 0;
  for (let i = cur; i >= 1; i--) {
    const t = doc.line(i).text;
    if (/^\s*`{3,}\s*mermaid\s*$/i.test(t)) {
      open = i;
      break;
    }
    if (i !== cur && /^\s*`{3,}\s*$/.test(t)) return null; // gặp hàng rào đóng trước
  }
  if (!open) return null;
  for (let i = open + 1; i <= doc.lines; i++) {
    if (/^\s*`{3,}\s*$/.test(doc.line(i).text)) {
      return { from: doc.line(open).from, to: doc.line(i).to };
    }
  }
  return null;
};
let mermaidSeq = 0;
// Đổi khi theme đổi. Widget mang theo giá trị này để eq() báo "khác rồi, dựng lại"
// — nếu không CodeMirror sẽ tái dùng widget cũ và diagram giữ nguyên màu theme cũ.
let mermaidEpoch = 0;

/** Áp theme mới cho mermaid. SVG đã render được nhúng thẳng vào DOM nên phải
 *  bỏ cache và tăng epoch, không thể chỉ đổi config. */
const setMermaidDark = (dark: boolean) => {
  if (dark === mermaidDark) return false;
  mermaidDark = dark;
  mermaidEpoch++;
  const had = mermaidCache.size > 0;
  mermaidCache.clear();
  // initialize() gọi lại được, chỉ ghi đè config — nhưng chỉ khi module đã tải.
  if (mermaidMod) {
    void mermaidMod.then((m) =>
      m.default.initialize({ startOnLoad: false, theme: dark ? "dark" : "default" }),
    );
  }
  return had;
};

class MermaidWidget extends WidgetType {
  readonly epoch = mermaidEpoch;

  constructor(
    readonly code: string,
    readonly editPos: number,
  ) {
    super();
  }

  eq(other: MermaidWidget) {
    return other.code === this.code && other.epoch === this.epoch;
  }

  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-mermaid";

    // Nút chuyển sang sửa code. Vị trí block phải lấy tại thời điểm bấm bằng
    // posAtDOM: widget được tái dùng khi code không đổi (xem eq()), nên toạ độ
    // lưu lúc dựng có thể đã lệch do sửa ở phần trên tài liệu.
    const btn = document.createElement("button");
    btn.className = "cm-mermaid-edit";
    btn.title = "Sửa code mermaid";
    btn.textContent = "<>";
    btn.addEventListener("mousedown", (ev) => ev.preventDefault());
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const doc = view.state.doc;
      const start = doc.lineAt(view.posAtDOM(el));
      let end = start;
      for (let i = start.number + 1; i <= doc.lines; i++) {
        const l = doc.line(i);
        if (/^\s*`{3,}\s*$/.test(l.text)) {
          end = l;
          break;
        }
      }
      // Đặt con trỏ vào dòng đầu của code — chính việc con trỏ nằm trong block
      // là thứ chuyển block về chế độ code.
      view.dispatch({
        selection: { anchor: Math.min(start.to + 1, end.from) },
        scrollIntoView: true,
      });
      view.focus();
    });
    const body = document.createElement("div");
    body.className = "cm-mermaid-body";
    el.append(btn, body);

    const cached = mermaidCache.get(this.code);
    if (cached) {
      body.innerHTML = cached;
      return el;
    }
    body.textContent = "đang render diagram…";
    loadMermaid()
      .then((m) => m.default.render(`mm-${mermaidSeq++}`, this.code))
      .then(({ svg }) => {
        // Sửa trong block mermaid sinh ra một phiên bản code mới mỗi lần con trỏ
        // rời block → cache phình vô hạn nếu không chặn. Giữ FIFO các bản gần đây.
        if (mermaidCache.size >= MERMAID_CACHE_MAX) {
          mermaidCache.delete(mermaidCache.keys().next().value!);
        }
        mermaidCache.set(this.code, svg);
        body.innerHTML = svg;
      })
      .catch((e) => {
        el.className = "cm-mermaid cm-mermaid-error";
        body.textContent = `mermaid: ${String(e?.message ?? e).split("\n")[0]}`;
        // mermaid.render lỗi để lại element rác trong body — dọn đi.
        document.querySelectorAll('[id^="dmm-"], [id^="mm-"]').forEach((x) => {
          if (!el.contains(x) && x.closest(".cm-mermaid") === null) x.remove();
        });
      });
    return el;
  }

  ignoreEvent(e: Event) {
    return e.type !== "click";
  }
}

// ---- bảng GFM: render ```| a | b |``` thành <table> khi con trỏ ở ngoài bảng ----
// Lezer (base markdownLanguage) đã parse ra node `Table`, chỉ thiếu chỗ vẽ. Tự
// tách ô từ text nguồn thay vì đi theo TableCell của cây: cần map từng HÀNG về
// đúng số dòng nguồn để bấm vào là sửa được.

/** Chia một dòng bảng thành các ô, tôn trọng `\|` đã escape. */
function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (s[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += s[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

const DELIM_CELL = /^:?-+:?$/;

type Align = "left" | "center" | "right" | null;

const alignOf = (cell: string): Align => {
  const s = cell.trim();
  if (!DELIM_CELL.test(s)) return null;
  const l = s.startsWith(":");
  const r = s.endsWith(":");
  return l && r ? "center" : r ? "right" : l ? "left" : null;
};

interface TableModel {
  head: string[];
  /** Hàng thân, cùng thứ tự với dòng nguồn (dòng nguồn của rows[i] = dòng đầu + 2 + i). */
  rows: string[][];
  aligns: Align[];
  /** Text nguồn — dùng cho eq() để CodeMirror biết khi nào phải dựng lại widget. */
  src: string;
}

/** Bảng ở khoảng dòng [first..last], hoặc null nếu không đúng dạng GFM. */
function parseTable(state: EditorState, first: number, last: number): TableModel | null {
  const lines: string[] = [];
  for (let i = first; i <= last; i++) lines.push(state.doc.line(i).text);
  if (lines.length < 2) return null;
  const delim = splitRow(lines[1]);
  if (!delim.every((c) => DELIM_CELL.test(c))) return null;
  const head = splitRow(lines[0]);
  return {
    head,
    rows: lines.slice(2).map(splitRow),
    aligns: head.map((_, i) => alignOf(delim[i] ?? "")),
    src: lines.join("\n"),
  };
}

// Inline trong ô: **đậm**, *nghiêng*, `code`, ~~gạch~~, [[wiki]], link, URL trần.
// Thứ tự quan trọng: `**` phải đứng trước `*`, nếu không `*` nuốt mất một dấu sao.
const INLINE_MD =
  /(\*\*|__)([\s\S]+?)\1|(~~)([\s\S]+?)\3|(`)([^`]+?)\5|(\*|_)([\s\S]+?)\7|\[\[([^\[\]]+?)\]\]|\[([^\]]+?)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"')\]]+)/g;

/** Mở link ngoài bằng trình duyệt mặc định (window.open không ra được khỏi
 *  webview Tauri). Lỗi (scheme lạ…) chỉ ghi log. */
const openUrl = (href: string) => void api.openUrl(href).catch((e) => console.warn("open_url:", e));

function urlLink(href: string, label: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.className = "cm-md-link";
  a.href = href;
  a.title = href;
  a.textContent = label;
  // Điều hướng thật sẽ đưa cả webview Tauri đi mất — mở trình duyệt ngoài.
  a.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    openUrl(href);
  });
  return a;
}

/** Render markdown inline vào `host` (DOM thuần — widget không dùng JSX). */
function renderInline(text: string, host: HTMLElement) {
  const wrap = (tag: string, s: string) => {
    const el = document.createElement(tag);
    renderInline(s, el);
    return el;
  };
  let last = 0;
  for (const m of text.matchAll(INLINE_MD)) {
    if (m.index > last) host.append(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] !== undefined) host.append(wrap("strong", m[2]));
    else if (m[4] !== undefined) host.append(wrap("del", m[4]));
    else if (m[6] !== undefined) {
      const code = document.createElement("code");
      code.textContent = m[6];
      host.append(code);
    } else if (m[8] !== undefined) host.append(wrap("em", m[8]));
    else if (m[9] !== undefined) {
      const inner = m[9];
      const pipe = inner.indexOf("|");
      const target = (pipe >= 0 ? inner.slice(0, pipe) : inner).split("#")[0].trim();
      const el = document.createElement("span");
      el.className = "cm-wikilink"; // Ctrl+Click do domEventHandlers của editor lo
      el.dataset.target = target;
      el.title = `Ctrl+Click để mở "${target}"`;
      el.textContent = pipe >= 0 ? inner.slice(pipe + 1) : inner;
      host.append(el);
    } else if (m[10] !== undefined) host.append(urlLink(m[11], m[10]));
    else host.append(urlLink(m[12], m[12]));
  }
  if (last < text.length) host.append(text.slice(last));
}

class TableWidget extends WidgetType {
  constructor(readonly model: TableModel) {
    super();
  }

  eq(other: TableWidget) {
    return other.model.src === this.model.src;
  }

  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-md-table";
    const table = document.createElement("table");
    const cols = this.model.head.length;

    const addRow = (parent: HTMLElement, cells: string[], tag: "th" | "td", offset: number) => {
      const tr = document.createElement("tr");
      tr.dataset.row = String(offset);
      for (let i = 0; i < cols; i++) {
        const cell = document.createElement(tag);
        const align = this.model.aligns[i];
        if (align) cell.style.textAlign = align;
        renderInline(cells[i] ?? "", cell);
        tr.append(cell);
      }
      parent.append(tr);
    };

    const thead = document.createElement("thead");
    addRow(thead, this.model.head, "th", 0);
    const tbody = document.createElement("tbody");
    // +2: bỏ qua dòng tiêu đề và dòng |---|.
    this.model.rows.forEach((cells, i) => addRow(tbody, cells, "td", i + 2));
    table.append(thead, tbody);
    el.append(table);

    // Bấm vào một hàng → đưa con trỏ vào đúng dòng nguồn, bảng tự chuyển về text
    // thô để sửa. Vị trí phải lấy tại thời điểm bấm bằng posAtDOM: widget được
    // tái dùng khi text không đổi (xem eq()), nên toạ độ lưu lúc dựng có thể lệch.
    el.addEventListener("click", (ev) => {
      if (ev.ctrlKey || ev.metaKey) return; // dành cho Ctrl+Click mở link
      const row = (ev.target as HTMLElement).closest("tr");
      const doc = view.state.doc;
      const start = doc.lineAt(view.posAtDOM(el)).number;
      const line = doc.line(Math.min(start + Number(row?.dataset.row ?? 0), doc.lines));
      view.dispatch({ selection: { anchor: line.to }, scrollIntoView: true });
      view.focus();
    });
    return el;
  }

  /** Cho mousedown đi qua để handler Ctrl+Click [[wikilink]] của editor chạy được. */
  ignoreEvent(e: Event) {
    return e.type !== "mousedown";
  }
}

// ---- ảnh: dòng chỉ chứa ảnh sẽ render thành <img> ----
// Chỉ nhận dòng CHỈ có ảnh. Ảnh nằm giữa câu vẫn là text thô — thay inline bằng
// widget block sẽ vỡ dòng, mà ảnh chèn giữa đoạn cũng hiếm khi là chủ ý.
//
//   ![alt](https://… "title")   ·   ![alt](assets/a.png)   ·   ![[a.png|chú thích]]
// Hai dạng src: `<…>` cho phép khoảng trắng (path tiếng Việt hay có), còn lại thì không.
const MD_IMAGE =
  /^\s*!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*"|\s+'[^']*')?\s*\)\s*$/;
const EMBED_IMAGE = /^\s*!\[\[([^\]|]+?)(?:\|([^\]]*))?\]\]\s*$/;

/** Editor → path của note nó đang hiện (widget chỉ có `view` trong tay). */
const notePathOf = new WeakMap<EditorView, () => string | null>();

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
  ) {
    super();
  }

  eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt;
  }

  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-img";

    const fail = (msg: string) => {
      el.className = "cm-img cm-img-error";
      el.textContent = msg;
    };

    const img = document.createElement("img");
    // `|300` hay `|300x200` sau tên ảnh là kích thước (cú pháp Obsidian), không
    // phải chú thích.
    const { alt, w, h } = parseImageAlt(this.alt);
    img.alt = alt;
    if (alt) img.title = alt;
    if (w) img.style.width = `${w}px`;
    if (h) img.style.height = `${h}px`;
    // Ảnh remote hỏng/404 chỉ báo qua sự kiện error — không có nó thì người dùng
    // thấy một khoảng trắng và tưởng app lỗi.
    img.addEventListener("error", () => fail(`không tải được ảnh: ${this.src}`));
    img.draggable = false;

    // Như Obsidian: bấm ảnh = phóng to; rê vào hiện hai nút nhỏ góc trên phải —
    // 🔍 phóng to và </> hiện markdown để sửa. Khung bọc inline-block để nút
    // bám góc ẢNH chứ không phải góc cột chữ.
    const frame = document.createElement("div");
    frame.className = "cm-img-frame";
    const zoom = () => img.src && openLightbox(img.src, alt);
    const tools = document.createElement("div");
    tools.className = "cm-img-tools";
    tools.append(
      imgTool("Phóng to", ICON_ZOOM_IN, zoom),
      imgTool("Sửa (hiện markdown)", ICON_CODE, () => {
        // Vị trí lấy lúc bấm bằng posAtDOM: widget được tái dùng khi src không
        // đổi (eq), toạ độ lưu lúc dựng có thể đã lệch. Con trỏ vào dòng là
        // blockPreview tự trả về text thô.
        const line = view.state.doc.lineAt(view.posAtDOM(el));
        view.dispatch({ selection: { anchor: line.to }, scrollIntoView: true });
        view.focus();
      }, "cm-img-code"),
    );
    img.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      zoom();
    });
    // Không để mousedown trên ảnh/nút đặt con trỏ hay bôi đen trong editor.
    frame.addEventListener("mousedown", (e) => e.preventDefault());
    frame.append(img, tools);
    el.append(frame);

    // Path note đang mở: link tương đối / trùng tên được tìm theo thư mục của nó.
    resolveImageSrc(this.src, notePathOf.get(view)?.() ?? null)
      .then((s) => {
        img.src = s;
      })
      .catch((e) => fail(`không đọc được ảnh "${this.src}" — ${e}`));
    return el;
  }

  /** Ảnh + nút tự lo sự kiện của mình (bấm = phóng to). Ngoài khung ảnh (lề hai
   *  bên, dòng báo lỗi) thì cho mousedown đi qua để đặt con trỏ vào dòng mà sửa. */
  ignoreEvent(e: Event) {
    if ((e.target as Element | null)?.closest?.(".cm-img-frame")) return true;
    return e.type !== "mousedown";
  }
}

// Lucide "zoom-in" / "code-xml", vẽ tay vì widget là DOM thuần chứ không phải JSX.
const ICON_ZOOM_IN =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" x2="16.65" y1="21" y2="16.65"/><line x1="11" x2="11" y1="8" y2="14"/><line x1="8" x2="14" y1="11" y2="11"/></svg>';
const ICON_CODE =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/></svg>';

/** Nút nhỏ trên thanh công cụ của ảnh. */
function imgTool(label: string, icon: string, run: () => void, extra = "") {
  const btn = document.createElement("button");
  btn.className = extra ? `cm-img-tool ${extra}` : "cm-img-tool";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.innerHTML = icon;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    run();
  });
  return btn;
}

// ---- dán ảnh từ clipboard ----
// Clipboard chứa file ảnh (screenshot, "copy image" trên web, copy file trong
// Explorer) thì text/plain thường rỗng — CodeMirror dán xong chẳng có gì, nhìn
// như app hỏng. Lưu file vào assets/ rồi chèn `![[...]]` để live preview render.
async function insertPastedImages(view: EditorView, files: File[], onAdded?: (p: string) => void) {
  for (const f of files) {
    let rel: string;
    try {
      rel = await saveImageFile(f);
    } catch (err) {
      console.error("lưu ảnh dán vào vault thất bại:", err);
      continue;
    }
    const { from, to } = view.state.selection.main;
    // Ảnh chỉ thành widget khi ĐỨNG MỘT MÌNH trên dòng, và dòng đó không chứa
    // con trỏ (blockPreview giữ text thô ở dòng đang sửa). Nên: xuống dòng nếu
    // trước con trỏ đã có chữ, và kết thúc bằng \n để con trỏ nằm ở dòng sau.
    const lead = view.state.sliceDoc(view.state.doc.lineAt(from).from, from).trim()
      ? "\n"
      : "";
    const insert = `${lead}![[${rel}]]\n`;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      scrollIntoView: true,
      userEvent: "input.paste",
    });
    onAdded?.(rel);
  }
}

// ---- dán text có định dạng (Slack, web, Docs) → Markdown ----

/** Con trỏ đang trong code (fenced, thụt lề hay `inline`) → dán nguyên văn. */
const inCode = (state: EditorState) => {
  for (
    let n: SyntaxNode | null = syntaxTree(state).resolveInner(state.selection.main.head, -1);
    n;
    n = n.parent
  ) {
    if (n.name === "FencedCode" || n.name === "CodeBlock" || n.name === "InlineCode") return true;
  }
  return false;
};

/** Markdown thay cho bản dán mặc định, hoặc null = để CodeMirror dán text/plain. */
const pastedMarkdown = (data: DataTransfer | null): string | null => {
  if (!data) return null;
  const html = data.getData("text/html");
  if (html) {
    const md = htmlToMarkdown(html);
    if (md !== null) return md;
  }
  return bulletsToMarkdown(data.getData("text/plain"));
};

// ---- widget thay cả khối (mermaid, bảng) phải đi qua StateField ----
// CodeMirror CHẶN block decoration đến từ ViewPlugin ("Block decorations may not
// be specified via plugins"), nên phần thay cả khối nằm ở state field này;
// ViewPlugin bên dưới chỉ còn lo decoration inline. Field quét cả tài liệu bằng
// text — không dùng syntax tree vì tree chỉ parse tới viewport — và chỉ tính lại
// khi doc đổi hoặc tập dòng có con trỏ đổi.

interface BlockPreview {
  deco: DecorationSet;
  /** Khoảng đã bị thay — decoration inline KHÔNG được chồng vào đây. */
  spans: { from: number; to: number }[];
}

const FENCE = /^\s*(`{3,}|~{3,})\s*(\S*)/;
/** Dòng có thể là đầu một khối (fence, bảng, ảnh) — lọc thô trước khi chạy regex thật. */
const BLOCK_HINT = /`|~|\||!/;

/** Bật ở Reading view. Decoration hỏi facet này thay vì một biến module — mỗi
 *  pane là một EditorState riêng nên chế độ phải nằm TRONG state. */
const readingFacet = Facet.define<boolean, boolean>({
  combine: (vs) => vs.length > 0 && vs[0],
});

/** Tập dòng đang có con trỏ — khối chứa con trỏ phải hiện text thô để sửa.
 *  Reading view không sửa được nên coi như không dòng nào active: render sạch. */
const activeLineSet = (state: EditorState) => {
  const set = new Set<number>();
  if (state.facet(readingFacet)) return set;
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let i = a; i <= b; i++) set.add(i);
  }
  return set;
};

/** Dòng `|---|:--:|` khớp số cột với dòng tiêu đề → đúng là bảng GFM. */
const isDelimiterRow = (delim: string, header: string) => {
  if (!delim.includes("-") || !delim.includes("|")) return false;
  const cells = splitRow(delim);
  return cells.length === splitRow(header).length && cells.every((c) => DELIM_CELL.test(c));
};

function buildBlocks(state: EditorState): BlockPreview {
  const doc = state.doc;
  const active = activeLineSet(state);
  const decos: Range<Decoration>[] = [];
  const spans: { from: number; to: number }[] = [];

  const add = (first: number, last: number, widget: WidgetType) => {
    // Con trỏ nằm trong khối thì PHẢI hiện text thô: Decoration.replace
    // block-level không được bao con trỏ, nếu không CodeMirror đẩy con trỏ ra
    // và thao tác gõ loạn.
    for (let i = first; i <= last; i++) if (active.has(i)) return;
    const from = doc.line(first).from;
    const to = doc.line(last).to;
    decos.push(Decoration.replace({ widget, block: true }).range(from, to));
    spans.push({ from, to });
  };

  let i = 1;
  while (i <= doc.lines) {
    const text = doc.line(i).text;
    // Hàm này chạy lại trên CẢ tài liệu mỗi lần gõ phím. Phần lớn dòng là văn
    // xuôi, không chứa ký tự nào mở được khối (``` ~~~ | ![) — loại ngay bằng
    // một lần quét thay vì chạy bốn regex.
    if (!BLOCK_HINT.test(text)) {
      i++;
      continue;
    }
    const fence = text.match(FENCE);
    if (fence) {
      const close = new RegExp("^\\s*" + fence[1][0] + "{" + fence[1].length + ",}\\s*$");
      let last = doc.lines;
      for (let j = i + 1; j <= doc.lines; j++) {
        if (close.test(doc.line(j).text)) {
          last = j;
          break;
        }
      }
      // ```mermaid → thay cả block bằng diagram. Cú pháp chuẩn Obsidian, nội
      // dung file .md không đổi gì. Dán xong thì onPaste tự đưa con trỏ ra sau
      // block để diagram hiện ngay.
      if (fence[2].toLowerCase() === "mermaid" && last > i + 1) {
        const code = state.sliceDoc(doc.line(i + 1).from, doc.line(last - 1).to);
        if (code.trim()) add(i, last, new MermaidWidget(code, doc.line(i).to));
      }
      i = last + 1;
      continue;
    }
    // Dòng tiêu đề + dòng |---| → bảng. Thân bảng chạy tới dòng trống, dòng
    // không còn dấu | , hoặc một hàng rào code.
    if (i < doc.lines && text.includes("|") && isDelimiterRow(doc.line(i + 1).text, text)) {
      let last = i + 1;
      while (last < doc.lines) {
        const next = doc.line(last + 1).text;
        if (!next.trim() || !next.includes("|") || FENCE.test(next)) break;
        last++;
      }
      const model = parseTable(state, i, last);
      if (model) add(i, last, new TableWidget(model));
      i = last + 1;
      continue;
    }
    const md = text.match(MD_IMAGE);
    if (md) {
      add(i, i, new ImageWidget((md[2] ?? md[3]).trim(), md[1]));
      i++;
      continue;
    }
    // `![[note]]` là nhúng note, không phải ảnh — chỉ nhận khi đuôi file là ảnh.
    const embed = text.match(EMBED_IMAGE);
    if (embed && isImagePath(embed[1])) {
      add(i, i, new ImageWidget(embed[1].trim(), embed[2] ?? ""));
      i++;
      continue;
    }
    i++;
  }
  return { deco: Decoration.set(decos, true), spans };
}

/** Khóa "tập dòng đang có con trỏ" — thứ duy nhất của selection đổi decoration. */
const activeKey = (state: EditorState) =>
  state.selection.ranges
    .map((r) => `${state.doc.lineAt(r.from).number}-${state.doc.lineAt(r.to).number}`)
    .join(",");

/** activeKey + chế độ xem: đổi sang Reading view cũng phải vẽ lại decoration. */
const stateKey = (state: EditorState) =>
  `${state.facet(readingFacet) ? "r" : "e"}:${activeKey(state)}`;

// ---- inline title: tên note hiện ngay đầu trang như Obsidian ----
// Không nằm trong file .md — nó là tên FILE, vẽ thành widget ở đầu tài liệu.
// Sửa tại chỗ rồi Enter = đổi tên note (App lo rewrite wikilink).

/** Tên note đang mở; null = không hiện inline title (card canvas, chưa mở note). */
const titleEffect = StateEffect.define<string | null>();

const titleState = StateField.define<string | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(titleEffect)) return e.value;
    return value;
  },
});

class TitleWidget extends WidgetType {
  constructor(
    readonly name: string,
    readonly onRename?: (name: string) => void,
  ) {
    super();
  }

  eq(other: TitleWidget) {
    return other.name === this.name;
  }

  toDOM(view: EditorView) {
    // CodeMirror gán contenteditable=false lên DOM gốc của MỌI widget. Đặt
    // contenteditable=true thẳng lên đó thì bị ghi đè — ô title nhìn như sửa
    // được mà gõ không ăn, Enter/blur không bao giờ tới nên không đổi tên file.
    // Nên bọc hai lớp: vỏ ngoài không sửa được, ô trong là một editing host
    // RIÊNG (cha nó không editable) — focus, phím và blur đều về đúng ô này.
    const wrap = document.createElement("div");
    wrap.className = "cm-inline-title-wrap";
    wrap.contentEditable = "false";
    const el = document.createElement("div");
    el.className = "cm-inline-title";
    el.textContent = this.name;
    wrap.append(el);
    if (!this.onRename) return wrap;

    el.contentEditable = "true";
    el.spellcheck = false;
    const commit = () => {
      const next = (el.textContent ?? "").replace(/\s+/g, " ").trim();
      // Xoá trắng rồi rời ô → trả lại tên cũ, đừng đổi tên file thành rỗng.
      if (!next || next === this.name) {
        el.textContent = this.name;
        return;
      }
      this.onRename!(next);
    };
    el.addEventListener("keydown", (e) => {
      // Title là MỘT dòng: Enter (hay ↓) xác nhận rồi đưa con trỏ xuống đầu
      // nội dung, như Obsidian.
      if (e.key === "Enter" || e.key === "ArrowDown") {
        e.preventDefault();
        el.blur();
        view.dispatch({ selection: { anchor: 0 }, scrollIntoView: true });
        view.focus();
      } else if (e.key === "Escape") {
        e.preventDefault();
        el.textContent = this.name;
        el.blur();
      }
    });
    el.addEventListener("blur", commit);
    // Dán từ web hay kéo chữ vào đây đều mang theo HTML — chỉ giữ phần chữ.
    el.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text/plain")?.replace(/\s+/g, " ");
      if (text) document.execCommand("insertText", false, text);
    });
    return wrap;
  }

  /** Widget tự lo mọi sự kiện — để CodeMirror xử lý thì gõ vào đây sẽ loạn. */
  ignoreEvent() {
    return true;
  }

  /** Ô này contentEditable nằm trong vùng soạn thảo của CodeMirror: gõ vào đây
   *  sinh DOM mutation mà CM tưởng là nội dung đổi rồi dựng lại widget — chữ
   *  vừa gõ biến mất. Bảo CM kệ mọi thay đổi bên trong. */
  ignoreMutation() {
    return true;
  }
}

/** ↑ ở hàng hiển thị đầu tiên của note → nhảy lên inline title (con trỏ cuối
 *  tên), đối xứng với Enter/↓ trong title đưa xuống nội dung. */
const focusTitle = (view: EditorView) => {
  const head = view.state.selection.main.head;
  if (view.state.doc.lineAt(head).number !== 1) return false;
  // Dòng 1 dài bị wrap: ↑ ở hàng wrap thứ hai vẫn phải lên hàng trên của chính nó.
  const top = view.coordsAtPos(head)?.top ?? 0;
  if (top > (view.coordsAtPos(0)?.top ?? 0) + 2) return false;
  const el = view.dom.querySelector<HTMLElement>('.cm-inline-title[contenteditable="true"]');
  if (!el) return false;
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  return true;
};

/** Widget nằm TRƯỚC dòng đầu (side < 0) nên không nuốt mất nội dung nào. */
const titleDeco = (onRename?: (name: string) => void) => {
  const build = (name: string | null) =>
    name === null
      ? Decoration.none
      : Decoration.set([
          Decoration.widget({
            widget: new TitleWidget(name, onRename),
            side: -1,
            block: true,
          }).range(0),
        ]);
  return StateField.define<DecorationSet>({
    // setState dựng state mới với title đã seed — dựng decoration ngay ở đây,
    // nếu chỉ làm trong update() thì đổi note xong title trống tới lần gõ đầu.
    create: (state) => build(state.field(titleState)),
    update(value, tr) {
      const name = tr.state.field(titleState);
      if (name === tr.startState.field(titleState)) return value.map(tr.changes);
      return build(name);
    },
    provide: (f) => EditorView.decorations.from(f),
  });
};

const blockPreview = StateField.define<BlockPreview>({
  create: buildBlocks,
  update(value, tr) {
    // Gõ trong cùng một dòng: selection đổi liên tục nhưng tập dòng active không
    // đổi → khối y hệt, khỏi quét lại cả tài liệu mỗi lần nhấn phím.
    // Đổi sang/khỏi Reading view thì không có gì "đổi" theo nghĩa trên nhưng
    // tập dòng active bị vô hiệu hoá → phải dựng lại, nếu không khối cạnh con
    // trỏ vẫn kẹt ở dạng text thô.
    if (
      !tr.docChanged &&
      activeKey(tr.startState) === activeKey(tr.state) &&
      tr.startState.facet(readingFacet) === tr.state.facet(readingFacet)
    )
      return value;
    return buildBlocks(tr.state);
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

// ---- `---`, bullet, checkbox: thay dấu cú pháp bằng thứ Obsidian vẽ ra ----
// Đều là widget INLINE (thay đúng mấy ký tự cú pháp, không cả dòng) nên đi được
// qua ViewPlugin. Bấm vào thì con trỏ vào dòng đó và dòng hiện lại text thô.

class HrWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-hr";
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-list-bullet";
    el.textContent = "•";
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-task-box";
    box.checked = this.checked;
    // Tự đổi `[ ]` ↔ `[x]` trong file; mousedown chặn để con trỏ không nhảy
    // vào dòng (nhảy vào là dòng hiện text thô, checkbox biến mất giữa chừng).
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", (e) => {
      e.preventDefault();
      if (!view.state.facet(EditorView.editable)) return;
      const pos = view.posAtDOM(box);
      const mark = view.state.sliceDoc(pos, pos + 3);
      if (!/^\[[ xX]\]$/.test(mark)) return;
      view.dispatch({
        changes: { from: pos + 1, to: pos + 2, insert: this.checked ? " " : "x" },
        userEvent: "input",
      });
    });
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

/** Nút copy ở góc phải code block (như Obsidian). Copy phần thân, không kèm ```. */
class CopyCodeWidget extends WidgetType {
  constructor(readonly code: string) {
    super();
  }
  eq(other: CopyCodeWidget) {
    return other.code === this.code;
  }
  toDOM() {
    const btn = document.createElement("button");
    btn.className = "cm-code-copy";
    btn.title = "Copy code";
    btn.setAttribute("aria-label", "Copy code");
    // Lucide "copy", vẽ tay vì widget là DOM thuần chứ không phải JSX.
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
    // Không để mousedown đưa con trỏ vào block (vào là block hiện ``` thô).
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void navigator.clipboard.writeText(this.code).then(() => {
        btn.classList.add("copied");
        setTimeout(() => btn.classList.remove("copied"), 1200);
      });
    });
    return btn;
  }
  ignoreEvent() {
    return true;
  }
}

const codeLine = Decoration.line({ class: "cm-codeblock" });
const codeLineBegin = Decoration.line({ class: "cm-codeblock cm-codeblock-begin" });
const codeLineEnd = Decoration.line({ class: "cm-codeblock cm-codeblock-end" });
const fenceMark = Decoration.mark({ class: "cm-code-fence" });

/** Ảnh nằm GIỮA dòng (`text ![alt](url) text`) — dòng chỉ có ảnh thì
 *  blockPreview đã thay bằng ImageWidget. Alt dạng `:tên:` là emoji dán từ
 *  Slack → cao bằng dòng chữ. Ảnh lỗi thì hiện lại alt cho khỏi mất chữ. */
class InlineImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
  ) {
    super();
  }
  eq(other: InlineImageWidget) {
    return other.src === this.src && other.alt === this.alt;
  }
  toDOM(view: EditorView) {
    const img = document.createElement("img");
    const emoji = /^:[\w+-]+:$/.test(this.alt);
    img.className = emoji ? "cm-inline-img cm-inline-emoji" : "cm-inline-img";
    img.alt = this.alt;
    img.title = this.alt || this.src;
    const fallback = () => {
      const s = document.createElement("span");
      s.className = "cm-inline-img-alt";
      s.textContent = this.alt || this.src;
      img.replaceWith(s);
    };
    img.addEventListener("error", fallback);
    resolveImageSrc(this.src, notePathOf.get(view)?.() ?? null)
      .then((s) => {
        img.src = s;
      })
      .catch(fallback);
    return img;
  }
  ignoreEvent(e: Event) {
    return e.type !== "mousedown";
  }
}

/** `[chữ](url)` / URL trần → mark tô màu link; bấm là mở (xem mousedown). */
const mdLinkMark = (href: string) =>
  Decoration.mark({
    class: "cm-md-link",
    attributes: { "data-href": href, title: href },
  });

const hrDeco = Decoration.replace({ widget: new HrWidget() });
const bulletDeco = Decoration.replace({ widget: new BulletWidget() });

/** Cuối khối YAML frontmatter (`---` … `---` ở đầu file), 0 nếu không có.
 *  Lezer không biết frontmatter: hai dấu `---` sẽ bị hiểu là kẻ ngang / heading
 *  setext — không được vẽ chúng thành đường kẻ. */
const frontmatterEnd = (state: EditorState) => {
  const doc = state.doc;
  if (doc.lines < 2 || doc.line(1).text.trimEnd() !== "---") return 0;
  for (let i = 2; i <= Math.min(doc.lines, 300); i++) {
    const t = doc.line(i).text.trimEnd();
    if (t === "---" || t === "...") return doc.line(i).to;
  }
  return 0;
};

/** Decoration inline: ẩn dấu cú pháp và render [[wikilink]] gọn. Khối đã bị
 *  blockPreview thay bằng widget thì bỏ qua — không chồng lên được. */
function buildLivePreview(view: EditorView): DecorationSet {
  const decos: Range<Decoration>[] = [];
  const state = view.state;
  const activeLines = activeLineSet(state);
  // Source mode gỡ blockPreview khỏi cấu hình → không có field để đọc.
  const spans = state.field(blockPreview, false)?.spans ?? [];
  const inReplaced = (a: number, b: number) => spans.some((r) => a < r.to && b > r.from);
  const fmEnd = frontmatterEnd(state);

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        // Code block kiểu Obsidian: nền xám, chữ mono nhỏ; dấu ``` chỉ hiện khi
        // con trỏ nằm TRONG block (bất kỳ dòng nào), ngoài ra ẩn và hai dòng
        // hàng rào thành phần đệm trên/dưới.
        if (name === "FencedCode") {
          if (node.from < fmEnd || inReplaced(node.from, node.to)) return false;
          const doc = state.doc;
          const first = doc.lineAt(node.from);
          const lastLine = doc.lineAt(node.to);
          let focused = false;
          for (let n = first.number; n <= lastLine.number && !focused; n++) focused = activeLines.has(n);
          const closed =
            lastLine.number > first.number && /^\s*(`{3,}|~{3,})\s*$/.test(lastLine.text);
          for (let n = first.number; n <= lastLine.number; n++) {
            const l = doc.line(n);
            const deco =
              n === first.number ? codeLineBegin : n === lastLine.number && closed ? codeLineEnd : codeLine;
            decos.push(deco.range(l.from));
          }
          const bodyFrom = first.number < doc.lines ? doc.line(first.number + 1).from : first.to;
          const bodyTo = closed ? doc.line(lastLine.number - 1).to : lastLine.to;
          if (focused) {
            if (first.to > first.from) decos.push(fenceMark.range(first.from, first.to));
            if (closed && lastLine.to > lastLine.from) decos.push(fenceMark.range(lastLine.from, lastLine.to));
          } else {
            if (first.to > first.from) decos.push(hideMark.range(first.from, first.to));
            const code = bodyTo > bodyFrom ? state.sliceDoc(bodyFrom, bodyTo) : "";
            decos.push(Decoration.widget({ widget: new CopyCodeWidget(code), side: 1 }).range(first.to));
            if (closed && lastLine.to > lastLine.from) decos.push(hideMark.range(lastLine.from, lastLine.to));
          }
          return false;
        }
        // Link markdown kiểu Obsidian: ngoài dòng đang sửa thì ẩn `[`, `](url)`,
        // chỉ còn chữ tô màu link; ảnh giữa dòng render thành <img>; URL trần /
        // <url> tô màu link. Đặt con trỏ vào dòng là hiện lại nguyên văn.
        if (name === "Link" || name === "Image" || name === "Autolink" || name === "URL") {
          if (node.from < fmEnd || inReplaced(node.from, node.to)) return false;
          const doc = state.doc;
          const l0 = doc.lineAt(node.from).number;
          const l1 = doc.lineAt(node.to).number;
          for (let n = l0; n <= l1; n++) if (activeLines.has(n)) return;
          const n = node.node;
          if (name === "URL") {
            // URL con của Link/Image/Autolink do node cha lo.
            const p = n.parent?.name;
            if (p === "Link" || p === "Image" || p === "Autolink" || p === "LinkReference") return;
            const raw = state.sliceDoc(node.from, node.to);
            const href = /^www\./i.test(raw) ? `https://${raw}` : raw;
            decos.push(mdLinkMark(href).range(node.from, node.to));
            return;
          }
          const url = n.getChild("URL");
          if (!url) return; // [chữ] / [chữ][ref]: không có đích → để nguyên
          let href = state.sliceDoc(url.from, url.to);
          if (href.startsWith("<") && href.endsWith(">")) href = href.slice(1, -1);
          if (name === "Autolink") {
            decos.push(hideMark.range(node.from, url.from));
            decos.push(mdLinkMark(href).range(url.from, url.to));
            decos.push(hideMark.range(url.to, node.to));
            return false;
          }
          const marks = n.getChildren("LinkMark");
          if (marks.length < 2) return;
          const textFrom = marks[0].to;
          const textTo = marks[1].from;
          // Decoration replace từ plugin không được vắt qua xuống dòng.
          if (doc.lineAt(textTo).number !== l1) return;
          if (name === "Image") {
            if (l0 !== l1) return;
            const alt = state.sliceDoc(textFrom, textTo);
            decos.push(
              Decoration.replace({ widget: new InlineImageWidget(href, alt) }).range(node.from, node.to),
            );
            return false;
          }
          if (textTo <= textFrom) return; // [](url): không có chữ để hiện
          decos.push(hideMark.range(node.from, textFrom));
          decos.push(mdLinkMark(href).range(textFrom, textTo));
          decos.push(hideMark.range(textTo, node.to));
          return; // đi tiếp vào con: **đậm** / ảnh trong chữ link vẫn render
        }
        if (
          name !== "HeaderMark" &&
          name !== "EmphasisMark" &&
          name !== "CodeMark" &&
          name !== "QuoteMark" &&
          name !== "HorizontalRule" &&
          name !== "ListMark" &&
          name !== "TaskMarker"
        )
          return;
        if (node.from < fmEnd) return;
        if (activeLines.has(state.doc.lineAt(node.from).number)) return;
        if (inReplaced(node.from, node.to)) return;
        if (name === "HorizontalRule") {
          decos.push(hrDeco.range(node.from, node.to));
          return;
        }
        if (name === "TaskMarker") {
          const checked = /x/i.test(state.sliceDoc(node.from, node.to));
          decos.push(
            Decoration.replace({ widget: new CheckboxWidget(checked) }).range(node.from, node.to),
          );
          return;
        }
        if (name === "ListMark") {
          // Chỉ list gạch đầu dòng mới đổi thành chấm; list số giữ "1." như Obsidian.
          const item = node.node.parent;
          if (item?.parent?.name !== "BulletList") return;
          // Mục task: checkbox thay luôn vai trò bullet → ẩn hẳn "- ".
          if (item.getChild("Task")) {
            const end = state.sliceDoc(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
            decos.push(hideMark.range(node.from, end));
          } else {
            decos.push(bulletDeco.range(node.from, node.to));
          }
          return;
        }
        let end = node.to;
        if (node.name === "HeaderMark" && state.doc.sliceString(end, end + 1) === " ") end++;
        // CodeMark của fenced block (```): giữ nguyên, chỉ ẩn inline `
        if (node.name === "CodeMark" && node.to - node.from > 1) return;
        decos.push(hideMark.range(node.from, end));
      },
    });

    const text = state.sliceDoc(from, to);
    for (const m of text.matchAll(WIKILINK)) {
      const start = from + m.index;
      const end = start + m[0].length;
      if (inReplaced(start, end)) continue; // widget tự render wikilink của nó
      const line = state.doc.lineAt(start).number;
      const inner = m[2];
      const pipe = inner.indexOf("|");
      const target = (pipe >= 0 ? inner.slice(0, pipe) : inner).split("#")[0].trim();
      const linkMark = Decoration.mark({
        class: "cm-wikilink",
        attributes: { "data-target": target, title: `Ctrl+Click để mở "${target}"` },
      });
      if (activeLines.has(line)) {
        decos.push(linkMark.range(start, end));
      } else {
        const innerStart = start + m[1].length + 2;
        decos.push(hideMark.range(start, innerStart));
        const visFrom = pipe >= 0 ? innerStart + pipe + 1 : innerStart;
        if (pipe >= 0) decos.push(hideMark.range(innerStart, visFrom));
        decos.push(linkMark.range(visFrom, end - 2));
        decos.push(hideMark.range(end - 2, end));
      }
    }
  }
  return Decoration.set(decos, true);
}


const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    lastActive: string;
    constructor(view: EditorView) {
      this.decorations = buildLivePreview(view);
      this.lastActive = stateKey(view.state);
    }
    update(u: ViewUpdate) {
      // Gõ trong cùng một dòng thì selection đổi liên tục nhưng tập dòng active
      // không đổi → decoration y hệt. Bỏ qua để khỏi iterate lại syntaxTree mỗi
      // lần nhấn phím (rất tốn khi note có fenced block lớn).
      const active = stateKey(u.view.state);
      if (!u.docChanged && !u.viewportChanged && active === this.lastActive) return;
      this.lastActive = active;
      this.decorations = buildLivePreview(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

// CodeMirror sinh CSS thật từ hai object dưới đây, nên giá trị "var(--token)"
// hoạt động bình thường và tự đổi theo theme mà không cần dựng lại state.
// Riêng cờ { dark } thì không — nó quyết định class cm-theme-dark/light và ảnh
// hưởng style nội bộ của CM, nên phải reconfigure qua Compartment.
const mdHighlight = HighlightStyle.define([
  // Thang tiêu đề của Obsidian (tỉ lệ vàng giảm dần), H1 đậm 700, còn lại 600.
  { tag: tags.heading1, fontSize: "1.618em", fontWeight: "700", color: "var(--fg-strong)" },
  { tag: tags.heading2, fontSize: "1.462em", fontWeight: "600", color: "var(--fg-strong)" },
  { tag: tags.heading3, fontSize: "1.318em", fontWeight: "600", color: "var(--fg-strong)" },
  { tag: tags.heading4, fontSize: "1.188em", fontWeight: "600", color: "var(--fg-strong)" },
  { tag: tags.heading5, fontSize: "1.076em", fontWeight: "600", color: "var(--fg-strong)" },
  { tag: tags.heading6, fontSize: "1em", fontWeight: "600", color: "var(--fg-strong)" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through", color: "var(--fg-muted)" },
  // Trong code block, --code-ink = màu chữ thường (đen/trắng như Obsidian);
  // ngoài block (inline `code`) vẫn là màu --code.
  { tag: tags.monospace, fontFamily: "var(--font-mono)", color: "var(--code-ink, var(--code))" },
  { tag: tags.quote, color: "var(--fg-muted)", fontStyle: "italic" },
  { tag: tags.link, color: "var(--link)" },
  { tag: tags.url, color: "var(--fg-faint)" },
  { tag: tags.processingInstruction, color: "var(--fg-faint)" },
  { tag: tags.contentSeparator, color: "var(--fg-faint)" },
  { tag: tags.list, color: "var(--fg)" },
]);

const themeStyles = {
  "&": { height: "100%", fontSize: "var(--fs-text)", backgroundColor: "transparent" },
  ".cm-scroller": {
    fontFamily: "var(--font-text)",
    // Như Obsidian.
    lineHeight: "1.5",
    padding: "1.2rem 0",
  },
  ".cm-content": { maxWidth: "46rem", margin: "0 auto", caretColor: "var(--fg)" },
  // Cùng cỡ với H1 trong nội dung (mdHighlight heading1 = 1.618em) để tiêu đề
  // trang và H1 đầu note không đá nhau về thị giác.
  // Khoảng cách trên/dưới PHẢI là padding của vỏ, không phải margin của ô
  // trong: margin con collapse ra ngoài vỏ nên CM đo widget thiếu 0.8rem →
  // height map lệch với DOM, ↑ (moveVertically) nhảy vọt lên heading phía trên.
  ".cm-inline-title-wrap": { padding: "0.2rem 0 0.6rem" },
  ".cm-inline-title": {
    padding: "0 1.5rem",
    fontSize: "1.618em",
    fontWeight: "700",
    lineHeight: "1.25",
    color: "var(--fg-strong)",
    outline: "none",
  },
  ".cm-inline-title:empty::before": {
    content: '"Không tên"',
    color: "var(--fg-faint)",
  },
  ".cm-line": { padding: "0 1.5rem" },
  "&.cm-focused": { outline: "none" },
  ".cm-cursor": { borderLeftColor: "var(--fg)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "var(--selection) !important",
  },
  ".cm-wikilink": { color: "var(--accent)", cursor: "pointer" },
  ".cm-wikilink:hover": { textDecoration: "underline" },
  // Chữ trong link có thể nằm trong span highlight khác (tags.url mờ, đậm…) →
  // ép màu cả con, nếu không URL trần sẽ xám như văn bản phụ.
  ".cm-md-link, .cm-md-link span": { color: "var(--link)", cursor: "pointer" },
  ".cm-md-link:hover": { textDecoration: "underline" },
  ".cm-inline-img": { maxWidth: "100%", verticalAlign: "middle" },
  ".cm-inline-emoji": { height: "1.25em", width: "auto", verticalAlign: "-0.25em" },
  ".cm-inline-img-alt": { color: "var(--fg-muted)" },
  // `---` đã render: một đường kẻ chạy hết bề ngang dòng.
  // Code block: khung xám thẳng hàng với cột chữ (margin = padding của dòng
  // thường), chữ mono 0.875em, dòng sít 1.5 — số đo của Obsidian.
  ".cm-line.cm-codeblock": {
    margin: "0 1.5rem",
    padding: "0 1rem",
    position: "relative",
    fontFamily: "var(--font-mono)",
    fontSize: "0.875em",
    lineHeight: "1.5",
    color: "var(--fg)",
    "--code-ink": "var(--fg)",
  },
  // Nền KHÔNG đặt thẳng lên dòng: drawSelection() vẽ vùng chọn ở layer z-index
  // âm dưới chữ, nền đục của dòng sẽ che mất. Vẽ nền bằng ::before nằm dưới cả
  // layer đó (cùng stacking context của .cm-scroller).
  ".cm-line.cm-codeblock::before": {
    content: '""',
    position: "absolute",
    inset: "0",
    zIndex: "-10",
    borderRadius: "inherit",
    background: "var(--code-bg)",
    pointerEvents: "none",
  },
  ".cm-line.cm-codeblock-begin": {
    paddingTop: "0.5em",
    borderTopLeftRadius: "4px",
    borderTopRightRadius: "4px",
  },
  ".cm-line.cm-codeblock-end": {
    paddingBottom: "0.5em",
    borderBottomLeftRadius: "4px",
    borderBottomRightRadius: "4px",
  },
  ".cm-code-fence": { color: "var(--fg-faint)" },
  ".cm-code-copy": {
    position: "absolute",
    top: "6px",
    right: "6px",
    display: "flex",
    padding: "4px",
    border: "none",
    borderRadius: "4px",
    background: "transparent",
    color: "var(--fg-muted)",
    cursor: "pointer",
  },
  ".cm-code-copy:hover": { background: "var(--hover)", color: "var(--fg-strong)" },
  ".cm-code-copy.copied": { color: "var(--success)" },
  ".cm-hr": {
    display: "inline-block",
    width: "100%",
    verticalAlign: "middle",
    borderTop: "1px solid var(--border-card)",
  },
  // Chấm bullet thay cho "-": cỡ chữ ngang "-" nên bấm vào dòng chữ không xô.
  ".cm-list-bullet": {
    color: "var(--fg-muted)",
    fontWeight: "700",
  },
  ".cm-task-box": {
    margin: "0 0.4em 0 0",
    verticalAlign: "-0.1em",
    cursor: "pointer",
    accentColor: "var(--accent)",
  },
  ".cm-mermaid": {
    position: "relative",
    maxWidth: "46rem",
    margin: "0.4rem auto",
    padding: "0.8rem 1rem",
    background: "var(--bg-panel)",
    border: "1px solid var(--border)",
    borderRadius: "10px",
    color: "var(--fg-muted)",
  },
  ".cm-mermaid-body": {
    display: "flex",
    justifyContent: "center",
    overflow: "auto",
  },
  ".cm-mermaid svg": { maxWidth: "100%", height: "auto" },
  // Nút <>: mờ cho tới khi rê vào block, để diagram không bị vướng mắt.
  ".cm-mermaid-edit": {
    position: "absolute",
    top: "6px",
    right: "6px",
    zIndex: "1",
    padding: "2px 7px",
    background: "var(--bg-side)",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    color: "var(--fg-muted)",
    font: "inherit",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--fs-ui-smaller)",
    cursor: "pointer",
    opacity: "0",
    transition: "opacity 0.12s",
  },
  ".cm-mermaid:hover .cm-mermaid-edit": { opacity: "1" },
  ".cm-mermaid-edit:hover": { color: "var(--accent-strong)", borderColor: "var(--accent-border)" },
  ".cm-mermaid-error": {
    color: "var(--danger)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--fs-ui-small)",
  },
  // Ảnh đã render. Cùng bề ngang với mermaid/bảng để cả trang thẳng hàng.
  ".cm-img": {
    maxWidth: "46rem",
    margin: "0.5rem auto",
    padding: "0 1.5rem",
  },
  ".cm-img img": {
    display: "block",
    maxWidth: "100%",
    height: "auto",
    borderRadius: "8px",
  },
  ".cm-img-frame": {
    position: "relative",
    display: "inline-block",
    maxWidth: "100%",
    verticalAlign: "top",
  },
  ".cm-img-frame img": { cursor: "zoom-in" },
  // Thanh nút góc trên phải ảnh: ẩn tới khi rê vào ảnh, như Obsidian.
  ".cm-img-tools": {
    position: "absolute",
    top: "var(--sp-sm)",
    right: "var(--sp-sm)",
    display: "flex",
    gap: "2px",
    padding: "2px",
    background: "var(--bg-panel)",
    border: "1px solid var(--border)",
    borderRadius: "var(--r-sm)",
    boxShadow: "var(--shadow-card)",
    opacity: "0",
    transition: "opacity 0.12s",
  },
  ".cm-img-frame:hover .cm-img-tools, .cm-img-tools:focus-within": { opacity: "1" },
  ".cm-img-tool": {
    display: "flex",
    padding: "4px",
    border: "none",
    borderRadius: "4px",
    background: "transparent",
    color: "var(--fg-muted)",
    cursor: "pointer",
  },
  ".cm-img-tool:hover": { background: "var(--hover)", color: "var(--fg-strong)" },
  // Reading view không sửa được → chỉ còn nút phóng to.
  "&.cm-reading .cm-img-code": { display: "none" },
  ".cm-img-error": {
    color: "var(--danger)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--fs-ui-small)",
    wordBreak: "break-all",
  },
  // Bảng markdown đã render. Bọc trong div cuộn ngang để bảng rộng không phá layout.
  ".cm-md-table": {
    maxWidth: "46rem",
    margin: "0.5rem auto",
    padding: "0 1.5rem",
    overflowX: "auto",
    cursor: "text",
  },
  ".cm-md-table table": {
    borderCollapse: "collapse",
    width: "100%",
    fontSize: "0.95em",
    lineHeight: "1.5",
  },
  ".cm-md-table th, .cm-md-table td": {
    border: "1px solid var(--border)",
    padding: "0.35rem 0.6rem",
    textAlign: "left",
    verticalAlign: "top",
  },
  ".cm-md-table th": {
    background: "var(--bg-panel)",
    color: "var(--fg-strong)",
    fontWeight: "600",
  },
  ".cm-md-table code": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.9em",
    color: "var(--code)",
  },
  ".cm-md-table a.cm-md-link": { color: "var(--link)", cursor: "pointer" },
  ".cm-md-table .cm-wikilink": { color: "var(--accent)", cursor: "pointer" },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    backgroundColor: "var(--bg-panel)",
    border: "1px solid var(--border-card)",
  },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--selection)" },

  // Panel Tìm/Thay thế (Ctrl+F, Ctrl+H). Style mặc định của CodeMirror là nền
  // sáng cứng — phải phủ bằng token, nếu không theme tối nhìn như lỗi.
  ".cm-panels": {
    backgroundColor: "var(--bg-panel)",
    color: "var(--fg)",
    borderColor: "var(--border)",
  },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panel.cm-search": { padding: "6px 8px", fontFamily: "inherit", fontSize: "var(--fs-ui-small)" },
  ".cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label": {
    fontFamily: "inherit",
    fontSize: "var(--fs-ui-small)",
  },
  ".cm-panel.cm-search input[type=text]": {
    backgroundColor: "var(--bg)",
    color: "var(--fg)",
    border: "1px solid var(--border-card)",
    borderRadius: "4px",
    padding: "3px 6px",
  },
  ".cm-panel.cm-search button:not([name=close])": {
    backgroundColor: "var(--bg)",
    backgroundImage: "none",
    color: "var(--fg)",
    border: "1px solid var(--border-card)",
    borderRadius: "4px",
    padding: "2px 8px",
    cursor: "pointer",
  },
  ".cm-panel.cm-search button[name=close]": { color: "var(--fg-muted)", cursor: "pointer" },
  ".cm-searchMatch": { backgroundColor: "var(--accent-bg)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--accent-bg-hover)" },

  // Reading view: không sửa được nên không có con trỏ, cũng không tô dòng hiện tại.
  "&.cm-reading .cm-cursor, &.cm-reading .cm-cursorLayer": { display: "none" },
  "&.cm-reading .cm-content": { caretColor: "transparent" },
};

const makeTheme = (dark: boolean) => EditorView.theme(themeStyles, { dark });
const themeConf = new Compartment();
const modeConf = new Compartment();

/** Extension của từng chế độ xem. Đi qua Compartment nên đổi chế độ KHÔNG dựng
 *  lại state — undo history và vị trí cuộn giữ nguyên. */
const modeExts = (m: EditorMode) =>
  m === "source"
    ? []
    : m === "reading"
      ? [
          blockPreview,
          livePreview,
          readingFacet.of(true),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.editorAttributes.of({ class: "cm-reading" }),
        ]
      : [blockPreview, livePreview];

export function createEditor(opts: EditorOpts): EditorHandle {
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let suppress = false; // đang setContent, đừng autosave
  let dark = opts.dark ?? true;
  let mode: EditorMode = opts.mode ?? "live";
  let plainPaste = false; // vừa bấm Ctrl+Shift+V
  mermaidDark = dark; // trước khi mermaid được lazy-load lần đầu

  const flush = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = undefined;
    if (dirty) {
      dirty = false;
      opts.onSave(view.state.doc.toString());
    }
  };

  const wikiComplete = (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/\[\[([^\[\]|#]*)$/);
    if (!m) return null;
    const seen = new Set<string>();
    const options = [];
    for (const n of opts.getNotes()) {
      const stem = n.path.replace(/\.md$/i, "").split("/").pop()!;
      if (seen.has(stem.toLowerCase())) continue;
      seen.add(stem.toLowerCase());
      options.push({
        label: stem,
        detail: n.title !== stem ? n.title : n.path,
        apply: stem + "]]",
        type: "text",
      });
    }
    return { from: m.from + 2, options, validFor: /^[^\[\]|#]*$/ };
  };

  /** Vùng chọn chính, kèm toạ độ (bỏ qua chọn rỗng / chỉ toàn khoảng trắng). */
  const readSelection = (v: EditorView): SelectionInfo | null => {
    const r = v.state.selection.main;
    if (r.empty) return null;
    const text = v.state.sliceDoc(r.from, r.to);
    if (!text.trim()) return null;
    const a = v.coordsAtPos(r.from);
    const b = v.coordsAtPos(r.to);
    if (!a || !b) return null;
    // Cuộn ra khỏi tầm nhìn → coi như không có vùng chọn, khỏi để toolbar lơ lửng sai chỗ.
    const box = v.scrollDOM.getBoundingClientRect();
    if (b.bottom < box.top + 4 || a.top > box.bottom - 4) return null;
    return {
      text,
      from: r.from,
      to: r.to,
      top: Math.min(a.top, b.top),
      bottom: Math.max(a.bottom, b.bottom),
      // Neo vào đầu dòng cuối cùng của vùng chọn cho khỏi lệch ra ngoài editor.
      left: b.top > a.top ? Math.min(a.left, b.left) : a.left,
    };
  };

  // Dọn host trước khi gắn: nếu createEditor bị gọi lại trên cùng một div (HMR
  // re-mount App chẳng hạn) mà không dọn thì sẽ có HAI EditorView chồng nhau —
  // hiện hai con trỏ, gõ ra ký tự thừa, layout loạn.
  opts.parent.replaceChildren();
  const view = new EditorView({
    parent: opts.parent,
    state: EditorState.create({ doc: "" }),
  });
  if (opts.getPath) notePathOf.set(view, opts.getPath);

  // Tên note của tab đang mở — setState dựng state MỚI nên phải seed lại,
  // nếu không đổi note một cái là inline title biến mất.
  let title: string | null = null;

  const makeState = (doc: string) =>
    EditorState.create({
      doc,
      extensions: [
        history(),
        drawSelection(),
        dropCursor(),
        highlightSpecialChars(),
        highlightSelectionMatches(),
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage, codeLanguages: languages }),
        syntaxHighlighting(mdHighlight),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        modeConf.of(modeExts(mode)),
        titleState.init(() => title),
        titleDeco(opts.onRenameTitle),
        themeConf.of(makeTheme(dark)),
        autocompletion({ override: [wikiComplete], activateOnTyping: true }),
        keymap.of([{ key: "ArrowUp", run: focusTitle }]),
        keymap.of([...defaultKeymap,...historyKeymap, ...searchKeymap, ...completionKeymap, indentWithTab]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && !suppress) {
            dirty = true;
            if (saveTimer) clearTimeout(saveTimer);
            saveTimer = setTimeout(flush, 800);
          }
          if (opts.onSelection && (u.selectionSet || u.docChanged || u.geometryChanged))
            opts.onSelection(readSelection(u.view));
        }),
        EditorView.domEventHandlers({
          // Ảnh trong clipboard → lưu vào vault rồi chèn `![[...]]`.
          // Còn lại là dán thường: dán block mermaid xong con trỏ nằm trong
          // block nên nó hiện code thô — đưa con trỏ ra ngay sau block để
          // diagram render luôn.
          keydown(e) {
            // Ctrl+Shift+V = dán text thô như Obsidian. Sự kiện paste không cho
            // biết phím nào bấm ra nó, nên đánh dấu ở đây rồi paste đọc lại.
            plainPaste = (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "v";
            return false;
          },
          paste(e, view) {
            const imgs = imageFilesOf(e.clipboardData);
            if (imgs.length) {
              e.preventDefault();
              void insertPastedImages(view, imgs, opts.onAssetAdded);
              return true;
            }
            const plain = plainPaste;
            plainPaste = false;
            const md = plain || inCode(view.state) ? null : pastedMarkdown(e.clipboardData);
            if (md !== null) {
              e.preventDefault();
              view.dispatch(view.state.replaceSelection(md), {
                userEvent: "input.paste",
                scrollIntoView: true,
              });
            }
            queueMicrotask(() => {
              const blk = mermaidBlockAt(view.state, view.state.selection.main.head);
              if (!blk) return; // con trỏ đã ở ngoài block
              // blk.to là CUỐI dòng hàng rào đóng — vẫn nằm trong khoảng bị
              // replace. Phải sang hẳn dòng sau; block dán ở cuối file thì
              // chưa có dòng nào ở sau, tự thêm một dòng trống.
              const len = view.state.doc.length;
              if (blk.to >= len) {
                view.dispatch({
                  changes: { from: len, insert: "\n" },
                  selection: { anchor: len + 1 },
                });
              } else {
                view.dispatch({ selection: { anchor: blk.to + 1 } });
              }
            });
            return md !== null;
          },
          mousedown(e) {
            if (e.button !== 0) return false;
            if (e.ctrlKey || e.metaKey) {
              const target = (e.target as HTMLElement).closest(".cm-wikilink")?.getAttribute("data-target");
              if (target) {
                e.preventDefault();
                opts.onOpenLink(target);
                return true;
              }
            }
            // Link markdown: bấm thường là mở luôn như Obsidian (muốn sửa thì bấm
            // cạnh link hoặc dùng phím mũi tên để vào dòng).
            const href = (e.target as HTMLElement).closest(".cm-md-link")?.getAttribute("data-href");
            if (href) {
              e.preventDefault();
              if (/^[a-z][\w+.-]*:/i.test(href)) {
                openUrl(href);
              } else {
                // [chữ](note khác.md) → mở note trong vault như wikilink.
                let t = href.split("#")[0];
                try {
                  t = decodeURIComponent(t);
                } catch {
                  // giữ nguyên nếu % không hợp lệ
                }
                if (t) opts.onOpenLink(t.replace(/\.md$/i, ""));
              }
              return true;
            }
            return false;
          },
        }),
      ],
    });

  // Cuộn không tạo transaction → phải bám riêng để toolbar nổi đi theo vùng chọn.
  const onScroll = opts.onSelection
    ? () => opts.onSelection!(readSelection(view))
    : null;
  if (onScroll) view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });

  return {
    view,
    setContent(text) {
      suppress = true;
      view.setState(makeState(ensureRoomAfterBlock(text)));
      suppress = false;
      dirty = false;
      // setState không gọi update listener → tự dọn vùng chọn của note trước.
      opts.onSelection?.(null);
    },
    updateContent(text) {
      if (text === view.state.doc.toString()) return;
      suppress = true;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
      suppress = false;
      dirty = false;
    },
    getContent: () => view.state.doc.toString(),
    replaceRange(from, to, text) {
      const end = Math.min(to, view.state.doc.length);
      view.dispatch({
        changes: { from, to: end, insert: text },
        selection: { anchor: from, head: from + text.length },
        scrollIntoView: true,
      });
      view.focus();
      flush();
    },
    setTitle(name) {
      if (name === title) {
        // Đổi tên thất bại / trùng tên cũ: state không đổi nên widget được tái
        // dùng nguyên DOM — chữ user vừa gõ vẫn nằm đó. Trả lại tên thật bằng tay.
        const el = view.dom.querySelector<HTMLElement>(".cm-inline-title");
        if (el && name !== null && el.textContent !== name) el.textContent = name;
        return;
      }
      title = name;
      view.dispatch({ effects: titleEffect.of(name) });
    },
    flush,
    setDark(next) {
      if (next === dark) return;
      dark = next;
      // Màu đi qua var() nên đổi ngay theo CSS; chỉ cờ dark cần reconfigure.
      view.dispatch({ effects: themeConf.reconfigure(makeTheme(dark)) });
      // Diagram mermaid là SVG đã nhúng sẵn, không ăn CSS variable → dựng lại
      // state để widget render lại. Chỉ làm khi note thật sự có diagram.
      if (setMermaidDark(dark)) {
        const sel = view.state.selection;
        const scroll = view.scrollDOM.scrollTop;
        suppress = true;
        view.setState(makeState(view.state.doc.toString()));
        view.dispatch({ selection: sel });
        view.scrollDOM.scrollTop = scroll;
        suppress = false;
      }
    },
    setMode(next) {
      if (next === mode) return;
      // Rời Reading view thì editor mới nhận được lệnh sửa lại — nhưng phải
      // flush trước khi VÀO Reading view, chỗ khác không còn cách lưu.
      if (next === "reading") flush();
      mode = next;
      view.dispatch({ effects: modeConf.reconfigure(modeExts(mode)) });
    },
    getMode: () => mode,
    openFind(replace) {
      openSearchPanel(view);
      // Panel dựng xong ở cuối transaction; đợi một nhịp rồi mới trỏ vào ô.
      queueMicrotask(() => {
        const sel = replace ? 'input[name="replace"]' : 'input[name="search"]';
        const input = view.dom.querySelector<HTMLInputElement>(sel);
        input?.focus();
        input?.select();
      });
    },
    focus: () => view.focus(),
    destroy() {
      if (saveTimer) clearTimeout(saveTimer);
      if (onScroll) view.scrollDOM.removeEventListener("scroll", onScroll);
      view.destroy();
    },
  };
}
