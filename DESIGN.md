---
version: alpha
name: Second Brain
description: Visual identity của app quản lý tri thức local-first — tĩnh lặng, lấy nội dung làm trung tâm. Hai theme sáng/tối cùng một bộ token.
# Bộ token dark (mặc định). Khớp 1-1 với :root trong ui/src/styles.css.
colors:
  primary: "#A68AF9"
  accent-strong: "#C9B8FF"
  accent-bg: "#8A5CF52E"
  accent-bg-hover: "#8A5CF547"
  accent-border: "#8A5CF580"
  bg: "#1E1E1E"
  bg-ribbon: "#262626"
  bg-side: "#262626"
  bg-panel: "#2A2A2A"
  border: "#363636"
  border-card: "#444444"
  fg: "#DADADA"
  fg-strong: "#ECECEC"
  fg-soft: "#B3B3B3"
  fg-muted: "#999999"
  fg-faint: "#707070"
  link: "#8FA8FF"
  success: "#9ECE8F"
  warning: "#E8C76A"
  danger: "#E0876A"
  code: "#E0B06A"
  hover: "#FFFFFF13"
  hover-soft: "#FFFFFF0A"
  overlay: "#00000080"
  selection: "#4A3D75"
  line-active: "#FFFFFF08"
  scrollbar: "#3F3F3F"
  canvas-dot: "#FFFFFF12"
  group-bg: "#FFFFFF06"
  edge: "#5C5C5C"
  on-sticky: "#222222"
# Cùng tên token, khác giá trị. Khớp 1-1 với :root[data-theme="light"].
colorsLight:
  primary: "#8A5CF5"
  accent-strong: "#6A3EE0"
  accent-bg: "#8A5CF51F"
  accent-bg-hover: "#8A5CF533"
  accent-border: "#8A5CF566"
  bg: "#FFFFFF"
  bg-ribbon: "#F6F6F6"
  bg-side: "#F6F6F6"
  bg-panel: "#FFFFFF"
  border: "#E0E0E0"
  border-card: "#D0D0D0"
  fg: "#222222"
  fg-strong: "#1A1A1A"
  fg-soft: "#5C5C5C"
  fg-muted: "#707070"
  fg-faint: "#9A9A9A"
  link: "#3B5BDB"
  success: "#3F8F4F"
  warning: "#9A7212"
  danger: "#C0492A"
  code: "#A8600A"
  hover: "#00000013"
  hover-soft: "#0000000A"
  overlay: "#00000040"
  selection: "#DDD3FD"
  line-active: "#00000006"
  scrollbar: "#D0D0D0"
  canvas-dot: "#00000014"
  group-bg: "#00000008"
  edge: "#A0A0A0"
  on-sticky: "#222222"
typography:
  body:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 14px
    lineHeight: 1.5
  ui-small:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 13px
  ui-smaller:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 12px
  editor:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 16px
    lineHeight: 1.5
  mono:
    fontFamily: Cascadia Code, Consolas, monospace
    fontSize: 13px
  panel-title:
    fontFamily: Segoe UI Variable Text, Segoe UI, system-ui, sans-serif
    fontSize: 12px
    fontWeight: 600
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
rounded:
  sm: 6px
  md: 8px
  lg: 10px
  full: 9999px
components:
  button-primary:
    backgroundColor: "{colors.accent-bg}"
    textColor: "{colors.accent-strong}"
    borderColor: "{colors.accent-border}"
    rounded: "{rounded.sm}"
  button-ghost:
    backgroundColor: transparent
    textColor: "{colors.fg}"
    rounded: "{rounded.md}"
  modal:
    backgroundColor: "{colors.bg-panel}"
    borderColor: "{colors.border}"
    rounded: "{rounded.lg}"
  card:
    backgroundColor: "{colors.bg-panel}"
    borderColor: "{colors.border-card}"
    rounded: "{rounded.lg}"
---

## Overview

Second Brain là công cụ tư duy dùng hằng ngày, nhiều giờ liền. Thiết kế phải **tĩnh lặng và nhường chỗ cho nội dung**: nền trầm, chữ tương phản vừa đủ (không trắng tinh, không đen tuyệt đối), một màu nhấn tím duy nhất. Không trang trí thừa, không gradient ồn ào, không animation gây chú ý. Cảm giác chuẩn ở dark: một thư viện đêm — ấm, tập trung, đáng tin; ở light: một trang giấy sạch dưới ánh sáng ban ngày — cùng sự tĩnh lặng đó. Nền xám trung tính và bảng màu chữ theo theme mặc định của Obsidian, để người quen Obsidian chuyển sang không thấy lạ.

## Theme

Hai theme dùng **cùng một bộ tên token**, chỉ khác giá trị — không có token nào chỉ tồn tại ở một theme. Người dùng chọn `system` / `light` / `dark`; `system` được quy đổi qua `matchMedia` rồi đóng dấu `data-theme` tường minh lên `<html>` **trước khi paint**, nên CSS chỉ cần biết hai trạng thái.

Quy tắc khi đặt giá trị cho theme mới:
- Giữ **nghĩa** của token, không giữ độ sáng. `accent-strong` luôn là nấc tương phản cao hơn `accent` — ở dark nó sáng hơn, ở light nó sẫm hơn.
- `hover`/`hover-soft` là lớp phủ trắng ở dark và lớp phủ đen ở light.
- Màu nhấn phải đủ tương phản trên nền của chính theme đó (tím sáng `#a68af9` của dark không đủ đọc trên nền trắng — light dùng `#8a5cf5` của Obsidian).
- **Không mượn token nền làm màu chữ.** Nền cố định (giấy nhớ pastel) cần token mực riêng (`on-sticky`) giữ nguyên ở cả hai theme.
- Renderer không hiểu `var()` (canvas 2D của graph, xterm, mermaid) phải đọc token lúc chạy hoặc được báo đổi theme tường minh.

