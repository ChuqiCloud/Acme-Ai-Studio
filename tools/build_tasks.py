"""Export a new, unassigned CSV template from the Chinese development plan."""
import csv
from graphlib import TopologicalSorter
from pathlib import Path
import re


DOCS = Path(__file__).resolve().parents[1] / "docs"


def build_tasks():
    source = (DOCS / "development-plan.md").read_text(encoding="utf-8-sig")
    phases = dict(re.findall(r"^\| (P\d) · ([^|]+?) \|", source, re.M))
    dependencies, effort, rows = {}, {}, []
    for line in source.splitlines():
        if not re.match(r"^\| P\d-", line):
            continue
        key, scope, roles, deps, days, criteria = (s.strip() for s in line.strip("|").split("|"))
        if not re.fullmatch(r"P\d-\d{2}", key) or key in dependencies or not scope or not criteria:
            raise ValueError(f"Check task row: {line}")
        before = [] if deps == "—" else [s.strip() for s in deps.split(",")]
        low, high = map(int, days.split("–"))
        if len(before) != len(set(before)) or not 0 < low <= high:
            raise ValueError(f"Invalid dependencies or effort: {key}")
        owner, *support = roles.split(" / ")
        dependencies[key], effort[key] = before, (low, high)
        rows.append([key, key[:2] + " · " + phases[key[:2]], scope, owner, "、".join(support),
                     "", "未开始", ", ".join(before), low, high, criteria, ""])

    finish = {}
    for key in TopologicalSorter(dependencies).static_order():
        if key not in effort:
            raise ValueError(f"Missing dependency: {key}")
        finish[key] = tuple(days + max((finish[d][i] for d in dependencies[key]), default=0)
                            for i, days in enumerate(effort[key]))
    total = "–".join(str(sum(col)) for col in zip(*effort.values()))
    longest = "–".join(str(max(col)) for col in zip(*finish.values()))
    if (f"{len(rows)} 项研发任务 CSV" not in source or f"{total} 人日" not in source
            or f"{longest} 个工作日" not in source or len(phases) != 6):
        raise ValueError(f"Review estimates: {len(rows)} tasks, {total} person-days, path {longest} days")

    output = DOCS / "tasks.csv"
    with output.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["编号", "阶段", "任务与范围", "主责角色", "协作角色", "负责人",
                         "状态", "依赖编号", "人日下限", "人日上限", "验收条件", "验收证据"])
        writer.writerows(rows)
    print(f"{len(rows)} tasks, {total} person-days, path {longest} days")
    return output


if __name__ == "__main__":
    build_tasks()
