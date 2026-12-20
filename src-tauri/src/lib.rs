//! Tauri shell: expose vault-core cho UI qua các command.
//! WebView chỉ render; mọi việc nặng (parse/index/search/refactor) chạy ở đây.

mod agent;
mod git;
mod history;
pub mod mcp_setup;
mod plugin_setup;
mod terminal;
mod watch;

use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, State};
use vault_core::Vault;

pub use watch::hook_sink;

#[derive(Default)]
pub(crate) struct AppState {
    pub(crate) vault: Mutex<Option<Vault>>,
    /// "auto" | "claude" | "codex"
    llm_pref: Mutex<String>,
    /// Revision history (.brain/history.db) — best-effort, lỗi không chặn thao tác note.
    pub(crate) history: Mutex<Option<history::History>>,
    /// Path (tương đối, `/`) app vừa tự ghi + lúc ghi — watcher dùng để bỏ qua echo.
    pub(crate) recent_writes: Mutex<HashMap<String, Instant>>,
    /// Watcher của vault đang mở; thay vault → drop cái cũ.
    watcher: Mutex<Option<watch::Handle>>,
}

/// Ghi nhớ "app vừa ghi path này" trước khi chạm đĩa, để event watcher sinh ra không
/// bị coi là thay đổi từ bên ngoài (UI sẽ không reload nội dung mình vừa gõ).
fn mark_self_write(state: &State<AppState>, path: &str) {
    if let Ok(mut g) = state.recent_writes.lock() {
        g.insert(path.replace('\\', "/"), Instant::now());
    }
}

/// Chạy thao tác history best-effort: chưa mở vault / lỗi DB → bỏ qua trong im lặng.
fn with_history<T>(
    state: &State<AppState>,
    f: impl FnOnce(&history::History) -> anyhow::Result<T>,
) -> Option<T> {
    let guard = state.history.lock().ok()?;
    let h = guard.as_ref()?;
    f(h).ok()
}

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Không cho cửa sổ console nháy lên khi app GUI spawn process con (git, agent CLI).
pub(crate) use vault_core::proc::hide_console;

#[derive(Serialize)]
struct NoteMeta {
    path: String,
    title: String,
    /// Unix epoch giây — UI dùng để sắp "sửa gần đây".
    mtime: i64,
}

#[derive(Serialize)]
struct VaultInfo {
    root: String,
    notes: Vec<NoteMeta>,
    dirs: Vec<String>,
    stats: Stats,
}

#[derive(Serialize)]
struct Stats {
    notes: i64,
    links: i64,
    broken: i64,
    tags: i64,
    chunks: i64,
    index_ms: u128,
}

#[derive(Serialize)]
struct SearchHitDto {
    path: String,
    title: String,
    heading_path: String,
    start_line: i64,
    snippet: String,
}

#[derive(Serialize)]
struct BacklinkDto {
    src_path: String,
    src_title: String,
    kind: String,
}

fn with_vault<T>(state: &State<AppState>, f: impl FnOnce(&mut Vault) -> anyhow::Result<T>) -> CmdResult<T> {
    let mut guard = state.vault.lock().map_err(err)?;
    let vault = guard.as_mut().ok_or("chưa mở vault nào")?;
    f(vault).map_err(err)
}

fn vault_info(vault: &mut Vault, index_ms: u128) -> anyhow::Result<VaultInfo> {
    let notes = vault
        .db
        .note_list()?
        .into_iter()
        .map(|(path, title, mtime)| NoteMeta { path, title, mtime })
        .collect();
    let (n, l, b, t, c) = vault.db.stats()?;
    let mut dirs = vault.list_dirs();
    dirs.sort();
    Ok(VaultInfo {
        root: vault.root.to_string_lossy().into_owned(),
        notes,
        dirs,
        stats: Stats { notes: n, links: l, broken: b, tags: t, chunks: c, index_ms },
    })
}

#[tauri::command(async)]
fn open_vault(path: String, app: AppHandle, state: State<AppState>) -> CmdResult<VaultInfo> {
    // Không có guard này thì Db::open sẽ create_dir_all và âm thầm dựng lại một
    // vault rỗng khi path đã biến mất (folder bị xoá, ổ rời rút ra, drive unmount).
    if !std::path::Path::new(&path).is_dir() {
        return Err(format!("Không tìm thấy thư mục vault: {path}"));
    }
    let mut vault = Vault::open(&path).map_err(err)?;
    let stats = vault.index().map_err(err)?;
    let info = vault_info(&mut vault, stats.duration_ms).map_err(err)?;
    let root = vault.root.clone();
    *state.history.lock().map_err(err)? = history::History::open(&root.join(".brain")).ok();
    *state.vault.lock().map_err(err)? = Some(vault);
    // Dừng watcher vault cũ (drop) rồi mới watch vault mới. Watcher lỗi (ổ mạng,
    // hết inotify handle…) không chặn mở vault — chỉ mất tính năng tự reload.
    let mut w = state.watcher.lock().map_err(err)?;
    *w = None;
    *w = watch::start(app, root).ok();
    Ok(info)
}

#[tauri::command(async)]
fn refresh(state: State<AppState>) -> CmdResult<VaultInfo> {
    with_vault(&state, |v| {
        let stats = v.index()?;
        vault_info(v, stats.duration_ms)
    })
}

#[tauri::command(async)]
fn read_note(path: String, state: State<AppState>) -> CmdResult<String> {
    let content = with_vault(&state, |v| {
        let abs = v.abs_path(&path)?;
        Ok(std::fs::read_to_string(abs)?)
    })?;
    // Nội dung trên đĩa khác bản app biết (agent AI / tool ngoài vừa sửa)
    // → bản cũ vào revision ngay (force).
    with_history(&state, |h| h.track(&path, &content, true, None));
    Ok(content)
}

#[tauri::command(async)]
/// `with_info` = true thì trả VaultInfo đã index — nhưng chỉ khi lần ghi này làm
/// overview đổi (note mới, title đổi, tập link đổi), còn lại trả `None`. Canvas
/// thì không bao giờ cần, và vault_info có `list_dirs` (walkdir) nên bắt nó dựng
/// info mỗi 600ms lúc kéo node là phí.
fn write_note(
    path: String,
    content: String,
    with_info: Option<bool>,
    state: State<AppState>,
) -> CmdResult<Option<VaultInfo>> {
    mark_self_write(&state, &path);
    let info = with_vault(&state, |v| {
        let abs = v.abs_path(&path)?;
        if let Some(dir) = abs.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(abs, &content)?;
        // Chỉ index đúng file vừa ghi: `index()` walkdir + resolve link cả vault,
        // chạy mỗi ~800ms lúc gõ là phí khi ta đã biết file nào đổi. Thay đổi từ
        // bên ngoài app vẫn do watcher bắt và index toàn bộ.
        let t0 = Instant::now();
        let outcome = v.index_file(&path)?;
        // Đa số nhịp autosave chỉ đổi chữ trong thân note: cây note, thư mục và số
        // link/link gãy y nguyên, nên khỏi dựng vault_info (note_list + 5 COUNT +
        // walkdir thư mục) rồi serialize cả danh sách note về UI. Đổi lại mtime
        // trong danh sách của UI cũ đi lúc gõ — note picker tự refresh khi mở.
        if with_info.unwrap_or(false) && outcome.changes_overview() {
            Ok(Some(vault_info(v, t0.elapsed().as_millis())?))
        } else {
            Ok(None)
        }
    })?;
    // Bản trước save vào revision theo interval gộp 2 phút (kiểu Obsidian).
    with_history(&state, |h| h.track(&path, &content, false, None));
    Ok(info)
}

