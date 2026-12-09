//! Chat với agent CLI (Claude Code / Codex) chạy headless với working-dir là vault
//! để sửa nội dung note, làm đẹp format, hoặc tái cấu trúc — stream tiến trình về UI
//! qua event `agent-progress`.

use anyhow::{bail, Context, Result};
use serde::Serialize;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use wait_timeout::ChildExt;

/// Agent có thể chạy nhiều tool call liên tiếp — cho phép tối đa 15 phút.
const AGENT_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Serialize)]
pub struct AgentReply {
    pub text: String,
    pub session_id: Option<String>,
    pub provider: String,
}

#[derive(Clone, Serialize)]
struct AgentProgress {
    label: String,
}

/// Ranh giới làm việc cho agent: chỉ trong vault, giữ wikilink.
fn system_prompt(context_path: Option<&str>) -> String {
    let mut p = String::from(
        "Bạn là agent trợ giúp cho một vault ghi chú Markdown kiểu Obsidian — \
         thư mục làm việc hiện tại chính là vault.\n\
         Quy tắc:\n\
         - Chỉ đọc/sửa file bên trong vault. Không đụng vào .brain/, .git/, .obsidian/.\n\
         - Giữ nguyên wikilink [[...]] trừ khi được yêu cầu; đổi tên/di chuyển file thì cập nhật mọi link trỏ tới.\n\
         - Trả lời ngắn gọn bằng tiếng Việt, cuối câu trả lời liệt kê file đã thay đổi (nếu có).\n\
         - Nếu có MCP server `second-brain`: ưu tiên tool của nó (search_notes, read_note, \
           replace_in_note, rename_note…) — rename_note tự rewrite mọi wikilink, trash_note vào thùng rác.\n\
         - Nếu người dùng phát biểu một QUY TẮC LÂU DÀI cho vault (ví dụ \"note về spec thì \
           đưa vào folder Daily\"), hãy in thêm ở CUỐI câu trả lời một khối:\n\
           ```brain-rule\n<câu luật viết gọn trong một dòng>\n```\n\
           App sẽ lưu khối đó thành skill chạy định kỳ. CHỈ in khi đó thật sự là luật áp dụng \
           về sau — việc làm một lần thì cứ làm, đừng in.\n",
    );
    if let Some(path) = context_path {
        p.push_str(&format!(
            "\nNote người dùng đang mở trong app: \"{path}\". Khi họ nói \"note này\" / \"note đang mở\", \
             luôn hiểu là đúng file đó — TUYỆT ĐỐI không tự đoán note khác \
             (không dò .obsidian/workspace hay tab nào cả).\n"
        ));
    }
    p
}

/// Tách các khối ```brain-rule khỏi câu trả lời của agent.
///
/// Trả về (text đã bỏ khối, danh sách luật). App lưu luật thành skill rồi báo lại
/// cho người dùng — để nguyên khối trong chat thì chỉ là một cục code rác.
pub fn take_rule_blocks(text: &str) -> (String, Vec<String>) {
    let mut rules = Vec::new();
    let mut kept: Vec<&str> = Vec::new();
    let mut inside = false;
    let mut buf: Vec<&str> = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if !inside && (t == "```brain-rule" || t == "~~~brain-rule") {
            inside = true;
            buf.clear();
            continue;
        }
        if inside {
            if t == "```" || t == "~~~" {
                inside = false;
                let rule = buf.join(" ").trim().to_string();
                if !rule.is_empty() {
                    rules.push(rule);
                }
                continue;
            }
            buf.push(line);
            continue;
        }
        kept.push(line);
    }
    // Khối chưa đóng (agent bị cắt giữa chừng): vẫn lấy phần đã gom làm luật.
    if inside {
        let rule = buf.join(" ").trim().to_string();
        if !rule.is_empty() {
            rules.push(rule);
        }
    }
    (kept.join("\n").trim().to_string(), rules)
}

/// `<name>.exe` đầu tiên trên PATH (Windows). Claude Code bản native là `claude.exe`.
#[cfg(windows)]
fn find_exe(name: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(format!("{name}.exe")))
        .find(|p| p.is_file())
}

