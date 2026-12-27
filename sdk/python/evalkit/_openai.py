"""Append a tracing processor without replacing the application's other processors."""

from agents import tracing
from ._integration import Callbacks, safe, usage

_KINDS = {
    "agent": "agent",
    "function": "tool",
    "generation": "llm",
    "response": "llm",
    "guardrail": "guardrail",
    "handoff": "handoff",
    "mcp_tools": "tool",
}


class AgentsProcessor(Callbacks, tracing.TracingProcessor):
    integration = "openai_agents"
    platform = "OpenAI Agents SDK"

    @safe
    def on_trace_start(self, trace):
        self.begin(
            trace.trace_id, None, trace.name, "agent", session=getattr(trace, "group_id", None)
        )

    @safe
    def on_span_start(self, span):
        data = span.span_data
        kind = _KINDS.get(data.type, "custom")
        name = (
            getattr(data, "name", None)
            or getattr(data, "to_agent", None)
            or getattr(data, "model", None)
            or data.type
        )
        self.begin(
            (span.trace_id, span.span_id),
            (span.trace_id, span.parent_id) if span.parent_id else span.trace_id,
            name,
            kind,
            inputs=getattr(data, "input", None),
            model=getattr(data, "model", None),
            attrs={"openai.type": data.type, "openai.span_id": span.span_id},
        )

    @safe
    def on_span_end(self, span):
        key = (span.trace_id, span.span_id)
        item = self.open.get(key)
        if not item:
            return
        data = span.span_data
        response = getattr(data, "response", None)
        model = getattr(data, "model", None) or getattr(response, "model", None)
        if model:
            item.data["model"] = str(model)[:512]
        usage(item, getattr(data, "usage", None) or getattr(response, "usage", None))
        if item.capture and getattr(data, "input", None) is not None:
            from ._integration import unpack

            item.set_input(unpack(data.input))
        output = getattr(data, "output", None)
        if response is not None:
            output = getattr(response, "output_text", None)
        if data.type == "guardrail":
            item.set_attribute("triggered", data.triggered)
        err = span.error
        if err and not span.parent_id:
            root = self.open.get(span.trace_id)
            if root:
                root.set_error(err.get("message", "Agent error"))
        self.end(key, output=output, error=err.get("message", "Agent error") if err else None)

    @safe
    def on_trace_end(self, trace):
        self.end(trace.trace_id)

    def force_flush(self):
        import evalkit

        evalkit.flush()

    def shutdown(self):
        self.force_flush()


_processor = None


def install():
    global _processor
    if _processor is None:
        _processor = AgentsProcessor()
        tracing.add_trace_processor(_processor)
    elif (
        hasattr(tracing, "get_trace_processors")
        and _processor not in tracing.get_trace_processors()
    ):
        tracing.add_trace_processor(_processor)
    return _processor
