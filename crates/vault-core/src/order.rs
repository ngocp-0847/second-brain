//! Thứ tự sắp tay của file explorer, lưu ở `.brain/order.json`.
//!
//! Khác với `cache.db`, đây là dữ liệu NGƯỜI DÙNG tạo ra (kéo-thả), không tái
//! tạo được từ file .md — nên không đặt trong cache (bị xoá khi đổi schema) mà
//! là một file JSON nhỏ đi theo vault qua git, mỗi tên một dòng để merge được.
//!
//! Định dạng: khoá là path folder (`""` = gốc vault), giá trị là tên con theo
//! thứ tự hiển thị; folder có hậu tố `/`. Thưa: folder chưa từng kéo thì không
//! có khoá. Tên không còn tồn tại được UI bỏ qua lúc đọc.
//!
//! Không giữ trạng thái trong bộ nhớ: mỗi thao tác đọc lại file (vài KB), sửa,
//! rồi ghi nguyên tử. Nhờ vậy app GUI và MCP server (process riêng) cùng sửa
//! mà không đè thay đổi của nhau.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const ORDER_FILE: &str = "order.json";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TreeOrder {
    #[serde(default = "version_1")]
    pub version: u32,
    #[serde(default)]
    pub folders: BTreeMap<String, Vec<String>>,
}

fn version_1() -> u32 {
    1
}

pub fn order_path(root: &Path) -> PathBuf {
    root.join(".brain").join(ORDER_FILE)
}

/// Đọc thứ tự. Chưa có file → rỗng. File hỏng (vd. conflict git chưa giải) → lỗi,
/// để bên gọi KHÔNG ghi đè mất dữ liệu người dùng đang cần sửa tay.
pub fn load(root: &Path) -> Result<TreeOrder> {
    let p = order_path(root);
    let text = match std::fs::read_to_string(&p) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(TreeOrder::default()),
        Err(e) => return Err(e.into()),
    };
    if text.trim().is_empty() {
        return Ok(TreeOrder::default());
    }
    serde_json::from_str(&text).with_context(|| format!("{} không hợp lệ", p.display()))
}

/// Ghi nguyên tử: tmp rồi rename (rename trên Windows thay được file đích).
fn save(root: &Path, order: &TreeOrder) -> Result<()> {
    let p = order_path(root);
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut text = serde_json::to_string_pretty(&TreeOrder { version: 1, ..order.clone() })?;
    text.push('\n');
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, &p)?;
    Ok(())
}

/// Đọc → sửa → ghi (chỉ ghi khi `f` báo có đổi). File hỏng thì bỏ qua thao tác.
pub fn update(root: &Path, f: impl FnOnce(&mut TreeOrder) -> bool) -> Result<()> {
    let mut order = load(root)?;
    if f(&mut order) {
        save(root, &order)?;
    }
    Ok(())
}

/// Như `update` nhưng không làm hỏng thao tác chính (đổi tên, xoá…) nếu lỗi.
pub fn update_quiet(root: &Path, f: impl FnOnce(&mut TreeOrder) -> bool) {
    if let Err(e) = update(root, f) {
        eprintln!("[order] bỏ qua cập nhật thứ tự: {e:#}");
    }
}

/// (folder cha, tên) của một path tương đối.
fn split(rel: &str) -> (String, String) {
    let rel = rel.trim_matches('/').replace('\\', "/");
    match rel.rsplit_once('/') {
        Some((d, n)) => (d.to_string(), n.to_string()),
        None => (String::new(), rel),
    }
}

fn entry(name: &str, is_dir: bool) -> String {
    if is_dir { format!("{name}/") } else { name.to_string() }
}

fn is_under(key: &str, dir: &str) -> bool {
    key == dir || key.starts_with(&format!("{dir}/"))
}

impl TreeOrder {
    /// Thay thứ tự của một folder. Mảng rỗng = bỏ khoá (về sort mặc định).
    pub fn set(&mut self, dir: &str, names: Vec<String>) -> bool {
        let dir = dir.trim_matches('/').to_string();
        if names.is_empty() {
            return self.folders.remove(&dir).is_some();
        }
        if self.folders.get(&dir) == Some(&names) {
            return false;
        }
        self.folders.insert(dir, names);
        true
    }

    /// File/folder đổi tên hoặc di chuyển `old_rel` → `new_rel`.
    /// - Cùng folder: thay tên tại chỗ, giữ nguyên vị trí.
    /// - Khác folder: gỡ khỏi folder cũ; folder mới đã sắp tay thì nối vào cuối
    ///   (UI đặt lại vị trí ngay sau đó nếu thả vào một chỗ cụ thể).
    /// - Folder: mọi khoá con đổi tiền tố theo.
    pub fn on_move(&mut self, old_rel: &str, new_rel: &str, is_dir: bool) -> bool {
        let (od, on) = split(old_rel);
        let (nd, nn) = split(new_rel);
        let old_e = entry(&on, is_dir);
        let new_e = entry(&nn, is_dir);
        let mut changed = false;

        if od == nd {
            if let Some(list) = self.folders.get_mut(&od) {
                for e in list.iter_mut().filter(|e| **e == old_e) {
                    *e = new_e.clone();
                    changed = true;
                }
            }
        } else {
            if let Some(list) = self.folders.get_mut(&od) {
                let before = list.len();
                list.retain(|e| *e != old_e);
                changed |= list.len() != before;
            }
            if let Some(list) = self.folders.get_mut(&nd) {
                if !list.contains(&new_e) {
                    list.push(new_e);
                    changed = true;
                }
            }
        }

        if is_dir {
            let old_dir = old_rel.trim_matches('/').replace('\\', "/");
            let new_dir = new_rel.trim_matches('/').replace('\\', "/");
            let keys: Vec<String> =
                self.folders.keys().filter(|k| is_under(k, &old_dir)).cloned().collect();
            for k in keys {
                let v = self.folders.remove(&k).unwrap_or_default();
                self.folders.insert(format!("{new_dir}{}", &k[old_dir.len()..]), v);
                changed = true;
            }
        }
        changed
    }