/// Lệnh chạy một agent CLI.
///
/// Windows: có `<cmd>.exe` trên PATH thì gọi THẲNG exe đó. Đi qua `cmd /c` thì
/// cmd.exe cắt dòng lệnh ở dấu xuống dòng đầu tiên — system prompt nhiều dòng
/// chỉ còn dòng đầu và mọi tham số sau nó (`--mcp-config`, `--resume`) mất
/// sạch; `<`, `>`, `&` trong tham số còn bị cmd hiểu thành toán tử. Chỉ CLI cài
/// qua npm (shim `.cmd`) mới phải qua cmd — khi đó gộp các dòng của tham số lại.
pub(crate) fn shell_command(cmd: &str, args: &[&str]) -> Command {
    #[cfg(windows)]
    let mut c = match find_exe(cmd) {
        Some(exe) => {
            let mut c = Command::new(exe);
            c.args(args);
            c
        }
        None => {
            let mut c = Command::new("cmd");
            c.arg("/c").arg(cmd);
            c.args(args.iter().map(|a| a.replace("\r\n", " ").replace(['\n', '\r'], " ")));
            c
        }
    };
    #[cfg(not(windows))]
    let mut c = {
        let mut c = Command::new(cmd);
        c.args(args);
        c
    };
    // App mở từ một terminal Claude Code thì biến này được thừa kế, và claude
    // con có thể từ chối chạy vì tưởng bị lồng trong phiên khác.
    c.env_remove("CLAUDECODE");
    crate::hide_console(&mut c);
    c
}

pub fn chat(
    app: &AppHandle,
    provider: qa::Provider,
    root: &std::path::Path,
    message: &str,
    context_path: Option<&str>,
    session_id: Option<&str>,
    mcp_config: Option<&std::path::Path>,
) -> Result<AgentReply> {
    // Path nhúng thẳng vào tin nhắn — system prompt có thể không được áp lại khi --resume,
    // và agent từng tự đoán "note đang mở" qua .obsidian/workspace thay vì dùng ngữ cảnh.
    // Process claude "ấm" dựng sẵn trước khi biết note nào đang mở, nên ràng buộc
    // về note đang mở phải đi theo từng tin nhắn chứ không nằm ở system prompt.
    let message = match context_path {
        Some(p) => format!(
            "(Ngữ cảnh: note tôi đang mở là \"{p}\" — \"note này\" / \"note đang mở\" luôn là \
             đúng file đó, đừng tự đoán note khác.)\n\n{message}"
        ),
        None => message.to_string(),
    };
    match provider {
        qa::Provider::ClaudeCli => {
            chat_claude(&|l| emit_progress(app, l), root, &message, session_id, mcp_config)
        }
        // Codex headless dùng server đã đăng ký ở mức user (Settings → MCP → Đăng ký).
        qa::Provider::CodexCli => chat_codex(root, &message, context_path),
    }
}

/// Sửa đúng một vùng chọn trong note: agent chỉ SINH TEXT (không có tool, cwd là thư mục
/// tạm) rồi UI thay vào vùng chọn bằng transaction — nên Ctrl+Z hoàn tác được và tuyệt đối
/// không có nguy cơ agent sửa lan sang file khác.
pub fn transform(
    provider: qa::Provider,
    selection: &str,
    instruction: &str,
    context_path: Option<&str>,
) -> Result<String> {
    let where_ = context_path.map(|p| format!(" trong note \"{p}\"")).unwrap_or_default();
    let prompt = format!(
        "Bạn là trợ lý biên tập Markdown. Người dùng đã chọn một đoạn{where_} và yêu cầu:\n\
         \"{instruction}\"\n\n\
         Chỉ áp dụng yêu cầu đó lên ĐOẠN ĐƯỢC CHỌN dưới đây. Quy tắc bắt buộc:\n\
         - Xuất ra DUY NHẤT nội dung Markdown mới của đoạn đó — không mở bài, không giải thích, \
           không nhắc lại yêu cầu, không bọc toàn bộ kết quả trong ``` (trừ khi chính nội dung cần code block).\n\
         - Đoạn này nằm giữa một note lớn hơn: giữ mức thụt lề và không thêm/bớt dòng trống ở đầu-cuối.\n\
         - Giữ nguyên mọi wikilink [[...]], link, và không bịa thêm thông tin mới.\n\
         - Nếu yêu cầu không rõ hoặc không áp dụng được, trả về đoạn gốc y nguyên.\n\n\
         ĐOẠN ĐƯỢC CHỌN:\n{selection}"
    );
    let out = qa::generate(provider, &prompt)?;
    Ok(strip_wrapper_fence(&out, selection))
}