## Colors

- Nền chia 4 tầng theo độ sâu: `bg-ribbon` (chìm nhất, ngoài cùng) → `bg-side` (sidebar) → `bg` (vùng nội dung) → `bg-panel` (modal/card nổi trên cùng). Đi từ ngoài vào trong là đi từ chìm đến nổi — người dùng luôn biết mình đang nhìn tầng nào. Ở dark "chìm" nghĩa là tối hơn, ở light nghĩa là xám hơn.
- Chữ có 5 nấc rõ ràng: `fg-strong` (heading) → `fg` (thân bài) → `fg-soft` → `fg-muted` (phụ chú) → `fg-faint` (hint, placeholder). **Không tự chế giá trị xám mới** — chỉ dùng 5 nấc này.
- `primary` (tím) là màu nhấn **duy nhất**, dành cho: wikilink, phần tử đang active, nút hành động chính. Link ngoài dùng `link` (xanh). Trạng thái dùng đúng bộ `success`/`warning`/`danger`.

## Typography

- Một font UI duy nhất (Segoe UI Variable Text → Segoe UI → system-ui); code dùng Cascadia/Consolas. Không thêm font. Khai báo qua `--font-ui`, `--font-text`, `--font-mono`.
- Thang chữ theo Obsidian, khai báo bằng token: `--fs-ui-smaller` 12px (meta, status bar, phụ chú), `--fs-ui-small` 13px (sidebar, tab, header, chat), `--fs-ui-medium` 15px, `--fs-text` 16px (nội dung note), `--fs-ui-tiny` 11px chỉ cho badge. **Không dùng cỡ lẻ** (11.5, 12.5, 13.5px).
- Tiêu đề trong note theo tỉ lệ của Obsidian: H1 1.618em (700), H2 1.462em, H3 1.318em, H4 1.188em, H5 1.076em, H6 1em (600). Inline title cùng cỡ H1.
- Tiêu đề panel (backlinks, canvas…) dùng kiểu `panel-title`: 12px, đậm 600, màu `fg-muted`, không viết hoa.
- Sidebar: chữ màu `fg-soft` (muted), trỏ chuột thì sáng lên `fg-strong`; file đang mở là nền `hover` trung tính + chữ `fg-strong` — accent để dành cho vùng chọn nhiều và đích thả.

## Layout

- Bố cục cột cố định: ribbon 46px → sidebar 230px → nội dung co giãn → panel phải 230px; status bar 26px suốt chiều ngang.
- Khoảng cách theo thang `spacing`, mặc định `sm` (8px) trong nhóm, `md` (12px) giữa các nhóm. Không dùng số lẻ ngoài thang.
- Nội dung editor giới hạn 46rem, căn giữa — dòng dài quá khó đọc.

## Elevation & Depth

Độ sâu thể hiện bằng **màu nền + border**, hạn chế shadow. Chỉ phần tử nổi thật sự (modal, card canvas, toolbar nổi) được dùng shadow (`0 18px 50px #00000080` cho modal, nhẹ hơn cho card). Không dùng shadow cho phần tử nằm trong luồng.

## Shapes

Bo góc theo thang `rounded`: 6px cho phần tử nhỏ (nút, item), 8px cho khối trung bình, 10px cho modal/card. Không bo tròn hoàn toàn trừ khi là badge/pill.

## Components

- **button-primary**: nền `accent-bg`, viền `accent-border`, chữ `accent-strong` — dùng cho hành động chính duy nhất trong một ngữ cảnh (Áp dụng, Lưu thành note).
- **button-ghost**: trong suốt, hover mới hiện nền `hover` — dùng cho icon và hành động phụ.
- **modal**: nền `bg-panel`, viền `border`, bo `lg`, overlay `#00000066`.
- Icon dùng **SVG stroke 1.75px, currentColor**, cỡ theo token: `--icon-m` 18px (ribbon, thanh công cụ sidebar, nút của note), `--icon-s` 16px (nút điều hướng, chat), `--icon-xs` 14px (tab, chip) — nút icon có màu `fg-muted`, hover lên `fg-strong` — **không dùng emoji làm icon ở bất kỳ đâu**. Emoji màu không ăn `currentColor` nên không đổi theo theme và không đồng bộ với SVG. Nguồn icon duy nhất: Lucide, khai báo lại theo tên ngữ nghĩa trong `ui/src/icons.tsx`; stroke-width đặt một lần qua `LucideProvider`, cỡ đặt bằng CSS.

## Do's and Don'ts

**Do**
- Dùng token qua CSS custom property (`var(--accent)`) — không hardcode hex trong rule mới.
- Giữ mỗi màn hình đúng một hành động chính (một button-primary).
- Hover đổi nền, không đổi layout (không dịch chuyển phần tử).

**Don't**
- Không thêm màu nhấn thứ hai; không dùng tím cho lỗi/cảnh báo.
- Không dùng pure black; chữ không dùng pure white. Nền vùng note ở light là `#ffffff` như Obsidian.
- Không hardcode hex ngoài hai khối token trong `styles.css`.
- Không animation dài quá 150ms cho tương tác thường ngày.
