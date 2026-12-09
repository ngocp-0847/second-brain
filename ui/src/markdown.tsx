// Render markdown ở chế độ CHỈ ĐỌC cho các chỗ không dựng nổi CodeMirror: card
// trên canvas (một canvas có thể có hàng chục card — mỗi card một EditorView thì
// quá nặng) và tin nhắn agent trong panel chat. Parser ở ./mdparse (GFM hay dùng:
// list lồng, bảng, code fence có tô màu…); muốn đầy đủ (mermaid, footnote…) thì
// mở note ra trong editor chính.
//
// Link (wikilink, URL, markdown link) tách riêng ở `LinkifiedText` vì cần gọi
// api.resolveLink — inline formatter bên dưới chạy TRƯỚC nó và chừa nguyên phần
// link lại cho nó xử lý.
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { Parser } from "@lezer/common";
import { classHighlighter, highlightCode } from "@lezer/highlight";
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { api } from "./api";
import { IconCopy, IconOk } from "./icons";
import { inlineSpans, parseBlocks, type Block, type ListItem } from "./mdparse";

const LINKIFY =
  /(!?\[\[([^\[\]]+?)\]\])|(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))|(https?:\/\/[^\s<>"')\]]+)/g;

type LinkPart =
  | { t: "text"; s: string }
  | { t: "url"; href: string; label: string }
  | { t: "wiki"; target: string; label: string };

/** Chuỗi có link (wikilink / URL / [label](url)) → span + anchor bấm được. */
export function LinkifiedText(props: {
  text: string;
  onOpenNote: (path: string) => void;
}) {
  const parts = createMemo<LinkPart[]>(() => {
    const out: LinkPart[] = [];
    const text = props.text;
    let last = 0;
    for (const m of text.matchAll(LINKIFY)) {
      if (m.index! > last) out.push({ t: "text", s: text.slice(last, m.index) });
      if (m[1]) {
        const inner = m[2];
        const pipe = inner.indexOf("|");
        const target = (pipe >= 0 ? inner.slice(0, pipe) : inner).split("#")[0].trim();
        out.push({ t: "wiki", target, label: pipe >= 0 ? inner.slice(pipe + 1) : inner });
      } else if (m[3]) {
        out.push({ t: "url", href: m[5], label: m[4] });
      } else {
        out.push({ t: "url", href: m[6], label: m[6] });
      }
      last = m.index! + m[0].length;
    }
    if (last < text.length) out.push({ t: "text", s: text.slice(last) });
    return out;
  });

  const openWiki = async (target: string) => {
    const p = await api.resolveLink(target).catch(() => null);
    if (p) props.onOpenNote(p);
  };

  return (
    <For each={parts()}>
      {(p) =>
        p.t === "text" ? (
          <span>{p.s}</span>
        ) : p.t === "url" ? (
          <a
            class="canvas-link"
            href={p.href}
            title={p.href}
            onMouseDown={(e) => e.stopPropagation()}
            onDblClick={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              void api.openUrl(p.href).catch((err) => console.warn("open_url:", err));
            }}
          >
            {p.label}
          </a>
        ) : (
          <a
            class="canvas-link canvas-link-wiki"
            title={`Mở "${p.target}"`}
            onMouseDown={(e) => e.stopPropagation()}
            onDblClick={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              void openWiki(p.target);
            }}
          >
            {p.label}
          </a>
        )
      }
    </For>
  );
}

// ---- inline ----

