// `<For>` của Solid key theo REFERENCE object (===). Code ở đây cập nhật state
// kiểu bất biến ({...n, x}, buildTree dựng cây mới, backend trả NoteMeta mới sau
// mỗi lần index) nên mỗi lần đổi là object mới → <For> huỷ DOM của dòng đó rồi
// dựng lại, kéo theo mọi thứ bên trong (Markdown parse lại, ảnh nạp lại…).
//
// <ByKey> key theo CHUỖI (path, id): dòng cũ giữ nguyên DOM, chỉ nhận object
// mới qua accessor. Accessor là memo so ===, nên khi mảng đổi chỉ những dòng
// có object thật sự đổi mới chạy lại phần reactive của mình — kéo một card
// không bắt mọi card khác tính lại.
import { createMemo, For, type Accessor, type JSX } from "solid-js";

const sameKeys = (a: string[], b: string[]) =>
  a.length === b.length && a.every((k, i) => k === b[i]);

export function ByKey<T>(props: {
  each: readonly T[];
  key: (item: T) => string;
  children: (item: Accessor<T>) => JSX.Element;
}) {
  // Khoá trùng (vd. file .canvas hỏng có hai node cùng id) vẫn phải hiện đủ
  // từng dòng như <For>: lần xuất hiện thứ hai trở đi được nối thêm số thứ tự.
  const entries = createMemo(() => {
    const seen = new Map<string, number>();
    return props.each.map((t): [string, T] => {
      const k = props.key(t);
      const n = seen.get(k) ?? 0;
      seen.set(k, n + 1);
      return [n ? `${k}\u0000${n}` : k, t];
    });
  });
  const byKey = createMemo(() => new Map(entries()));
  const keys = createMemo(() => entries().map((e) => e[0]), [], { equals: sameKeys });
  return (
    <For each={keys()}>
      {(k) => {
        // Giữ giá trị cuối: lúc dòng sắp bị gỡ, map mới có thể đã không còn khoá này.
        let last = byKey().get(k)!;
        const item = createMemo(() => (last = byKey().get(k) ?? last));
        return props.children(item);
      }}
    </For>
  );
}