/// Model hay bọc cả câu trả lời trong ```markdown … ``` — bóc ra, trừ khi bản thân
/// đoạn gốc đã là một fenced block (khi đó fence là nội dung thật).
fn strip_wrapper_fence(out: &str, selection: &str) -> String {
    let t = out.trim_matches('\n');
    if selection.trim_start().starts_with("```") {
        return t.to_string();
    }
    let mut lines: Vec<&str> = t.lines().collect();
    let Some(first) = lines.first().map(|l| l.trim()) else { return t.to_string() };
    let info = first.strip_prefix("```").map(str::trim).unwrap_or("").to_lowercase();
    if !first.starts_with("```") || !matches!(info.as_str(), "" | "markdown" | "md") {
        return t.to_string();
    }
    if lines.last().map(|l| l.trim()) != Some("```") {
        return t.to_string();
    }
    lines.remove(0);
    lines.pop();
    lines.join("\n")
}

// ---- Claude Code: một process "ấm" sống suốt phiên chat ----
//
// `claude -p` mỗi tin nhắn một process thì lần nào cũng trả giá khởi động (nạp
// CLI, chạy hook, dựng MCP server) trước khi model kịp đọc câu hỏi. Ở chế độ
// `--input-format stream-json`, MỘT process nhận nhiều lượt qua stdin (mỗi dòng
// một tin nhắn JSON) và giữ nguyên hội thoại — nên dựng sẵn nó lúc mở panel
// Agent, mỗi tin nhắn sau đó vào thẳng model.

/// Một dòng stdout của process claude, hoặc báo stdout đã đóng (process chết).
enum Line {
    Json(serde_json::Value),
    Eof,
}

struct Warm {
    child: std::process::Child,
    stdin: Option<std::process::ChildStdin>,
    rx: std::sync::mpsc::Receiver<Line>,
    /// Đuôi stderr — để báo lỗi có nội dung thay vì "exit 1" trống trơn.
    stderr: std::sync::Arc<std::sync::Mutex<String>>,
    root: std::path::PathBuf,
    mcp: Option<std::path::PathBuf>,
    /// Session của hội thoại trong process (có sau lượt đầu).
    session_id: Option<String>,
    /// Đã trả lời ít nhất một lượt — process "sạch" mới dùng được cho phiên mới.
    used: bool,
}

static WARM: std::sync::Mutex<Option<Warm>> = std::sync::Mutex::new(None);

/// Giữ tối đa chừng này ký tự cuối của stderr.
const STDERR_TAIL: usize = 4000;

impl Warm {
    fn spawn(root: &std::path::Path, mcp: Option<&std::path::Path>, resume: Option<&str>) -> Result<Warm> {
        let sys = system_prompt(None);
        // `mcp__second-brain` = cho phép mọi tool của server đó không cần hỏi.
        let allowed = if mcp.is_some() {
            "Bash,Edit,Write,MultiEdit,mcp__second-brain"
        } else {
            "Bash,Edit,Write,MultiEdit"
        };
        let mut args = vec![
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--permission-mode",
            "acceptEdits",
            "--allowedTools",
            allowed,
            "--append-system-prompt",
            &sys,
        ];
        let cfg = mcp.map(|p| p.to_string_lossy().into_owned());
        if let Some(cfg) = cfg.as_deref() {
            args.push("--mcp-config");
            args.push(cfg);
        }
        if let Some(id) = resume {
            args.push("--resume");
            args.push(id);
        }
        let mut cmd = shell_command("claude", &args);
        cmd.current_dir(root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().context("không chạy được claude — CLI có trên PATH không?")?;

        let stdout = child.stdout.take().context("stdout không mở được")?;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(|l| l.ok()) {
                let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
                if tx.send(Line::Json(v)).is_err() {
                    return;
                }
            }
            let _ = tx.send(Line::Eof);
        });

