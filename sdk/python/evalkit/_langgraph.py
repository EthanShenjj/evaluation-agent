"""One inherited LangChain callback for all LangGraph invocations."""

from contextvars import ContextVar
from collections import OrderedDict
import evalkit as ek
from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.tracers.context import register_configure_hook

from ._integration import Callbacks, safe, usage


class GraphHandler(Callbacks, BaseCallbackHandler):
    integration = "langgraph"
    platform = "LangGraph"
    run_inline = True

    def __init__(self):
        super().__init__()
        self.paused = OrderedDict()
        self.interrupts = {}

    @safe
    def reset(self):
        self.paused.clear()
        self.interrupts.clear()
        self.open.clear()

    @safe
    def _start(
        self,
        kind,
        serialized,
        payload,
        *,
        run_id,
        parent_run_id=None,
        name=None,
        metadata=None,
        **kwargs,
    ):
        meta = metadata or {}
        definition = serialized or {}
        title = (
            name
            or definition.get("name")
            or meta.get("langgraph_node")
            or (definition.get("id") or [kind])[-1]
        )
        attrs = {k: meta[k] for k in ("langgraph_node", "langgraph_step") if k in meta}
        session = meta.get("thread_id") or meta.get("session_id")
        if parent_run_id is None and session and getattr(payload, "resume", None) is not None:
            previous = self.paused.pop((str(session), str(title)), None)
            if previous and previous[0].client is ek._client:
                root, nodes = previous
                self.open[run_id] = root
                for node in nodes:
                    node.finish("unset")
                root.add_event("恢复执行", {"run_id": str(run_id)})
                return
        self.begin(
            run_id,
            parent_run_id,
            title,
            kind,
            inputs=payload,
            attrs=attrs,
            session=session,
            model=meta.get("ls_model_name") if kind == "llm" else None,
        )

    def on_chain_start(self, serialized, inputs, **kwargs):
        self._start("agent", serialized, inputs, **kwargs)

    def on_tool_start(self, serialized, input_str, **kwargs):
        self._start("tool", serialized, kwargs.pop("inputs", None) or input_str, **kwargs)

    def on_retriever_start(self, serialized, query, **kwargs):
        self._start("retrieval", serialized, query, **kwargs)

    def on_chat_model_start(self, serialized, messages, **kwargs):
        self._start("llm", serialized, messages, **kwargs)

    def on_llm_start(self, serialized, prompts, **kwargs):
        self._start("llm", serialized, prompts, **kwargs)

    @safe
    def on_llm_end(self, response, *, run_id, **kwargs):
        item = self.open.get(run_id)
        if not item:
            return
        attrs = response.llm_output or {}
        model = attrs.get("model_name") or attrs.get("model")
        if model:
            item.data["model"] = str(model)[:512]
        usage(item, attrs.get("token_usage") or attrs.get("usage"))
        outputs = []
        for group in response.generations:
            for result in group:
                msg = getattr(result, "message", None)
                if msg:
                    usage(item, getattr(msg, "usage_metadata", None))
                if item.capture:
                    outputs.append(msg or result.text)
        self.end(run_id, output=outputs)

    @safe
    def on_chain_end(self, outputs, *, run_id, **kwargs):
        item = self.open.get(run_id)
        if not item:
            return
        # Graph.invoke adds __interrupt__ after the root callback in LangGraph 1.x.
        if (isinstance(outputs, dict) and outputs.get("__interrupt__")) or (
            "parentSpanId" not in item.data and item.trace_id in self.interrupts
        ):
            self._pause(run_id)
        else:
            self.end(run_id, output=outputs)

    def _pause(self, run_id):
        item = self.open.pop(run_id, None)
        if not item:
            return
        item.publish("paused")
        if "parentSpanId" in item.data:
            self.interrupts.setdefault(item.trace_id, []).append(item)
            return
        nodes = self.interrupts.pop(item.trace_id, [])
        session = item.trace.get("sessionId")
        if session:
            self.paused[(session, item.data["name"])] = (item, nodes)
            # Bound pending resumptions. A different process can still correlate by thread_id.
            if len(self.paused) > 32:
                self.paused.popitem(last=False)

    @safe
    def on_chain_error(self, error, *, run_id, **kwargs):
        if error.__class__.__name__ in ("GraphInterrupt", "NodeInterrupt"):
            self._pause(run_id)
        else:
            item = self.open.get(run_id)
            if item and "parentSpanId" not in item.data:
                for node in self.interrupts.pop(item.trace_id, []):
                    node.finish("unset")
            self.end(run_id, error=error)

    @safe
    def on_tool_end(self, output, *, run_id, **kwargs):
        self.end(
            run_id,
            output=output,
            error="Tool error" if getattr(output, "status", None) == "error" else None,
        )

    @safe
    def on_retriever_end(self, documents, *, run_id, **kwargs):
        self.end(run_id, output=documents)

    on_tool_error = on_retriever_error = on_llm_error = on_chain_error


_handler = None


def install():
    global _handler
    if _handler is None:
        _handler = GraphHandler()
        register_configure_hook(
            ContextVar("evalkit_langgraph", default=_handler), True, GraphHandler
        )
    return _handler
