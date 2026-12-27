import { useEffect, useState } from "react";
import { Plus, ShieldCheck } from "lucide-react";
import type { PolicyRow } from "../lib/gates";
import type { GateCheck } from "../lib/gate-checks";
import { GatePolicyEditor, type Seed } from "./gate-policy";
import { CheckDetail, CheckList, StartGate, type CheckProps } from "./gate-checks";
import { Empty, stamp } from "./shared";
import { useRead } from "./requests";
import "./gates.css";

// Link to a check, never to an action. Opening a link cannot start an evaluation.
export function gateHash(space: string) {
  return space === "local"
    ? /^#gates\/local\/([a-f0-9-]{36})$/i.exec(location.hash)?.[1]
    : undefined;
}

export function Gates({ seed, ...props }: CheckProps & { seed?: Seed }) {
  const { space, work, inspect } = props;
  const [edit, setEdit] = useState<PolicyRow | "new" | undefined>(seed ? "new" : undefined);
  const [initial, setInitial] = useState(seed),
    [records, tab] = useState(space === "local" && !seed);
  const [id, setId] = useState(() => (seed ? undefined : gateHash(space))),
    [dialog, setDialog] = useState<{ selected?: string; previous?: GateCheck }>();
  useEffect(() => {
    if (!id || !/^[a-f0-9-]{36}$/i.test(id)) return;
    const path = location.pathname + location.search;
    const hash = "#gates/local/" + id;
    history.replaceState(history.state, "", path + hash);
    return () => {
      if (location.hash === hash) history.replaceState(history.state, "", path);
    };
  }, [id]);
  const list = useRead<PolicyRow[]>(space, "&view=gatePolicies");
  const policies = list.data ?? [];
  const start = (selected?: string, previous?: GateCheck) => setDialog({ selected, previous });
  const view = (next?: string) => {
    tab(true);
    setId(next);
    window.scrollTo(0, 0);
  };
  if (edit)
    return (
      <GatePolicyEditor
        space={space}
        work={work}
        seed={initial}
        inspect={inspect}
        initial={edit === "new" ? undefined : edit}
        back={() => {
          setEdit(undefined);
          setInitial(undefined);
          list.reload();
          tab(false);
          window.scrollTo(0, 0);
        }}
      />
    );
  return (
    <div className="gate stack">
      {list.status}
      {id ? (
        <CheckDetail {...props} policies={policies} id={id} view={view} start={start} />
      ) : (
        <>
          <div className="between">
            <div className="row">
              {space === "local" && (
                <button aria-pressed={records} onClick={() => tab(true)}>
                  检查记录
                </button>
              )}
              <button
                aria-pressed={!records}
                onClick={() => {
                  tab(false);
                  list.reload();
                }}
              >
                门禁策略
              </button>
            </div>
            <div className="row">
              <button
                className={records && policies.some((p) => p.enabled) ? "" : "primary"}
                onClick={() => setEdit("new")}
              >
                <Plus size={16} />
                新建策略
              </button>
              {records && policies.some((p) => p.enabled) && (
                <button className="primary" onClick={() => start()}>
                  <ShieldCheck size={16} />
                  发起检查
                </button>
              )}
            </div>
          </div>
          {records ? (
            <CheckList policies={policies} view={view} space={space} />
          ) : (
            list.data && (
              <section className="panel">
                {!policies.length && <Empty text="创建门禁策略，先用历史报告试算发布条件" />}
                {policies.map((p) => (
                  <div key={p.id} className="gate-item between">
                    <div>
                      <h3>{p.active?.name ?? p.draft.name}</h3>
                      <p>
                        {(p.active ?? p.draft).agentName || "待选 Agent"} ·{" "}
                        {p.enabled ? "已启用 v" + p.version : p.version ? "已停用" : "草稿"} ·{" "}
                        {stamp(p.updatedAt)}
                      </p>
                      <small>策略 ID　{p.id}</small>
                    </div>
                    <div className="row">
                      <button onClick={() => setEdit(p)}>编辑与试算</button>
                      {p.enabled && (
                        <button className="primary" onClick={() => start(p.id)}>
                          发起检查
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </section>
            )
          )}
        </>
      )}
      {dialog && (
        <StartGate
          {...dialog}
          view={view}
          policies={policies}
          close={() => setDialog(undefined)}
          space={space}
          work={work}
        />
      )}
    </div>
  );
}