        // Vét stderr liên tục: pipe đầy mà không ai đọc thì claude treo.
        let stderr = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        if let Some(mut se) = child.stderr.take() {
            let buf = stderr.clone();
            std::thread::spawn(move || {
                use std::io::Read;
                let mut chunk = [0u8; 4096];
                while let Ok(n) = se.read(&mut chunk) {
                    if n == 0 {
                        break;
                    }
                    if let Ok(mut b) = buf.lock() {
                        b.push_str(&String::from_utf8_lossy(&chunk[..n]));
                        if b.len() > STDERR_TAIL * 2 {
                            let cut = b.len() - STDERR_TAIL;
                            let cut = (cut..b.len()).find(|&i| b.is_char_boundary(i)).unwrap_or(0);
                            b.drain(..cut);
                        }
                    }
                }
            });
        }

        Ok(Warm {
            stdin: child.stdin.take(),
            child,
            rx,
            stderr,
            root: root.to_path_buf(),
            mcp: mcp.map(|p| p.to_path_buf()),
            session_id: resume.map(String::from),
            used: resume.is_some(),
        })
    }

    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn same_place(&self, root: &std::path::Path, mcp: Option<&std::path::Path>) -> bool {
        self.root == root && self.mcp.as_deref() == mcp
    }

    fn stderr_tail(&self) -> String {
        let s = self.stderr.lock().map(|b| b.trim().to_string()).unwrap_or_default();
        let n = s.chars().count();
        s.chars().skip(n.saturating_sub(500)).collect()
    }
}

impl Drop for Warm {
    fn drop(&mut self) {
        // Đóng stdin = hết input → claude tự kết thúc lượt và thoát (dọn luôn MCP
        // server con). Không chịu thoát thì mới giết.
        self.stdin.take();
        if self.child.wait_timeout(Duration::from_millis(1500)).ok().flatten().is_none() {
            let _ = self.child.kill();
        }
    }
}

/// Lỗi của một lượt. `early` = process chết trước khi trả lời được gì (resume
/// hỏng, CLI lỗi khởi động…) — gửi lại trên một process mới là an toàn.
struct TurnErr {
    msg: String,
    early: bool,
}

struct TurnOut {
    text: String,
    session_id: Option<String>,
}

fn emit_progress(app: &AppHandle, label: String) {
    let _ = app.emit("agent-progress", AgentProgress { label });
}

/// Gửi một tin nhắn vào process và đọc stream tới sự kiện `result` của lượt đó.
fn run_turn(w: &mut Warm, progress: &dyn Fn(String), message: &str) -> std::result::Result<TurnOut, TurnErr> {
    let dead = |w: &Warm, early: bool| TurnErr {
        msg: match w.stderr_tail() {
            s if s.is_empty() => "claude dừng giữa chừng (không có thông báo lỗi)".into(),
            s => format!("claude dừng giữa chừng: {s}"),
        },
        early,
    };
    // Bỏ các sự kiện còn tồn từ lúc khởi động (hook…); gặp Eof là process đã chết.
    loop {
        match w.rx.try_recv() {
            Ok(Line::Json(_)) => continue,
            Ok(Line::Eof) | Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                return Err(dead(w, true))
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => break,
        }
    }
    let line = serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": message },
    })
    .to_string();
    let sent = w.stdin.as_mut().map(|s| {
        s.write_all(line.as_bytes())
            .and_then(|_| s.write_all(b"\n"))
            .and_then(|_| s.flush())
    });
    if !matches!(sent, Some(Ok(()))) {
        return Err(dead(w, true));
    }

    let deadline = std::time::Instant::now() + AGENT_TIMEOUT;
    let mut last_text = String::new();
    let mut got_any = false;
    loop {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        let v = match w.rx.recv_timeout(left) {
            Ok(Line::Json(v)) => v,
            Ok(Line::Eof) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(dead(w, !got_any))
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let _ = w.child.kill();
                return Err(TurnErr {
                    msg: format!("agent không xong trong {} phút", AGENT_TIMEOUT.as_secs() / 60),
                    early: false,
                });
            }
        };
        match v["type"].as_str() {
            Some("assistant") => {
                got_any = true;
                for c in v["message"]["content"].as_array().unwrap_or(&Vec::new()) {
                    match c["type"].as_str() {
                        Some("text") => {
                            if let Some(t) = c["text"].as_str() {
                                last_text = t.to_string();
                                progress(t.chars().take(90).collect::<String>());
                            }
                        }
                        Some("tool_use") => {
                            let name = c["name"].as_str().unwrap_or("tool");
                            let target = c["input"]["file_path"]
                                .as_str()
                                .or_else(|| c["input"]["command"].as_str())
                                .or_else(|| c["input"]["pattern"].as_str())
                                .unwrap_or("");
                            progress(format!("⚙ {name} {}", target.chars().take(70).collect::<String>()));
                        }
                        _ => {}
                    }
                }
            }
            Some("result") => {
                let sid = v["session_id"].as_str().map(String::from);
                let result = v["result"].as_str().unwrap_or("").trim().to_string();
                if v["is_error"].as_bool().unwrap_or(false) {
                    let kind = v["subtype"].as_str().unwrap_or("error");
                    let why = if !result.is_empty() {
                        result
                    } else {
                        v["errors"].to_string()
                    };
                    // Hỏng ngay khi bắt đầu, chưa chạy gì (điển hình: --resume một
                    // session không còn → "No conversation found") — thử lại được.
                    let early = !got_any && kind == "error_during_execution";
                    return Err(TurnErr { msg: format!("claude báo lỗi ({kind}): {why}"), early });
                }
                let text = if result.is_empty() { last_text } else { result };
                if text.is_empty() {
                    return Err(TurnErr { msg: "claude trả về rỗng".into(), early: false });
                }
                return Ok(TurnOut { text, session_id: sid });
            }
            _ => {}
        }
    }
}