#[tauri::command(async)]
fn create_note(path: String, state: State<AppState>) -> CmdResult<String> {
    with_vault(&state, |v| {
        let mut rel = path.replace('\\', "/");
        if !rel.to_lowercase().ends_with(".md") {
            rel.push_str(".md");
        }
        let abs = v.abs_path(&rel)?;
        if abs.exists() {
            anyhow::bail!("đã tồn tại: {rel}");
        }
        if let Some(dir) = abs.parent() {
            std::fs::create_dir_all(dir)?;
        }
        // File rỗng như Obsidian: tên note đã hiện bằng inline title ở đầu trang,
        // ghi thêm `# <tên>` vào nội dung là thấy tên hai lần.
        std::fs::write(abs, "")?;
        // Đúng một file mới → index_file đủ (nó tự resolve lại các link đang gãy
        // có thể đang chờ chính note này).
        v.index_file(&rel)?;
        Ok(rel)
    })
}

/// Đường dẫn assets/<name> chưa bị chiếm (trùng thì thêm hậu tố số).
fn unique_asset_path(root: &std::path::Path, name: &str) -> anyhow::Result<(String, std::path::PathBuf)> {
    let name = name.replace(['/', '\\'], "_");
    std::fs::create_dir_all(root.join("assets"))?;
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name.as_str(), "png"));
    let mut rel = format!("assets/{stem}.{ext}");
    let mut i = 1;
    while root.join(&rel).exists() {
        rel = format!("assets/{stem} {i}.{ext}");
        i += 1;
    }
    let abs = root.join(&rel);
    Ok((rel, abs))
}

/// Lưu ảnh dán từ clipboard (base64) vào assets/ của vault, trả về path tương đối.
#[tauri::command(async)]
fn save_asset(name: String, data_base64: String, state: State<AppState>) -> CmdResult<String> {
    use base64::Engine;
    with_vault(&state, |v| {
        let bytes = base64::engine::general_purpose::STANDARD.decode(&data_base64)?;
        let (rel, abs) = unique_asset_path(&v.root, &name)?;
        std::fs::write(abs, bytes)?;
        Ok(rel)
    })
}

/// Copy một file ngoài vault (chọn qua dialog) vào assets/, trả về path tương đối.
#[tauri::command(async)]
fn import_asset(src: String, state: State<AppState>) -> CmdResult<String> {
    with_vault(&state, |v| {
        let name = std::path::Path::new(&src)
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| anyhow::anyhow!("đường dẫn không hợp lệ: {src}"))?;
        let (rel, abs) = unique_asset_path(&v.root, name)?;
        std::fs::copy(&src, abs)?;
        Ok(rel)
    })
}

/// Đọc file nhị phân trong vault dưới dạng base64 (hiển thị ảnh trong canvas).
#[tauri::command(async)]
fn read_asset(path: String, state: State<AppState>) -> CmdResult<String> {
    use base64::Engine;
    with_vault(&state, |v| {
        let abs = v.abs_path(&path)?;
        Ok(base64::engine::general_purpose::STANDARD.encode(std::fs::read(abs)?))
    })
}

/// Link tới file đính kèm (ảnh…) → path thật trong vault, theo đúng thứ tự của
/// Obsidian: (1) path đầy đủ tính từ gốc vault, (2) path tương đối với thư mục
/// của note đang viết (`../images/a.png`), (3) khớp theo tên file ở bất kỳ đâu
/// — kiểu `![[Pasted image ….png]]` khi "New link format = shortest" mà ảnh nằm
/// trong `images/`. Trùng tên: path khớp phần thư mục ghi trong link thắng, rồi
/// file cùng thư mục với note, rồi path ngắn nhất. Không phân biệt hoa thường.
fn resolve_attachment(root: &std::path::Path, link: &str, from: Option<&str>) -> Option<String> {
    let link = link.split(['|', '#']).next().unwrap_or("").trim().replace('\\', "/");
    let link = link.trim_start_matches("./").trim_start_matches('/');
    if link.is_empty() {
        return None;
    }
    // Ghép path rồi tự xử lý `.`/`..` — không cho thoát ra ngoài vault.
    let normalize = |p: &str| -> Option<String> {
        let mut parts: Vec<&str> = Vec::new();
        for c in p.split('/') {
            match c {
                "" | "." => {}
                ".." => {
                    parts.pop()?;
                }
                c => parts.push(c),
            }
        }
        (!parts.is_empty()).then(|| parts.join("/"))
    };
    let is_file = |rel: &str| root.join(rel).is_file();

    if let Some(p) = normalize(link).filter(|p| is_file(p)) {
        return Some(p);
    }
    let from_dir = from
        .map(|f| f.replace('\\', "/"))
        .map(|f| f.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default())
        .unwrap_or_default();
    if !from_dir.is_empty() {
        if let Some(p) = normalize(&format!("{from_dir}/{link}")).filter(|p| is_file(p)) {
            return Some(p);
        }
    }

    // Theo tên file. Phần thư mục còn lại của link (bỏ `../`) dùng để xếp hạng.
    let want = link.to_lowercase();
    let name = want.rsplit('/').next().unwrap_or(&want).to_string();
    let tail: String = want
        .split('/')
        .filter(|c| !c.is_empty() && *c != "." && *c != "..")
        .collect::<Vec<_>>()
        .join("/");
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_string())?;
    let mut hits: Vec<String> = Vec::new();
    walk_by_ext(root, &[ext.as_str()], |rel, _| {
        if rel.to_lowercase().rsplit('/').next() == Some(name.as_str()) {
            hits.push(rel);
        }
    });
    let from_dir = from_dir.to_lowercase();
    let dir_of = |p: &str| p.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default();
    hits.into_iter().min_by_key(|p| {
        let low = p.to_lowercase();
        let suffix = low == tail || low.ends_with(&format!("/{tail}"));
        (!suffix, dir_of(&low) != from_dir, p.len(), low)
    })
}

/// Link đính kèm trong note `from` → path thật để đọc (xem `resolve_attachment`).
#[tauri::command(async)]
fn resolve_asset(link: String, from: Option<String>, state: State<AppState>) -> CmdResult<String> {
    with_vault(&state, |v| {
        resolve_attachment(&v.root, &link, from.as_deref())
            .ok_or_else(|| anyhow::anyhow!("không tìm thấy \"{link}\" trong vault"))
    })
}

