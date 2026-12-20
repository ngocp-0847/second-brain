import { invoke, type InvokeArgs } from "@tauri-apps/api/core";

export interface NoteMeta {
  path: string;
  title: string;
  /** Unix epoch giây — sắp xếp "sửa gần đây". */
  mtime: number;
}

/** Một link: `note` = `to` là path note đã resolve; không thì `to` là target thô. */
export interface LinkRow {
  from: string;
  to: string;
  note: boolean;
}

export interface Stats {
  notes: number;
  links: number;
  broken: number;
  tags: number;
  chunks: number;
  index_ms: number;
}

export interface VaultInfo {
  root: string;
  notes: NoteMeta[];
  dirs: string[];
  stats: Stats;
}

export interface SearchHit {
  path: string;
  title: string;
  heading_path: string;
  start_line: number;
  snippet: string;
}

export interface Backlink {
  src_path: string;
  src_title: string;
  kind: string;
}

export interface RelatedNote {
  path: string;
  title: string;
  /** Vì sao liên quan ("2 tag chung · trùng từ khóa"). */
  reason: string;
}

/** Gọi sau mỗi lần app tự ghi file thành công. Watcher bỏ qua file app tự ghi,
 *  nên đây là cách duy nhất để sidebar biết "vừa sửa" (sort theo ngày sửa). */
let afterWrite: ((path: string) => void) | null = null;
export const onAfterWrite = (f: ((path: string) => void) | null) => {
  afterWrite = f;
};
const wrote = <T>(path: string) => (r: T) => {
  afterWrite?.(path);
  return r;
};

/** Hàng đợi FIFO cho mọi command chạm vault.
 *
 *  Các command này chạy async ở backend (ngoài main thread — index/walkdir cả
 *  vault không còn làm đơ cửa sổ). Đổi lại Tauri không còn giữ thứ tự gọi như
 *  khi chúng chạy tuần tự trên main thread, mà UI lại dựa vào thứ tự đó:
 *  `editor.flush()` bắn `write_note` không chờ rồi gọi ngay `rename_note` /
 *  `read_note` — rename chạy trước ghi là ghi tạo lại file cũ. Backend vốn
 *  tuần tự hoá bằng mutex vault nên xếp hàng ở đây không mất thông lượng.
 *  Command dài không cần thứ tự (agent, ask, janitor_run) KHÔNG đi qua đây. */
let vaultTail: Promise<unknown> = Promise.resolve();
const vinvoke = <T>(cmd: string, args?: InvokeArgs): Promise<T> => {
  const run = () => invoke<T>(cmd, args);
  const p = vaultTail.then(run, run);
  vaultTail = p.catch(() => {});
  return p;
};