/** Path vault trong `code` (vd. `Daily/0912.md`) — agent hay nhắc file kiểu này. */
const NOTE_PATH = /^[^\s`<>|:*?"][^`<>|:*?"]*\.md$/i;

/** Một đoạn text: format inline rồi mới linkify phần chữ thường. */
function Inline(props: { text: string; onOpenNote: (path: string) => void; linkPaths?: boolean }) {
  const spans = createMemo(() => inlineSpans(props.text));
  const openPath = async (p: string) => {
    const hit = await api.resolveLink(p).catch(() => null);
    if (hit) props.onOpenNote(hit);
  };
  const Nested = (p: { s: string }) => (
    <Inline text={p.s} onOpenNote={props.onOpenNote} linkPaths={props.linkPaths} />
  );
  return (
    <For each={spans()}>
      {(s) =>
        s.t === "plain" ? (
          <LinkifiedText text={s.s} onOpenNote={props.onOpenNote} />
        ) : s.t === "br" ? (
          <br />
        ) : s.t === "code" ? (
          props.linkPaths && NOTE_PATH.test(s.s) ? (
            <code
              class="md-code md-code-link"
              title={`Mở ${s.s}`}
              onClick={() => void openPath(s.s)}
            >
              {s.s}
            </code>
          ) : (
            <code class="md-code">{s.s}</code>
          )
        ) : s.t === "strong" ? (
          <strong>
            <Nested s={s.s} />
          </strong>
        ) : s.t === "del" ? (
          <del>
            <Nested s={s.s} />
          </del>
        ) : (
          <em>
            <Nested s={s.s} />
          </em>
        )
      }
    </For>
  );
}

// ---- code block: tô màu cú pháp bằng parser Lezer của CodeMirror ----

interface Tok {
  text: string;
  cls: string;
}

// Parser của từng ngôn ngữ nạp lười (language-data) và nhớ lại cho lần sau.
const parserCache = new Map<string, Promise<Parser | null>>();

function loadParser(lang: string): Promise<Parser | null> {
  let p = parserCache.get(lang);
  if (!p) {
    const desc = LanguageDescription.matchLanguageName(languages, lang, true);
    p = desc
      ? desc.load().then((s) => s.language.parser, () => null)
      : Promise.resolve(null);
    parserCache.set(lang, p);
  }
  return p;
}

/** Code dài quá thì thôi tô màu — chỉ để đọc, không đáng tốn parse. */
const HIGHLIGHT_MAX = 20_000;

async function highlight(code: string, lang: string): Promise<Tok[] | null> {
  if (!lang || code.length > HIGHLIGHT_MAX) return null;
  const parser = await loadParser(lang);
  if (!parser) return null;
  const toks: Tok[] = [];
  highlightCode(
    code,
    parser.parse(code),
    classHighlighter,
    (text, cls) => toks.push({ text, cls }),
    () => toks.push({ text: "\n", cls: "" }),
  );
  return toks;
}

/** Tên hiển thị trên header của code block. */
const LANG_LABEL: Record<string, string> = {
  ts: "typescript", js: "javascript", py: "python", sh: "bash", rs: "rust",
  yml: "yaml", md: "markdown", "": "text",
};

function CodeBlock(props: { lang: string; code: string; header?: boolean }) {
  const [toks, setToks] = createSignal<Tok[] | null>(null);
  const [copied, setCopied] = createSignal(false);
  createEffect(() => {
    const code = props.code;
    const lang = props.lang;
    setToks(null);
    void highlight(code, lang).then((t) => {
      // Props đổi trong lúc đang parse thì bỏ kết quả cũ.
      if (t && props.code === code && props.lang === lang) setToks(t);
    });
  });
  const copy = async () => {
    await navigator.clipboard.writeText(props.code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  const body = (
    <pre class="md-fence">
      <code>
        <Show when={toks()} fallback={props.code}>
          {(t) => (
            <For each={t()}>
              {(k) => (k.cls ? <span class={k.cls}>{k.text}</span> : k.text)}
            </For>
          )}
        </Show>
      </code>
    </pre>
  );
  return (
    <Show when={props.header} fallback={body}>
      <div class="md-codeblock">
        <div class="md-codehead">
          <span class="md-codelang">{LANG_LABEL[props.lang] ?? props.lang}</span>
          <button class="md-copy" title="Copy code" onClick={() => void copy()}>
            {copied() ? <IconOk /> : <IconCopy />}
            {copied() ? "Đã copy" : "Copy"}
          </button>
        </div>
        {body}
      </div>
    </Show>
  );
}

// ---- block ----

interface RenderOpts {
  onOpenNote: (path: string) => void;
  /** Code block có thanh tên ngôn ngữ + nút Copy (panel chat). */
  codeHeader?: boolean;
  /** `path/note.md` trong inline code bấm được để mở note (panel chat). */
  linkPaths?: boolean;
}

function Blocks(props: RenderOpts & { blocks: Block[] }) {
  const inline = (s: string) => (
    <Inline text={s} onOpenNote={props.onOpenNote} linkPaths={props.linkPaths} />
  );
  return (
    <For each={props.blocks}>
      {(b) => (
        <Switch>
          <Match when={b.t === "fence" ? b : null}>
            {(f) => <CodeBlock lang={f().lang} code={f().s} header={props.codeHeader} />}
          </Match>
          <Match when={b.t === "list" ? b : null}>
            {(l) => <MdList {...props} block={l()} />}
          </Match>
          <Match when={b.t === "h" ? b : null}>
            {(h) => <div class={`md-h md-h${h().level}`}>{inline(h().s)}</div>}
          </Match>
          <Match when={b.t === "quote" ? b : null}>
            {(q) => (
              <blockquote class="md-quote">
                <Blocks {...props} blocks={q().children} />
              </blockquote>
            )}
          </Match>
          <Match when={b.t === "table" ? b : null}>
            {(t) => (
              <div class="md-table-wrap">
                <table class="md-table">
                  <thead>
                    <tr>
                      <For each={t().head}>
                        {(c, k) => <th style={{ "text-align": t().align[k()] ?? undefined }}>{inline(c)}</th>}
                      </For>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={t().rows}>
                      {(r) => (
                        <tr>
                          <For each={r}>
                            {(c, k) => <td style={{ "text-align": t().align[k()] ?? undefined }}>{inline(c)}</td>}
                          </For>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            )}
          </Match>
          <Match when={b.t === "hr"}>
            <hr class="md-hr" />
          </Match>
          <Match when={b.t === "p" ? b : null}>
            {(p) => <p class="md-p">{inline(p().s)}</p>}
          </Match>
        </Switch>
      )}
    </For>
  );
}

function MdList(props: RenderOpts & { block: Extract<Block, { t: "list" }> }) {
  const item = (it: ListItem) => (
    <li classList={{ done: it.done, task: it.done !== undefined }}>
      <Show when={it.done !== undefined}>
        <input type="checkbox" checked={it.done} disabled />
      </Show>
      <Inline text={it.s} onOpenNote={props.onOpenNote} linkPaths={props.linkPaths} />
      <Show when={it.children.length}>
        <Blocks {...props} blocks={it.children} />
      </Show>
    </li>
  );
  return (
    <Show
      when={props.block.ordered}
      fallback={
        <ul class="md-list" classList={{ "md-tasks": props.block.items.some((x) => x.done !== undefined) }}>
          <For each={props.block.items}>{item}</For>
        </ul>
      }
    >
      <ol class="md-list" start={props.block.start}>
        <For each={props.block.items}>{item}</For>
      </ol>
    </Show>
  );
}

/** Markdown chỉ đọc. `text` rỗng → không render gì (chỗ gọi tự lo placeholder). */
export function Markdown(
  props: RenderOpts & {
    text: string;
    /** Class thêm cho khung ngoài, vd. "md-chat" để đổi typography. */
    class?: string;
  },
) {
  // Chặn ở chuỗi: chỗ gọi hay truyền `text={n().text}` — object node đổi (kéo,
  // resize card) làm getter chạy lại dù chữ y nguyên. Memo so === dừng lan
  // truyền ở đây nên không parse lại khi chữ không đổi.
  const text = createMemo(() => props.text);
  const blocks = createMemo(() => parseBlocks(text()));
  return (
    <div class={props.class ? `md ${props.class}` : "md"}>
      <Blocks {...props} blocks={blocks()} />
    </div>
  );
}
