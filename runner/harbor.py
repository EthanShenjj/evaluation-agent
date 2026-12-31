"""Run a single trusted task in a fresh Harbor sandbox, with no job-level retry."""

import json
from pathlib import Path
import shutil

from .draft import env_subset, program
from .hosts import json_lines


def run_harbor(a, cfg):
    if (
        cfg.get("allowSandbox") is not True
        or a.task["tool"] != "draft.save"
        or a.task.get("caseId", "WAIT-001") != "WAIT-001"
        or a.task.get("write") is False
    ):
        raise ValueError("Harbor not authorized")
    if a.task.get("model") and a.task["model"] != cfg.get("model"):
        raise ValueError("model mismatch")
    directory = a.work / "wait-001"
    shutil.copytree(
        Path(__file__).with_name("harbor_wait"),
        directory,
        ignore=shutil.ignore_patterns("__pycache__"),
    )
    (directory / "instruction.md").write_text(
        a.task["prompt"]
        + "\n工具命令为 draft save --wait-hours 整数 或 draft save --wait-days 整数。\n",
        encoding="utf8",
    )
    if (a.work / ".agents").exists():
        shutil.copytree(a.work / ".agents", directory / "environment" / ".agents")
        with (directory / "environment" / "Dockerfile").open("a") as file:
            file.write("COPY .agents /app/.agents\n")
    jobs = a.work / "jobs"
    agent = cfg["agent"]
    cmd = [
        program(cfg["program"]),
        "run",
        "-p",
        str(directory),
        "-a",
        agent,
        "-e",
        "docker",
        "-n",
        "1",
        "-k",
        "1",
        "-r",
        "0",
        "-o",
        str(jobs),
        "--job-name",
        a.task["id"],
    ]
    if agent != "oracle":
        cmd.extend(["-m", cfg["model"]])
    env = env_subset(cfg.get("env", []))
    env.update(HOME=str(a.work), NO_COLOR="1")
    for _ in json_lines(a, cmd, env, structured=False):
        pass
    result_files = list(jobs.rglob("verifier/evalkit.json"))
    if len(result_files) != 1:
        raise ValueError("missing verifier file")
    path = result_files[0]
    reward = path.with_name("reward.txt")
    for file in (path, reward):
        if (
            file.is_symlink()
            or not file.resolve().is_relative_to(jobs.resolve())
            or file.stat().st_size > 512 * 1024
        ):
            raise ValueError("unexpected verifier result")
    result = json.loads(path.read_text())
    score = int(reward.read_text().strip())
    for item in result["calls"]:
        a.emit(
            "call",
            source="harbor",
            **{k: item[k] for k in ("name", "invocationId", "args", "output", "ok", "exitCode")}
        )
    state = result["state"]
    a.emit(
        "verify",
        source="harbor",
        name="WAIT-001 verifier",
        output={
            **state,
            "project": a.journal.space,
            "executionId": a.task["id"],
            "harborReward": score,
        },
    )
    a.emit("reply", text="Harbor verifier", output={"agent": agent, "reward": score})