#[tauri::command(async)]
fn create_folder(path: String, state: State<AppState>) -> CmdResult<String> {
    with_vault(&state, |v| {
        let rel = path.replace('\\', "/");
        let rel = rel.trim_matches('/').to_string();
        if rel.is_empty() {
            anyhow::bail!("tên thư mục rỗng");
        }
        let abs = v.abs_path(&rel)?;
        if abs.exists() {
            anyhow::bail!("đã tồn tại: {rel}");
        }
        std::fs::create_dir_all(&abs)?;
        Ok(rel)
    })
}

#[tauri::command(async)]
fn rename_folder(from: String, to: String, state: State<AppState>) -> CmdResult<()> {
    with_vault(&state, |v| v.rename_dir(&from, &to))?;
    Ok(())
}

#[tauri::command(async)]
fn rename_note(from: String, to: String, state: State<AppState>) -> CmdResult<usize> {
    let n = with_vault(&state, |v| v.rename_note(&from, &to))?;
    // Mang lịch sử revision theo path mới (chuẩn hóa giống UI: thêm .md, / thay \).
    let to_norm = {
        let t = to.trim().replace('\\', "/");
        if t.to_lowercase().ends_with(".md") { t } else { format!("{t}.md") }
    };
    with_history(&state, |h| h.rename(&from, &to_norm));
    Ok(n)
}

#[tauri::command(async)]
fn trash_note(path: String, state: State<AppState>) -> CmdResult<()> {
    // Snapshot nội dung trước khi vào thùng rác — xóa nhầm vẫn cứu được từ 🕘.
    // Chỉ note mới có nội dung text; ảnh/canvas đọc ra rỗng, snapshot chỉ tạo rác.
    let is_note = path.to_lowercase().ends_with(".md");
    let content = with_vault(&state, |v| {
        let abs = v.abs_path(&path)?;
        Ok(std::fs::read_to_string(abs).unwrap_or_default())
    });
    if let (true, Ok(c)) = (is_note, content) {
        with_history(&state, |h| h.track(&path, &c, true, None));
    }
    with_vault(&state, |v| v.trash_note(&path))
}

/// Đổi tên / di chuyển file KHÔNG phải note (canvas…). Chỉ move trên đĩa: các
/// file này không nằm trong link graph nên không có wikilink nào để rewrite.
/// Tự giữ lại đuôi gốc nếu tên mới thiếu. Trả về path tương đối mới.
#[tauri::command(async)]
fn rename_file(from: String, to: String, state: State<AppState>) -> CmdResult<String> {
    let to_norm = with_vault(&state, |v| {
        let from_abs = v.abs_path(&from)?;
        let ext = std::path::Path::new(&from)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_string();
        let mut to_norm = to.trim().replace('\\', "/");
        if !ext.is_empty() && !to_norm.to_lowercase().ends_with(&format!(".{}", ext.to_lowercase()))
        {
            to_norm = format!("{to_norm}.{ext}");
        }
        let to_abs = v.abs_path(&to_norm)?;
        if to_abs.exists() {
            anyhow::bail!("đích đã tồn tại: {to_norm}");
        }
        if let Some(dir) = to_abs.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::rename(&from_abs, &to_abs)?;
        vault_core::order::update_quiet(&v.root, |o| o.on_move(&from, &to_norm, false));
        v.index()?;
        Ok(to_norm)
    })?;
    // Canvas cũng được ghi qua write_note nên có revision — mang theo path mới.
    with_history(&state, |h| h.rename(&from, &to_norm));
    Ok(to_norm)
}

/// Thứ tự sắp tay của file explorer (`.brain/order.json`): folder → tên con.
/// File hỏng (vd. conflict git) → lỗi, UI dùng sort mặc định và báo người dùng.
#[tauri::command(async)]
fn tree_order_get(state: State<AppState>) -> CmdResult<std::collections::BTreeMap<String, Vec<String>>> {
    with_vault(&state, |v| Ok(vault_core::order::load(&v.root)?.folders))
}

/// Ghi thứ tự của một hoặc nhiều folder trong một lần ghi. Mảng rỗng = bỏ khoá.
#[tauri::command(async)]
fn tree_order_set(
    folders: std::collections::HashMap<String, Vec<String>>,
    state: State<AppState>,
) -> CmdResult<()> {
    with_vault(&state, |v| {
        vault_core::order::update(&v.root, |o| {
            let mut changed = false;
            for (dir, names) in folders {
                changed |= o.set(&dir, names);
            }
            changed
        })
    })
}

/// Xóa cả folder (vào .brain/trash). Không snapshot từng note bên trong —
/// thùng rác giữ nguyên cây thư mục nên khôi phục tay được.
#[tauri::command(async)]
fn trash_folder(path: String, state: State<AppState>) -> CmdResult<()> {
    with_vault(&state, |v| v.trash_dir(&path))
}

/// Nhân bản note, trả về path tương đối của bản sao.
#[tauri::command(async)]
fn duplicate_note(path: String, state: State<AppState>) -> CmdResult<String> {
    with_vault(&state, |v| v.duplicate_note(&path))
}

/// Đường dẫn tuyệt đối (dạng native, để copy hoặc đưa cho shell).
/// `path` rỗng → thư mục gốc của vault.
#[tauri::command(async)]
fn abs_path(path: String, state: State<AppState>) -> CmdResult<String> {
    with_vault(&state, |v| {
        let p = if path.is_empty() { v.root.clone() } else { v.abs_path(&path)? };
        Ok(p.to_string_lossy().into_owned())
    })
}

/// Mở File Explorer và chọn sẵn file. `path` rỗng → mở thư mục vault.
#[tauri::command(async)]
fn reveal_in_explorer(path: String, state: State<AppState>) -> CmdResult<()> {
    let abs = abs_path(path.clone(), state)?;
    #[cfg(windows)]
    {
        // explorer trả exit code khác 0 kể cả khi thành công → không check status.
        let mut c = vault_core::proc::command("explorer");
        if path.is_empty() {
            c.arg(&abs);
        } else {
            c.arg(format!("/select,{abs}"));
        }
        c.spawn().map_err(err)?;
    }
    #[cfg(not(windows))]
    {
        let dir = std::path::Path::new(&abs).parent().unwrap_or(std::path::Path::new(&abs));
        vault_core::proc::command("xdg-open").arg(dir).spawn().map_err(err)?;
    }
    Ok(())
}

/// Mở file bằng app mặc định của hệ điều hành.
#[tauri::command(async)]
fn open_external(path: String, state: State<AppState>) -> CmdResult<()> {
    let abs = abs_path(path, state)?;
    #[cfg(windows)]
    // `start` là lệnh nội bộ của cmd nên phải qua `cmd /C`; tham số "" là tiêu đề
    // cửa sổ — thiếu nó thì start hiểu nhầm đường dẫn có dấu nháy là tiêu đề.
    vault_core::proc::command("cmd").args(["/C", "start", "", &abs]).spawn().map_err(err)?;
    #[cfg(not(windows))]
    vault_core::proc::command("xdg-open").arg(&abs).spawn().map_err(err)?;
    Ok(())
}