/// Dựng sẵn process claude cho vault này (gọi khi mở panel Agent). Đã có process
/// còn sống ở đúng vault thì để yên — kể cả khi nó đang giữ một hội thoại.
pub fn warm_up(root: &std::path::Path, mcp: Option<&std::path::Path>) -> Result<()> {
    let mut g = WARM.lock().map_err(|_| anyhow::anyhow!("agent lock hỏng"))?;
    if let Some(w) = g.as_mut() {
        if w.same_place(root, mcp) && w.alive() {
            return Ok(());
        }
    }
    *g = None;
    *g = Some(Warm::spawn(root, mcp, None)?);
    Ok(())
}

/// "Phiên mới": bỏ hội thoại cũ, dựng sẵn một process sạch.
pub fn reset(root: &std::path::Path, mcp: Option<&std::path::Path>) -> Result<()> {
    let mut g = WARM.lock().map_err(|_| anyhow::anyhow!("agent lock hỏng"))?;
    *g = None;
    *g = Some(Warm::spawn(root, mcp, None)?);
    Ok(())
}

/// Claude Code headless trên process ấm. `session_id` là phiên UI đang giữ:
/// trùng phiên của process thì gửi thẳng; khác (process đã chết, đổi vault…) thì
/// dựng process mới với `--resume` để không mất ngữ cảnh.
fn chat_claude(
    progress: &dyn Fn(String),
    root: &std::path::Path,
    message: &str,
    session_id: Option<&str>,
    mcp: Option<&std::path::Path>,
) -> Result<AgentReply> {
    let mut g = WARM.lock().map_err(|_| anyhow::anyhow!("agent lock hỏng"))?;
    let mut resume = session_id;
    for attempt in 0..3 {
        let reusable = g.as_mut().is_some_and(|w| {
            w.same_place(root, mcp)
                && w.alive()
                && match session_id {
                    Some(id) => w.session_id.as_deref() == Some(id),
                    None => !w.used,
                }
        });
        let spawned = !reusable || attempt > 0;
        if spawned {
            *g = None;
            progress("khởi động Claude…".into());
            *g = Some(Warm::spawn(root, mcp, resume)?);
        }
        let w = g.as_mut().expect("vừa dựng");
        match run_turn(w, progress, message) {
            Ok(out) => {
                w.session_id = out.session_id.or(w.session_id.take());
                w.used = true;
                return Ok(AgentReply {
                    text: out.text,
                    session_id: w.session_id.clone(),
                    provider: "claude".into(),
                });
            }
            // Chết ngay từ đầu: thử lại trên process mới. Nếu chính process dựng
            // với --resume chết thì session cũ không mở lại được nữa — bỏ resume,
            // mất ngữ cảnh còn hơn kẹt hẳn.
            Err(e) if e.early && attempt < 2 => {
                if spawned && resume.is_some() {
                    resume = None;
                    progress("không mở lại được phiên cũ — bắt đầu phiên mới…".into());
                }
                continue;
            }
            Err(e) => {
                if !w.alive() {
                    *g = None;
                }
                bail!(e.msg);
            }
        }
    }
    bail!("claude không khởi động được")
}