    /// File/folder bị xoá (vào thùng rác): gỡ tên, folder thì bỏ luôn các khoá con.
    pub fn on_remove(&mut self, rel: &str, is_dir: bool) -> bool {
        let (d, n) = split(rel);
        let e = entry(&n, is_dir);
        let mut changed = false;
        if let Some(list) = self.folders.get_mut(&d) {
            let before = list.len();
            list.retain(|x| *x != e);
            changed |= list.len() != before;
        }
        if is_dir {
            let dir = rel.trim_matches('/').replace('\\', "/");
            let before = self.folders.len();
            self.folders.retain(|k, _| !is_under(k, &dir));
            changed |= self.folders.len() != before;
        }
        changed
    }

    /// Bản sao mới nằm ngay sau bản gốc (nếu folder đã sắp tay).
    pub fn insert_after(&mut self, src_rel: &str, new_rel: &str) -> bool {
        let (d, sn) = split(src_rel);
        let (nd, nn) = split(new_rel);
        if d != nd {
            return false;
        }
        let Some(list) = self.folders.get_mut(&d) else { return false };
        if list.contains(&nn) {
            return false;
        }
        match list.iter().position(|e| *e == sn) {
            Some(i) => list.insert(i + 1, nn),
            None => list.push(nn),
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn o(pairs: &[(&str, &[&str])]) -> TreeOrder {
        TreeOrder {
            version: 1,
            folders: pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.iter().map(|s| s.to_string()).collect()))
                .collect(),
        }
    }

    #[test]
    fn doi_ten_cung_folder_giu_vi_tri() {
        let mut t = o(&[("Daily", &["b.md", "a.md", "c.md"])]);
        assert!(t.on_move("Daily/a.md", "Daily/z.md", false));
        assert_eq!(t, o(&[("Daily", &["b.md", "z.md", "c.md"])]));
    }

    #[test]
    fn di_chuyen_sang_folder_khac() {
        let mut t = o(&[("", &["Daily/", "x.md"]), ("Daily", &["a.md"])]);
        assert!(t.on_move("x.md", "Daily/x.md", false));
        assert_eq!(t, o(&[("", &["Daily/"]), ("Daily", &["a.md", "x.md"])]));
        // Folder đích chưa sắp tay → không tự tạo khoá.
        let mut t = o(&[("", &["x.md"])]);
        assert!(t.on_move("x.md", "Inbox/x.md", false));
        assert_eq!(t, o(&[("", &[])]));
    }

    #[test]
    fn doi_ten_folder_doi_tien_to_khoa_con() {
        let mut t = o(&[
            ("", &["feature/", "a.md"]),
            ("feature", &["b/", "x.md"]),
            ("feature/b", &["y.md"]),
            ("featureX", &["z.md"]),
        ]);
        assert!(t.on_move("feature", "release", true));
        assert_eq!(
            t,
            o(&[
                ("", &["release/", "a.md"]),
                ("release", &["b/", "x.md"]),
                ("release/b", &["y.md"]),
                ("featureX", &["z.md"]),
            ])
        );
        // Di chuyển folder vào folder khác.
        assert!(t.on_move("release/b", "b", true));
        assert_eq!(
            t,
            o(&[("", &["release/", "a.md", "b/"]), ("release", &["x.md"]), ("b", &["y.md"]), ("featureX", &["z.md"])])
        );
    }

    #[test]
    fn xoa_go_ten_va_khoa_con() {
        let mut t = o(&[("", &["d/", "a.md"]), ("d", &["x.md"]), ("d/e", &["y.md"]), ("dd", &["k.md"])]);
        assert!(t.on_remove("d", true));
        assert_eq!(t, o(&[("", &["a.md"]), ("dd", &["k.md"])]));
        assert!(t.on_remove("a.md", false));
        assert!(!t.on_remove("khong-co.md", false));
    }

    #[test]
    fn ban_sao_dung_sau_ban_goc() {
        let mut t = o(&[("", &["a.md", "b.md"])]);
        assert!(t.insert_after("a.md", "a 1.md"));
        assert_eq!(t, o(&[("", &["a.md", "a 1.md", "b.md"])]));
    }

    #[test]
    fn ghi_doc_nguyen_tu_va_file_hong_khong_bi_ghi_de() {
        let dir = std::env::temp_dir().join(format!("brain-order-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.as_path();
        assert_eq!(load(root).unwrap(), TreeOrder::default());
        update(root, |t| t.set("", vec!["b.md".into(), "a.md".into()])).unwrap();
        let text = std::fs::read_to_string(order_path(root)).unwrap();
        // Mỗi tên một dòng → git merge theo dòng được.
        assert!(text.contains("\n      \"b.md\",\n      \"a.md\"\n"), "{text}");
        assert_eq!(load(root).unwrap(), o(&[("", &["b.md", "a.md"])]));
        // Không còn file tmp sót lại.
        assert!(!order_path(root).with_extension("json.tmp").exists());

        std::fs::write(order_path(root), "<<<<<<< HEAD\n{").unwrap();
        assert!(update(root, |t| t.set("", vec!["x.md".into()])).is_err());
        assert_eq!(std::fs::read_to_string(order_path(root)).unwrap(), "<<<<<<< HEAD\n{");
    }
}
