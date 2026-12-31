"use client";

import { useEffect, useState } from "react";
import { ChevronsUpDown, Layers3 } from "lucide-react";
import { Modal } from "./shared";

type Entry = { space: string; name: string };
const initial: Entry[] = [
  { space: "demo", name: "示例项目" },
  { space: "local", name: "本地项目" },
];

export function ProjectPicker({
  space,
  change,
  onName,
}: {
  space: string;
  change: (s: string) => void;
  onName?: (name: string) => void;
}) {
  const [items, setItems] = useState(initial);
  const [editing, edit] = useState<"create" | "rename">();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const selected = items.find((item) => item.space === space);
  const name = selected?.name ?? "自建项目";
  useEffect(() => {
    onName?.(name);
  }, [name, onName]);
  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      try {
        const res = await fetch("/api/projects", { cache: "no-store", signal: controller.signal });
        const response = await res.json();
        if (!res.ok) throw Error(response.error);
        if (!controller.signal.aborted) {
          setItems(response.projects);
          fail("");
        }
      } catch {
        if (!controller.signal.aborted) fail("项目列表加载失败，请刷新页面");
      }
    }
    void refresh();
    return () => controller.abort();
  }, [space]);
  async function save(value: string) {
    const rename = editing === "rename";
    setBusy(true);
    fail("");
    try {
      const res = await fetch("/api/projects", {
        method: rename ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: value, ...(rename ? { space } : {}) }),
      });
      const response = await res.json();
      if (!res.ok) throw Error(response.error || "项目保存失败");
      const next: Entry = response.project;
      setItems((all) =>
        rename
          ? all.map((p) => (p.space === space ? next : p))
          : [...all.filter((p) => p.space !== next.space), next],
      );
      edit(undefined);
      if (!rename) change(next.space);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function close() {
    if (!busy) {
      edit(undefined);
      fail("");
    }
  }
  const title = editing === "rename" ? "重命名项目" : "新建项目";
  return (
    <>
      <div className="workspace">
        <i>
          <Layers3 size={17} />
        </i>
        <select
          aria-label="切换项目"
          title={name}
          value={space}
          onChange={(e) => {
            const value = e.target.value;
            if (value === "create" || value === "rename") {
              fail("");
              edit(value);
            } else change(value);
          }}
        >
          {!selected && <option value={space}>{name}</option>}
          {items.map((p) => (
            <option key={p.space} value={p.space}>
              {p.name}
            </option>
          ))}
          <optgroup label="项目管理">
            <option value="create">＋ 新建项目</option>
            {space.startsWith("p-") && <option value="rename">重命名项目</option>}
          </optgroup>
        </select>
        <ChevronsUpDown size={15} />
      </div>
      {!editing && error && (
        <small role="alert" className="bad">
          {error}
        </small>
      )}
      {editing && (
        <Modal title={title} close={close}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void save(String(new FormData(e.currentTarget).get("name")));
            }}
          >
            <label>
              项目名称
              <input
                name="name"
                autoFocus
                required
                maxLength={48}
                placeholder="例如，客服助手评测"
                defaultValue={editing === "rename" ? name : ""}
              />
            </label>
            {editing === "rename" ? (
              <p>
                项目标识保持不变，已配置的采集地址仍然有效。
                <br />
                <code style={{ overflowWrap: "anywhere" }}>{space}</code>
              </p>
            ) : (
              <p>新项目独立保存模型连接、评测数据和归档策略。</p>
            )}
            {error && (
              <p role="alert" className="error">
                {error}
              </p>
            )}
            <div className="actions">
              <button type="button" disabled={busy} onClick={close}>
                取消
              </button>
              <button className="primary" disabled={busy}>
                {busy ? "保存中…" : "保存"}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
