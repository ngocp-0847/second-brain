import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  api,
  onAfterWrite,
  type AnswerDto,
  type Backlink,
  type JanitorReport,
  type LinkRow,
  type Skill,
  type LlmSettings,
  type McpInfo,
  type PluginInfo,
  type NoteMeta,
  type RelatedNote,
  type RevisionMeta,
  type SearchHit,
  type Stats,
} from "./api";
import { ChatPanel, type ChatSelection } from "./chat";
import { createEditor, type EditorHandle, type EditorMode, type SelectionInfo } from "./editor";
import {
  IconAdd,
  IconAgent,
  IconAi,
  IconAllClear,
  IconAsk,
  IconBack,
  IconBookmark,
  IconBullets,
  IconCanvas,
  IconClose,
  IconCollapseAll,
  IconCopy,
  IconFlatList,
  IconCopyPath,
  IconDaily,
  IconDark,
  IconDirArrow,
  IconDuplicate,
  IconFind,
  IconForward,
  IconGraph,
  IconHistory,
  IconJanitor,
  IconLight,
  IconLink,
  IconMerge,
  IconMore,
  IconMove,
  IconNewFolder,
  IconNewNote,
  IconNewWindow,
  IconOk,
  IconOpenExternal,
  IconOpenNewTab,
  IconPanelClose,
  IconPanelOpen,
  IconSidebarClose,
  IconSidebarOpen,
  IconPdf,
  IconPin,
  IconProperty,
  IconReading,
  IconReindex,
  IconRename,
  IconReplace,
  IconRestore,
  IconReveal,
  IconSearch,
  IconSend,
  IconSettings,
  IconShorten,
  IconSort,
  IconSource,
  IconSplitDown,
  IconSplitRight,
  IconSpell,
  IconSync,
  IconSystemTheme,
  IconTable,
  IconTerminal,
  IconTranslate,
  IconTrash,
  IconTree,
  IconUnbookmark,
  IconVault,
  IconVaultSwitch,
  IconImage,
} from "./icons";
import { ContextMenu, type MenuAnchor, type MenuItem } from "./menu";
import { Crumbs, SplitPane } from "./pane";
import { DragGhost, setDirDropHandler, setSlotDropHandler } from "./dnd";
import { parentDir, Tree, type TreeApi, type TreeEditing, type TreeFile } from "./tree";
import { buildRelIndex } from "./relations";
import {
  isTimedSort,
  isTreeSort,
  orderEntry,
  reorderEntries,
  TREE_SORTS,
  type FileTimes,
  type TreeOrder,
  type TreeSort,
} from "./treesort";
import { forgetImagePaths, isImagePath } from "./assets";
import { PanelResizer, persistedWidth } from "./panelresize";
import { ImageView } from "./imageview";
import {
  forgetVault,
  getBookmarks,
  getWorkspace,
  initSession,
  pushRecentVault,
  recentVaults,
  saveBookmarks,
  saveWorkspace,
  type Bookmark,
  type PersistedTab,
} from "./session";
import { isDark, setThemePref, theme, themePref, toggleTheme, type ThemePref } from "./theme";

type View = "editor" | "graph" | "canvas" | "image";

// Mấy view này chỉ dùng khi người dùng mở tới (terminal kéo theo cả xterm
// ~350KB). Import tĩnh thì webview phải tải + parse hết lúc khởi động dù phần
// lớn phiên không đụng tới — tách chunk, lần đầu mở mới tải.
const CanvasView = lazy(() => import("./canvas").then((m) => ({ default: m.CanvasView })));
const GraphView = lazy(() => import("./graph").then((m) => ({ default: m.GraphView })));
const TermPanel = lazy(() => import("./terminal").then((m) => ({ default: m.TermPanel })));

/** `?note=` do `open_note_window` gắn vào URL: cửa sổ này chỉ để xem đúng một
 *  note, nên bỏ qua khôi phục phiên VÀ không được ghi đè workspace đã lưu. */
const SOLO_NOTE = new URLSearchParams(location.search).get("note");

/** Prompt sẵn cho "Sửa vùng chọn bằng AI" — bấm là chạy luôn. */
const SELECTION_ACTIONS = [
  { icon: IconTable, label: "Bảng markdown", prompt: "Format đoạn này thành table markdown" },
  { icon: IconShorten, label: "Viết gọn lại", prompt: "Viết lại đoạn này cho gọn và rõ hơn, giữ đủ ý" },
  { icon: IconBullets, label: "Bullet list", prompt: "Chuyển đoạn này thành danh sách gạch đầu dòng" },
  { icon: IconSpell, label: "Sửa chính tả", prompt: "Sửa chính tả và ngữ pháp, giữ nguyên cách diễn đạt" },
  { icon: IconTranslate, label: "Dịch EN", prompt: "Dịch đoạn này sang tiếng Anh tự nhiên" },
];

/** "3 phút trước", "2 ngày trước"… từ mtime (epoch giây). */
const fmtAgo = (epochSec: number) => {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - epochSec);
  if (s < 60) return "vừa xong";
  const units: [number, string][] = [
    [60, "phút"],
    [3600, "giờ"],
    [86400, "ngày"],
    [86400 * 30, "tháng"],
  ];
  let out = "vừa xong";
  for (const [size, name] of units) {
    if (s >= size) out = `${Math.floor(s / size)} ${name} trước`;
  }
  return out;
};

/** Một chặng trong lịch sử điều hướng của tab (đủ để dựng lại nội dung tab). */
interface Loc {
  kind: "empty" | "note" | "graph" | "canvas" | "image";
  path: string | null;
}

/** Số chặng lịch sử giữ lại mỗi tab. */
const HIST_MAX = 50;

/** Một tab của khu vực chính: note, graph, canvas hoặc trống ("New tab"). */
interface TabState {
  id: number;
  kind: "empty" | "note" | "graph" | "canvas" | "image";
  /** note: path .md · canvas: path .canvas · image: path ảnh · graph: giữ path cũ để toggle quay lại. */
  path: string | null;
  /** Tab ghim: không bị "đóng các tab khác"/"đóng tất cả" cuốn theo. */
  pinned?: boolean;
  /** Lịch sử của RIÊNG tab này, kiểu trình duyệt. `hi` là vị trí hiện tại. */
  hist: Loc[];
  hi: number;
}