/// Mở link web bằng trình duyệt mặc định. `window.open` trong webview Tauri 2
/// không ra được trình duyệt ngoài nên mọi link http(s)/mailto đi qua đây.
/// Chỉ nhận ba scheme đó: link trong note không được tự chạy file hay handler lạ.
#[tauri::command]
fn open_url(url: String) -> CmdResult<()> {
    let u = url.trim();
    let lower = u.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
        return Err(format!("chỉ mở được link http(s) hoặc mailto: {u}"));
    }
    if u.chars().any(|c| c.is_control()) {
        return Err("link chứa ký tự điều khiển".into());
    }
    #[cfg(windows)]
    // Không dùng `cmd /C start`: cmd coi `&` trong query string là nối lệnh.
    // url.dll gọi ShellExecute thẳng, nhận nguyên chuỗi.
    vault_core::proc::command("rundll32")
        .args(["url.dll,FileProtocolHandler", u])
        .spawn()
        .map_err(err)?;
    #[cfg(target_os = "macos")]
    vault_core::proc::command("open").arg(u).spawn().map_err(err)?;
    #[cfg(all(unix, not(target_os = "macos")))]
    vault_core::proc::command("xdg-open").arg(u).spawn().map_err(err)?;
    Ok(())
}

/// Mở note (hoặc canvas) trong một cửa sổ riêng. Cửa sổ con dùng chung AppState
/// (cùng process) nên thấy ngay vault đang mở; `?note=` báo cho UI biết chỉ mở
/// đúng file đó.
#[tauri::command]
fn open_note_window(path: String, app: AppHandle) -> CmdResult<()> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let title = path
        .rsplit('/')
        .next()
        .unwrap_or(&path)
        .trim_end_matches(".md")
        .trim_end_matches(".canvas")
        .to_string();
    let url = format!("index.html?note={}", urlencode(&path));
    WebviewWindowBuilder::new(&app, format!("note-{n}"), WebviewUrl::App(url.into()))
        .title(title)
        .inner_size(900.0, 700.0)
        .build()
        .map_err(err)?;
    Ok(())
}

/// Percent-encode đủ dùng cho query string (không kéo thêm dependency).
fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Danh sách revision của một note (mới nhất trước).
#[tauri::command(async)]
fn note_history(path: String, state: State<AppState>) -> CmdResult<Vec<history::RevisionMeta>> {
    with_history(&state, |h| h.list(&path)).ok_or_else(|| "chưa mở vault".to_string())
}

/// Nội dung đầy đủ của một revision.
#[tauri::command(async)]
fn history_get(id: i64, state: State<AppState>) -> CmdResult<String> {
    with_history(&state, |h| h.get(id)).ok_or_else(|| "không tìm thấy revision".to_string())
}

/// Search từ khóa (FTS5/BM25).
#[tauri::command(async)]
fn search_notes(query: String, limit: usize, state: State<AppState>) -> CmdResult<Vec<SearchHitDto>> {
    with_vault(&state, |v| Ok(v.db.search_notes(&query, limit)?.into_iter().map(hit_dto).collect()))
}

#[derive(Serialize)]
struct RelatedDto {
    path: String,
    title: String,
    reason: String,
}

/// Note liên quan với note đang mở (tag chung / đồng trích dẫn / trùng từ khóa).
#[tauri::command(async)]
fn related_notes(path: String, state: State<AppState>) -> CmdResult<Vec<RelatedDto>> {
    with_vault(&state, |v| {
        Ok(v.db
            .related_notes(&path, 8)?
            .into_iter()
            .map(|r| RelatedDto { path: r.path, title: r.title, reason: r.reason })
            .collect())
    })
}

/// Chỗ nhắc tới tên note nhưng chưa link.
#[tauri::command(async)]
fn unlinked_mentions(path: String, state: State<AppState>) -> CmdResult<Vec<SearchHitDto>> {
    with_vault(&state, |v| {
        Ok(v.db.unlinked_mentions(&path, 20)?.into_iter().map(hit_dto).collect())
    })
}

#[derive(Serialize)]
struct AnswerDto {
    answer: String,
    provider: String,
    sources: Vec<SourceDto>,
}

#[derive(Serialize)]
struct SourceDto {
    path: String,
    heading_path: String,
    start_line: i64,
}

/// Hỏi đáp RAG. Chạy trên thread pool của tauri; lock vault chỉ trong lúc retrieve,
/// còn 2 lần gọi agent CLI (expand + generate) diễn ra ngoài lock.
#[derive(Serialize)]
struct LlmSettings {
    pref: String,
    claude_ok: bool,
    codex_ok: bool,
    active: Option<String>,
}

#[tauri::command]
fn get_llm_settings(state: State<AppState>) -> CmdResult<LlmSettings> {
    let pref = state.llm_pref.lock().map_err(err)?.clone();
    let active = qa::provider_from_pref(&pref).map(|p| p.name().to_string());
    Ok(LlmSettings {
        pref,
        claude_ok: qa::provider_available(qa::Provider::ClaudeCli),
        codex_ok: qa::provider_available(qa::Provider::CodexCli),
        active,
    })
}

#[tauri::command]
fn set_llm_pref(pref: String, state: State<AppState>) -> CmdResult<()> {
    if !["auto", "claude", "codex"].contains(&pref.as_str()) {
        return Err("giá trị không hợp lệ".into());
    }
    *state.llm_pref.lock().map_err(err)? = pref;
    Ok(())
}

#[tauri::command(async)]
fn ask_vault(question: String, state: State<AppState>) -> CmdResult<AnswerDto> {
    let pref = state.llm_pref.lock().map_err(err)?.clone();
    let provider = qa::provider_from_pref(&pref)
        .ok_or("không tìm thấy Claude Code CLI hoặc Codex CLI trên PATH (kiểm tra Settings ⚙)")?;

    let variants = qa::expand_query(provider, &question);
    let sources = with_vault(&state, |v| qa::retrieve(&v.db, &question, &variants, 6))?;
    if sources.is_empty() {
        return Ok(AnswerDto {
            answer: "Vault chưa có nội dung nào liên quan để trả lời câu hỏi này.".into(),
            provider: provider.name().into(),
            sources: Vec::new(),
        });
    }
    let prompt = qa::build_prompt(&question, &sources);
    let answer = qa::generate(provider, &prompt).map_err(err)?;
    Ok(AnswerDto {
        answer,
        provider: provider.name().into(),
        sources: sources
            .into_iter()
            .map(|s| SourceDto {
                path: s.path,
                heading_path: s.heading_path,
                start_line: s.start_line,
            })
            .collect(),
    })
}

/// Sync GitHub: add → commit → push trong vault (chạy git CLI).
#[tauri::command(async)]
fn git_sync(state: State<AppState>) -> CmdResult<String> {
    let root = with_vault(&state, |v| Ok(v.root.clone()))?;
    git::sync(&root).map_err(err)
}