/// Codex exec: không giữ session giữa các lần gọi — mỗi tin nhắn là một lượt độc lập.
fn chat_codex(root: &std::path::Path, message: &str, context_path: Option<&str>) -> Result<AgentReply> {
    let prompt = format!("{}\n\n{message}", system_prompt(context_path));
    // Kết quả lấy qua file, KHÔNG qua stdout: codex exec đổ toàn bộ log lẫn câu
    // trả lời ra stderr, stdout rỗng — lọc log bằng tay thì lúc được lúc không.
    // PID thôi chưa đủ: heartbeat skill và chat có thể gọi codex cùng lúc trong
    // cùng một tiến trình — hai lượt sẽ ghi đè file của nhau.
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let out_file = std::env::temp_dir()
        .join(format!("second-brain-codex-{}-{seq}.txt", std::process::id()));
    let _ = std::fs::remove_file(&out_file);
    let out_arg = out_file.to_string_lossy().into_owned();
    let mut cmd = shell_command(
        "codex",
        &[
            "exec",
            // --full-auto đã deprecated; đây là mức tương đương còn được nhận.
            "--sandbox",
            "workspace-write",
            // Vault hiếm khi là git repo, mà không có cờ này codex từ chối chạy
            // với đúng một dòng "Not inside a trusted directory".
            "--skip-git-repo-check",
            "-o",
            &out_arg,
            "-",
        ],
    );
    cmd.current_dir(root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().context("không chạy được codex — CLI có trên PATH không?")?;
    child.stdin.take().context("stdin không mở được")?.write_all(prompt.as_bytes())?;

    // Phải vét cả hai pipe ở thread riêng: codex nói rất nhiều qua stderr, pipe
    // đầy mà không ai đọc là tiến trình treo cho tới khi hết timeout.
    let mut stdout = child.stdout.take().context("stdout không mở được")?;
    let mut stderr = child.stderr.take().context("stderr không mở được")?;
    let out_reader = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        buf
    });
    let err_reader = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = String::new();
        let _ = stderr.read_to_string(&mut buf);
        buf
    });

    let status = match child.wait_timeout(AGENT_TIMEOUT)? {
        Some(status) => status,
        None => {
            let _ = child.kill();
            let _ = std::fs::remove_file(&out_file);
            bail!("agent không xong trong {} phút", AGENT_TIMEOUT.as_secs() / 60);
        }
    };
    let stdout_text = out_reader.join().unwrap_or_default();
    let stderr_text = err_reader.join().unwrap_or_default();
    let last = std::fs::read_to_string(&out_file).unwrap_or_default();
    let _ = std::fs::remove_file(&out_file);

    if !status.success() {
        bail!("codex thất bại: {}", qa::explain_codex_failure(&stderr_text));
    }
    // Ưu tiên file -o; bản codex cũ không có cờ đó thì lọc stdout như trước.
    let text = if !last.trim().is_empty() {
        last.trim().to_string()
    } else {
        qa::clean_codex_output(&stdout_text)
    };
    if text.is_empty() {
        bail!("codex chạy xong nhưng không trả về nội dung nào: {}", qa::explain_codex_failure(&stderr_text));
    }
    Ok(AgentReply { text, session_id: None, provider: "codex".into() })
}

#[cfg(test)]
mod tests {
    use super::strip_wrapper_fence;

    #[test]
    fn strips_markdown_wrapper() {
        let out = "```markdown\n| a | b |\n| - | - |\n```";
        assert_eq!(strip_wrapper_fence(out, "a, b"), "| a | b |\n| - | - |");
    }

    #[test]
    fn keeps_real_code_block() {
        let out = "```rust\nfn main() {}\n```";
        assert_eq!(strip_wrapper_fence(out, "fn main"), out);
    }