export default function App() {
  const [root, setRoot] = createSignal<string | null>(null);
  const [notes, setNotes] = createSignal<NoteMeta[]>([]);
  const [dirs, setDirs] = createSignal<string[]>([]);
  // Note/folder vừa tạo đang chờ đặt tên inline trong tree.
  const [treeEditing, setTreeEditing] = createSignal<TreeEditing | null>(null);
  const [stats, setStats] = createSignal<Stats | null>(null);
  const [current, setCurrent] = createSignal<string | null>(null);
  // Độ rộng sidebar trái và panel Agent — kéo mép để đổi, nhớ giữa các lần mở app.
  const sideWidth = persistedWidth("sb.sidebarWidth", 230, 170, 640);
  const chatWidth = persistedWidth("sb.chatWidth", 320, 260, 960);
  const [backlinks, setBacklinks] = createSignal<Backlink[]>([]);
  const [related, setRelated] = createSignal<RelatedNote[]>([]);
  const [mentions, setMentions] = createSignal<SearchHit[]>([]);
  const [status, setStatus] = createSignal("");

  // Omnibar (Ctrl+K)
  const [omniOpen, setOmniOpen] = createSignal(false);
  const [omniQuery, setOmniQuery] = createSignal("");
  const [omniHits, setOmniHits] = createSignal<SearchHit[]>([]);
  const [omniSel, setOmniSel] = createSignal(0);

  // Hỏi đáp (prefix "?")
  const [asking, setAsking] = createSignal(false);
  const [answer, setAnswer] = createSignal<AnswerDto | null>(null);
  const [askedQuestion, setAskedQuestion] = createSignal("");
  const isAskMode = () => omniQuery().trimStart().startsWith("?");

  // View chính: editor / graph / canvas (phản ánh tab đang active)
  const [view, setView] = createSignal<View>("editor");
  const [canvasPath, setCanvasPath] = createSignal<string | null>(null);
  const [canvases, setCanvases] = createSignal<string[]>([]);
  // Ảnh: cũng không nằm trong index note, nạp riêng như canvas để hiện trong cây.
  const [assets, setAssets] = createSignal<string[]>([]);
  const [imagePath, setImagePath] = createSignal<string | null>(null);

  // Tabs: mở nhiều note/graph/canvas song song, mỗi tab một trạng thái riêng.
  const [tabs, setTabs] = createSignal<TabState[]>([
    { id: 1, kind: "empty", path: null, hist: [{ kind: "empty", path: null }], hi: 0 },
  ]);
  const [activeId, setActiveId] = createSignal(1);
  let nextTabId = 2;

  /** Tab trống mới, đã seed sẵn một chặng lịch sử. */
  const blankTab = (): TabState => ({
    id: nextTabId++,
    kind: "empty",
    path: null,
    hist: [{ kind: "empty", path: null }],
    hi: 0,
  });

  // Chế độ xem của pane chính: Live Preview / Source mode / Reading view.
  const [mode, setMode] = createSignal<EditorMode>("live");
  // Pane phụ ("Split right/down"): mỗi lúc đúng một file, handle giữ để đồng bộ
  // nội dung khi cùng một note mở ở cả hai bên.
  const [splitPath, setSplitPath] = createSignal<string | null>(null);
  const [splitDir, setSplitDir] = createSignal<"right" | "down">("right");
  let splitEd: EditorHandle | null = null;
  // Obsidian "Backlinks in document": danh sách backlink ngay dưới nội dung note.
  const [docBacklinks, setDocBacklinks] = createSignal(
    localStorage.getItem("docBacklinks") === "1",
  );

  // Folder bị thu gọn trong tree + modal chuyển vault (🗂).
  const [closedDirs, setClosedDirs] = createSignal<Set<string>>(new Set());
  // Thứ tự sắp của file explorer (nút sort kiểu Obsidian) — lưu theo từng vault.
  const [treeSort, setTreeSort] = createSignal<TreeSort>("name-asc");
  /** Thứ tự sắp tay (`.brain/order.json`), cập nhật lạc quan khi kéo-thả. */
  const [treeOrder, setTreeOrder] = createSignal<TreeOrder>({});
  let treeApi: TreeApi | undefined;
  // mtime/ctime đọc từ đĩa; chỉ nạp khi đang sort theo thời gian.
  const [fileTimes, setFileTimes] = createSignal<FileTimes>({});
  // Xem sidebar dạng danh sách phẳng (mọi file, không folder) — lưu theo vault.
  const [flatView, setFlatView] = createSignal(false);
  // Folder của lần tạo note gần nhất: Ctrl+N / nút "Note mới" tạo vào đây.
  const [lastNoteDir, setLastNoteDir] = createSignal("");
  // Chọn nhiều file trong sidebar (Shift+click) + điểm neo của dải chọn.
  const [selected, setSelected] = createSignal<Set<string>>(new Set());
  const [selAnchor, setSelAnchor] = createSignal<string | null>(null);
  const [vaultOpen, setVaultOpen] = createSignal(false);
  // Chặn effect ghi workspace trong lúc đang khôi phục (tránh đè state vừa đọc lên).
  const [restoring, setRestoring] = createSignal(false);

  // Settings + Janitor
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [llm, setLlm] = createSignal<LlmSettings | null>(null);
  // MCP: trạng thái đăng ký server của vault với Claude Code / Codex.
  const [mcp, setMcp] = createSignal<McpInfo | null>(null);
  const [mcpBusy, setMcpBusy] = createSignal<string | null>(null);
  const [mcpShowManual, setMcpShowManual] = createSignal(false);
  // Plugin: skill + MCP đóng gói, cài qua marketplace của chính CLI.
  const [plugin, setPlugin] = createSignal<PluginInfo | null>(null);
  const [pluginBusy, setPluginBusy] = createSignal<string | null>(null);
  const [pluginShowManual, setPluginShowManual] = createSignal(false);
  const [setupBusy, setSetupBusy] = createSignal(false);
  const [janitorOpen, setJanitorOpen] = createSignal(false);
  const [janitorReport, setJanitorReport] = createSignal<JanitorReport | null>(null);
  const [janitorBusy, setJanitorBusy] = createSignal(false);
  const [janitorBadge, setJanitorBadge] = createSignal(false);
  // Rules: luật thường trực, agent chạy lại mỗi giờ (heartbeat ở backend).
  const [skills, setSkills] = createSignal<Skill[]>([]);
  const [newRule, setNewRule] = createSignal("");
  const [skillBusy, setSkillBusy] = createSignal(false);

  // Revision history (🕘) của note đang mở
  const [historyOpen, setHistoryOpen] = createSignal(false);
  /** Note mà modal 🕘 đang xem — có thể khác note đang mở (mở từ menu chuột phải). */
  const [histPath, setHistPath] = createSignal<string | null>(null);
  const [revs, setRevs] = createSignal<RevisionMeta[]>([]);
  const [revSel, setRevSel] = createSignal<number | null>(null);
  const [revContent, setRevContent] = createSignal("");

  // Agent chat sidebar + terminal panel + git sync + panel phải (backlinks)
  const [chatOpen, setChatOpen] = createSignal(localStorage.getItem("chatOpen") === "1");
  const [rightOpen, setRightOpen] = createSignal(localStorage.getItem("rightOpen") !== "0");
  // Sidebar trái (cây file) thu gọn được để lấy chỗ cho editor; nhớ giữa các lần mở app.
  const [leftOpen, setLeftOpen] = createSignal(localStorage.getItem("leftOpen") !== "0");
  const [termVisible, setTermVisible] = createSignal(false);
  // Terminal đã từng mở trong phiên → giữ component (và PTY) sống khi ẩn.
  const termMounted = createMemo<boolean>((was) => was || termVisible(), false);
  const [syncBusy, setSyncBusy] = createSignal(false);

  // Vùng chọn trong editor → prompt AI sửa tại chỗ (popover) hoặc đẩy sang chat Agent.
  const [sel, setSel] = createSignal<SelectionInfo | null>(null);
  const [aiOpen, setAiOpen] = createSignal(false);
  const [aiPrompt, setAiPrompt] = createSignal("");
  const [aiBusy, setAiBusy] = createSignal(false);
  const [aiError, setAiError] = createSignal("");
  const [chatSel, setChatSel] = createSignal<ChatSelection | null>(null);
  let aiInput: HTMLInputElement | undefined;

  // Picker chọn note để gắn vào canvas: rỗng thì liệt kê note sửa gần đây, gõ thì lọc.
  // Hộp xác nhận hành động phá huỷ (xóa note/folder).
  const [confirmCfg, setConfirmCfg] = createSignal<{
    title: string;
    message: string;
    detail: string;
    confirmLabel: string;
    onOk: () => void;
  } | null>(null);
  const [dontAsk, setDontAsk] = createSignal(false);

  // Menu chuột phải + bookmark + hộp chọn folder khi "Di chuyển tới…"
  const [ctxMenu, setCtxMenu] = createSignal<MenuAnchor | null>(null);
  const [bookmarks, setBookmarks] = createSignal<Bookmark[]>([]);
  const [bmOpen, setBmOpen] = createSignal(true);
  const [folderPick, setFolderPick] = createSignal<{
    title: string;
    onOk: (dir: string) => void;
  } | null>(null);
  const [folderQuery, setFolderQuery] = createSignal("");

  const [notePick, setNotePick] = createSignal<((path: string) => void) | null>(null);
  const [pickQuery, setPickQuery] = createSignal("");
  const [pickSel, setPickSel] = createSignal(0);
  let pickInput: HTMLInputElement | undefined;

  // Modal nhập text (thay window.prompt vốn không chạy trong WebView)
  const [promptCfg, setPromptCfg] = createSignal<{
    title: string;
    value: string;
    onOk: (v: string) => void;
  } | null>(null);

  let editorHost!: HTMLDivElement;
  let editor: EditorHandle;
  let omniInput: HTMLInputElement | undefined;
  let currentPath: string | null = null; // bản sao cho closure của editor
  // H1 của note lúc mở/lưu lần cuối — chỉ auto-rename file khi CHÍNH H1 bị sửa
  // trong phiên này (mở note cũ có H1 lệch tên file thì không tự ý đổi).
  let lastH1: string | null = null;

  const extractH1 = (content: string) => {
    const m = content.match(/^#[ \t]+(.+?)\s*$/m);
    return m ? m[1].trim() : null;
  };

  const sanitizeName = (s: string) =>
    s.replace(/[\\/:*?"<>|#^\[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

  /** Sửa inline title ở đầu trang → đổi tên file (giữ thư mục, rewrite link).
   *  Khác `renameToH1`: đây là thao tác cố ý của người dùng nên báo lỗi ra
   *  status bar thay vì im lặng bỏ qua. */
  const renameFromTitle = async (name: string) => {
    const from = currentPath;
    if (!from) return;
    const clean = sanitizeName(name);
    const stem = fileLabel(from);
    if (!clean || clean === stem) {
      editor.setTitle(stem); // dọn lại phần user vừa gõ vào widget
      return;
    }
    const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
    const to = `${dir}${clean}.md`;
    try {
      editor.flush();
      const n = await api.renameNote(from, to);
      applyInfo(await api.refresh());
      retargetTabs(from, to);
      void retargetBookmark(from, to);
      // Người dùng có thể đã đổi tab trong lúc chờ rename — đừng kéo họ về.
      if (currentPath !== from) return;
      currentPath = to;
      setCurrent(to);
      editor.setTitle(fileLabel(to));
      loadPanels(to);
      say(`Đã đổi tên, rewrite ${n} link trỏ tới`);
    } catch (e) {
      editor.setTitle(stem);
      say(String(e));
    }
  };

  /** H1 đổi → đổi tên file theo (giữ thư mục, link trỏ tới tự rewrite). */
  const renameToH1 = async (h1: string) => {
    const from = currentPath;
    if (!from) return;
    const clean = sanitizeName(h1);
    if (!clean) return;
    const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
    const stem = from.split("/").pop()!.replace(/\.md$/i, "");
    if (stem.toLowerCase() === clean.toLowerCase()) return;
    const to = `${dir}${clean}.md`;
    // Đã có note khác trùng tên → thôi, không đổi (user chỉnh H1 tiếp sẽ thử lại).
    if (notes().some((n) => n.path.toLowerCase() === to.toLowerCase())) return;
    try {
      await api.renameNote(from, to);
      applyInfo(await api.refresh());
      retargetTabs(from, to);
      // Người dùng có thể đã Back/Forward hoặc đổi tab trong lúc chờ rename —
      // đừng kéo họ về note cũ.
      if (currentPath !== from) return;
      currentPath = to;
      setCurrent(to);
      editor.setTitle(fileLabel(to));
      loadPanels(to);
      say(`Tên file theo H1: ${clean}.md`);
    } catch {
      // rename fail (tên không hợp lệ trên fs…) → giữ tên cũ, không phiền user
    }
  };

  const say = (msg: string) => {
    setStatus(msg);
    setTimeout(() => setStatus((s) => (s === msg ? "" : s)), 4000);
  };

  // Chữ ký "những gì cây thư mục quan tâm". mtime đổi mỗi lần autosave nhưng
  // không ảnh hưởng cây, nên so bằng chữ ký này để khỏi dựng lại toàn bộ tree
  // (và mọi memo phụ thuộc) sau từng nhịp gõ.
  const treeSig = (ns: NoteMeta[], ds: string[]) =>
    `${ds.join(" ")}${ns.map((n) => `${n.path} ${n.title}`).join("")}`;
  let lastTreeSig = "";

  const applyInfo = (
    info: { root: string; notes: NoteMeta[]; dirs: string[]; stats: Stats },
    /** Bỏ qua guard chữ ký để lấy mtime mới nhất (dùng khi mở note picker). */
    force = false,
  ) => {
    setRoot(info.root);
    const nextDirs = info.dirs ?? [];
    const sig = treeSig(info.notes, nextDirs);
    if (force || sig !== lastTreeSig) {
      lastTreeSig = sig;
      setNotes(info.notes);
      setDirs(nextDirs);
    }
    setStats(info.stats);
  };

  /** Canvas + ảnh không nằm trong index note nên phải nạp riêng — gọi lại sau
   *  mọi thao tác đụng tới file (mở vault, dán ảnh, đổi tên, xóa…). */
  const reloadFiles = async () => {
    const [cs, as] = await Promise.all([
      api.listCanvases().catch(() => []),
      api.listAssets().catch(() => []),
    ]);
    setCanvases(cs);
    setAssets(as);
    // Ảnh thêm/xoá/đổi tên → link `![[tên]]` có thể trỏ file khác.
    forgetImagePaths();
  };

  const openVaultAt = async (path: string) => {
    // Pane phụ trỏ vào file của vault cũ — đóng trước khi đổi vault.
    closeSplit();
    setVaultOpen(false);
    // Bật trước setRoot: nếu không, effect ghi workspace sẽ chạy ngay khi root()
    // đổi — với tab của vault CŨ — và đè mất bản đã lưu của vault mới.
    setRestoring(true);
    try {
      const info = await api.openVault(path);
      applyInfo(info);
      await pushRecentVault(info.root);
      setBookmarks(getBookmarks(info.root));
      await reloadFiles();
      if (SOLO_NOTE) {
        // Cửa sổ rời: chỉ mở đúng file được yêu cầu, không đụng tới bộ tab
        // đã lưu của cửa sổ chính.
        await openByPath(SOLO_NOTE);
      } else {
        // Mỗi vault nhớ bộ tab riêng; chưa có gì đã lưu thì về tab trống.
        await restoreWorkspace(info.root);
      }
      say(`Đã mở vault (${stats()!.notes} notes, index ${stats()!.index_ms}ms)`);
    } catch (e) {
      // Vault đã biến mất (backend chặn ở open_vault) → giữ root() null, empty-state
      // sẽ hiện danh sách recent để chọn cái khác. Không xoá khỏi recent: ổ rời
      // cắm lại là dùng được.
      say(String(e));
    } finally {
      setRestoring(false);
    }
  };

  const pickVault = async () => {
    const dir = await openDialog({ directory: true, title: "Chọn thư mục vault" });
    if (typeof dir === "string") await openVaultAt(dir);
  };

  const toggleDir = (path: string, open: boolean) =>
    setClosedDirs((prev) => {
      if (open === !prev.has(path)) return prev; // không đổi → giữ nguyên tham chiếu
      const next = new Set(prev);
      if (open) next.delete(path);
      else next.add(path);
      return next;
    });

  /** Tên hiển thị của vault: đoạn cuối path. */
  const vaultName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

  /** Danh sách vault gần đây — dùng chung cho empty-state và modal 🗂. */
  const VaultList = () => (
    <div class="recent-vaults">
      <For each={recentVaults()}>
        {(p) => (
          <div
            class="recent-vault"
            classList={{ active: root() === p }}
            title={p}
            onClick={() => openVaultAt(p)}
          >
            <div class="recent-vault-text">
              <div class="recent-vault-name">{vaultName(p)}</div>
              <div class="recent-vault-path">{p}</div>
            </div>
            <button
              class="recent-vault-forget"
              title="Bỏ khỏi danh sách"
              onClick={(e) => {
                e.stopPropagation();
                void forgetVault(p);
              }}
            >
              <IconClose />
            </button>
          </div>
        )}
      </For>
    </div>
  );

  /** Vault chưa có workspace đã lưu: một tab trống, bung lại toàn bộ folder. */
  const resetWorkspace = () => {
    const id = nextTabId++;
    setTabs([{ id, kind: "empty", path: null, hist: [{ kind: "empty", path: null }], hi: 0 }]);
    setActiveId(id);
    setClosedDirs(new Set<string>());
    currentPath = null;
    setCurrent(null);
    setView("editor");
    editor.setContent("");
  };

  /** Dựng lại tab + trạng thái tree đã lưu cho vault này.
   *  Người gọi (openVaultAt) phải bật cờ restoring() TRƯỚC khi setRoot, nếu không
   *  effect ghi workspace sẽ chạy với tab của vault cũ và đè mất bản đã lưu. */
  const restoreWorkspace = async (vault: string) => {
    const ws = getWorkspace(vault);
    // Sort là lựa chọn của vault, không phụ thuộc tab nào còn sống.
    const savedSort = ws?.sort;
    setTreeSort(isTreeSort(savedSort) ? savedSort : "name-asc");
    setFlatView(!!ws?.flat);
    setLastNoteDir(ws?.newNoteDir ?? "");
    setSelected(new Set<string>());
    setSelAnchor(null);
    if (!ws?.tabs.length) {
      resetWorkspace();
      return;
    }
    {
      // Note/canvas có thể đã bị xoá ngoài app từ lần trước → bỏ tab mồ côi.
      const notePaths = new Set(notes().map((n) => n.path));
      const canvasPaths = new Set(canvases());
      const imagePaths = new Set(assets());
      const alive = ws.tabs.filter(
        (t) =>
          t.kind === "empty" ||
          t.kind === "graph" ||
          (t.kind === "note" && t.path && notePaths.has(t.path)) ||
          (t.kind === "canvas" && t.path && canvasPaths.has(t.path)) ||
          (t.kind === "image" && t.path && imagePaths.has(t.path)),
      );
      if (!alive.length) {
        resetWorkspace();
        return;
      }
      // id là số runtime, không lưu xuống đĩa — cấp lại từ đầu. Lịch sử điều hướng
      // không persist (giống trình duyệt mở lại): mỗi tab bắt đầu từ đúng chặng của nó.
      const restored: TabState[] = alive.map((t) => ({
        id: nextTabId++,
        ...t,
        hist: [{ kind: t.kind, path: t.path }],
        hi: 0,
      }));
      const idx = Math.min(Math.max(ws.activeIndex, 0), restored.length - 1);
      setTabs(restored);
      setActiveId(restored[idx].id);
      setClosedDirs(new Set(ws.closedDirs ?? []));
      await applyTab(restored[idx]);
    }
  };

  const loadPanels = async (path: string) => {
    if (panelTimer) clearTimeout(panelTimer); // huỷ lượt debounce đang chờ
    setBacklinks(await api.backlinks(path).catch(() => []));
    setMentions(await api.unlinkedMentions(path).catch(() => []));
    setRelated(await api.relatedNotes(path).catch(() => []));
  };

  /** Panel phải luôn nói về thứ đang mở. Tab canvas/graph/trống không có gì
   *  để nói — phải dọn, nếu không nó treo backlinks của note mở trước đó. */
  const clearPanels = () => {
    if (panelTimer) clearTimeout(panelTimer);
    setBacklinks([]);
    setMentions([]);
    setRelated([]);
  };

  /** Ảnh cũng có "backlinks" riêng: note nào đang nhúng nó. */
  const loadAssetPanels = async (path: string) => {
    if (panelTimer) clearTimeout(panelTimer);
    setMentions([]);
    setRelated([]);
    setBacklinks(await api.assetUsage(path).catch(() => []));
  };

  /** Nạp panel phải sau khi ngừng gõ — cả 3 query đều thuần SQL nên rẻ. */
  let panelTimer: ReturnType<typeof setTimeout> | undefined;
  const schedulePanels = (path: string) => {
    if (panelTimer) clearTimeout(panelTimer);
    panelTimer = setTimeout(() => {
      if (currentPath === path) void loadPanels(path);
    }, 300);
  };

  const activeTab = () => tabs().find((t) => t.id === activeId()) ?? tabs()[0];
  const updateTab = (id: number, patch: Partial<TabState>) =>
    setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t)));

  const openNote = async (path: string) => {
    if (currentPath) editor.flush();
    try {
      const content = await api.readNote(path);
      currentPath = path;
      lastH1 = extractH1(content);
      setCurrent(path);
      setView("editor");
      editor.setContent(content);
      editor.setTitle(fileLabel(path));
      loadPanels(path);
      updateTab(activeId(), { kind: "note", path });
      pushHist({ kind: "note", path });
    } catch (e) {
      say(String(e));
    }
  };

  const openCanvas = (path: string) => {
    if (currentPath) editor.flush();
    currentPath = null;
    setCurrent(null);
    clearPanels();
    setCanvasPath(path);
    setView("canvas");
    updateTab(activeId(), { kind: "canvas", path });
    pushHist({ kind: "canvas", path });
  };

  /** Ảnh mở trong một tab riêng, chỉ để xem — sửa thì dùng app ngoài. */
  const openImage = (path: string) => {
    if (currentPath) editor.flush();
    currentPath = null;
    setCurrent(null);
    void loadAssetPanels(path);
    setImagePath(path);
    setView("image");
    updateTab(activeId(), { kind: "image", path });
    pushHist({ kind: "image", path });
  };

  /** Đồng bộ khu vực chính (editor/graph/canvas/ảnh) theo nội dung một tab. */
  const applyTab = async (t: TabState) => {
    currentPath = null;
    if (t.kind === "note" && t.path) {
      try {
        const content = await api.readNote(t.path);
        currentPath = t.path;
        lastH1 = extractH1(content);
        setCurrent(t.path);
        setView("editor");
        editor.setContent(content);
        editor.setTitle(fileLabel(t.path));
        loadPanels(t.path);
        return;
      } catch (e) {
        say(String(e));
      }
    }
    setCurrent(null);
    editor.setTitle(null);
    if (t.kind === "canvas" && t.path) {
      clearPanels();
      setCanvasPath(t.path);
      setView("canvas");
    } else if (t.kind === "image" && t.path) {
      void loadAssetPanels(t.path);
      setImagePath(t.path);
      setView("image");
    } else if (t.kind === "graph") {
      clearPanels();
      setView("graph");
    } else {
      clearPanels();
      setView("editor");
      editor.setContent("");
    }
  };

  // ---- lịch sử điều hướng của từng tab (kiểu trình duyệt) ----

  /** Bật khi đang đi Back/Forward: chặng đó đã có sẵn, đừng đẩy lại vào lịch sử. */
  let navigating = false;

  /** Ghi một chặng mới cho tab đang mở, cắt bỏ nhánh "forward" như trình duyệt. */
  const pushHist = (loc: Loc) => {
    if (navigating) return;
    setTabs((ts) =>
      ts.map((t) => {
        if (t.id !== activeId()) return t;
        const cur = t.hist[t.hi];
        if (cur && cur.kind === loc.kind && cur.path === loc.path) return t;
        const hist = [...t.hist.slice(0, t.hi + 1), loc].slice(-HIST_MAX);
        return { ...t, hist, hi: hist.length - 1 };
      }),
    );
  };

  const canBack = () => (activeTab()?.hi ?? 0) > 0;
  const canForward = () => {
    const t = activeTab();
    return !!t && t.hi < t.hist.length - 1;
  };

  const go = async (delta: number) => {
    const t = activeTab();
    if (!t) return;
    const next = t.hi + delta;
    if (next < 0 || next >= t.hist.length) return;
    const loc = t.hist[next];
    if (currentPath) editor.flush();
    navigating = true;
    try {
      // Phải ghi cả kind/path chứ không riêng hi: tab state và khung nhìn mà lệch
      // nhau thì lần switchTab sau sẽ dựng lại đúng nội dung CŨ.
      updateTab(t.id, { ...loc, hi: next });
      await applyTab({ ...t, ...loc, hi: next });
    } finally {
      navigating = false;
    }
  };

  // ---- đóng tab hàng loạt ----

  /** Tab ghim được giữ lại; đóng hết mà không còn gì thì mở một tab trống. */
  const closeMany = async (keep: (t: TabState) => boolean) => {
    if (currentPath) editor.flush();
    let rest = tabs().filter((t) => t.pinned || keep(t));
    if (!rest.length) rest = [blankTab()];
    setTabs(rest);
    if (!rest.some((t) => t.id === activeId())) {
      setActiveId(rest[0].id);
      await applyTab(rest[0]);
    }
  };

  const closeOtherTabs = (id: number) => closeMany((t) => t.id === id);
  const closeAllTabs = () => closeMany(() => false);

  const togglePin = (id: number) =>
    setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, pinned: !t.pinned } : t)));

  const switchTab = async (id: number) => {
    if (id === activeId()) return;
    const t = tabs().find((x) => x.id === id);
    if (!t) return;
    if (currentPath) editor.flush();
    setActiveId(id);
    await applyTab(t);
  };

  const newTab = () => {
    if (currentPath) editor.flush();
    const t = blankTab();
    setTabs((ts) => [...ts, t]);
    setActiveId(t.id);
    currentPath = null;
    setCurrent(null);
    setView("editor");
    editor.setContent("");
    // Tab mới = note mới (Untitled) mở ngay trong tab đó; chưa mở vault thì để trống.
    if (root()) void newNote();
  };

  const openNoteInNewTab = async (path: string) => {
    const t = blankTab();
    setTabs((ts) => [...ts, t]);
    setActiveId(t.id);
    await openNote(path);
  };

  const closeTab = async (id: number) => {
    const ts = tabs();
    const idx = ts.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const wasActive = id === activeId();
    if (wasActive && currentPath) editor.flush();
    let rest = ts.filter((t) => t.id !== id);
    if (rest.length === 0) rest = [blankTab()];
    setTabs(rest);
    if (wasActive) {
      const next = rest[Math.min(idx, rest.length - 1)];
      setActiveId(next.id);
      await applyTab(next);
    }
  };

  /** Bật/tắt graph trên tab hiện tại; tắt thì quay về nội dung cũ của tab. */
  const toggleGraph = async () => {
    const t = activeTab();
    if (t.kind !== "graph") {
      if (currentPath) editor.flush();
      currentPath = null;
      setCurrent(null);
      setView("graph");
      updateTab(t.id, { kind: "graph" });
      pushHist({ kind: "graph", path: t.path });
    } else {
      const kind = !t.path
        ? "empty"
        : t.path.toLowerCase().endsWith(".canvas")
          ? "canvas"
          : "note";
      updateTab(t.id, { kind });
      await applyTab({ ...t, kind });
    }
  };

  const tabTitle = (t: TabState) =>
    t.kind === "graph"
      ? "Graph"
      : t.kind === "canvas"
        ? (t.path ?? "").replace(/\.canvas$/i, "")
        : t.path
          ? t.path.split("/").pop()!.replace(/\.md$/i, "")
          : "New tab";

  /** Icon đứng trước nhãn tab, phân biệt loại view. */
  const TabIcon = (p: { kind: TabState["kind"] }) => (
    <Show when={p.kind === "graph"} fallback={
      <Show when={p.kind === "canvas"} fallback={<Show when={p.kind === "image"}><IconImage /></Show>}>
        <IconCanvas />
      </Show>
    }>
      <IconGraph />
    </Show>
  );

  /** Note đổi path (rename) hoặc biến mất (to=null) → cập nhật mọi tab đang trỏ tới. */
  const retargetTabs = (from: string, to: string | null) => {
    setTabs((ts) =>
      ts.map((t) =>
        t.path === from ? { ...t, path: to, kind: to ? t.kind : "empty" } : t,
      ),
    );
    // Pane phụ không nằm trong bộ tab nên phải đổi/đóng riêng, nếu không nó giữ
    // một path đã chết và lần lưu kế tiếp sẽ dựng lại file vừa xóa.
    if (splitPath() === from) setSplitPath(to);
  };

  // ---- pane phụ: "Tách sang phải" / "Tách xuống dưới" ----

  const openSplit = (path: string, dir: "right" | "down") => {
    splitEd?.flush();
    setSplitDir(dir);
    setSplitPath(path);
  };

  const closeSplit = () => {
    splitEd?.flush();
    setSplitPath(null);
  };

  /** Lưu file của pane phụ. Cùng note mở ở hai pane → đẩy nội dung sang pane kia
   *  (updateContent giữ undo history, không phải setContent). */
  const saveSplit = async (path: string, content: string) => {
    try {
      const info = await api.writeNoteWithInfo(path, content);
      if (info) applyInfo(info);
      if (currentPath === path) editor.updateContent(content);
      setStatus("Đã lưu ✓");
      setTimeout(() => setStatus((s) => (s === "Đã lưu ✓" ? "" : s)), 1500);
      schedulePanels(path);
    } catch (e) {
      say(String(e));
    }
  };

  /** Wikilink bấm trong pane phụ → mở ngay trong pane phụ, không cướp pane chính. */
  const openInSplit = async (target: string) => {
    const path = await api.resolveLink(target).catch(() => null);
    if (path) setSplitPath(path);
    else say(`Không tìm thấy note "${target}"`);
  };

  /** Mở (hoặc tạo) daily note hôm nay: Daily/YYYY-MM-DD.md */
  const openDaily = async () => {
    const d = new Date();
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const path = `Daily/${iso}.md`;
    if (notes().some((n) => n.path === path)) {
      await openNote(path);
    } else {
      try {
        const rel = await api.createNote(path);
        await pinNewNoteTop(rel);
        applyInfo(await api.refresh());
        await openNote(rel);
      } catch (e) {
        say(String(e));
      }
    }
  };

  /** Tạo canvas rỗng "Untitled" rồi mở luôn, không hỏi tên — giống Obsidian.
   *  Đổi tên sau bằng nút đổi tên, đỡ chặn luồng khi đang cần vẽ nhanh. */
  const newCanvas = async () => {
    const taken = new Set(
      canvases()
        .filter((c) => !c.includes("/"))
        .map((c) => c.toLowerCase().replace(/\.canvas$/i, "")),
    );
    const path = `${untitledName(taken)}.canvas`;
    try {
      await api.writeNote(path, JSON.stringify({ nodes: [], edges: [] }));
      await reloadFiles();
      openCanvas(path);
    } catch (e) {
      say(String(e));
    }
  };

  const openNotePicker = (cb: (path: string) => void) => {
    setPickQuery("");
    setPickSel(0);
    setNotePick(() => cb); // bọc trong hàm: setSignal coi callback là updater
    queueMicrotask(() => pickInput?.focus());
    // applyInfo bỏ qua thay đổi chỉ-mtime để khỏi dựng lại tree khi gõ, nên ở
    // đây phải ép nạp lại thì thứ tự "sửa gần đây" mới đúng.
    void api.refresh().then((i) => applyInfo(i, true)).catch(() => {});
  };

  /** Rỗng → note sửa gần đây; có query → lọc theo tên và đường dẫn. */
  const pickHits = createMemo(() => {
    const q = pickQuery().trim().toLowerCase();
    const all = notes();
    if (!q) return [...all].sort((a, b) => b.mtime - a.mtime).slice(0, 40);
    return all
      .filter((n) => n.path.toLowerCase().includes(q) || n.title.toLowerCase().includes(q))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 40);
  });

  const confirmPick = () => {
    const hit = pickHits()[pickSel()];
    const cb = notePick();
    if (hit && cb) cb(hit.path);
    setNotePick(null);
  };

  const openByTarget = async (target: string) => {
    const path = await api.resolveLink(target);
    if (path) await openNote(path);
    else {
      // Link chưa tồn tại → tạo note mới ngay tại gốc vault, giống Obsidian.
      try {
        const rel = await api.createNote(target);
        await pinNewNoteTop(rel);
        applyInfo(await api.refresh());
        await openNote(rel);
      } catch (e) {
        say(String(e));
      }
    }
  };

  const saveCurrent = async (content: string) => {
    if (!currentPath) return;
    try {
      // write_note index đúng file vừa ghi; chỉ trả VaultInfo khi cây note / số link
      // đổi (note mới, title, link) — gõ chữ thường trả null, khỏi dựng lại gì.
      const info = await api.writeNoteWithInfo(currentPath, content);
      if (info) applyInfo(info);
      // Cùng note đang mở ở pane phụ → đẩy sang cho hai bên không lệch nhau.
      if (splitPath() === currentPath) splitEd?.updateContent(content);
      setStatus("Đã lưu ✓");
      setTimeout(() => setStatus((s) => (s === "Đã lưu ✓" ? "" : s)), 1500);
      schedulePanels(currentPath);
      // H1 vừa bị sửa trong lần lưu này → đồng bộ tên file theo H1.
      const h1 = extractH1(content);
      if (h1 !== lastH1) {
        lastH1 = h1;
        if (h1) await renameToH1(h1);
      }
    } catch (e) {
      say(String(e));
    }
  };

  /** Tên "Untitled", "Untitled 1", … chưa bị chiếm trong `taken` (so sánh không phân biệt hoa thường). */
  const untitledName = (taken: Set<string>) => {
    let name = "Untitled";
    for (let i = 1; taken.has(name.toLowerCase()); i++) name = `Untitled ${i}`;
    return name;
  };

  /** Con trực tiếp của `dir` ("" = gốc vault) trong một danh sách path phẳng. */
  const childrenOf = (paths: string[], dir: string) => {
    const prefix = dir ? `${dir}/` : "";
    return paths
      .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
      .map((p) => p.slice(prefix.length));
  };

  /** Note vừa tạo đứng đầu folder của nó. Sắp thủ công: file chưa có trong
   *  order.json bị xếp sau mọi mục đã sắp (tức là xuống cuối) → chèn tên nó lên
   *  đầu mảng và ghi ngay, để lần đổi tên inline ngay sau đó (backend thay tên
   *  tại chỗ trong order.json) không đè lên một lần ghi còn treo. Sort theo
   *  thời gian: ghi mốc "bây giờ" luôn, khỏi chờ fileTimes nạp lại mới nhảy lên. */
  const pinNewNoteTop = async (rel: string) => {
    if (treeSort() === "manual") {
      const dir = parentDir(rel);
      const me = orderEntry(rel, false);
      const cur = treeOrder()[dir] ?? [];
      setDirOrder(dir, [me, ...cur.filter((e) => e !== me)]);
      await flushOrder();
    }
    touchTime(rel);
  };

  /** Tạo note ngay với tên Untitled rồi cho đặt tên inline trong tree — không popup. */
  const newNoteIn = async (dir = "") => {
    if (treeEditing()) return;
    const taken = new Set(
      childrenOf(notes().map((n) => n.path), dir).map((n) =>
        n.toLowerCase().replace(/\.md$/i, ""),
      ),
    );
    const at = dir ? `${dir}/${untitledName(taken)}` : untitledName(taken);
    try {
      const rel = await api.createNote(at);
      // Nhớ folder này: lần sau Ctrl+N / nút "Note mới" tạo tiếp vào đây.
      setLastNoteDir(dir);
      await pinNewNoteTop(rel);
      applyInfo(await api.refresh());
      await openNote(rel);
      setTreeEditing({ path: rel, kind: "note" });
    } catch (e) {
      say(String(e));
    }
  };
  /** Folder Ctrl+N sẽ tạo vào: folder của lần tạo note gần nhất, còn tồn tại
   *  (đã bị xoá / đổi tên thì về gốc vault). */
  const newNoteDir = () => {
    const d = lastNoteDir();
    return d && dirs().includes(d) ? d : "";
  };
  /** Ctrl+N, nút "Note mới" — không gọi từ một folder cụ thể. */
  const newNote = () => newNoteIn(newNoteDir());

  /** Tạo folder con của `dir` ("" = gốc vault) với tên Untitled rồi đặt tên inline. */
  const newFolderIn = async (dir = "") => {
    if (treeEditing()) return;
    const taken = new Set(childrenOf(dirs(), dir).map((d) => d.toLowerCase()));
    const at = dir ? `${dir}/${untitledName(taken)}` : untitledName(taken);
    try {
      const rel = await api.createFolder(at);
      applyInfo(await api.refresh());
      // Chế độ phẳng không hiện folder → không có chỗ đặt tên inline; về dạng cây.
      setFlatView(false);
      setTreeEditing({ path: rel, kind: "dir" });
    } catch (e) {
      say(String(e));
    }
  };
  const newFolder = () => newFolderIn();

  /** Xác nhận tên từ ô rename inline: đổi tên nếu khác, giữ nguyên nếu rỗng/không đổi. */
  const finishTreeRename = async (name: string) => {
    const ed = treeEditing();
    setTreeEditing(null);
    if (!ed) return;
    const clean = name.trim().replace(/[\\/]/g, "");
    const base = fileLabel(ed.path);
    if (!clean || clean === base) return;
    const dir = ed.path.includes("/") ? ed.path.slice(0, ed.path.lastIndexOf("/") + 1) : "";
    try {
      if (ed.kind === "note" && isPlainFile(ed.path)) {
        // Canvas và ảnh nằm chung cây với note nên cũng đổi tên inline, nhưng
        // phải đi qua rename_file: rename_note ép đuôi .md và tra bảng `note`.
        const to = await api.renameFile(ed.path, `${dir}${clean}`);
        await reloadFiles();
        retargetTabs(ed.path, to);
        void retargetBookmark(ed.path, to);
        if (canvasPath() === ed.path) openCanvas(to);
        if (imagePath() === ed.path) openImage(to);
      } else if (ed.kind === "note") {
        const to = `${dir}${clean}.md`;
        editor.flush();
        await api.renameNote(ed.path, to);
        applyInfo(await api.refresh());
        retargetTabs(ed.path, to);
        void retargetBookmark(ed.path, to);
        currentPath = null;
        await openNote(to);
      } else {
        await api.renameFolder(ed.path, dir + clean);
        applyInfo(await api.refresh());
      }
    } catch (e) {
      say(String(e)); // đổi tên fail (vd trùng tên) → item vẫn giữ tên Untitled
    }
  };

  /** Hỏi trước khi làm, trừ khi user đã tick "Đừng hỏi lại". */
  const askConfirm = (
    cfg: { title: string; message: string; detail: string; confirmLabel: string },
    onOk: () => void,
  ) => {
    if (localStorage.getItem("skipDeleteConfirm") === "1") return onOk();
    setDontAsk(false);
    setConfirmCfg({ ...cfg, onOk });
  };

  /** Bấm nút xác nhận: nhớ lựa chọn "đừng hỏi lại" rồi mới chạy hành động. */
  const confirmNow = () => {
    const cfg = confirmCfg();
    if (!cfg) return;
    if (dontAsk()) localStorage.setItem("skipDeleteConfirm", "1");
    setConfirmCfg(null);
    cfg.onOk();
  };

  const trashNoteAt = (path: string) => {
    askConfirm(
      {
        title: isCanvas(path) ? "Xóa canvas" : "Xóa file",
        message: `Bạn có chắc muốn xóa "${path.split("/").pop()}"?`,
        detail: "File sẽ được chuyển vào thùng rác của vault (.brain/trash).",
        confirmLabel: "Xóa",
      },
      async () => {
        try {
          await trashOne(path);
          if (isPlainFile(path)) await reloadFiles();
          applyInfo(await api.refresh());
          say("Đã chuyển vào thùng rác");
        } catch (e) {
          say(String(e));
        }
      },
    );
  };

  /** Chuyển một file vào thùng rác rồi gỡ nó khỏi tab/bookmark/view đang mở.
   *  Không refresh — người gọi tự làm một lần (xóa hàng loạt khỏi refresh N lần). */
  const trashOne = async (path: string) => {
    await api.trashNote(path);
    retargetTabs(path, null);
    await dropBookmark(path);
    if (canvasPath() === path) {
      setCanvasPath(null);
      setView("editor");
    }
    if (imagePath() === path) {
      setImagePath(null);
      setView("editor");
    }
    if (!isPlainFile(path) && current() === path) {
      // Chỉ dọn editor khi xóa đúng note đang mở; xóa note khác giữ nguyên.
      currentPath = null;
      setCurrent(null);
      editor.setContent("");
    }
  };

  // ---- Chọn nhiều file trong sidebar (Shift+click) ----

  /** Vùng chọn, bỏ path đã không còn (vừa xoá / đổi tên ở chỗ khác). */
  const selection = () => {
    const live = new Set(treeFiles().map((f) => f.path));
    return [...selected()].filter((p) => live.has(p));
  };
  const clearSelection = () => {
    if (selected().size) setSelected(new Set<string>());
  };

  const trashMany = (paths: string[]) => {
    const names = paths.map((p) => p.split("/").pop()!);
    askConfirm(
      {
        title: `Xóa ${paths.length} file`,
        message: `Bạn có chắc muốn xóa ${paths.length} file đã chọn?`,
        detail:
          `${names.slice(0, 6).join(", ")}${names.length > 6 ? `, … (+${names.length - 6})` : ""}` +
          " — sẽ được chuyển vào thùng rác của vault (.brain/trash).",
        confirmLabel: `Xóa ${paths.length} file`,
      },
      async () => {
        editor.flush();
        let ok = 0;
        for (const p of paths) {
          try {
            await trashOne(p);
            ok++;
          } catch (e) {
            say(String(e));
          }
        }
        clearSelection();
        await reloadFiles();
        applyInfo(await api.refresh());
        say(`Đã chuyển ${ok}/${paths.length} file vào thùng rác`);
      },
    );
  };

  /** Di chuyển cả nhóm (bỏ qua file đã nằm sẵn trong folder đích). */
  const moveMany = async (paths: string[], dir: string) => {
    const todo = paths.filter((p) => parentDir(p) !== dir);
    for (const p of todo) await doMoveFile(p, dir);
    clearSelection();
    say(`Đã di chuyển ${todo.length} file tới ${dir || "gốc vault"}`);
  };

  const moveManyTo = (paths: string[]) => {
    setFolderQuery("");
    setFolderPick({
      title: `Di chuyển ${paths.length} file tới…`,
      onOk: (dir) => void moveMany(paths, dir),
    });
  };

  /** Menu chuột phải khi bấm vào một file đang nằm trong vùng chọn nhiều. */
  const bulkMenu = (paths: string[]): MenuItem[] => [
    {
      label: `Mở ${paths.length} file trong tab mới`,
      icon: IconOpenNewTab,
      onSelect: async () => {
        for (const p of paths) await openInNewTab(p);
      },
    },
    { label: `Di chuyển ${paths.length} file tới…`, icon: IconMove, onSelect: () => moveManyTo(paths) },
    { separator: true, label: "" },
    { label: "Bỏ chọn", shortcut: "Esc", onSelect: clearSelection },
    { separator: true, label: "" },
    {
      label: `Xóa ${paths.length} file`,
      icon: IconTrash,
      danger: true,
      shortcut: "Del",
      onSelect: () => trashMany(paths),
    },
  ];

  /** Chuột phải lên một file: thuộc vùng chọn nhiều → menu hàng loạt, không thì
   *  bỏ vùng chọn và hiện menu của riêng file đó. */
  const fileContext = (e: MouseEvent, path: string) => {
    const sel = selection();
    if (sel.length > 1 && sel.includes(path)) return openCtx(e, bulkMenu(sel));
    clearSelection();
    openCtx(e, fileMenu(path));
  };

  const trashFolderAt = (path: string) => {
    const n = notes().filter((x) => x.path.startsWith(`${path}/`)).length;
    askConfirm(
      {
        title: "Xóa thư mục",
        message: `Bạn có chắc muốn xóa "${path}"?`,
        detail: `Cả thư mục${n ? ` và ${n} note bên trong` : ""} sẽ được chuyển vào thùng rác của vault (.brain/trash).`,
        confirmLabel: "Xóa",
      },
      async () => {
        try {
          await api.trashFolder(path);
          // Mọi note bên trong đi theo folder → tab và bookmark trỏ vào đó phải rụng.
          const inside = `${path}/`;
          for (const note of notes()) {
            if (note.path.startsWith(inside)) {
              retargetTabs(note.path, null);
              void dropBookmark(note.path);
            }
          }
          if (current()?.startsWith(inside)) {
            currentPath = null;
            setCurrent(null);
            editor.setContent("");
          }
          applyInfo(await api.refresh());
          say("Đã chuyển thư mục vào thùng rác");
        } catch (e) {
          say(String(e));
        }
      },
    );
  };

  // ---- Bookmark ----

  const isBookmarked = (path: string) => bookmarks().some((b) => b.path === path);

  const putBookmarks = async (list: Bookmark[]) => {
    setBookmarks(list);
    const v = root();
    if (v) await saveBookmarks(v, list);
  };

  const dropBookmark = (path: string) =>
    putBookmarks(bookmarks().filter((b) => b.path !== path));

  /** Note đổi tên/di chuyển → bookmark phải theo, nếu không sẽ trỏ vào hư không. */
  const retargetBookmark = (from: string, to: string) =>
    putBookmarks(bookmarks().map((b) => (b.path === from ? { ...b, path: to } : b)));

  const addBookmark = (path: string) => {
    setPromptCfg({
      title: "Tên hiển thị của bookmark",
      value: fileLabel(path),
      onOk: async (v) => {
        const title = v.trim() || fileLabel(path);
        await putBookmarks([...bookmarks().filter((b) => b.path !== path), { path, title }]);
      },
    });
  };

  // ---- Menu chuột phải ----

  /** Tên hiển thị của một path: bỏ thư mục và đuôi .md/.canvas. */
  const fileLabel = (p: string) => p.split("/").pop()!.replace(/\.(md|canvas)$/i, "");

  const isCanvas = (p: string) => /\.canvas$/i.test(p);

  /** Không phải note: canvas và ảnh — thao tác file đi thẳng trên đĩa,
   *  không qua `rename_note` (vốn ép .md và rewrite wikilink). */
  const isPlainFile = (p: string) => isCanvas(p) || isImagePath(p);

  /** Note + canvas trộn chung cho sidebar — canvas không nằm trong index nên
   *  phải ghép ở đây, nhưng KHÔNG đụng vào `notes()` (omnibar, autocomplete
   *  wikilink, graph… chỉ được thấy .md). */
  /** File đang mở của tab hiện tại, bất kể loại view. Một nguồn duy nhất cho
   *  highlight trong tree/bookmark và auto-reveal — trước đây mỗi chỗ tự suy ra
   *  một kiểu nên canvas/ảnh không bao giờ được tô. */
  const activePath = createMemo(() =>
    view() === "canvas" ? canvasPath() : view() === "image" ? imagePath() : current(),
  );

  const treeFiles = createMemo<TreeFile[]>(() => [
    ...notes(),
    ...canvases().map((p) => ({ path: p, title: fileLabel(p), mtime: 0, canvas: true })),
    ...assets().map((p) => ({ path: p, title: fileLabel(p), mtime: 0, image: true })),
  ]);

  // Cây "liên quan" dưới mỗi dòng sidebar: toàn bộ link của vault nạp một lần,
  // dựng thành chỉ mục path → [link đi + backlink + ảnh nhúng].
  const [links, setLinks] = createSignal<LinkRow[]>([]);
  const relIndex = createMemo(() =>
    buildRelIndex(
      links(),
      treeFiles().map((f) => f.path),
    ),
  );
  const relationsOf = (p: string) => relIndex().get(p) ?? [];

  const timedSort = () => isTimedSort(treeSort());

  /** Đọc lại mtime/ctime của mọi file trong cây (chỉ khi đang sort theo thời gian). */
  const reloadTimes = async () => {
    const vault = root();
    if (!vault || !timedSort()) return;
    const t = await api.fileTimes().catch(() => null);
    // Đổi vault giữa chừng thì bỏ kết quả của vault cũ.
    if (t && root() === vault) setFileTimes(t);
  };

  /** App vừa ghi `path` → mtime = bây giờ. Chỉ phát signal (dựng lại cây) khi
   *  thứ tự thật sự đổi: file đã mới nhất trong folder của nó thì sửa tại chỗ,
   *  để autosave lúc gõ không bắt cả cây render lại mỗi nhịp. */
  const touchTime = (path: string) => {
    if (!timedSort()) return;
    const times = fileTimes();
    const now = Date.now();
    const cur = times[path];
    if (cur) {
      const dir = parentDir(path);
      const newest = Object.entries(times).every(
        ([p, v]) => p === path || v[0] <= cur[0] || parentDir(p) !== dir,
      );
      if (newest || treeSort().startsWith("ctime")) {
        cur[0] = now;
        return;
      }
    }
    setFileTimes({ ...times, [path]: [now, cur?.[1] ?? now] });
  };

  /** Nút sort của sidebar: 6 lựa chọn như Obsidian, nhóm theo tên / ngày sửa / ngày tạo. */
  const sortMenu = (): MenuItem[] =>
    TREE_SORTS.flatMap((s, i) => [
      ...(i > 0 && i % 2 === 0 ? [{ label: "", separator: true }] : []),
      {
        label: s.label,
        checked: treeSort() === s.value,
        onSelect: () => setTreeSort(s.value),
      },
    ]);

  /** Thu gọn hết folder; tất cả đã thu gọn thì bung hết ra (như nút của Obsidian). */
  const allCollapsed = () => dirs().length > 0 && dirs().every((d) => closedDirs().has(d));
  const toggleCollapseAll = () =>
    setClosedDirs(allCollapsed() ? new Set<string>() : new Set(dirs()));

  /** Mở đúng loại view theo đuôi file (bookmark, cửa sổ rời, sau khi move…). */
  /** Obsidian: bấm file đang mở ở tab khác thì nhảy sang tab đó, không mở trùng. */
  const focusTabWith = (p: string) => {
    const t = tabs().find((x) => x.path === p && x.kind !== "graph");
    if (!t) return false;
    if (t.id !== activeId()) void switchTab(t.id);
    return true;
  };

  const openByPath = async (p: string) => {
    if (focusTabWith(p)) return;
    if (isCanvas(p)) return openCanvas(p);
    if (isImagePath(p)) return openImage(p);
    await openNote(p);
  };

  const openInNewTab = async (p: string) => {
    if (!isPlainFile(p)) return openNoteInNewTab(p);
    const t = blankTab();
    setTabs((ts) => [...ts, t]);
    setActiveId(t.id);
    if (isCanvas(p)) openCanvas(p);
    else openImage(p);
  };

  const copyText = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      say(`Đã copy ${what}`);
    } catch {
      // WebView không cho clipboard API (context không "secure") → cách cũ.
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      say(`Đã copy ${what}`);
    }
  };

  /** Mục "Copy path ▸" dùng chung cho note, folder và canvas. */
  const copyPathItem = (path: string): MenuItem => ({
    label: "Copy path",
    icon: IconCopyPath,
    submenu: [
      {
        label: "Đường dẫn trong vault",
        onSelect: () => void copyText(path, "đường dẫn"),
      },
      {
        label: "Đường dẫn tuyệt đối",
        onSelect: async () => {
          try {
            await copyText(await api.absPath(path), "đường dẫn tuyệt đối");
          } catch (e) {
            say(String(e));
          }
        },
      },
    ],
  });

  const osItems = (path: string): MenuItem[] => [
    {
      label: "Mở bằng app mặc định",
      icon: IconOpenExternal,
      onSelect: () => void api.openExternal(path).catch((e) => say(String(e))),
    },
    {
      label: "Hiện trong File Explorer",
      icon: IconReveal,
      onSelect: () => void api.revealInExplorer(path).catch((e) => say(String(e))),
    },
  ];

  // ---- chế độ xem: Live Preview ↔ Source mode ↔ Reading view ----

  const applyMode = (m: EditorMode) => {
    setMode(m);
    editor.setMode(m);
    editor.focus();
  };
  const toggleReading = () => applyMode(mode() === "reading" ? "live" : "reading");
  const toggleSource = () => applyMode(mode() === "source" ? "live" : "source");

  /** Ghi một note rồi đồng bộ vào mọi pane đang mở nó. Dùng cho các thao tác
   *  sửa file "từ bên ngoài editor" (thêm property, gộp file). */
  const writeAndSync = async (path: string, content: string) => {
    const info = await api.writeNoteWithInfo(path, content);
    if (info) applyInfo(info);
    if (currentPath === path) editor.updateContent(content);
    if (splitPath() === path) splitEd?.updateContent(content);
    schedulePanels(path);
  };

  /** Nội dung mới nhất của một note: đang mở thì lấy trong editor (có thể còn
   *  thay đổi chưa autosave), không thì đọc từ đĩa. */
  const latestContent = async (path: string) => {
    if (path !== currentPath) return api.readNote(path);
    editor.flush();
    return editor.getContent();
  };

  const exportPdf = async (path: string) => {
    try {
      const { exportToPdf } = await import("./print");
      await exportToPdf(fileLabel(path), await latestContent(path), path);
    } catch (e) {
      say(String(e));
    }
  };

  /** Chèn một dòng vào YAML frontmatter; chưa có frontmatter thì tạo mới ở đầu file. */
  const withProperty = (content: string, entry: string) => {
    if (content.startsWith("---\n")) {
      const close = content.indexOf("\n---", 3);
      if (close >= 0) return `${content.slice(0, close)}\n${entry}${content.slice(close)}`;
    }
    return `---\n${entry}\n---\n\n${content}`;
  };

  /** Obsidian "Add file property": một dòng `key: value` trong frontmatter. */
  const addFileProperty = (path: string) =>
    setPromptCfg({
      title: "Thêm property — vd: tags: research, mcp",
      value: "",
      onOk: (raw) => {
        const line = raw.trim();
        if (!line) return;
        const i = line.indexOf(":");
        const key = (i >= 0 ? line.slice(0, i) : line).trim();
        if (!key) return;
        const value = i >= 0 ? line.slice(i + 1).trim() : "";
        void (async () => {
          try {
            await writeAndSync(path, withProperty(await latestContent(path), `${key}: ${value}`));
            say(`Đã thêm property "${key}"`);
          } catch (e) {
            say(String(e));
          }
        })();
      },
    });

  /** Bỏ YAML frontmatter — nội dung gộp vào GIỮA file thì frontmatter chỉ là rác. */
  const stripFrontmatter = (content: string) => {
    if (!content.startsWith("---\n")) return content;
    const close = content.indexOf("\n---", 3);
    return close < 0 ? content : content.slice(close + 4).replace(/^\r?\n/, "");
  };

  /** Obsidian "Merge entire file with…": nối toàn bộ note này vào cuối note đích
   *  rồi bỏ note này vào thùng rác. */
  const mergeFileWith = (path: string) =>
    openNotePicker((target) => {
      if (target === path) return say("Không gộp một note vào chính nó");
      askConfirm(
        {
          title: "Gộp file",
          message: `Nối toàn bộ "${fileLabel(path)}" vào cuối "${fileLabel(target)}"?`,
          detail:
            "Note nguồn sẽ vào thùng rác sau khi gộp. Wikilink đang trỏ tới nó KHÔNG được sửa lại — kiểm tra link gãy sau khi gộp.",
          confirmLabel: "Gộp",
        },
        () => void doMerge(path, target),
      );
    });

  const doMerge = async (path: string, target: string) => {
    try {
      const src = stripFrontmatter(await latestContent(path)).trim();
      const dst = await api.readNote(target);
      await writeAndSync(target, `${dst.replace(/\s+$/, "")}\n\n${src}\n`);
      await api.trashNote(path);
      retargetTabs(path, null);
      void dropBookmark(path);
      applyInfo(await api.refresh());
      await openNote(target);
      say(`Đã gộp vào "${fileLabel(target)}" — bản cũ nằm trong thùng rác`);
    } catch (e) {
      say(String(e));
    }
  };

  /** Obsidian "Open linked view": mở panel phải và cuộn tới đúng mục. */
  const showLinkedView = (panel: "backlinks" | "mentions" | "related") => {
    if (!rightOpen()) toggleRight();
    setTimeout(() => {
      document.querySelector(`[data-panel="${panel}"]`)?.scrollIntoView({ block: "start" });
    }, 0);
  };

  const toggleDocBacklinks = () => {
    const v = !docBacklinks();
    setDocBacklinks(v);
    localStorage.setItem("docBacklinks", v ? "1" : "0");
  };

  /** Di chuyển file sang folder khác ("" = gốc vault). Note đi qua `renameNote`
   *  để wikilink được rewrite; canvas không nằm trong link graph nên `renameFile`. */
  const doMoveFile = async (path: string, dir: string): Promise<boolean> => {
    const name = path.split("/").pop()!;
    const to = dir ? `${dir}/${name}` : name;
    if (to === path) return true;
    try {
      editor.flush();
      if (isPlainFile(path)) {
        await api.renameFile(path, to);
        await reloadFiles();
        retargetTabs(path, to);
        if (canvasPath() === path) openCanvas(to);
        if (imagePath() === path) openImage(to);
        say(isCanvas(path) ? "Đã di chuyển canvas" : "Đã di chuyển ảnh");
      } else {
        const n = await api.renameNote(path, to);
        applyInfo(await api.refresh());
        retargetTabs(path, to);
        if (current() === path) {
          currentPath = null;
          await openNote(to);
        }
        say(`Đã di chuyển, rewrite ${n} link trỏ tới`);
      }
      void retargetBookmark(path, to);
      return true;
    } catch (e) {
      say(String(e));
      return false;
    }
  };

  /** Di chuyển cả folder vào folder khác ("" = gốc vault) — kéo-thả folder. */
  const doMoveDir = async (path: string, dir: string): Promise<boolean> => {
    const name = path.split("/").pop()!;
    const to = dir ? `${dir}/${name}` : name;
    if (to === path) return true;
    if (dir === path || dir.startsWith(`${path}/`)) return false;
    const moved = (p: string | null) =>
      p && (p === path || p.startsWith(`${path}/`)) ? to + p.slice(path.length) : null;
    try {
      editor.flush();
      await api.renameFolder(path, to);
      applyInfo(await api.refresh());
      await reloadFiles();
      // Tab, pane phụ, bookmark và trạng thái đóng/mở đi theo folder.
      for (const t of tabs()) {
        const np = moved(t.path);
        if (np && t.path) retargetTabs(t.path, np);
      }
      const sp = moved(splitPath());
      if (sp) setSplitPath(sp);
      if (bookmarks().some((b) => moved(b.path)))
        void putBookmarks(bookmarks().map((b) => ({ ...b, path: moved(b.path) ?? b.path })));
      setClosedDirs((prev) => new Set([...prev].map((d) => moved(d) ?? d)));
      const cur = moved(current());
      if (cur) {
        currentPath = null;
        await openNote(cur);
      }
      if (canvasPath() && moved(canvasPath())) openCanvas(moved(canvasPath())!);
      if (imagePath() && moved(imagePath())) openImage(moved(imagePath())!);
      say(`Đã di chuyển folder tới ${dir || "gốc vault"}`);
      return true;
    } catch (e) {
      say(String(e));
      return false;
    }
  };

  // Thả file vào folder trong sidebar → cùng một đường với menu "Di chuyển tới…".
  // Thả về đúng folder cũ thì bỏ qua, khỏi tốn một lần rewrite link.
  setDirDropHandler((from, dir, isDir) => {
    if (isDir) return void doMoveDir(from, dir);
    // Kéo một file nằm trong vùng chọn nhiều → cả nhóm đi theo.
    const sel = selection();
    if (sel.length > 1 && sel.includes(from)) return void moveMany(sel, dir);
    if (parentDir(from) !== dir) void doMoveFile(from, dir);
  });

  // ---- thứ tự sắp tay (kéo-thả trước/sau một dòng) ----

  // Ghi xuống đĩa gộp theo nhịp: kéo liên tục / giữ Alt+↓ chỉ thành một lần ghi.
  const orderPending = new Map<string, string[]>();
  let orderTimer: ReturnType<typeof setTimeout> | undefined;
  let orderBroken = false;

  /** Nạp lại từ `.brain/order.json`. Bỏ qua khi còn thay đổi chưa ghi — bản trên
   *  đĩa đang cũ hơn UI; lần ghi xong sẽ tự nạp lại. */
  const reloadOrder = async () => {
    const vault = root();
    if (!vault || orderPending.size) return;
    try {
      const o = await api.treeOrderGet();
      orderBroken = false;
      if (root() === vault && !orderPending.size) setTreeOrder(o);
    } catch (e) {
      // File hỏng (vd. conflict git chưa giải): dùng A → Z, báo một lần, KHÔNG ghi đè.
      if (!orderBroken) say(`Không đọc được thứ tự sắp tay: ${e}`);
      orderBroken = true;
      if (root() === vault) setTreeOrder({});
    }
  };

  const flushOrder = async () => {
    clearTimeout(orderTimer);
    if (!orderPending.size) return;
    const batch = Object.fromEntries(orderPending);
    orderPending.clear();
    try {
      await api.treeOrderSet(batch);
    } catch (e) {
      say(`Không lưu được thứ tự: ${e}`);
    }
    await reloadOrder();
  };

  const setDirOrder = (dir: string, names: string[]) => {
    setTreeOrder((o) => ({ ...o, [dir]: names }));
    orderPending.set(dir, names);
    clearTimeout(orderTimer);
    orderTimer = setTimeout(() => void flushOrder(), 300);
  };

  /** Kéo để sắp khi đang ở kiểu sort khác: lấy thứ tự đang thấy làm gốc rồi
   *  chuyển sang "Thủ công" — người dùng thấy đúng cái họ vừa xếp. */
  const ensureManual = () => {
    if (treeSort() === "manual") return;
    setTreeSort("manual");
    say("Đã chuyển sang sắp xếp thủ công (đổi lại ở nút sắp xếp)");
  };

  setSlotDropHandler(async (from, isDir, slot) => {
    const entries = treeApi?.entriesOf(slot.dir);
    if (!entries) return;
    const sel = selection();
    // Kéo một file trong vùng chọn nhiều → cả nhóm, giữ thứ tự đang hiện.
    const moving = !isDir && sel.length > 1 && sel.includes(from) ? sel : [from];
    if (moving.includes(slot.ref)) return;
    for (const p of moving) {
      if (parentDir(p) === slot.dir) continue;
      const ok = isDir ? await doMoveDir(p, slot.dir) : await doMoveFile(p, slot.dir);
      if (!ok) return;
    }
    if (moving.length > 1) clearSelection();
    ensureManual();
    const names = moving.map((p) => orderEntry(p, isDir));
    setDirOrder(slot.dir, reorderEntries(entries, names, orderEntry(slot.ref, slot.refIsDir), slot.after));
  });

  /** Alt+↑ / Alt+↓: dời file đang mở lên/xuống một bậc trong folder của nó. */
  const nudgeActive = (delta: -1 | 1) => {
    const p = activePath();
    if (!p || flatView()) return false;
    const dir = parentDir(p);
    const entries = treeApi?.entriesOf(dir);
    const me = orderEntry(p, false);
    const i = entries?.indexOf(me) ?? -1;
    if (!entries || i < 0) return false;
    const j = i + delta;
    // Không vượt qua ranh giới folder/file (folder luôn đứng trước).
    if (j < 0 || j >= entries.length || entries[j].endsWith("/")) return true;
    ensureManual();
    const next = [...entries];
    [next[i], next[j]] = [next[j], next[i]];
    setDirOrder(dir, next);
    return true;
  };

  // Nạp thứ tự khi mở vault và mỗi khi tập file/folder đổi: đổi tên, di chuyển,
  // xoá trong app đều sửa order.json ở backend trong cùng thao tác đó.
  let orderRoot: string | null = null;
  createEffect(() => {
    const vault = root();
    treeFiles();
    dirs();
    if (vault !== orderRoot) {
      orderRoot = vault;
      orderPending.clear();
      clearTimeout(orderTimer);
      orderBroken = false;
      setTreeOrder({});
    }
    void reloadOrder();
  });
  onCleanup(() => void flushOrder());

  const moveFileTo = (path: string) => {
    setFolderQuery("");
    setFolderPick({
      title: `Di chuyển "${fileLabel(path)}" tới…`,
      onOk: (dir) => void doMoveFile(path, dir),
    });
  };

  /** Đổi tên tại chỗ bằng ô inline trong tree — note và canvas như nhau.
   *  `finishTreeRename` tự chọn lệnh đúng theo đuôi file. */
  const renameFileAt = (path: string) => setTreeEditing({ path, kind: "note" });

  const duplicateFile = async (path: string) => {
    try {
      const rel = await api.duplicateNote(path);
      if (isPlainFile(path)) {
        await reloadFiles();
        if (isCanvas(rel)) openCanvas(rel);
        else openImage(rel);
      } else {
        applyInfo(await api.refresh());
        await openNote(rel);
      }
      say(`Đã tạo bản sao: ${rel}`);
    } catch (e) {
      say(String(e));
    }
  };

  /** Phần thao tác trên FILE của menu — dùng chung cho sidebar và cho tab. */
  const fileActions = (path: string): MenuItem[] => [
    { label: "Nhân bản", icon: IconDuplicate, onSelect: () => void duplicateFile(path) },
    { label: "Di chuyển tới…", icon: IconMove, onSelect: () => moveFileTo(path) },
    isBookmarked(path)
      ? { label: "Bỏ bookmark", icon: IconUnbookmark, onSelect: () => void dropBookmark(path) }
      : { label: "Bookmark…", icon: IconBookmark, onSelect: () => addBookmark(path) },
    { separator: true, label: "" },
    copyPathItem(path),
    {
      label: "Lịch sử phiên bản",
      icon: IconHistory,
      onSelect: () => void openHistoryFor(path),
    },
    { separator: true, label: "" },
    ...osItems(path),
    { separator: true, label: "" },
    { label: "Đổi tên…", icon: IconRename, onSelect: () => renameFileAt(path) },
    { label: "Xóa", icon: IconTrash, danger: true, onSelect: () => trashNoteAt(path) },
  ];

  /** Hai mục tách pane — dùng ở cả menu sidebar lẫn menu ⋮ trên note header. */
  const splitItems = (path: string): MenuItem[] => [
    {
      label: "Tách sang phải",
      icon: IconSplitRight,
      onSelect: () => openSplit(path, "right"),
    },
    {
      label: "Tách xuống dưới",
      icon: IconSplitDown,
      onSelect: () => openSplit(path, "down"),
    },
  ];

  /** Menu cho một file trong vault — dùng chung cho note và canvas trong sidebar. */
  const fileMenu = (path: string): MenuItem[] => [
    { label: "Mở trong tab mới", icon: IconOpenNewTab, onSelect: () => void openInNewTab(path) },
    ...splitItems(path),
    {
      label: "Mở trong cửa sổ mới",
      icon: IconNewWindow,
      onSelect: () => void api.openNoteWindow(path).catch((e) => say(String(e))),
    },
    { separator: true, label: "" },
    ...fileActions(path),
  ];

  /** Menu ⋮ trên note header — bản clone của "more options" trong Obsidian.
   *  `inSplit`: menu của pane phụ, bỏ những mục chỉ có nghĩa với pane chính. */
  const noteMenu = (path: string, inSplit = false): MenuItem[] => {
    const items: MenuItem[] = [];
    if (!inSplit) {
      items.push(
        {
          label: "Backlinks trong tài liệu",
          icon: IconLink,
          shortcut: docBacklinks() ? "✓" : "",
          onSelect: toggleDocBacklinks,
        },
        {
          label: "Reading view",
          icon: IconReading,
          shortcut: mode() === "reading" ? "✓" : "",
          onSelect: toggleReading,
        },
        {
          label: "Source mode",
          icon: IconSource,
          shortcut: mode() === "source" ? "✓" : "",
          onSelect: toggleSource,
        },
        { separator: true, label: "" },
        ...splitItems(path),
        {
          label: "Mở trong cửa sổ mới",
          icon: IconNewWindow,
          onSelect: () => void api.openNoteWindow(path).catch((e) => say(String(e))),
        },
        { separator: true, label: "" },
      );
    }
    items.push(
      { label: "Đổi tên…", icon: IconRename, onSelect: () => renameFileAt(path) },
      { label: "Di chuyển tới…", icon: IconMove, onSelect: () => moveFileTo(path) },
      isBookmarked(path)
        ? { label: "Bỏ bookmark", icon: IconUnbookmark, onSelect: () => void dropBookmark(path) }
        : { label: "Bookmark…", icon: IconBookmark, onSelect: () => addBookmark(path) },
      { label: "Gộp toàn bộ file với…", icon: IconMerge, onSelect: () => mergeFileWith(path) },
      { label: "Thêm property", icon: IconProperty, onSelect: () => addFileProperty(path) },
      { label: "Xuất ra PDF…", icon: IconPdf, onSelect: () => void exportPdf(path) },
      { separator: true, label: "" },
      {
        label: "Tìm…",
        icon: IconFind,
        shortcut: "Ctrl+F",
        onSelect: () => (inSplit ? splitEd : editor)?.openFind(),
      },
      {
        label: "Thay thế…",
        icon: IconReplace,
        shortcut: "Ctrl+H",
        onSelect: () => (inSplit ? splitEd : editor)?.openFind(true),
      },
      { separator: true, label: "" },
      copyPathItem(path),
      { label: "Lịch sử phiên bản", icon: IconHistory, onSelect: () => void openHistoryFor(path) },
    );
    if (!inSplit) {
      items.push({
        label: "Mở panel liên kết",
        icon: IconTree,
        submenu: [
          {
            label: `Backlinks (${backlinks().length})`,
            onSelect: () => showLinkedView("backlinks"),
          },
          {
            label: `Nhắc tới chưa link (${mentions().length})`,
            onSelect: () => showLinkedView("mentions"),
          },
          { label: `Liên quan (${related().length})`, onSelect: () => showLinkedView("related") },
        ],
      });
    }
    items.push(
      { separator: true, label: "" },
      ...osItems(path),
      { label: "Hiện trong sidebar", icon: IconTree, onSelect: () => revealInTree(path) },
      { separator: true, label: "" },
      { label: "Xóa", icon: IconTrash, danger: true, onSelect: () => trashNoteAt(path) },
    );
    return items;
  };

  /** Neo menu vào nút vừa bấm (mép dưới-phải), không phải toạ độ con trỏ. */
  const openMenuAt = (e: MouseEvent, items: MenuItem[]) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setCtxMenu({ x: r.right, y: r.bottom + 4, items });
  };

  /** Bung mọi folder cha rồi cuộn tới note trong sidebar ("Reveal file in navigation").
   *  `soft`: chỉ cuộn khi dòng đang khuất — dùng cho auto-reveal, cuộn vô cớ làm
   *  nhảy danh sách ngay dưới tay người đang xem chỗ khác. */
  const revealInTree = (path: string, soft = false) => {
    const parts = path.split("/").slice(0, -1);
    const ancestors = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    setClosedDirs((s) => {
      const next = new Set(s);
      for (const a of ancestors) next.delete(a);
      return next;
    });
    // Đợi <details> mở xong rồi mới cuộn, nếu không phần tử còn đang ẩn.
    setTimeout(() => {
      const el = document.querySelector(`.tree-file[data-path="${CSS.escape(path)}"]`);
      if (!el) return;
      const box = el.closest(".tree-scroll");
      if (soft && box) {
        const a = el.getBoundingClientRect();
        const b = box.getBoundingClientRect();
        if (a.top >= b.top && a.bottom <= b.bottom) return; // đã nhìn thấy
      }
      el.scrollIntoView({ block: "center" });
    }, 0);
  };

  /** Bung và cuộn tới một FOLDER trong sidebar — dùng khi bấm một chặng breadcrumb. */
  const revealDirInTree = (dir: string) => {
    const parts = dir.split("/");
    setClosedDirs((s) => {
      const next = new Set(s);
      for (let i = 0; i < parts.length; i++) next.delete(parts.slice(0, i + 1).join("/"));
      return next;
    });
    setTimeout(() => {
      document
        .querySelector(`.tree-dir[data-dir="${CSS.escape(dir)}"]`)
        ?.scrollIntoView({ block: "center" });
    }, 0);
  };

  // Obsidian "Auto-reveal current file": đổi file đang mở thì sidebar bung folder
  // cha và cuộn tới đúng dòng, khỏi phải tự đi tìm mình đang ở đâu trong cây.
  createEffect(() => {
    const p = activePath();
    if (p) revealInTree(p, true);
  });

  /** Menu chuột phải trên một TAB: nhóm đóng/ghim, rồi thao tác file nếu tab có file. */
  const tabMenu = (t: TabState): MenuItem[] => {
    const items: MenuItem[] = [
      { label: "Đóng", icon: IconClose, onSelect: () => void closeTab(t.id) },
      { label: "Đóng các tab khác", onSelect: () => void closeOtherTabs(t.id) },
      { label: "Đóng tất cả", onSelect: () => void closeAllTabs() },
      { separator: true, label: "" },
      {
        label: t.pinned ? "Bỏ ghim" : "Ghim",
        icon: IconPin,
        onSelect: () => togglePin(t.id),
      },
    ];
    // Tab graph/trống không gắn với file nào — dừng ở nhóm trên.
    if (!t.path || t.kind === "graph") return items;
    items.push(
      {
        label: "Mở trong cửa sổ mới",
        icon: IconNewWindow,
        onSelect: () => void api.openNoteWindow(t.path!).catch((e) => say(String(e))),
      },
      { label: "Hiện trong sidebar", icon: IconTree, onSelect: () => revealInTree(t.path!) },
      ...splitItems(t.path),
      { separator: true, label: "" },
      ...fileActions(t.path),
    );
    return items;
  };

  const dirMenu = (path: string): MenuItem[] => [
    { label: "Note mới ở đây", icon: IconNewNote, onSelect: () => void newNoteIn(path) },
    { label: "Folder con mới", icon: IconNewFolder, onSelect: () => void newFolderIn(path) },
    { separator: true, label: "" },
    copyPathItem(path),
    {
      label: "Hiện trong File Explorer",
      icon: IconReveal,
      onSelect: () => void api.revealInExplorer(path).catch((e) => say(String(e))),
    },
    { separator: true, label: "" },
    { label: "Đổi tên…", icon: IconRename, onSelect: () => setTreeEditing({ path, kind: "dir" }) },
    { label: "Xóa", icon: IconTrash, danger: true, onSelect: () => trashFolderAt(path) },
  ];

  const rootMenu = (): MenuItem[] => [
    { label: "Note mới", icon: IconNewNote, onSelect: () => void newNoteIn() },
    { label: "Folder mới", icon: IconNewFolder, onSelect: () => void newFolderIn() },
    { separator: true, label: "" },
    {
      label: "Hiện vault trong File Explorer",
      icon: IconReveal,
      onSelect: () => void api.revealInExplorer("").catch((e) => say(String(e))),
    },
  ];

  const openCtx = (e: MouseEvent, items: MenuItem[]) =>
    setCtxMenu({ x: e.clientX, y: e.clientY, items });

  /** Folder đích cho hộp "Di chuyển tới…" — kèm gốc vault ở đầu. */
  const folderHits = createMemo(() => {
    const q = folderQuery().trim().toLowerCase();
    return ["", ...dirs()].filter((d) => !q || d.toLowerCase().includes(q));
  });

  // Omnibar: lọc theo title trước, gọi FTS song song
  let omniTimer: ReturnType<typeof setTimeout>;
  createEffect(() => {
    const q = omniQuery();
    if (!omniOpen() || isAskMode()) return;
    clearTimeout(omniTimer);
    if (!q.trim()) {
      setOmniHits([]);
      return;
    }
    omniTimer = setTimeout(async () => {
      try {
        setOmniHits(await api.search(q, 15));
        setOmniSel(0);
      } catch {
        setOmniHits([]);
      }
    }, 120);
  });

  const omniTitleMatches = () => {
    const q = omniQuery().trim().toLowerCase();
    if (!q) return notes().slice(0, 12);
    return notes()
      .filter((n) => n.title.toLowerCase().includes(q) || n.path.toLowerCase().includes(q))
      .slice(0, 6);
  };

  const CREATE_SENTINEL = " create";

  const omniItems = () => {
    const titles = omniTitleMatches().map((n) => ({ path: n.path, label: n.title, sub: n.path, line: 0 }));
    const seen = new Set(titles.map((t) => t.path));
    // seen mang cả path của phần khớp tiêu đề: một note chỉ được một dòng, dù
    // khớp cả tiêu đề lẫn nhiều đoạn nội dung.
    const contents = omniHits()
      .filter((h) => {
        if (seen.has(h.path)) return false;
        seen.add(h.path);
        return true;
      })
      .map((h) => ({
        path: h.path,
        label: h.title,
        sub: h.snippet.replace(/[»«]/g, ""),
        line: h.start_line,
      }));
    const items = [...titles, ...contents];
    // "Find or create": luôn có lối tạo note mới từ chính query.
    const q = omniQuery().trim();
    if (q && !items.some((i) => i.label.toLowerCase() === q.toLowerCase())) {
      items.push({
        path: CREATE_SENTINEL,
        label: `Tạo note "${q}"`,
        sub: "Enter để tạo và mở",
        line: 0,
      });
    }
    return items;
  };

  const omniPick = async (i: number) => {
    const item = omniItems()[i];
    if (!item) return;
    setOmniOpen(false);
    if (item.path === CREATE_SENTINEL) {
      try {
        const rel = await api.createNote(omniQuery().trim());
        await pinNewNoteTop(rel);
        applyInfo(await api.refresh());
        await openNote(rel);
      } catch (e) {
        say(String(e));
      }
      return;
    }
    await openNote(item.path);
  };

  const doAsk = async () => {
    const q = omniQuery().trimStart().replace(/^\?\s*/, "").trim();
    if (!q || asking()) return;
    setAsking(true);
    setAnswer(null);
    setAskedQuestion(q);
    try {
      setAnswer(await api.ask(q));
    } catch (e) {
      setAnswer({ answer: String(e), provider: "lỗi", sources: [] });
    } finally {
      setAsking(false);
    }
  };

  const openWiki = async (target: string) => {
    setOmniOpen(false);
    await openByTarget(target);
  };

  /** Render answer: [[wikilink]] thành link bấm được, còn lại text thuần. */
  const answerParts = () => {
    const a = answer();
    if (!a) return [];
    return a.answer.split(/(\[\[[^\[\]]+?\]\])/g).map((seg) => {
      const m = seg.match(/^\[\[([^\[\]]+?)\]\]$/);
      if (!m) return { text: seg, target: null as string | null };
      const inner = m[1];
      const target = (inner.split("|")[0] ?? inner).split("#")[0].trim();
      const label = inner.includes("|") ? inner.split("|")[1] : inner;
      return { text: label, target };
    });
  };

  const toggleChat = () => {
    const v = !chatOpen();
    setChatOpen(v);
    localStorage.setItem("chatOpen", v ? "1" : "0");
  };

  const toggleRight = () => {
    const v = !rightOpen();
    setRightOpen(v);
    localStorage.setItem("rightOpen", v ? "1" : "0");
  };

  const toggleLeft = () => {
    const v = !leftOpen();
    setLeftOpen(v);
    localStorage.setItem("leftOpen", v ? "1" : "0");
  };

  /** Sync GitHub một chạm: add → commit → push (git CLI chạy trong vault). */
  const gitSync = async () => {
    if (syncBusy()) return;
    setSyncBusy(true);
    say("Đang sync GitHub…");
    try {
      say(await api.gitSync());
    } catch (e) {
      say(String(e));
    } finally {
      setSyncBusy(false);
    }
  };

  /** Agent vừa sửa vault xong: re-index, reload note đang mở nếu nội dung đổi trên đĩa.
   *  Dùng updateContent để GIỮ undo history → Ctrl+Z revert được thay đổi của agent. */
  const vaultChanged = async () => {
    try {
      applyInfo(await api.refresh());
      await reloadFiles();
      const p = currentPath;
      if (p) {
        const content = await api.readNote(p);
        editor.updateContent(content);
        loadPanels(p);
      }
    } catch (e) {
      say(String(e));
    }
  };

  /** Watcher ở Rust báo file đổi trên đĩa từ NGOÀI app (Claude trong terminal, editor
   *  khác, git pull). Cây + canvas luôn refresh; note đang mở chỉ reload khi chính nó
   *  nằm trong danh sách đổi — và reload qua updateContent để Ctrl+Z còn tác dụng. */
  const externalChanged = async (paths: string[]) => {
    try {
      applyInfo(await api.refresh());
      await reloadFiles();
      // Sửa nội dung từ ngoài không đổi tập file → effect không tự nạp lại times.
      void reloadTimes();
    } catch (e) {
      say(String(e));
    }
    const sp = splitPath();
    if (sp && paths.includes(sp) && sp !== currentPath) {
      await api.readNote(sp).then((c) => splitEd?.updateContent(c)).catch(() => {});
    }
    const p = currentPath;
    if (!p || !paths.includes(p)) return;
    try {
      const content = await api.readNote(p);
      editor.updateContent(content);
      if (sp === p) splitEd?.updateContent(content);
      loadPanels(p);
    } catch {
      // note vừa bị xoá/đổi tên bên ngoài — tab sẽ được dọn ở nhịp refresh kế tiếp
    }
  };

  // ---- Vùng chọn → AI ----

  /** Neo một panel nổi kích thước w×h cạnh vùng chọn, không cho tràn ra ngoài cửa sổ. */
  const anchor = (s: SelectionInfo, w: number, h: number) => {
    const left = Math.max(8, Math.min(s.left, window.innerWidth - w - 8));
    const below = s.bottom + 8;
    const top = below + h + 8 < window.innerHeight ? below : Math.max(70, s.top - h - 8);
    return { left: `${left}px`, top: `${top}px` };
  };

  /** Chỉ hiện khi đang xem note: nút nổi khi popover đóng, popover khi mở. */
  // Reading view không sửa được nên cũng không cho "Sửa bằng AI" thay vào đó.
  const canEditSel = () => view() === "editor" && !!current() && mode() !== "reading";
  const fabSel = () => (canEditSel() && !aiOpen() ? sel() : null);
  const popSel = () => (canEditSel() && aiOpen() ? sel() : null);

  const openAi = () => {
    if (!sel()) return;
    setAiError("");
    setAiPrompt("");
    setAiOpen(true);
    queueMicrotask(() => aiInput?.focus());
  };

  /** Nhờ agent viết lại đúng vùng chọn rồi thay tại chỗ (transaction → Ctrl+Z hoàn tác). */
  const runAi = async (instruction: string) => {
    const s = sel();
    if (!s || aiBusy() || !instruction.trim()) return;
    // Nội dung có thể đã đổi trong lúc chờ agent → không thay bừa vào vị trí cũ.
    if (editor.getContent().slice(s.from, s.to) !== s.text) {
      setAiError("Nội dung đã thay đổi — chọn lại đoạn cần sửa");
      return;
    }
    setAiBusy(true);
    setAiError("");
    try {
      const out = await api.agentTransform(s.text, instruction, currentPath);
      setAiOpen(false);
      setAiPrompt("");
      editor.replaceRange(s.from, s.to, out);
      say("Đã sửa vùng chọn bằng AI — Ctrl+Z để hoàn tác");
    } catch (e) {
      setAiError(String(e));
    } finally {
      setAiBusy(false);
    }
  };

  /** Đẩy vùng chọn sang chat Agent — cho yêu cầu phức tạp (cần đọc note khác, tách file…). */
  const sendSelToChat = () => {
    const s = sel();
    if (!s) return;
    setChatSel({ text: s.text, path: currentPath });
    setAiOpen(false);
    if (!chatOpen()) toggleChat();
  };

  /** Mở modal 🕘 lịch sử phiên bản của một note bất kỳ (không nhất thiết đang mở). */
  const openHistoryFor = async (p: string) => {
    setHistPath(p);
    setHistoryOpen(true);
    setRevSel(null);
    setRevContent("");
    try {
      setRevs(await api.noteHistory(p));
    } catch (e) {
      say(String(e));
      setRevs([]);
    }
  };

  const openHistory = () => {
    const p = current();
    if (p) void openHistoryFor(p);
  };

  const pickRev = async (id: number) => {
    setRevSel(id);
    try {
      setRevContent(await api.historyGet(id));
    } catch (e) {
      setRevContent(String(e));
    }
  };

  /** Khôi phục revision: áp vào editor dạng transaction (Ctrl+Z quay lại được) + lưu. */
  const restoreRev = async () => {
    const p = histPath();
    const id = revSel();
    if (!p || id == null) return;
    try {
      const content = await api.historyGet(id);
      // Modal có thể đang xem lịch sử của note khác note đang mở — phải mở nó
      // lên trước, nếu không editor.updateContent sẽ ghi đè nhầm note.
      if (current() !== p) await openNote(p);
      editor.updateContent(content);
      await api.writeNote(p, content);
      applyInfo(await api.refresh());
      loadPanels(p);
      setHistoryOpen(false);
      say("Đã khôi phục phiên bản cũ (Ctrl+Z để quay lại bản trước đó)");
    } catch (e) {
      say(String(e));
    }
  };

  const fmtTs = (ts: number) => {
    const d = new Date(ts * 1000);
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    const time = d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
    return sameDay ? `${time} hôm nay` : `${time} · ${d.toLocaleDateString("vi-VN")}`;
  };

  const openSettings = async () => {
    void loadSkills();
    setSettingsOpen(true);
    try {
      setLlm(await api.getLlmSettings());
    } catch (e) {
      say(String(e));
    }
    // Kiểm tra đăng ký MCP chạy `claude mcp get` (~1s) — không chặn phần trên.
    setMcp(null);
    api.mcpInfo().then(setMcp).catch(() => setMcp(null));
    setPlugin(null);
    api.pluginInfo().then(setPlugin).catch(() => setPlugin(null));
  };

  /** Đăng ký / gỡ MCP server của vault với một agent CLI. */
  const mcpToggle = async (cli: "claude" | "codex") => {
    const registered = cli === "claude" ? mcp()?.claude_registered : mcp()?.codex_registered;
    setMcpBusy(cli);
    try {
      if (registered) {
        await api.mcpUnregister(cli);
        say(`Đã gỡ MCP server khỏi ${cli}`);
      } else {
        await api.mcpRegister(cli);
        say(`Đã đăng ký MCP server "second-brain" với ${cli} — mở phiên ${cli} mới để dùng`);
      }
      setMcp(await api.mcpInfo());
    } catch (e) {
      say(String(e));
    } finally {
      setMcpBusy(null);
    }
  };

  /** Cài / gỡ plugin skill với một agent CLI. */
  const pluginToggle = async (cli: "claude" | "codex") => {
    const installed = cli === "claude" ? plugin()?.claude_installed : plugin()?.codex_installed;
    setPluginBusy(cli);
    try {
      if (installed) {
        await api.pluginUninstall(cli);
        say(`Đã gỡ plugin second-brain khỏi ${cli}`);
      } else {
        await api.pluginInstall(cli);
        say(`Đã cài plugin second-brain vào ${cli} — mở phiên ${cli} mới để nhận skill`);
      }
      setPlugin(await api.pluginInfo());
    } catch (e) {
      say(String(e));
    } finally {
      setPluginBusy(null);
    }
  };

  /**
   * Một nút lo đủ: với mọi CLI có trên máy, đăng ký MCP server rồi cài plugin skill.
   * Bỏ qua phần đã có sẵn nên bấm lại nhiều lần vẫn an toàn.
   */
  const setupAll = async () => {
    setSetupBusy(true);
    const done: string[] = [];
    const failed: string[] = [];
    try {
      for (const cli of ["claude", "codex"] as const) {
        const m = mcp();
        const pl = plugin();
        const hasCli = cli === "claude" ? m?.claude_registered !== null : m?.codex_registered !== null;
        if (!hasCli) continue;
        try {
          const reg = cli === "claude" ? m?.claude_registered : m?.codex_registered;
          if (!reg) await api.mcpRegister(cli);
          const ins = cli === "claude" ? pl?.claude_installed : pl?.codex_installed;
          if (!ins) await api.pluginInstall(cli);
          done.push(cli);
        } catch (e) {
          failed.push(`${cli}: ${String(e)}`);
        }
      }
      setMcp(await api.mcpInfo().catch(() => null));
      setPlugin(await api.pluginInfo().catch(() => null));
      if (failed.length) say(`Lỗi khi cài — ${failed.join(" | ")}`);
      else if (done.length) say(`Đã cài MCP + plugin cho ${done.join(", ")} — mở phiên CLI mới để dùng`);
      else say("Không thấy Claude Code hay Codex trên PATH");
    } finally {
      setSetupBusy(false);
    }
  };

  const choosePref = async (pref: string) => {
    try {
      await api.setLlmPref(pref);
      localStorage.setItem("llmPref", pref);
      setLlm(await api.getLlmSettings());
    } catch (e) {
      say(String(e));
    }
  };

  const runJanitor = async () => {
    setJanitorOpen(true);
    setJanitorBusy(true);
    try {
      setJanitorReport(await api.janitorRun());
      applyInfo(await api.refresh());
    } catch (e) {
      say(String(e));
    } finally {
      setJanitorBusy(false);
    }
  };

  const loadSkills = async () => setSkills(await api.skillsList().catch(() => []));

  const saveSkill = async (s: Skill) => {
    try {
      await api.skillsSave(s);
      await loadSkills();
    } catch (e) {
      say(String(e));
    }
  };

  const addSkill = async () => {
    const rule = newRule().trim();
    if (!rule) return;
    setNewRule("");
    await saveSkill({
      id: "",
      name: "",
      enabled: true,
      autonomy: "propose",
      created: 0,
      last_run: 0,
      rule,
    });
    say("Đã thêm rule — agent sẽ áp dụng ở nhịp chạy tới");
  };

  const removeSkill = async (s: Skill) => {
    askConfirm(
      {
        title: "Xóa rule",
        message: `Xóa rule "${s.name}"?`,
        detail: "Agent sẽ không áp dụng luật này nữa. Muốn giữ lại thì tắt công tắc thay vì xóa.",
        confirmLabel: "Xóa",
      },
      async () => {
        try {
          await api.skillsDelete(s.id);
          await loadSkills();
        } catch (e) {
          say(String(e));
        }
      },
    );
  };

  const runSkillsNow = async () => {
    setSkillBusy(true);
    try {
      await api.skillsRunNow();
      say("Đang chạy rules…");
    } catch (e) {
      setSkillBusy(false);
      say(String(e));
    }
  };

  const janitorAct = async (id: number, apply: boolean) => {

    try {
      // Ghi nốt phần đang gõ TRƯỚC khi janitor đụng vào file: nó có thể đổi tên
      // đúng note đang mở, lúc đó bản nháp trong editor không còn chỗ để về.
      editor.flush();
      if (apply) {
        const res = await api.janitorApply(id);
        say(res.message);
        // Janitor đổi tên / dọn note ngay dưới chân người dùng — tab và
        // bookmark phải đi theo, nếu không chúng ôm một path đã chết.
        if (res.from) {
          retargetTabs(res.from, res.to);
          if (res.to) void retargetBookmark(res.from, res.to);
          else void dropBookmark(res.from);
          if (current() === res.from) {
            currentPath = null;
            if (res.to) {
              await openNote(res.to);
            } else {
              setCurrent(null);
              editor.setContent("");
            }
          }
        }
      } else {
        await api.janitorDismiss(id);
      }
      setJanitorReport(await api.janitorLatest());
      applyInfo(await api.refresh());
      if (current()) loadPanels(current()!);
    } catch (e) {
      say(String(e));
    }
  };

  const saveAnswerAsNote = async () => {
    const a = answer();
    if (!a) return;
    const slug = askedQuestion()
      .replace(/[\\/:*?"<>|#^\[\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
    try {
      const rel = await api.createNote(`QA/${slug}`);
      const srcs = [...new Set(a.sources.map((s) => `- [[${s.path.replace(/\.md$/i, "")}]]`))];
      await api.writeNote(
        rel,
        `# ${askedQuestion()}\n\n${a.answer}\n\n## Nguồn\n${srcs.join("\n")}\n`,
      );
      applyInfo(await api.refresh());
      setOmniOpen(false);
      await openNote(rel);
    } catch (e) {
      say(String(e));
    }
  };

  onMount(() => {
    editor = createEditor({
      parent: editorHost,
      dark: isDark(),
      getNotes: notes,
      onSave: saveCurrent,
      onOpenLink: openByTarget,
      onSelection: (s) => {
        setSel(s);
        if (!s) setAiOpen(false);
      },
      // Dán ảnh xong file mới nằm trong assets/ nhưng cây chưa biết — nạp lại.
      onAssetAdded: () => void reloadFiles(),
      onRenameTitle: (name) => void renameFromTitle(name),
      getPath: () => current(),
    });

    // Khôi phục phiên: đọc store rồi mở lại vault gần nhất (kèm tab + tree state).
    // Tuần tự, không fire-and-forget: applyTab cần editor ở trên đã dựng xong.
    void (async () => {
      await initSession();
      const last = recentVaults()[0];
      if (last) await openVaultAt(last);
    })();

    // CodeMirror lấy màu qua var() nên tự đổi, nhưng cờ dark và diagram mermaid
    // (SVG đã render sẵn) thì phải báo tay.
    createEffect(() => editor.setDark(isDark()));

    // Ghi lại workspace mỗi khi tab hoặc trạng thái tree đổi. autoSave của plugin
    // gộp các lần ghi liên tiếp nên chuyển tab nhanh không đập đĩa.
    createEffect(() => {
      const vault = root();
      const ts = tabs();
      const active = activeId();
      const closed = closedDirs();
      const sort = treeSort();
      const flat = flatView();
      const newNoteDir = lastNoteDir();
      // Cửa sổ note rời chỉ có đúng 1 tab — để nó ghi thì bộ tab của cửa sổ
      // chính bị xóa sạch ngay khi mở.
      if (!vault || restoring() || SOLO_NOTE) return;
      const persisted: PersistedTab[] = ts.map((t) => ({
        kind: t.kind,
        path: t.path,
        pinned: t.pinned,
      }));
      const idx = Math.max(0, ts.findIndex((t) => t.id === active));
      void saveWorkspace(vault, {
        tabs: persisted,
        activeIndex: idx,
        closedDirs: [...closed],
        sort,
        flat,
        newNoteDir,
      });
    });

    // Sort theo thời gian: nạp mtime/ctime từ đĩa mỗi khi tập file trong cây
    // đổi (note mới, đổi tên, dán ảnh…) — gộp các đợt đổi dồn dập bằng debounce.
    // Sort theo tên thì không cần, khỏi walk vault.
    let timesTimer: ReturnType<typeof setTimeout> | undefined;
    createEffect(() => {
      treeFiles();
      const timed = isTimedSort(treeSort());
      clearTimeout(timesTimer);
      if (!root() || !timed) return;
      timesTimer = setTimeout(() => void reloadTimes(), 150);
    });
    onCleanup(() => clearTimeout(timesTimer));
    // File app tự ghi (watcher bỏ qua) → cập nhật mtime tại chỗ cho cây xếp lại.
    onAfterWrite(touchTime);

    // Nạp lại chỉ mục link mỗi khi index đổi: stats được set lại sau mỗi lần
    // applyInfo (note mới, sửa link, watcher…). Gộp các đợt dồn dập bằng debounce.
    let linksTimer: ReturnType<typeof setTimeout> | undefined;
    createEffect(() => {
      stats();
      const vault = root();
      clearTimeout(linksTimer);
      if (!vault) return setLinks([]);
      linksTimer = setTimeout(async () => {
        const rows = await api.linkIndex().catch(() => null);
        if (rows && root() === vault) setLinks(rows);
      }, 250);
    });
    onCleanup(() => clearTimeout(linksTimer));
    onCleanup(() => onAfterWrite(null));

    const unlistenJanitor = listen<JanitorReport>("janitor-report-ready", (e) => {
      setJanitorReport(e.payload);
      setJanitorBadge(true);
    });
    // Nhịp chạy rules xong (do heartbeat hoặc nút "Chạy ngay").
    const unlistenSkill = listen<string>("skill-run-done", (e) => {
      setSkillBusy(false);
      say(e.payload);
      void loadSkills();
    });
    const unlistenVault = listen<{ paths: string[] }>("vault-changed", (e) => {
      void externalChanged(e.payload.paths);
    });
    // .brain/order.json đổi (git pull, MCP, hoặc chính lần ghi của app).
    const unlistenOrder = listen("tree-order-changed", () => void reloadOrder());
    // Hook Stop của Claude Code (phiên trong terminal) vừa kết thúc một lượt.
    const unlistenAgent = listen<{ files: string[] }>("agent-turn", (e) => {
      const files = e.payload.files;
      if (files.length === 0) return;
      const names = files.slice(0, 3).map((f) => f.replace(/^.*\//, "").replace(/\.md$/, ""));
      const more = files.length > 3 ? ` +${files.length - 3}` : "";
      say(`Claude vừa sửa ${files.length} note: ${names.join(", ")}${more} — xem 🕘 để so bản cũ`);
    });
    onCleanup(() => {
      unlistenJanitor.then((f) => f());
      unlistenSkill.then((f) => f());
      unlistenVault.then((f) => f());
      unlistenOrder.then((f) => f());
      unlistenAgent.then((f) => f());
    });

    // Khôi phục lựa chọn LLM provider.
    const pref = localStorage.getItem("llmPref");
    if (pref) api.setLlmPref(pref).catch(() => {});

    const onKey = (e: KeyboardEvent) => {
      // Vùng chọn nhiều ở sidebar: Esc bỏ chọn, Delete xóa cả nhóm — trừ khi đang
      // gõ ở ô nhập / editor (Delete khi đó là xóa chữ).
      const el = document.activeElement as HTMLElement | null;
      const typing =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || !!el?.isContentEditable;
      if (selected().size && !typing && !e.ctrlKey && !e.altKey) {
        if (e.key === "Escape") {
          clearSelection();
          return;
        }
        if (e.key === "Delete") {
          const sel = selection();
          if (sel.length) {
            e.preventDefault();
            trashMany(sel);
            return;
          }
        }
      }
      if ((e.ctrlKey || e.metaKey) && ["k", "o", "p"].includes(e.key.toLowerCase())) {
        e.preventDefault();
        setOmniOpen(true);
        setOmniQuery("");
        setAnswer(null);
        queueMicrotask(() => omniInput?.focus());
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "g") {
        // Đang mở canvas thì Ctrl+G là "nhóm item đang chọn" (canvas.tsx tự xử
        // lý) — nhường phím, không bật graph view. Hai listener cùng nằm trên
        // window nên nếu không nhường ở đây thì cả hai cùng chạy.
        if (view() === "canvas") return;
        e.preventDefault();
        toggleGraph();
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === "Backslash") {
        // Ctrl+\ thu gọn/mở sidebar trái. Trong terminal thì nhường: đó là ^\ (SIGQUIT).
        if (el?.closest(".xterm")) return;
        e.preventDefault();
        toggleLeft();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        editor.flush();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        newNote();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "t") {
        e.preventDefault();
        newTab();
      } else if (
        e.altKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !typing &&
        (e.key === "ArrowUp" || e.key === "ArrowDown")
      ) {
        // Trong editor Alt+↑/↓ là "dời dòng" của CodeMirror — chỉ bắt khi không gõ.
        if (nudgeActive(e.key === "ArrowUp" ? -1 : 1)) e.preventDefault();
      } else if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        void go(e.key === "ArrowLeft" ? -1 : 1);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "w") {
        e.preventDefault();
        if (!activeTab()?.pinned) closeTab(activeId());
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") {
        // Obsidian: Ctrl+E lật giữa chế độ sửa và Reading view.
        if (view() !== "editor" || !current()) return;
        e.preventDefault();
        toggleReading();
      } else if ((e.ctrlKey || e.metaKey) && ["f", "h"].includes(e.key.toLowerCase())) {
        // CodeMirror đã bắt Ctrl+F khi con trỏ trong editor; nhánh này để bấm từ
        // chỗ khác (vừa bấm menu, vừa click sidebar…) vẫn mở được panel tìm.
        const el = document.activeElement;
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
        if (view() !== "editor" || !current()) return;
        e.preventDefault();
        editor.openFind(e.key.toLowerCase() === "h");
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        openAi();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "`") {
        e.preventDefault();
        setTermVisible((v) => !v);
      } else if (e.key === "Escape") {
        setAiOpen(false);
        setOmniOpen(false);
        setPromptCfg(null);
        setSettingsOpen(false);
        setJanitorOpen(false);
        setHistoryOpen(false);
        setFolderPick(null);
        setConfirmCfg(null);
      }
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => {
      window.removeEventListener("keydown", onKey);
      editor.destroy();
    });
  });

  return (
    <div
      class="app"
      classList={{ "chat-open": chatOpen(), "right-closed": !rightOpen(), "left-closed": !leftOpen() }}
      // Đóng sidebar = cột rộng 0 (không display:none: các panel xếp cột tự động
      // theo thứ tự, bỏ sidebar ra là main nhảy sang cột của nó). Độ rộng đã kéo vẫn giữ.
      style={{
        "--sidebar-w": leftOpen() ? `${sideWidth.get()}px` : "0px",
        "--chat-w": `${chatWidth.get()}px`,
      }}
    >
      <nav class="ribbon">
        <button title="Tìm hoặc tạo note (Ctrl+K / Ctrl+O)" onClick={() => { setOmniOpen(true); setOmniQuery(""); setAnswer(null); queueMicrotask(() => omniInput?.focus()); }}><IconSearch /></button>
        <button title="Hỏi đáp vault" onClick={() => { setOmniOpen(true); setOmniQuery("? "); setAnswer(null); queueMicrotask(() => omniInput?.focus()); }}><IconAsk /></button>
        <button title="Graph view (Ctrl+G)" classList={{ active: view() === "graph" }} onClick={toggleGraph}><IconGraph /></button>
        <button title="Daily note hôm nay" onClick={openDaily}><IconDaily /></button>
        <button title="Canvas mới" onClick={newCanvas}><IconCanvas /></button>
        <button title="Janitor: lint & dọn dẹp" onClick={runJanitor}><IconJanitor /></button>
        <button title="Sync GitHub: add → commit → push" disabled={syncBusy()} onClick={gitSync}><IconSync /></button>
        <button title="Chat với agent (sửa nội dung, format, cấu trúc vault)" classList={{ active: chatOpen() }} onClick={toggleChat}><IconAgent /></button>
        <button title="Terminal chạy claude (Ctrl+`)" classList={{ active: termVisible() }} onClick={() => setTermVisible((v) => !v)}><IconTerminal /></button>
        <div class="ribbon-spacer" />
        <button
          title={`Theme: ${theme() === "dark" ? "tối" : "sáng"} — bấm để đổi`}
          onClick={toggleTheme}
        >
          {theme() === "dark" ? <IconDark /> : <IconLight />}
        </button>
        <button title="Vault: chuyển hoặc mở thư mục khác" onClick={() => setVaultOpen(true)}><IconVault /></button>
        <button title="Settings" onClick={openSettings}><IconSettings /></button>
      </nav>

      {/* Thanh kéo đặt thẳng trong .app (không nằm trong panel): panel có
          overflow:hidden sẽ cắt mất nửa thanh và vạch màu. CSS canh vị trí theo
          --sidebar-w / --chat-w. */}
      <Show when={leftOpen()}>
        <PanelResizer edge="right" width={sideWidth} label="sidebar" />
      </Show>
      <Show when={chatOpen()}>
        <PanelResizer edge="left" width={chatWidth} label="panel Agent" />
      </Show>

      <aside class="sidebar">
        {/* Nút chuyển vault nằm ngay đầu sidebar: icon Library dưới ribbon quá kín,
            người dùng không tìm ra. Ở đây nó mang luôn tên vault đang mở. */}
        <button
          class="vault-switch"
          title={root() ? `Vault: ${root()} — bấm để chuyển vault khác` : "Bấm để chọn thư mục vault"}
          onClick={() => setVaultOpen(true)}
        >
          <IconVault class="vault-switch-icon" />
          <span class="vault-switch-name">
            {root() ? vaultName(root()!) : "Chọn vault…"}
          </span>
          <IconVaultSwitch class="vault-switch-arrow" />
        </button>
        <div class="sidebar-head">
          <button
            title={`Note mới trong ${newNoteDir() ? `"${newNoteDir()}"` : "gốc vault"} (Ctrl+N)`}
            onClick={newNote}
          >
            <IconNewNote />
          </button>
          <button title="Folder mới" onClick={newFolder}><IconNewFolder /></button>
          <button
            title="Re-index"
            onClick={async () => {
              applyInfo(await api.refresh());
              await reloadFiles();
              say(`Re-indexed (${stats()?.index_ms}ms)`);
            }}
          >
            <IconReindex />
          </button>
          <button
            title={`Sắp xếp: ${TREE_SORTS.find((s) => s.value === treeSort())?.label}`}
            classList={{ "is-active": treeSort() !== "name-asc" }}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setCtxMenu({ x: r.left, y: r.bottom + 4, items: sortMenu() });
            }}
          >
            <IconSort />
          </button>
          <button
            title={flatView() ? "Xem dạng cây thư mục" : "Xem dạng danh sách phẳng (mọi note, không folder)"}
            classList={{ "is-active": flatView() }}
            onClick={() => {
              clearSelection();
              setFlatView(!flatView());
            }}
          >
            {flatView() ? <IconTree /> : <IconFlatList />}
          </button>
          <Show when={!flatView()}>
            <button
              title={allCollapsed() ? "Bung tất cả folder" : "Thu gọn tất cả folder"}
              onClick={toggleCollapseAll}
            >
              <IconCollapseAll />
            </button>
          </Show>
        </div>
        <Show when={root()} fallback={<div class="tree-empty">Chưa mở vault</div>}>
          <div class="tree-scroll" data-drag-scroll>
            <Show when={bookmarks().length > 0}>
              <details class="bookmarks" open={bmOpen()} onToggle={(e) => setBmOpen(e.currentTarget.open)}>
                <summary class="tree-dir">
                  <IconDirArrow class="tree-dir-arrow" />
                  Bookmark
                </summary>
                <div class="tree-indent">
                  <For each={bookmarks()}>
                    {(b) => (
                      <div
                        class="tree-file"
                        classList={{ active: activePath() === b.path }}
                        onClick={(e) =>
                          e.ctrlKey ? void openInNewTab(b.path) : void openByPath(b.path)
                        }
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openCtx(e, fileMenu(b.path));
                        }}
                        title={b.path}
                      >
                        {b.title}
                      </div>
                    )}
                  </For>
                </div>
              </details>
            </Show>
            <Tree
              notes={treeFiles()}
              dirs={dirs()}
              filter={""}
              current={activePath()}
              editing={treeEditing()}
              closedDirs={closedDirs()}
              sort={treeSort()}
              times={fileTimes()}
              flat={flatView()}
              selected={selected()}
              anchor={selAnchor() ?? activePath()}
              onSelect={(ps) => setSelected(new Set(ps))}
              onOpen={(p) => {
                // Bấm thường: bỏ vùng chọn, file này thành neo cho Shift+click kế tiếp.
                clearSelection();
                setSelAnchor(p);
                void openByPath(p);
              }}
              onOpenNewTab={(p) => {
                clearSelection();
                setSelAnchor(p);
                void openInNewTab(p);
              }}
              onRename={finishTreeRename}
              onToggleDir={toggleDir}
              onContextNote={fileContext}
              relations={relationsOf}
              order={treeOrder()}
              onApi={(a) => (treeApi = a)}
              onContextDir={(e, p) => openCtx(e, dirMenu(p))}
              onContextRoot={(e) => openCtx(e, rootMenu())}
            />
          </div>
        </Show>
      </aside>

      <main class="main">
        <div class="tabbar">
          <button
            class="tab-add"
            title={leftOpen() ? "Thu gọn sidebar trái (Ctrl+\\)" : "Mở sidebar trái (Ctrl+\\)"}
            onClick={toggleLeft}
          >
            {leftOpen() ? <IconSidebarClose /> : <IconSidebarOpen />}
          </button>
          <For each={tabs()}>
            {(t) => (
              <div
                class="tab"
                classList={{ active: t.id === activeId(), pinned: t.pinned }}
                onClick={() => switchTab(t.id)}
                onAuxClick={(e) => e.button === 1 && !t.pinned && closeTab(t.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openCtx(e, tabMenu(t));
                }}
                title={t.path ?? "Tab trống"}
              >
                <Show when={t.pinned}>
                  <IconPin class="tab-pin" />
                </Show>
                <TabIcon kind={t.kind} />
                <span class="tab-label">{tabTitle(t)}</span>
                <button
                  class="tab-close"
                  title="Đóng tab (Ctrl+W)"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(t.id);
                  }}
                >
                  <IconClose />
                </button>
              </div>
            )}
          </For>
          <button class="tab-add" title="Tab mới (Ctrl+T)" onClick={newTab}><IconAdd /></button>
          <div class="tabbar-spacer" />
          <button
            class="tab-add"
            title={rightOpen() ? "Đóng panel phải (backlinks)" : "Mở panel phải (backlinks)"}
            onClick={toggleRight}
          >
            {rightOpen() ? <IconPanelClose /> : <IconPanelOpen />}
          </button>
        </div>
        <div class="panes" classList={{ down: splitDir() === "down" }}>
          <div class="pane">
            <div class="note-header">
              <button
                class="nav-btn"
                title="Quay lại (Alt+←)"
                disabled={!canBack()}
                onClick={() => void go(-1)}
              >
                <IconBack />
              </button>
              <button
                class="nav-btn"
                title="Đi tới (Alt+→)"
                disabled={!canForward()}
                onClick={() => void go(1)}
              >
                <IconForward />
              </button>
              <span class="note-path">
                <Show when={view() === "graph"}>
                  <IconGraph />
                </Show>
                <Show when={view() === "canvas"}>
                  <IconCanvas />
                </Show>
                <Show when={view() === "image"}>
                  <IconImage />
                </Show>
                <Show
                  when={activePath() && view() !== "graph"}
                  fallback={view() === "graph" ? "Graph view" : ""}
                >
                  {/* Breadcrumb kiểu Obsidian: bấm thư mục để nhảy tới nó trong sidebar. */}
                  <Crumbs
                    path={activePath()!}
                    onOpenDir={(d) => revealDirInTree(d)}
                    onOpenFile={() => revealInTree(activePath()!)}
                  />
                </Show>
              </span>
              <Show when={view() === "editor" && current()}>
                <button
                  title={mode() === "reading" ? "Về chế độ sửa (Ctrl+E)" : "Reading view (Ctrl+E)"}
                  classList={{ active: mode() === "reading" }}
                  onClick={toggleReading}
                >
                  {mode() === "reading" ? <IconSource /> : <IconReading />}
                </button>
                <button title="Lịch sử phiên bản (mọi thay đổi của bạn & AI)" onClick={openHistory}><IconHistory /></button>
                <button
                  title="Thêm hành động"
                  onClick={(e) => openMenuAt(e, noteMenu(current()!))}
                >
                  <IconMore />
                </button>
              </Show>
              <Show when={view() === "image" && imagePath()}>
                <button title="Đổi tên / di chuyển" onClick={() => moveFileTo(imagePath()!)}><IconRename /></button>
                <button
                  title="Thêm hành động"
                  onClick={(e) => openMenuAt(e, fileMenu(imagePath()!))}
                >
                  <IconMore />
                </button>
              </Show>
              <Show when={view() === "canvas" && canvasPath()}>
                <button
                  title="Thêm hành động"
                  onClick={(e) => openMenuAt(e, fileMenu(canvasPath()!))}
                >
                  <IconMore />
                </button>
              </Show>
            </div>
            <div
              class="editor-host"
              ref={editorHost}
              style={{ display: view() === "editor" && current() ? "block" : "none" }}
            />
            <Show when={view() === "editor" && !current()}>
              <div class="empty-state">
                <h2>Second Brain</h2>
                <p>
                  {root()
                    ? "Chọn note bên trái, hoặc Ctrl+K để tìm / tạo."
                    : "Mở một vault (thư mục chứa file .md) để bắt đầu."}
                </p>
                <Show when={!root()}>
                  <Show when={recentVaults().length > 0}>
                    <div class="recent-title">Vault gần đây</div>
                    <VaultList />
                  </Show>
                  <button class="vault-browse" onClick={pickVault}>
                    Chọn thư mục khác…
                  </button>
                </Show>
                <p class="hint">
                  Ctrl+K tìm/tạo · ? hỏi đáp · Ctrl+G graph · daily note · [[ autocomplete · Ctrl+Click mở link
                </p>
              </div>
            </Show>
            <Show when={view() === "graph"}>
              <GraphView onOpen={openNote} />
            </Show>
            <Show when={view() === "image" && imagePath()} keyed>
              {(p) => <ImageView path={p as string} />}
            </Show>
            <Show when={view() === "canvas" && canvasPath()} keyed>
              {(p) => (
                <CanvasView
                  path={p as string}
                  getNotes={notes}
                  onOpenNote={openNote}
                  requestNotePick={openNotePicker}
                />
              )}
            </Show>
            {/* Obsidian "Backlinks in document": danh sách backlink ngay dưới nội dung note. */}
            <Show when={view() === "editor" && current() && docBacklinks()}>
              <div class="doc-backlinks">
                <div class="doc-backlinks-head">Backlinks ({backlinks().length})</div>
                <Show when={backlinks().length === 0}>
                  <div class="tree-empty">Chưa có note nào link tới đây</div>
                </Show>
                <For each={backlinks()}>
                  {(b) => (
                    <div class="backlink" onClick={() => openNote(b.src_path)} title={b.src_path}>
                      <div class="backlink-title">{b.src_title}</div>
                      <div class="backlink-path">{b.src_path}</div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>

          <Show when={splitPath()}>
            <SplitPane
              path={splitPath()!}
              dir={splitDir()}
              dark={isDark()}
              getNotes={notes}
              onSave={(p, c) => void saveSplit(p, c)}
              onOpenLink={(t) => void openInSplit(t)}
              onMenu={(e, p) => openMenuAt(e, noteMenu(p, true))}
              onOpenDir={(d) => revealDirInTree(d)}
              onClose={closeSplit}
              onReady={(h) => (splitEd = h)}
            />
          </Show>
        </div>
        {/* Chỉ dựng khi mở lần đầu; sau đó giữ nguyên (ẩn bằng CSS) để không giết phiên PTY. */}
        <Show when={termMounted()}>
          <TermPanel visible={termVisible()} onClose={() => setTermVisible(false)} />
        </Show>
        <Show when={settingsOpen()}>
          <div class="settings-page">
            <div class="settings-page-head">
              <span class="settings-page-title">Settings</span>
              <button
                class="settings-page-close"
                title="Đóng (Esc)"
                onClick={() => setSettingsOpen(false)}
              >
                <IconClose />
              </button>
            </div>
            <div class="settings-page-body">
              <div class="settings-section">Giao diện</div>
              <div class="theme-choices">
                <For
                  each={
                    [
                      { v: "system", label: "Theo hệ thống", icon: IconSystemTheme },
                      { v: "light", label: "Sáng", icon: IconLight },
                      { v: "dark", label: "Tối", icon: IconDark },
                    ] as { v: ThemePref; label: string; icon: typeof IconLight }[]
                  }
                >
                  {(opt) => (
                    <button
                      class="theme-choice"
                      classList={{ active: themePref() === opt.v }}
                      onClick={() => setThemePref(opt.v)}
                    >
                      <opt.icon />
                      <span>{opt.label}</span>
                    </button>
                  )}
                </For>
              </div>
              <div class="settings-section">LLM cho hỏi đáp & reasoning search</div>
              <For
                each={[
                  { v: "auto", label: "Tự động (ưu tiên Claude)" },
                  { v: "claude", label: "Claude Code CLI" },
                  { v: "codex", label: "Codex CLI" },
                ]}
              >
                {(opt) => (
                  <label
                    class="settings-option"
                    classList={{
                      disabled:
                        (opt.v === "claude" && llm() ? !llm()!.claude_ok : false) ||
                        (opt.v === "codex" && llm() ? !llm()!.codex_ok : false),
                    }}
                  >
                    <input
                      type="radio"
                      name="llm"
                      checked={llm()?.pref === opt.v || (!llm()?.pref && opt.v === "auto")}
                      onChange={() => choosePref(opt.v)}
                    />
                    <span class="settings-label">{opt.label}</span>
                    <span
                      class="settings-state"
                      classList={{
                        ok: (opt.v === "claude" && !!llm()?.claude_ok) || (opt.v === "codex" && !!llm()?.codex_ok),
                        missing:
                          (opt.v === "claude" && llm() != null && !llm()!.claude_ok) ||
                          (opt.v === "codex" && llm() != null && !llm()!.codex_ok),
                      }}
                    >
                      {opt.v === "claude" && (llm()?.claude_ok ? <><IconOk /> có sẵn</> : <><IconClose /> không thấy trên PATH</>)}
                      {opt.v === "codex" && (llm()?.codex_ok ? <><IconOk /> có sẵn</> : <><IconClose /> không thấy trên PATH</>)}
                    </span>
                  </label>
                )}
              </For>
              <div class="settings-active">
                Đang dùng: <b>{llm()?.active ?? "không có provider nào"}</b>
              </div>

              <div class="settings-section">Rules — agent tự chạy mỗi giờ</div>
              <div class="settings-hint">
                Viết luật bằng tiếng Việt, agent soi những note vừa thay đổi và đề xuất
                việc trong <b>báo cáo janitor</b> (di chuyển vào thư mục, gắn tag). Nói luật
                trong khung chat cũng được — nó tự lưu xuống đây.
              </div>
              <div class="rules">
                <For each={skills()}>
                  {(sk) => (
                    <div class="rule-row" classList={{ off: !sk.enabled }}>
                      <label class="rule-toggle" title={sk.enabled ? "Đang bật" : "Đang tắt"}>
                        <input
                          type="checkbox"
                          checked={sk.enabled}
                          onChange={(e) =>
                            void saveSkill({ ...sk, enabled: e.currentTarget.checked })
                          }
                        />
                      </label>
                      <div class="rule-body">
                        <textarea
                          class="rule-text"
                          rows={2}
                          value={sk.rule}
                          // Lưu khi rời ô: gõ tới đâu ghi file tới đó thì mỗi phím một lần I/O.
                          onBlur={(e) => {
                            const rule = e.currentTarget.value.trim();
                            if (rule && rule !== sk.rule) void saveSkill({ ...sk, rule });
                          }}
                        />
                        <div class="rule-meta">
                          <select
                            value={sk.autonomy}
                            onChange={(e) =>
                              void saveSkill({ ...sk, autonomy: e.currentTarget.value })
                            }
                          >
                            <option value="propose">Chờ tôi duyệt</option>
                            <option value="auto">Tự làm luôn</option>
                          </select>
                          <span class="rule-when">
                            {sk.last_run ? `chạy ${fmtAgo(sk.last_run)}` : "chưa chạy lần nào"}
                          </span>
                        </div>
                      </div>
                      <button class="rule-del" title="Xóa rule" onClick={() => removeSkill(sk)}>
                        <IconTrash />
                      </button>
                    </div>
                  )}
                </For>
                <Show when={skills().length === 0}>
                  <div class="tree-empty">Chưa có rule nào.</div>
                </Show>
                <textarea
                  class="rule-text"
                  rows={2}
                  placeholder="Ví dụ: Các note tôi ghi về spec thì đưa vào folder Daily"
                  value={newRule()}
                  onInput={(e) => setNewRule(e.currentTarget.value)}
                />
                <div class="rule-actions">
                  <button class="settings-primary" disabled={!newRule().trim()} onClick={addSkill}>
                    Thêm rule
                  </button>
                  <button disabled={skillBusy() || skills().length === 0} onClick={runSkillsNow}>
                    {skillBusy() ? "Đang chạy…" : "Chạy ngay"}
                  </button>
                </div>
              </div>

              <div class="settings-section">Agent ngoài — Claude Code / Codex</div>
              <div class="settings-hint">
                Một nút lo đủ cho mọi CLI có trên máy: <b>MCP server</b> (công cụ thao tác
                vault) và <b>plugin skill</b> (dạy agent quy ước của vault). Bấm lại lúc nào
                cũng được — phần đã có sẵn sẽ bỏ qua. Mở phiên CLI mới để nhận.
              </div>
              <button
                class="settings-primary"
                disabled={setupBusy() || mcpBusy() !== null || pluginBusy() !== null}
                onClick={setupAll}
              >
                {setupBusy() ? "Đang cài…" : "Cài đặt tất cả"}
              </button>

              <div class="settings-section">MCP server — cho agent ngoài thao tác vault</div>
              <div class="settings-hint">
                Claude Code / Codex chạy ở bất kỳ thư mục nào cũng tìm, đọc, sửa, đổi tên (tự
                rewrite wikilink), chạy janitor… trên vault này qua tool có cấu trúc. Terminal
                và chat agent trong app đã được cắm sẵn.
              </div>
              <Show
                when={mcp()}
                fallback={<div class="settings-active">Đang kiểm tra trạng thái đăng ký…</div>}
              >
                {(m) => (
                  <>
                    <For
                      each={[
                        { cli: "claude" as const, label: "Claude Code CLI", reg: m().claude_registered },
                        { cli: "codex" as const, label: "Codex CLI", reg: m().codex_registered },
                      ]}
                    >
                      {(row) => (
                        <div class="settings-option mcp-row" classList={{ disabled: row.reg === null }}>
                          <span class="settings-label">{row.label}</span>
                          <span
                            class="settings-state"
                            classList={{ ok: row.reg === true, missing: row.reg === null }}
                          >
                            {row.reg === null ? (
                              <><IconClose /> không thấy trên PATH</>
                            ) : row.reg ? (
                              <><IconOk /> đã đăng ký</>
                            ) : (
                              "chưa đăng ký"
                            )}
                          </span>
                          <button
                            class="mcp-btn"
                            disabled={row.reg === null || mcpBusy() !== null}
                            onClick={() => mcpToggle(row.cli)}
                          >
                            {mcpBusy() === row.cli ? "…" : row.reg ? "Gỡ" : "Đăng ký"}
                          </button>
                        </div>
                      )}
                    </For>
                    <button class="mcp-manual-toggle" onClick={() => setMcpShowManual(!mcpShowManual())}>
                      {mcpShowManual() ? "Ẩn" : "Hiện"} lệnh đăng ký tay / config cho client khác
                    </button>
                    <Show when={mcpShowManual()}>
                      <For
                        each={[
                          { title: "Claude Code", text: m().claude_cmd },
                          { title: "Codex", text: m().codex_cmd },
                          { title: "JSON (Cursor, Claude Desktop…)", text: m().json_config },
                        ]}
                      >
                        {(snip) => (
                          <div class="mcp-snippet">
                            <div class="mcp-snippet-head">
                              <span>{snip.title}</span>
                              <button title="Copy" onClick={() => copyText(snip.text, "cấu hình MCP")}>
                                <IconCopy />
                              </button>
                            </div>
                            <pre>{snip.text}</pre>
                          </div>
                        )}
                      </For>
                    </Show>
                  </>
                )}
              </Show>

              <div class="settings-section">Plugin skill — dạy agent dùng vault cho đúng</div>
              <div class="settings-hint">
                Chỉ có tool thì agent vẫn đoán sai quy ước: path tương đối, wikilink theo tên
                file, đổi tên phải dùng <code>rename_note</code> để không gãy link… Plugin
                đóng gói phần đó thành skill và cài qua chính marketplace của từng CLI.
              </div>
              <Show
                when={plugin()}
                fallback={<div class="settings-active">Đang kiểm tra trạng thái cài…</div>}
              >
                {(p) => (
                  <>
                    <For
                      each={[
                        { cli: "claude" as const, label: "Claude Code CLI", ins: p().claude_installed },
                        { cli: "codex" as const, label: "Codex CLI", ins: p().codex_installed },
                      ]}
                    >
                      {(row) => (
                        <div class="settings-option mcp-row" classList={{ disabled: row.ins === null }}>
                          <span class="settings-label">{row.label}</span>
                          <span
                            class="settings-state"
                            classList={{ ok: row.ins === true, missing: row.ins === null }}
                          >
                            {row.ins === null ? (
                              <><IconClose /> không thấy trên PATH</>
                            ) : row.ins ? (
                              <><IconOk /> đã cài</>
                            ) : (
                              "chưa cài"
                            )}
                          </span>
                          <button
                            class="mcp-btn"
                            disabled={row.ins === null || pluginBusy() !== null}
                            onClick={() => pluginToggle(row.cli)}
                          >
                            {pluginBusy() === row.cli ? "…" : row.ins ? "Gỡ" : "Cài"}
                          </button>
                        </div>
                      )}
                    </For>
                    <div class="plugin-skills">
                      <For each={p().skills}>
                        {(sk) => (
                          <div class="plugin-skill">
                            <code>{sk.name}</code>
                            <span>{sk.description}</span>
                          </div>
                        )}
                      </For>
                    </div>
                    <button
                      class="mcp-manual-toggle"
                      onClick={() => setPluginShowManual(!pluginShowManual())}
                    >
                      {pluginShowManual() ? "Ẩn" : "Hiện"} lệnh cài tay
                    </button>
                    <Show when={pluginShowManual()}>
                      <For
                        each={[
                          { title: "Claude Code", text: p().claude_cmds.join("\n") },
                          { title: "Codex", text: p().codex_cmds.join("\n") },
                        ]}
                      >
                        {(snip) => (
                          <div class="mcp-snippet">
                            <div class="mcp-snippet-head">
                              <span>{snip.title}</span>
                              <button title="Copy" onClick={() => copyText(snip.text, "lệnh cài plugin")}>
                                <IconCopy />
                              </button>
                            </div>
                            <pre>{snip.text}</pre>
                          </div>
                        )}
                      </For>
                    </Show>
                  </>
                )}
              </Show>
            </div>
          </div>
        </Show>
      </main>

      <aside class="rightbar">
        <div class="panel-title" data-panel="backlinks">
          {view() === "image" ? "Dùng trong" : "Backlinks"} ({backlinks().length})
        </div>
        <For each={backlinks()}>
          {(b) => (
            <div class="backlink" onClick={() => openNote(b.src_path)} title={b.src_path}>
              <div class="backlink-title">{b.src_title}</div>
              <div class="backlink-path">{b.src_path}</div>
            </div>
          )}
        </For>
        <Show when={activePath() && backlinks().length === 0}>
          <div class="tree-empty">
            {view() === "image"
              ? "Chưa note nào nhúng ảnh này"
              : "Chưa có note nào link tới đây"}
          </div>
        </Show>

        <Show when={mentions().length > 0}>
          <div class="panel-title" data-panel="mentions">Nhắc tới chưa link ({mentions().length})</div>
          <For each={mentions()}>
            {(m) => (
              <div class="backlink" onClick={() => openNote(m.path)} title={m.path}>
                <div class="backlink-title">{m.title}</div>
                <div class="backlink-path">{m.snippet.replace(/[»«]/g, "")}</div>
              </div>
            )}
          </For>
        </Show>

        <Show when={related().length > 0}>
          <div class="panel-title" data-panel="related">Liên quan</div>
          <For each={related()}>
            {(r) => (
              <div class="backlink" onClick={() => openNote(r.path)} title={r.path}>
                <div class="backlink-title">{r.title}</div>
                <div class="backlink-path">{r.reason || r.path}</div>
              </div>
            )}
          </For>
        </Show>
      </aside>

      {/* Vùng chọn trong note → nút nổi "Sửa bằng AI" (Ctrl+Shift+L) */}
      <Show when={fabSel()}>
        {(s) => (
          <button class="sel-fab" style={anchor(s(), 210, 30)} onClick={openAi}>
            <IconAi /> Sửa bằng AI <span class="sel-kbd">Ctrl+Shift+L</span>
          </button>
        )}
      </Show>

      <Show when={popSel()}>
        {(s) => (
          <div class="sel-pop" style={anchor(s(), 360, 190)}>
            <div class="sel-pop-head">
              <span><IconAi /> Sửa {s().text.length} ký tự đã chọn</span>
              <button title="Đóng (Esc)" onClick={() => setAiOpen(false)}>
                <IconClose />
              </button>
            </div>
            <input
              ref={aiInput}
              placeholder="VD: format thành table markdown"
              value={aiPrompt()}
              disabled={aiBusy()}
              onInput={(e) => setAiPrompt(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  runAi(aiPrompt());
                }
              }}
            />
            <div class="sel-pop-actions">
              <For each={SELECTION_ACTIONS}>
                {(a) => (
                  <button class="sel-chip" disabled={aiBusy()} onClick={() => runAi(a.prompt)}>
                    <a.icon />
                    {a.label}
                  </button>
                )}
              </For>
            </div>
            <div class="sel-pop-foot">
              <Show
                when={aiBusy()}
                fallback={<span class="sel-hint">Enter để chạy · thay tại chỗ, Ctrl+Z hoàn tác</span>}
              >
                <span class="sel-hint">
                  <span class="chat-spinner" /> agent đang viết lại…
                </span>
              </Show>
              <button class="sel-tochat" disabled={aiBusy()} onClick={sendSelToChat}>
                <IconSend /> Gửi vào chat Agent
              </button>
            </div>
            <Show when={aiError()}>
              <div class="sel-error">{aiError()}</div>
            </Show>
          </div>
        )}
      </Show>

      <ChatPanel
        visible={chatOpen()}
        currentPath={current()}
        selection={chatSel()}
        onClearSelection={() => setChatSel(null)}
        onVaultChanged={vaultChanged}
        onClose={toggleChat}
        onOpenNote={(p) => void openByPath(p)}
      />

      <footer class="statusbar">
        <span>{status()}</span>
        <span class="spacer" />
        <Show when={janitorBadge()}>
          <span
            class="janitor-badge"
            onClick={() => {
              setJanitorBadge(false);
              setJanitorOpen(true);
            }}
          >
            <IconJanitor /> báo cáo mới
          </span>
        </Show>
        <Show when={stats()}>
          <span>
            {stats()!.notes} notes · {stats()!.links} links
            <Show when={stats()!.broken > 0}>
              <span class="broken"> · {stats()!.broken} gãy</span>
            </Show>
          </span>
        </Show>
      </footer>

      <Show when={omniOpen()}>
        <div class="overlay" onClick={() => setOmniOpen(false)}>
          <div class="omnibar" onClick={(e) => e.stopPropagation()}>
            <input
              ref={omniInput}
              placeholder="Tìm note hoặc nội dung… (bắt đầu bằng ? để hỏi đáp)"
              value={omniQuery()}
              onInput={(e) => setOmniQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (isAskMode()) {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    doAsk();
                  }
                  return;
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setOmniSel((s) => Math.min(s + 1, omniItems().length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setOmniSel((s) => Math.max(s - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  omniPick(omniSel());
                }
              }}
            />
            <Show when={!isAskMode()}>
              <div class="omni-results">
                <For each={omniItems()}>
                  {(item, i) => (
                    <div
                      class="omni-item"
                      classList={{ selected: i() === omniSel() }}
                      onMouseEnter={() => setOmniSel(i())}
                      onClick={() => omniPick(i())}
                    >
                      <div class="omni-label">{item.label}</div>
                      <div class="omni-sub">{item.sub}</div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
            <Show when={isAskMode()}>
              <div class="ask-panel">
                <Show when={!answer() && !asking()}>
                  <div class="ask-hint">
                    Enter để hỏi — Claude sẽ suy luận, tìm trong vault và trả lời kèm nguồn.
                  </div>
                </Show>
                <Show when={asking()}>
                  <div class="ask-hint">Đang suy luận & tìm kiếm… (vài chục giây)</div>
                </Show>
                <Show when={answer()}>
                  <div class="ask-answer">
                    <For each={answerParts()}>
                      {(part) =>
                        part.target ? (
                          <a class="ask-link" onClick={() => openWiki(part.target!)}>
                            {part.text}
                          </a>
                        ) : (
                          <span>{part.text}</span>
                        )
                      }
                    </For>
                  </div>
                  <Show when={answer()!.sources.length > 0}>
                    <div class="ask-sources">
                      <span class="ask-provider">via {answer()!.provider} · nguồn:</span>
                      <For each={[...new Set(answer()!.sources.map((s) => s.path))]}>
                        {(p) => (
                          <a class="ask-link" onClick={() => { setOmniOpen(false); openNote(p); }}>
                            {p}
                          </a>
                        )}
                      </For>
                      <button class="ask-save" onClick={saveAnswerAsNote}>
                        Lưu thành note
                      </button>
                    </div>
                  </Show>
                </Show>
              </div>
            </Show>
          </div>
        </div>
      </Show>

      <Show when={vaultOpen()}>
        <div class="overlay" onClick={() => setVaultOpen(false)}>
          <div class="prompt-modal settings-modal" onClick={(e) => e.stopPropagation()}>
            <div class="prompt-title">Vault</div>
            <div class="settings-body">
              <Show when={root()}>
                <div class="vault-current" title={root()!}>
                  Đang mở: <b>{vaultName(root()!)}</b> — {root()}
                </div>
              </Show>
              <Show
                when={recentVaults().length > 0}
                fallback={<div class="recent-empty">Chưa mở vault nào.</div>}
              >
                <VaultList />
              </Show>
              <button class="vault-browse" onClick={pickVault}>
                Chọn thư mục khác…
              </button>
            </div>
          </div>
        </div>
      </Show>

      <Show when={janitorOpen()}>
        <div class="overlay" onClick={() => setJanitorOpen(false)}>
          <div class="prompt-modal janitor-modal" onClick={(e) => e.stopPropagation()}>
            <div class="prompt-title">
              <IconJanitor /> Janitor
              <Show when={janitorReport()}>
                {" — snapshot: "}
                {janitorReport()!.snapshotted ? <><IconOk /> git</> : <><IconClose /> (cài git để an toàn hơn)</>}
              </Show>
            </div>
            <div class="janitor-body">
              <Show when={janitorBusy()}>
                <div class="ask-hint">Đang lint vault…</div>
              </Show>
              <Show when={!janitorBusy() && janitorReport()}>
                <Show when={janitorReport()!.applied.length > 0}>
                  <div class="panel-title">Đã tự sửa</div>
                  <For each={janitorReport()!.applied}>
                    {(a) => <div class="jan-item jan-ok"><IconOk /> {a.description}</div>}
                  </For>
                </Show>
                <Show when={janitorReport()!.proposals.length > 0}>
                  <div class="panel-title">Đề xuất — cần bạn duyệt</div>
                  <For each={janitorReport()!.proposals}>
                    {(p) => (
                      <div class="jan-item">
                        <span>{p.description}</span>
                        <span class="jan-actions">
                          <button class="ask-save" onClick={() => janitorAct(p.id, true)}>
                            Áp dụng
                          </button>
                          <button class="jan-dismiss" onClick={() => janitorAct(p.id, false)}>
                            Bỏ qua
                          </button>
                        </span>
                      </div>
                    )}
                  </For>
                </Show>
                <Show when={janitorReport()!.suggestions.length > 0}>
                  <div class="panel-title">Gợi ý</div>
                  <For each={janitorReport()!.suggestions}>
                    {(s) => <div class="jan-item jan-dim">· {s.description}</div>}
                  </For>
                </Show>
                <Show
                  when={
                    janitorReport()!.applied.length +
                      janitorReport()!.proposals.length +
                      janitorReport()!.suggestions.length ===
                    0
                  }
                >
                  <div class="ask-hint"><IconAllClear /> Vault sạch sẽ, không có gì để làm</div>
                </Show>
              </Show>
            </div>
          </div>
        </div>
      </Show>

      <Show when={historyOpen()}>
        <div class="overlay" onClick={() => setHistoryOpen(false)}>
          <div class="prompt-modal history-modal" onClick={(e) => e.stopPropagation()}>
            <div class="prompt-title"><IconHistory /> Lịch sử phiên bản — {current()}</div>
            <div class="history-body">
              <Show
                when={revs().length > 0}
                fallback={
                  <div class="ask-hint">
                    Chưa có phiên bản cũ nào — revision được tạo khi note thay đổi (bạn sửa, AI sửa, hay tool ngoài).
                  </div>
                }
              >
                <div class="history-list">
                  <For each={revs()}>
                    {(r) => (
                      <div
                        class="history-item"
                        classList={{ selected: revSel() === r.id }}
                        onClick={() => pickRev(r.id)}
                      >
                        <div class="history-time">{fmtTs(r.ts)}</div>
                        <div class="history-meta">
                          {r.chars} ký tự
                          <Show when={r.source === "claude"}>
                            <span class="history-src" title="Bản này do Claude Code ghi (bắt qua hook)">Claude</span>
                          </Show>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
                <div class="history-preview">
                  <Show
                    when={revSel() != null}
                    fallback={<div class="ask-hint">Chọn một phiên bản để xem trước</div>}
                  >
                    <pre class="history-content">{revContent()}</pre>
                    <button class="ask-save" onClick={restoreRev}>
                      <IconRestore /> Khôi phục bản này
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
          </div>
        </div>
      </Show>

      <Show when={notePick()}>
        <div class="overlay" onClick={() => setNotePick(null)}>
          <div class="omnibar" onClick={(e) => e.stopPropagation()}>
            <input
              ref={pickInput}
              placeholder="Tìm note để gắn vào canvas…"
              value={pickQuery()}
              onInput={(e) => {
                setPickQuery(e.currentTarget.value);
                setPickSel(0);
              }}
              onKeyDown={(e) => {
                const n = pickHits().length;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setPickSel((i) => (n ? (i + 1) % n : 0));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setPickSel((i) => (n ? (i - 1 + n) % n : 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  confirmPick();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setNotePick(null);
                }
              }}
            />
            <div class="omni-results">
              <Show
                when={pickHits().length > 0}
                fallback={<div class="omni-item omni-sub">Không có note nào khớp</div>}
              >
                <For each={pickHits()}>
                  {(n, i) => (
                    <div
                      class="omni-item"
                      classList={{ selected: i() === pickSel() }}
                      onMouseEnter={() => setPickSel(i())}
                      onClick={confirmPick}
                    >
                      <div class="omni-label">{n.title}</div>
                      <div class="omni-sub">
                        {n.path} · {fmtAgo(n.mtime)}
                      </div>
                    </div>
                  )}
                </For>
              </Show>
            </div>
            <div class="prompt-hint">
              {pickQuery().trim() ? "Kết quả tìm kiếm" : "Sửa gần đây"} · ↑↓ chọn · Enter gắn vào
              canvas · Esc hủy
            </div>
          </div>
        </div>
      </Show>

      <Show when={promptCfg()}>
        <div class="overlay" onClick={() => setPromptCfg(null)}>
          <div class="prompt-modal" onClick={(e) => e.stopPropagation()}>
            <div class="prompt-title">{promptCfg()!.title}</div>
            <input
              autofocus
              value={promptCfg()!.value}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const cfg = promptCfg()!;
                  setPromptCfg(null);
                  cfg.onOk(e.currentTarget.value);
                }
              }}
            />
            <div class="prompt-hint">Enter để xác nhận · Esc để hủy</div>
          </div>
        </div>
      </Show>

      <Show when={folderPick()}>
        <div class="overlay" onClick={() => setFolderPick(null)}>
          <div class="prompt-modal" onClick={(e) => e.stopPropagation()}>
            <div class="prompt-title">{folderPick()!.title}</div>
            <input
              autofocus
              placeholder="Lọc folder…"
              value={folderQuery()}
              onInput={(e) => setFolderQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setFolderPick(null);
              }}
            />
            <div class="omni-results">
              <For each={folderHits()}>
                {(d) => (
                  <div
                    class="omni-item"
                    onClick={() => {
                      const cfg = folderPick()!;
                      setFolderPick(null);
                      cfg.onOk(d);
                    }}
                  >
                    <div class="omni-label">{d || "(gốc vault)"}</div>
                  </div>
                )}
              </For>
            </div>
            <div class="prompt-hint">Chọn folder đích · Esc để hủy</div>
          </div>
        </div>
      </Show>

      <Show when={confirmCfg()}>
        {(c) => (
          <div class="overlay" onClick={() => setConfirmCfg(null)}>
            <div
              class="confirm-modal"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === "Enter") confirmNow();
              }}
            >
              <div class="confirm-head">
                <div class="confirm-title">{c().title}</div>
                <button class="confirm-x" title="Đóng" onClick={() => setConfirmCfg(null)}>
                  <IconClose />
                </button>
              </div>
              <div class="confirm-body">
                <p>{c().message}</p>
                <p class="confirm-detail">{c().detail}</p>
              </div>
              <div class="confirm-foot">
                <label class="confirm-skip">
                  <input
                    type="checkbox"
                    checked={dontAsk()}
                    onChange={(e) => setDontAsk(e.currentTarget.checked)}
                  />
                  Đừng hỏi lại
                </label>
                <div class="confirm-actions">
                  <button class="btn-danger" autofocus onClick={confirmNow}>
                    {c().confirmLabel}
                  </button>
                  <button class="btn-plain" onClick={() => setConfirmCfg(null)}>
                    Hủy
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </Show>

      <Show when={ctxMenu()}>
        {(m) => <ContextMenu anchor={m()} onClose={() => setCtxMenu(null)} />}
      </Show>

      <DragGhost />
    </div>
  );
}