/// Root vault + MCP config cho agent — chỉ khi provider đang chọn là Claude Code
/// (Codex không có chế độ process ấm). None = không cần làm gì.
fn claude_agent_place(
    state: &State<AppState>,
) -> CmdResult<Option<(std::path::PathBuf, Option<std::path::PathBuf>)>> {
    let pref = state.llm_pref.lock().map_err(err)?.clone();
    if !matches!(qa::provider_from_pref(&pref), Some(qa::Provider::ClaudeCli)) {
        return Ok(None);
    }
    let root = with_vault(state, |v| Ok(v.root.clone()))?;
    let mcp = mcp_setup::write_config(&root).ok();
    Ok(Some((root, mcp)))
}

/// Mở panel Agent → dựng sẵn process claude để tin nhắn đầu khỏi chờ khởi động.
#[tauri::command(async)]
fn agent_warm(state: State<AppState>) -> CmdResult<()> {
    if let Some((root, mcp)) = claude_agent_place(&state)? {
        agent::warm_up(&root, mcp.as_deref()).map_err(err)?;
    }
    Ok(())
}

/// "Phiên mới" trong panel Agent: bỏ hội thoại cũ, dựng sẵn process sạch.
#[tauri::command(async)]
fn agent_reset(state: State<AppState>) -> CmdResult<()> {
    if let Some((root, mcp)) = claude_agent_place(&state)? {
        agent::reset(&root, mcp.as_deref()).map_err(err)?;
    }
    Ok(())
}

/// Chat với agent (Claude Code / Codex headless, cwd = vault) — agent được phép sửa file.
#[tauri::command(async)]
fn agent_chat(
    message: String,
    context_path: Option<String>,
    session_id: Option<String>,
    app: AppHandle,
    state: State<AppState>,
) -> CmdResult<agent::AgentReply> {
    let pref = state.llm_pref.lock().map_err(err)?.clone();
    let provider = qa::provider_from_pref(&pref)
        .ok_or("không tìm thấy Claude Code CLI hoặc Codex CLI trên PATH (kiểm tra Settings ⚙)")?;
    let root = with_vault(&state, |v| Ok(v.root.clone()))?;
    // Lưới an toàn: git snapshot cả vault trước khi cho agent sửa file.
    let _ = janitor::snapshot(&root, "agent");
    // Agent headless được cắm MCP server của vault: search/backlinks/rename có rewrite link…
    let mcp_cfg = mcp_setup::write_config(&root).ok();
    let mut reply = agent::chat(
        &app,
        provider,
        &root,
        &message,
        context_path.as_deref(),
        session_id.as_deref(),
        mcp_cfg.as_deref(),
    )
    .map_err(err)?;

    // Người dùng vừa phát biểu một luật lâu dài → agent in khối ```brain-rule.
    // Lưu thành skill để heartbeat chạy lại về sau, và nói rõ là đã lưu.
    let (text, rules) = agent::take_rule_blocks(&reply.text);
    if !rules.is_empty() {
        let now = now_secs();
        let mut saved = Vec::new();
        for rule in rules {
            let skill = janitor::skills::Skill {
                id: String::new(),
                name: String::new(),
                enabled: true,
                autonomy: "propose".into(),
                created: now,
                last_run: 0,
                rule,
            };
            if let Ok(s) = janitor::skills::save(&root, skill, now) {
                saved.push(s.name);
            }
        }
        reply.text = if saved.is_empty() {
            text
        } else {
            format!(
                "{text}\n\n— Đã lưu thành rule: {} (Settings → Rules để sửa/tắt)",
                saved.join(", ")
            )
        };
    }
    Ok(reply)
}

/// Thông tin MCP server của vault đang mở: exe, lệnh đăng ký, trạng thái từng CLI.
#[tauri::command(async)]
fn mcp_info(state: State<AppState>) -> CmdResult<mcp_setup::McpInfo> {
    let root = with_vault(&state, |v| Ok(v.root.clone()))?;
    mcp_setup::info(&root).map_err(err)
}

/// Đăng ký server với `claude` hoặc `codex` (scope user — dùng được ở mọi thư mục).
#[tauri::command(async)]
fn mcp_register(cli: String, state: State<AppState>) -> CmdResult<String> {
    let root = with_vault(&state, |v| Ok(v.root.clone()))?;
    mcp_setup::register(&cli, &root).map_err(err)
}

#[tauri::command(async)]
fn mcp_unregister(cli: String) -> CmdResult<String> {
    mcp_setup::unregister(&cli).map_err(err)
}

/// Plugin (skill + MCP) của vault: skill có sẵn, đã cài trên CLI nào, lệnh cài tay.
#[tauri::command(async)]
fn plugin_info(app: AppHandle, state: State<AppState>) -> CmdResult<plugin_setup::PluginInfo> {
    let root = with_vault(&state, |v| Ok(v.root.clone()))?;
    plugin_setup::info(&app, &root).map_err(err)
}

/// Materialize plugin cho vault đang mở rồi nhờ chính CLI cài vào hệ thống.
#[tauri::command(async)]
fn plugin_install(cli: String, app: AppHandle, state: State<AppState>) -> CmdResult<String> {
    let root = with_vault(&state, |v| Ok(v.root.clone()))?;
    plugin_setup::install(&cli, &app, &root).map_err(err)
}

#[tauri::command(async)]
fn plugin_uninstall(cli: String) -> CmdResult<String> {
    plugin_setup::uninstall(&cli).map_err(err)
}

/// Sửa vùng chọn trong editor bằng agent: trả về text mới cho ĐÚNG vùng đó,
/// UI tự thay vào (không ghi file ở đây → Ctrl+Z hoàn tác được).
#[tauri::command(async)]
fn agent_transform(
    selection: String,
    instruction: String,
    context_path: Option<String>,
    state: State<AppState>,
) -> CmdResult<String> {
    if selection.trim().is_empty() {
        return Err("vùng chọn rỗng".into());
    }
    if instruction.trim().is_empty() {
        return Err("chưa nhập yêu cầu".into());
    }
    let pref = state.llm_pref.lock().map_err(err)?.clone();
    let provider = qa::provider_from_pref(&pref)
        .ok_or("không tìm thấy Claude Code CLI hoặc Codex CLI trên PATH (kiểm tra Settings ⚙)")?;
    agent::transform(provider, &selection, &instruction, context_path.as_deref()).map_err(err)
}

#[tauri::command]
fn term_open(
    cols: u16,
    rows: u16,
    app: AppHandle,
    state: State<AppState>,
    term: State<terminal::TermState>,
) -> CmdResult<u32> {
    let cwd = state.vault.lock().ok().and_then(|g| g.as_ref().map(|v| v.root.clone()));
    // Có claude → gõ sẵn lệnh vào phiên: hook để app biết Claude sửa note nào, kèm
    // `--mcp-config` cắm MCP server của vault (không cần đăng ký tay).
    let startup = qa::provider_available(qa::Provider::ClaudeCli).then(|| {
        let mut line = watch::claude_command(cwd.as_deref());
        if let Some(cfg) = cwd.as_deref().and_then(|r| mcp_setup::write_config(r).ok()) {
            // Dấu `/` để chuỗi chạy được dù shell nào thực thi, giống watch::claude_command.
            line.push_str(&format!(
                " --mcp-config \"{}\"",
                cfg.to_string_lossy().replace('\\', "/")
            ));
        }
        line
    });
    terminal::open(app, &term, cwd, cols, rows, startup).map_err(err)
}

