"""One isolated EvalKit metric. NDJSON requests and results on stdin/stdout only."""
import json
import os
import sys
from importlib.metadata import PackageNotFoundError, version

CHANNEL = sys.stdout
sys.stdout = sys.stderr
os.environ.update(DEEPEVAL_TELEMETRY_OPT_OUT="1", DEEPEVAL_DISABLE_DOTENV="1",
                  DEEPEVAL_UPDATE_WARNING_OPT_IN="0", DO_NOT_TRACK="1")


def local_only(event, args):
    # Defense in depth. Credentials and network access belong to the parent.
    if event in ("socket.getaddrinfo", "socket.connect", "socket.sendto"):
        raise PermissionError("Network access disabled")


sys.addaudithook(local_only)


def emit(data):
    print(json.dumps(data, ensure_ascii=False, allow_nan=False), file=CHANNEL, flush=True)


def main():
    try:
        if version("deepeval") != "4.3.7":
            emit({"error": "version"})
            return
    except PackageNotFoundError:
        emit({"error": "unavailable"})
        return

    from deepeval.metrics import (ToolCorrectnessMetric, ArgumentCorrectnessMetric,
                                  TaskCompletionMetric, StepEfficiencyMetric)
    from deepeval.models import DeepEvalBaseLLM
    from deepeval.test_case import LLMTestCase, ToolCall, ToolCallParams

    data = json.loads(sys.stdin.readline())
    kind = data["metric"]

    class Gateway(DeepEvalBaseLLM):
        def load_model(self):
            return self

        def get_model_name(self):
            return "evalkit-gateway"

        def generate(self, prompt, schema=None, **kwargs):
            if kind == "tool" or not isinstance(prompt, str):
                raise RuntimeError("Unexpected model input")
            emit({"prompt": prompt})
            response = json.loads(sys.stdin.readline())
            return schema.model_validate_json(response["answer"]) if schema else response["answer"]

        async def a_generate(self, *args, **kwargs):
            return self.generate(*args, **kwargs)

    calls = [ToolCall(name=c["name"], input_parameters=c.get("args", {}),
                      output=c.get("output")) for c in data["calls"]]
    case = LLMTestCase(input=data["input"], actual_output=data.get("reply", ""),
                       tools_called=calls)
    options = dict(model=Gateway(), async_mode=False, eval_mode="llm")
    if kind == "tool":
        target = data["expectedTool"]
        case.expected_tools = [ToolCall(name=target["name"], input_parameters=target["args"])]
        metric = ToolCorrectnessMetric(**options, evaluation_params=[ToolCallParams.INPUT_PARAMETERS])
    elif kind == "argument" and calls:
        metric = ArgumentCorrectnessMetric(**options)
    elif kind in ("completion", "efficiency"):
        # DeepEval 4.3.7 reads this serialized trace for trajectory-aware metrics.
        case._trace_dict = {"input": case.input, "output": case.actual_output,
                            "steps": data["steps"]}
        metric = (TaskCompletionMetric if kind == "completion" else StepEfficiencyMetric)(**options)
    else:
        raise ValueError("Missing evidence or unsupported metric")
    metric.measure(case, _show_indicator=False)
    emit({"score": metric.score, "reason": (metric.reason or "")[:1600]})


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Exceptions can contain evidence or prompts. Do not echo them to the host.
        emit({"error": "metric"})