    #[test]
    fn keeps_fence_when_selection_was_a_fence() {
        let out = "```\nfoo\n```";
        assert_eq!(strip_wrapper_fence(out, "```\nbar\n```"), out);
    }

    #[test]
    fn leaves_plain_text_alone() {
        assert_eq!(strip_wrapper_fence("\nxin chào\n", "chào"), "xin chào");
    }
}

#[cfg(test)]
mod rule_block_tests {
    use super::*;

    #[test]
    fn tach_khoi_brain_rule_khoi_cau_tra_loi() {
        let text = "Đã chuyển 2 note.\n\n```brain-rule\nNote về spec thì đưa vào folder Daily\n```";
        let (clean, rules) = take_rule_blocks(text);
        assert_eq!(clean, "Đã chuyển 2 note.");
        assert_eq!(rules, vec!["Note về spec thì đưa vào folder Daily".to_string()]);
    }

    #[test]
    fn khong_co_khoi_thi_giu_nguyen() {
        let text = "chỉ là câu trả lời```json\n{}\n```";
        let (clean, rules) = take_rule_blocks(text);
        assert_eq!(clean, text);
        assert!(rules.is_empty());
    }

    #[test]
    fn khoi_chua_dong_van_lay_duoc_luat() {
        let (clean, rules) = take_rule_blocks("ok\n```brain-rule\nGắn tag #hop cho note họp");
        assert_eq!(clean, "ok");
        assert_eq!(rules.len(), 1);
    }
}

#[cfg(test)]
mod warm_tests {
    use super::*;

    /// Tham số nhiều dòng, có nháy và `<>&` phải tới tay process con nguyên vẹn —
    /// trước đây đi qua `cmd /c` nên bị cắt ở dòng đầu.
    #[test]
    fn tham_so_nhieu_dong_toi_nguyen_ven() {
        #[cfg(windows)]
        if find_exe("node").is_none() {
            eprintln!("bỏ qua: không có node.exe trên PATH");
            return;
        }
        let arg = "dòng 1\ndòng 2 (\"nháy\")\n<luật> & 50% xong";
        let out = shell_command("node", &["-e", "process.stdout.write(process.argv[1])", arg])
            .output()
            .expect("chạy node");
        assert_eq!(String::from_utf8_lossy(&out.stdout), arg);
    }

    /// Chạy tay: `cargo test -p second-brain warm_e2e -- --ignored --nocapture`.
    /// Gọi model thật: một process, hai lượt, cùng session, lượt hai nhanh hơn.
    #[test]
    #[ignore]
    fn warm_e2e_hai_luot_cung_process() {
        let dir = std::env::temp_dir().join(format!("sb-warm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = |l: String| eprintln!("  · {l}");

        let t = std::time::Instant::now();
        warm_up(&dir, None).unwrap();
        eprintln!("warm_up: {:?}", t.elapsed());
        // Cho process kịp khởi động như lúc người dùng còn đang gõ.
        std::thread::sleep(Duration::from_secs(5));

        let t = std::time::Instant::now();
        let a = chat_claude(&log, &dir, "Trả lời đúng một từ: táo", None, None).unwrap();
        eprintln!("lượt 1 ({:?}): {:?} sid={:?}", t.elapsed(), a.text, a.session_id);

        let t = std::time::Instant::now();
        let b = chat_claude(&log, &dir, "Từ bạn vừa trả lời là gì? Đúng một từ.", a.session_id.as_deref(), None)
            .unwrap();
        eprintln!("lượt 2 ({:?}): {:?} sid={:?}", t.elapsed(), b.text, b.session_id);
        assert_eq!(a.session_id, b.session_id, "phải cùng một hội thoại");
        assert!(b.text.to_lowercase().contains("táo"), "phải nhớ lượt trước: {}", b.text);

        // Session lạ (process mới phải --resume một id không tồn tại) → tự rơi về phiên mới.
        reset(&dir, None).unwrap();
        let c = chat_claude(&log, &dir, "Trả lời đúng một từ: lê", Some("00000000-0000-0000-0000-000000000000"), None)
            .unwrap();
        eprintln!("resume hỏng → {:?} sid={:?}", c.text, c.session_id);
        assert!(c.session_id.is_some());

        *WARM.lock().unwrap() = None;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