#[tauri::command]
fn term_write(id: u32, data: String, term: State<terminal::TermState>) -> CmdResult<()> {
    terminal::write(&term, id, &data).map_err(err)
}

#[tauri::command]
fn term_resize(id: u32, cols: u16, rows: u16, term: State<terminal::TermState>) -> CmdResult<()> {
    terminal::resize(&term, id, cols, rows).map_err(err)
}

#[tauri::command]
fn term_kill(id: u32, term: State<terminal::TermState>) -> CmdResult<()> {
    terminal::kill(&term, id);
    Ok(())
}

#[tauri::command(async)]
fn janitor_run(app: AppHandle, state: State<AppState>) -> CmdResult<janitor::Report> {
    let root = with_vault(&state, |v| Ok(v.root.clone()))?;
    let report = run_janitor_unlocked(&state, &root).ok_or("vault đã đổi trong lúc chạy janitor")??;
    let pref = state.llm_pref.lock().map_err(err)?.clone();
    spawn_janitor_tier2(app, root, pref);
    Ok(report)
}

/// Chạy janitor tier 1 nhưng chỉ giữ khoá vault ở phần cần db (index, lint,
/// auto-fix). Hai lượt snapshot git (`git add -A` cả vault) chạy ngoài khoá —
/// giữ khoá suốt lúc đó là autosave và mọi command UI đứng chờ vài giây.
/// `None` = vault đã đóng/đổi sang thư mục khác giữa chừng.
fn run_janitor_unlocked(
    state: &AppState,
    root: &std::path::Path,
) -> Option<CmdResult<janitor::Report>> {
    let snapshotted = janitor::snapshot_before(root);
    let report = {
        let mut guard = state.vault.lock().ok()?;
        let v = guard.as_mut().filter(|v| v.root == root)?;
        janitor::run_after_snapshot(v, snapshotted).map_err(err)
    };
    if report.as_ref().is_ok_and(|r| !r.applied.is_empty()) {
        janitor::snapshot_after(root);
    }
    Some(report)
}

/// Tầng 2 (LLM sinh MOC) chạy nền với Vault connection riêng —
/// không giữ lock của app trong lúc chờ agent CLI (có thể cả phút).
fn spawn_janitor_tier2(app: AppHandle, root: std::path::PathBuf, pref: String) {
    use tauri::Emitter;
    let Some(provider) = qa::provider_from_pref(&pref) else { return };
    std::thread::spawn(move || {
        let Ok(mut vault) = Vault::open(&root) else { return };
        if let Ok(rows) = janitor::append_tier2(&mut vault, provider) {
            if !rows.is_empty() {
                if let Ok(Some(r)) = janitor::latest_report(&vault) {
                    let _ = app.emit("janitor-report-ready", &r);
                }
            }
        }
    });
}

#[tauri::command(async)]
fn janitor_latest(state: State<AppState>) -> CmdResult<Option<janitor::Report>> {
    with_vault(&state, |v| janitor::latest_report(v))
}

#[tauri::command(async)]
fn janitor_apply(action_id: i64, state: State<AppState>) -> CmdResult<janitor::Applied> {
    with_vault(&state, |v| janitor::apply_action_detailed(v, action_id))
}

#[tauri::command(async)]
fn janitor_dismiss(action_id: i64, state: State<AppState>) -> CmdResult<()> {
    with_vault(&state, |v| janitor::dismiss_action(v, action_id))
}

// ---------- skill: luật thường trực của người dùng ----------

#[tauri::command(async)]
fn skills_list(state: State<AppState>) -> CmdResult<Vec<janitor::skills::Skill>> {
    with_vault(&state, |v| janitor::skills::list(&v.root))
}

#[tauri::command(async)]
fn skills_save(
    skill: janitor::skills::Skill,
    state: State<AppState>,
) -> CmdResult<janitor::skills::Skill> {
    let now = now_secs();
    with_vault(&state, |v| janitor::skills::save(&v.root, skill, now))
}

#[tauri::command(async)]
fn skills_delete(id: String, state: State<AppState>) -> CmdResult<()> {
    with_vault(&state, |v| janitor::skills::delete(&v.root, &id))
}

/// Chạy skill ngay (nút "Chạy ngay" trong Settings). Chạy nền vì agent CLI có thể mất
/// cả phút — xong thì bắn report như janitor.
#[tauri::command(async)]
fn skills_run_now(app: AppHandle, state: State<AppState>) -> CmdResult<()> {
    let root = with_vault(&state, |v| Ok(v.root.clone()))?;
    let pref = state.llm_pref.lock().map_err(err)?.clone();
    spawn_skill_run(app, root, pref, true);
    Ok(())
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Một nhịp skill chạy trên Vault RIÊNG, không giữ lock của app trong lúc chờ
/// agent CLI. `forced` = người dùng bấm chạy tay, bỏ qua mốc thời gian.
fn spawn_skill_run(app: AppHandle, root: std::path::PathBuf, pref: String, forced: bool) {
    use tauri::Emitter;
    let Some(provider) = qa::provider_from_pref(&pref) else {
        if forced {
            let _ = app.emit(
                "skill-run-done",
                "Chưa có LLM nào chạy được (cài Claude Code hoặc Codex CLI)",
            );
        }
        return;
    };
    std::thread::spawn(move || {
        let Ok(mut vault) = Vault::open(&root) else { return };
        match janitor::run_skills(&mut vault, provider) {
            Ok(rows) => {
                if !rows.is_empty() {
                    if let Ok(Some(report)) = janitor::latest_report(&vault) {
                        let _ = app.emit("janitor-report-ready", &report);
                    }
                }
                if forced {
                    let msg = if rows.is_empty() {
                        "Skill đã chạy: không có gì cần làm".to_string()
                    } else {
                        format!("Skill đã chạy: {} việc — xem báo cáo janitor", rows.len())
                    };
                    let _ = app.emit("skill-run-done", msg);
                }
            }
            Err(e) => {
                if forced {
                    let _ = app.emit("skill-run-done", format!("Skill lỗi: {e}"));
                }
            }
        }
    });
}

/// Heartbeat: cứ 5 phút ngó một cái, skill nào quá 1 giờ chưa chạy thì chạy.
/// (Nhịp ngắn hơn chu kỳ để skill vừa thêm được chạy sớm, không phải chờ trọn 1 giờ.)
fn spawn_skill_heartbeat(app: AppHandle) {
    use tauri::Manager;
    const TICK: Duration = Duration::from_secs(5 * 60);
    const EVERY: i64 = 60 * 60;
    // Mốc lần GỌI gần nhất, khác với last_run của skill: chạy lỗi (chưa cài CLI,
    // agent timeout) thì skill không được mark_run — không có cái mốc này thì cứ
    // 5 phút lại gọi agent một lần.
    let mut last_attempt = 0i64;
    std::thread::spawn(move || loop {
        std::thread::sleep(TICK);
        let now = now_secs();
        if now - last_attempt < EVERY {
            continue;
        }
        let state = app.state::<AppState>();
        let root = {
            let guard = match state.vault.lock() {
                Ok(g) => g,
                Err(_) => continue,
            };
            let Some(v) = guard.as_ref() else { continue };
            v.root.clone()
        };
        if !janitor::skills::due(&root, now, EVERY) {
            continue;
        }
        last_attempt = now;
        let pref = state.llm_pref.lock().map(|g| g.clone()).unwrap_or_default();
        spawn_skill_run(app.clone(), root, pref, false);
    });
}

/// Scheduler hằng đêm: kiểm tra mỗi 30 phút, chạy khi lần trước đã quá 24h.
/// (App thường mở cả ngày; lần chạy sẽ rơi vào lúc đêm/sáng sớm một cách tự nhiên.
/// Ai muốn đúng 02:00 kể cả khi app đóng → cron `brain janitor` qua Task Scheduler.)
fn spawn_nightly_janitor(app: AppHandle) {
    use tauri::{Emitter, Manager};
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(30 * 60));
        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let state = app.state::<AppState>();
        let root = {
            let mut guard = match state.vault.lock() {
                Ok(g) => g,
                Err(_) => continue,
            };
            let Some(v) = guard.as_mut() else { continue };
            let due = janitor::last_run_age(v, now_secs).map(|age| age > 24 * 3600).unwrap_or(true);
            if !due {
                continue;
            }
            v.root.clone()
        };
        // Khoá đã nhả — snapshot git chạy ngoài khoá (xem run_janitor_unlocked).
        if let Some(Ok(r)) = run_janitor_unlocked(&state, &root) {
            let _ = app.emit("janitor-report-ready", &r);
            let pref = state.llm_pref.lock().map(|g| g.clone()).unwrap_or_default();
            spawn_janitor_tier2(app.clone(), root, pref);
        }
    });
}