export const api = {
  openVault: (path: string) => vinvoke<VaultInfo>("open_vault", { path }),
  refresh: () => vinvoke<VaultInfo>("refresh"),
  readNote: (path: string) => vinvoke<string>("read_note", { path }),
  writeNote: (path: string, content: string) =>
    vinvoke<null>("write_note", { path, content, withInfo: false }).then(wrote(path)),
  /** Lưu + index đúng file đó. Trả VaultInfo khi overview đổi (note mới, title,
   *  link); chỉ sửa chữ trong thân note thì trả null — giữ nguyên state cũ. */
  writeNoteWithInfo: (path: string, content: string) =>
    vinvoke<VaultInfo | null>("write_note", { path, content, withInfo: true }).then(wrote(path)),
  createNote: (path: string) => vinvoke<string>("create_note", { path }),
  createFolder: (path: string) => vinvoke<string>("create_folder", { path }),
  renameFolder: (from: string, to: string) =>
    vinvoke<void>("rename_folder", { from, to }),
  renameNote: (from: string, to: string) =>
    vinvoke<number>("rename_note", { from, to }),
  trashNote: (path: string) => vinvoke<void>("trash_note", { path }),
  trashFolder: (path: string) => vinvoke<void>("trash_folder", { path }),
  duplicateNote: (path: string) => vinvoke<string>("duplicate_note", { path }),
  /** Đổi tên/di chuyển file không phải note (canvas…). Trả path mới. */
  renameFile: (from: string, to: string) => vinvoke<string>("rename_file", { from, to }),
  /** Thứ tự sắp tay (`.brain/order.json`): path folder → tên con. */
  treeOrderGet: () => vinvoke<Record<string, string[]>>("tree_order_get"),
  /** Ghi thứ tự của một/nhiều folder trong một lần ghi; mảng rỗng = bỏ. */
  treeOrderSet: (folders: Record<string, string[]>) => vinvoke<void>("tree_order_set", { folders }),
  /** Đường dẫn tuyệt đối dạng native; path rỗng = thư mục gốc vault. */
  absPath: (path: string) => vinvoke<string>("abs_path", { path }),
  revealInExplorer: (path: string) => vinvoke<void>("reveal_in_explorer", { path }),
  openExternal: (path: string) => vinvoke<void>("open_external", { path }),
  /** Mở link http(s)/mailto bằng trình duyệt mặc định (window.open không ra ngoài được). */
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  openNoteWindow: (path: string) => invoke<void>("open_note_window", { path }),
  search: (query: string, limit = 20) =>
    vinvoke<SearchHit[]>("search_notes", { query, limit }),
  backlinks: (path: string) => vinvoke<Backlink[]>("backlinks", { path }),
  /** Note nào đang nhúng file này — backlinks cho ảnh. */
  assetUsage: (path: string) => vinvoke<Backlink[]>("asset_usage", { path }),
  resolveLink: (target: string) =>
    vinvoke<string | null>("resolve_link", { target }),
  relatedNotes: (path: string) => vinvoke<RelatedNote[]>("related_notes", { path }),
  unlinkedMentions: (path: string) =>
    vinvoke<SearchHit[]>("unlinked_mentions", { path }),
  ask: (question: string) => invoke<AnswerDto>("ask_vault", { question }),
  getLlmSettings: () => invoke<LlmSettings>("get_llm_settings"),
  setLlmPref: (pref: string) => invoke<void>("set_llm_pref", { pref }),
  janitorRun: () => invoke<JanitorReport>("janitor_run"),
  janitorLatest: () => vinvoke<JanitorReport | null>("janitor_latest"),
  janitorApply: (actionId: number) =>
    vinvoke<JanitorApplied>("janitor_apply", { actionId }),
  janitorDismiss: (actionId: number) => vinvoke<void>("janitor_dismiss", { actionId }),
  /** Luật thường trực người dùng đặt ra; agent chạy lại mỗi giờ. */
  skillsList: () => vinvoke<Skill[]>("skills_list"),
  skillsSave: (skill: Skill) => vinvoke<Skill>("skills_save", { skill }),
  skillsDelete: (id: string) => vinvoke<void>("skills_delete", { id }),
  skillsRunNow: () => vinvoke<void>("skills_run_now"),
  graphData: () => vinvoke<GraphData>("graph_data"),
  listCanvases: () => vinvoke<string[]>("list_canvases"),
  /** Ảnh trong vault (không nằm trong index note) — sidebar hiện chung cây. */
  listAssets: () => vinvoke<string[]>("list_assets"),
  /** path → [mtime, ctime] (epoch ms) của note/canvas/ảnh — cho sort theo thời gian. */
  fileTimes: () => vinvoke<Record<string, [number, number]>>("file_times"),
  /** Mọi link của vault (note → note đã resolve, hoặc target thô như ảnh nhúng). */
  linkIndex: () => vinvoke<LinkRow[]>("link_index"),
  /** Dựng sẵn process Claude Code cho panel Agent (khỏi chờ khởi động ở tin đầu). */
  agentWarm: () => invoke<void>("agent_warm"),
  /** "Phiên mới": bỏ hội thoại cũ, dựng sẵn process sạch. */
  agentReset: () => invoke<void>("agent_reset"),
  saveAsset: (name: string, dataBase64: string) =>
    vinvoke<string>("save_asset", { name, dataBase64 }),
  importAsset: (src: string) => vinvoke<string>("import_asset", { src }),
  readAsset: (path: string) => vinvoke<string>("read_asset", { path }),
  /** Link đính kèm trong note `from` → path thật (path đầy đủ → tương đối → theo tên, như Obsidian). */
  resolveAsset: (link: string, from: string | null) => vinvoke<string>("resolve_asset", { link, from }),
  gitSync: () => invoke<string>("git_sync"),
  noteHistory: (path: string) => vinvoke<RevisionMeta[]>("note_history", { path }),
  historyGet: (id: number) => vinvoke<string>("history_get", { id }),
  agentChat: (message: string, contextPath: string | null, sessionId: string | null) =>
    invoke<AgentReply>("agent_chat", { message, contextPath, sessionId }),
  /** Sửa đúng vùng chọn: trả về text mới cho vùng đó, UI tự thay vào editor. */
  agentTransform: (selection: string, instruction: string, contextPath: string | null) =>
    invoke<string>("agent_transform", { selection, instruction, contextPath }),
  /** MCP server của vault: exe, lệnh đăng ký, trạng thái trên từng agent CLI. */
  mcpInfo: () => invoke<McpInfo>("mcp_info"),
  mcpRegister: (cli: "claude" | "codex") => invoke<string>("mcp_register", { cli }),
  mcpUnregister: (cli: "claude" | "codex") => invoke<string>("mcp_unregister", { cli }),
  /** Plugin skill + MCP, cài vào Claude Code / Codex qua marketplace của chính CLI đó. */
  pluginInfo: () => invoke<PluginInfo>("plugin_info"),
  pluginInstall: (cli: "claude" | "codex") => invoke<string>("plugin_install", { cli }),
  pluginUninstall: (cli: "claude" | "codex") => invoke<string>("plugin_uninstall", { cli }),
  termOpen: (cols: number, rows: number) => invoke<number>("term_open", { cols, rows }),
  termWrite: (id: number, data: string) => invoke<void>("term_write", { id, data }),
  termResize: (id: number, cols: number, rows: number) =>
    invoke<void>("term_resize", { id, cols, rows }),
  termKill: (id: number) => invoke<void>("term_kill", { id }),
};

