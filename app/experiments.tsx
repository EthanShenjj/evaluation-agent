import { versionLabel } from "../lib/tracing";
import { useState } from "react";
import { GitCompareArrows } from "lucide-react";
import type { Summary } from "../lib/engine";
import { compatible, versionLimit } from "../lib/experiments";
import { RunTable, SearchBox } from "./shared";

export function batchIds(runs: Summary[], id: string) {
  return runs
    .filter((r) => r.batch?.id === id)
    .sort((a, b) => a.batch!.index - b.batch!.index)
    .map((r) => r.id);
}

export function Experiments({
  runs,
  open,
  compare,
  query,
  setQuery,
}: {
  runs: Summary[];
  open: (id: string) => void;
  compare: (ids: string[]) => void;
  query: string;
  setQuery: (q: string) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const base = runs.find((r) => r.id === selected[0]);
  const count = new Map<string, number>();
  for (const r of runs) if (r.batch) count.set(r.batch.id, (count.get(r.batch.id) ?? 0) + 1);
  return (
    <section className="panel experiments">
      <div className="panel-head">
        <h2>全部实验 · {runs.length}</h2>
        <div className="row">
          <SearchBox query={query} set={setQuery} />
          {!!base && (
            <button className="link" onClick={() => setSelected([])}>
              清空
            </button>
          )}
          <button disabled={selected.length < 2} onClick={() => compare(selected)}>
            <GitCompareArrows size={16} />
            对比所选（{selected.length}）
          </button>
        </div>
      </div>
      {base && (
        <p className="selection-note">
          基线为 {base.agent.name} · {versionLabel(base.agent)}
          。可选相同评测集版本、执行方式、评分标准和重复次数的实验，最多 {versionLimit} 份。
        </p>
      )}
      <RunTable
        runs={runs.filter((r) =>
          [r.name, r.agent.name, versionLabel(r.agent), r.agent.environment, r.dataset.name]
            .join(" ")
            .toLowerCase()
            .includes(query.trim().toLowerCase()),
        )}
        open={open}
        selection={{
          selected,
          blocked: (r) =>
            !selected.includes(r.id) &&
            (selected.length >= versionLimit || (!!base && !compatible(base, r))),
          toggle: (r) =>
            setSelected(
              selected.includes(r.id) ? selected.filter((id) => id !== r.id) : [...selected, r.id],
            ),
          count: (id) => count.get(id) ?? 0,
          batch: (id) => compare(batchIds(runs, id)),
        }}
      />
    </section>
  );
}