#[derive(Serialize)]
struct GraphNode {
    path: String,
    title: String,
    degree: i64,
}

#[derive(Serialize)]
struct GraphEdge {
    from: String,
    to: String,
}

/// Một link trong vault cho cây "liên quan" ở sidebar. `note` = trỏ tới một note
/// đã resolve (`to` là path của note đó); ngược lại `to` là target thô (ảnh
/// nhúng, file khác, link gãy) — UI tự khớp với danh sách ảnh.
#[derive(Serialize)]
struct LinkRow {
    from: String,
    to: String,
    note: bool,
}

/// Mọi link của vault trong một lần gọi: sidebar tự dựng cây link/backlink tới
/// 3 tầng ở phía UI, bung từng tầng không phải hỏi lại backend.
#[tauri::command(async)]
fn link_index(state: State<AppState>) -> CmdResult<Vec<LinkRow>> {
    with_vault(&state, |v| {
        let mut stmt = v.db.conn.prepare(
            r#"SELECT DISTINCT s.path, COALESCE(t.path, l.target_path), t.path IS NOT NULL
               FROM link l
               JOIN note s ON s.id = l.src_note
               LEFT JOIN note t ON t.id = l.target_note"#,
        )?;
        let rows = stmt
            .query_map([], |r| Ok(LinkRow { from: r.get(0)?, to: r.get(1)?, note: r.get(2)? }))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

#[derive(Serialize)]
struct GraphData {
    nodes: Vec<GraphNode>,
    edges: Vec<GraphEdge>,
}

#[tauri::command(async)]
fn graph_data(state: State<AppState>) -> CmdResult<GraphData> {
    with_vault(&state, |v| {
        let nodes = {
            let mut stmt = v.db.conn.prepare(
                r#"SELECT n.path, n.title,
                          (SELECT COUNT(*) FROM link WHERE target_note = n.id)
                          + (SELECT COUNT(*) FROM link WHERE src_note = n.id AND target_note IS NOT NULL)
                   FROM note n"#,
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(GraphNode { path: r.get(0)?, title: r.get(1)?, degree: r.get(2)? })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let edges = {
            let mut stmt = v.db.conn.prepare(
                r#"SELECT DISTINCT s.path, t.path
                   FROM link l JOIN note s ON s.id = l.src_note JOIN note t ON t.id = l.target_note"#,
            )?;
            let rows = stmt
                .query_map([], |r| Ok(GraphEdge { from: r.get(0)?, to: r.get(1)? }))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        Ok(GraphData { nodes, edges })
    })
}

/// Liệt kê file .canvas trong vault (định dạng JSON Canvas tương thích Obsidian).
/// File trong vault (bỏ qua thư mục hệ thống) có đuôi nằm trong `exts`,
/// trả path tương đối đã chuẩn hóa dấu `/`, sắp xếp sẵn.
fn list_by_ext(root: &std::path::Path, exts: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    walk_by_ext(root, exts, |rel, _| out.push(rel));
    out.sort();
    out
}

/// Duyệt file có đuôi nằm trong `exts` (bỏ thư mục hệ thống), gọi `f` với path
/// tương đối đã chuẩn hóa `/` kèm entry — ai cần metadata thì tự đọc từ entry.
fn walk_by_ext(
    root: &std::path::Path,
    exts: &[&str],
    mut f: impl FnMut(String, &walkdir::DirEntry),
) {
    for entry in walkdir::WalkDir::new(root)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !(e.file_type().is_dir()
                && [".brain", ".obsidian", ".trash", ".git"].contains(&name.as_ref()))
        })
        .filter_map(|e| e.ok())
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let ok = entry
            .path()
            .extension()
            .and_then(|x| x.to_str())
            .is_some_and(|x| exts.iter().any(|e| x.eq_ignore_ascii_case(e)));
        if ok {
            if let Ok(rel) = entry.path().strip_prefix(root) {
                f(rel.to_string_lossy().replace('\\', "/"), &entry);
            }
        }
    }
}

/// Epoch mili-giây của một mốc thời gian file (None nếu hệ điều hành không có).
fn epoch_ms(t: std::io::Result<std::time::SystemTime>) -> Option<i64> {
    let d = t.ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(d.as_millis() as i64)
}

/// `path → [mtime, ctime]` (epoch ms) cho mọi file trong cây sidebar (note,
/// canvas, ảnh) — để sắp "Modified time"/"Created time" như Obsidian. Đọc thẳng
/// từ đĩa chứ không từ index: canvas/ảnh không có trong db, và db chỉ giữ mtime.
/// FS không có birthtime (vài FS trên Linux) → ctime lùi về mtime.
#[tauri::command(async)]
fn file_times(state: State<AppState>) -> CmdResult<HashMap<String, [i64; 2]>> {
    let exts: Vec<&str> = ["md", "canvas"].into_iter().chain(IMAGE_EXTS).collect();
    with_vault(&state, |v| {
        let mut out = HashMap::new();
        walk_by_ext(&v.root, &exts, |rel, entry| {
            let Ok(meta) = entry.metadata() else { return };
            let Some(m) = epoch_ms(meta.modified()) else { return };
            let c = epoch_ms(meta.created()).unwrap_or(m);
            out.insert(rel, [m, c]);
        });
        Ok(out)
    })
}

#[tauri::command(async)]
fn list_canvases(state: State<AppState>) -> CmdResult<Vec<String>> {
    with_vault(&state, |v| Ok(list_by_ext(&v.root, &["canvas"])))
}

/// Ảnh trong vault. Không nằm trong index note nên sidebar phải nạp riêng —
/// thiếu nó thì dán ảnh xong `assets/` hiện ra mà rỗng không.
const IMAGE_EXTS: [&str; 8] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"];

#[tauri::command(async)]
fn list_assets(state: State<AppState>) -> CmdResult<Vec<String>> {
    with_vault(&state, |v| Ok(list_by_ext(&v.root, &IMAGE_EXTS)))
}

fn hit_dto(h: vault_core::db::SearchHit) -> SearchHitDto {
    SearchHitDto {
        path: h.path,
        title: h.title,
        heading_path: h.heading_path,
        start_line: h.start_line,
        snippet: h.snippet,
    }
}

#[tauri::command(async)]
fn backlinks(path: String, state: State<AppState>) -> CmdResult<Vec<BacklinkDto>> {
    with_vault(&state, |v| {
        Ok(v.db
            .backlinks(&path)?
            .into_iter()
            .map(|b| BacklinkDto { src_path: b.src_path, src_title: b.src_title, kind: b.kind })
            .collect())
    })
}

/// Note nào đang nhúng file này — "backlinks" cho ảnh, thứ `backlinks`
/// thường không trả về được vì ảnh không có hàng trong bảng `note`.
#[tauri::command(async)]
fn asset_usage(path: String, state: State<AppState>) -> CmdResult<Vec<BacklinkDto>> {
    with_vault(&state, |v| {
        Ok(v.db
            .asset_usage(&path)?
            .into_iter()
            .map(|b| BacklinkDto { src_path: b.src_path, src_title: b.src_title, kind: b.kind })
            .collect())
    })
}

#[tauri::command(async)]
fn resolve_link(target: String, state: State<AppState>) -> CmdResult<Option<String>> {
    with_vault(&state, |v| v.db.resolve_target(&target))
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .manage(AppState::default())
        .manage(terminal::TermState::default())
        .invoke_handler(tauri::generate_handler![
            open_vault,
            refresh,
            read_note,
            write_note,
            create_note,
            create_folder,
            rename_folder,
            rename_note,
            trash_note,
            trash_folder,
            rename_file,
            tree_order_get,
            tree_order_set,
            duplicate_note,
            abs_path,
            reveal_in_explorer,
            open_external,
            open_url,
            open_note_window,
            search_notes,
            backlinks,
            asset_usage,
            resolve_link,
            related_notes,
            unlinked_mentions,
            ask_vault,
            get_llm_settings,
            set_llm_pref,
            git_sync,
            agent_chat,
            agent_warm,
            agent_reset,
            link_index,
            agent_transform,
            mcp_info,
            mcp_register,
            mcp_unregister,
            plugin_info,
            plugin_install,
            plugin_uninstall,
            note_history,
            history_get,
            term_open,
            term_write,
            term_resize,
            term_kill,
            janitor_run,
            janitor_latest,
            janitor_apply,
            janitor_dismiss,
            skills_list,
            skills_save,
            skills_delete,
            skills_run_now,
            graph_data,
            list_canvases,
            list_assets,
            file_times,
            save_asset,
            import_asset,
            read_asset,
            resolve_asset
        ])
        .setup(|app| {
            spawn_nightly_janitor(app.handle().clone());
            spawn_skill_heartbeat(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("lỗi khởi động tauri");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_attachment_theo_cach_obsidian() {
        let root = std::env::temp_dir().join(format!("sb-att-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for d in ["Daily", "images", "assets", "feature/img", ".git"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        for f in [
            "images/Pasted image 1.png",
            "assets/dup.png",
            "feature/img/dup.png",
            "feature/dup.png",
            "Daily/local.png",
            ".git/Pasted image 9.png",
        ] {
            std::fs::write(root.join(f), "x").unwrap();
        }
        let r = |link: &str, from: Option<&str>| resolve_attachment(&root, link, from);

        // ![[tên]] — ảnh nằm trong images/, link chỉ ghi tên
        assert_eq!(r("Pasted image 1.png", Some("Daily/0912.md")).as_deref(), Some("images/Pasted image 1.png"));
        // không phân biệt hoa thường, có |kích thước
        assert_eq!(r("pasted IMAGE 1.PNG|300", None).as_deref(), Some("images/Pasted image 1.png"));
        // path đầy đủ
        assert_eq!(r("feature/img/dup.png", None).as_deref(), Some("feature/img/dup.png"));
        // tương đối với note
        assert_eq!(r("../images/Pasted image 1.png", Some("Daily/0912.md")).as_deref(), Some("images/Pasted image 1.png"));
        assert_eq!(r("./local.png", Some("Daily/0912.md")).as_deref(), Some("Daily/local.png"));
        // trùng tên: cùng thư mục với note thắng, không thì path ngắn nhất
        assert_eq!(r("dup.png", Some("feature/spec.md")).as_deref(), Some("feature/dup.png"));
        assert_eq!(r("dup.png", Some("Daily/0912.md")).as_deref(), Some("assets/dup.png"));
        // thư mục ghi trong link (dù path không đầy đủ) được ưu tiên
        assert_eq!(r("img/dup.png", None).as_deref(), Some("feature/img/dup.png"));
        // không tìm thấy / thư mục hệ thống / thoát khỏi vault
        assert_eq!(r("không có.png", None), None);
        assert_eq!(r("Pasted image 9.png", None), None);
        assert_eq!(r("../../x.png", Some("Daily/0912.md")), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn walk_by_ext_lists_matching_files_with_times() {
        let root = std::env::temp_dir().join(format!("sb-walk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Daily")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("Daily/0912.md"), "x").unwrap();
        std::fs::write(root.join("pic.PNG"), "x").unwrap();
        std::fs::write(root.join("skip.txt"), "x").unwrap();
        std::fs::write(root.join(".git/hidden.md"), "x").unwrap();

        let mut seen = Vec::new();
        walk_by_ext(&root, &["md", "png"], |rel, entry| {
            let meta = entry.metadata().unwrap();
            let m = epoch_ms(meta.modified()).unwrap();
            assert!(m > 1_600_000_000_000, "mtime phải là epoch ms: {m}");
            seen.push(rel);
        });
        seen.sort();
        assert_eq!(seen, vec!["Daily/0912.md", "pic.PNG"]);
        let _ = std::fs::remove_dir_all(&root);
    }
}