export interface AgentReply {
  text: string;
  session_id: string | null;
  provider: string;
}

export interface RevisionMeta {
  id: number;
  ts: number;
  chars: number;
  /** Ai ghi ra bản này: null = bạn / tool ngoài, "claude" = Claude Code (qua hook). */
  source: string | null;
}

export interface GraphData {
  nodes: { path: string; title: string; degree: number }[];
  edges: { from: string; to: string }[];
}

export interface McpInfo {
  exe: string;
  vault: string;
  claude_cmd: string;
  codex_cmd: string;
  json_config: string;
  /** null = CLI không có trên PATH. */
  claude_registered: boolean | null;
  codex_registered: boolean | null;
}

export interface SkillInfo {
  name: string;
  /** Câu đầu của `description` trong frontmatter SKILL.md. */
  description: string;
}

export interface PluginInfo {
  /** Marketplace local đã materialize — thư mục được đăng ký với CLI. */
  dir: string;
  vault: string;
  /** `second-brain@second-brain-app` */
  id: string;
  skills: SkillInfo[];
  /** null = CLI không có trên PATH. */
  claude_installed: boolean | null;
  codex_installed: boolean | null;
  claude_cmds: string[];
  codex_cmds: string[];
}

export interface LlmSettings {
  pref: string;
  claude_ok: boolean;
  codex_ok: boolean;
  active: string | null;
}

/** Một luật thường trực — file `.brain/skills/<id>.md` trong vault. */
export interface Skill {
  /** Rỗng khi tạo mới; backend tự sinh từ tên. */
  id: string;
  name: string;
  enabled: boolean;
  /** `propose` = chờ duyệt trong báo cáo · `auto` = agent làm luôn. */
  autonomy: string;
  created: number;
  last_run: number;
  rule: string;
}

export interface JanitorAction {
  id: number;
  rule: string;
  severity: string;
  description: string;
  status: string;
}

/** Kết quả áp dụng một đề xuất janitor. */
export interface JanitorApplied {
  message: string;
  /** Note bị đụng tới (đổi tên / vào thùng rác), null = action không gắn note nào. */
  from: string | null;
  /** Path mới; null = note đã vào thùng rác. */
  to: string | null;
}

export interface JanitorReport {
  run_id: number;
  ts: number;
  snapshotted: boolean;
  applied: JanitorAction[];
  proposals: JanitorAction[];
  suggestions: JanitorAction[];
}

export interface AnswerDto {
  answer: string;
  provider: string;
  sources: { path: string; heading_path: string; start_line: number }[];
}
