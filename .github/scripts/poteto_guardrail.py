#!/usr/bin/env python3
"""Poteto Anti-Bloat CI Guardrail.

Enforces concise, non-duplicated, portable agent instructions and keeps
ephemeral session logs inside archive directories. Zero external dependencies.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import posixpath
import re
import subprocess
import sys
import tempfile

INSTRUCTION_FILENAMES = {
    "AGENTS.md",
    "CLAUDE.md",
    "GEMINI.md",
    ".cursorrules",
    "copilot-instructions.md",
}

DEFAULT_ROOT_BUDGET = 2048
MAX_BUDGET_CAP = 4096
DEFAULT_NESTED_BUDGET = 1536

EXCLUDED_BASENAME_RE = re.compile(r"^(README|CHANGELOG|LICENSE|NOTICE)(\..+)?$", re.I)
EXCLUDED_PATH_PREFIXES = (
    "content/blog/",
    "book/",
    "series/",
    "evals/",
    "fixtures/",
    "tests/fixtures/",
    "docs/archive/",
    "archive/",
)
EPHEMERAL_LOG_RE = re.compile(
    r"^(HANDOFF|KICKOFF_.*|BUILDLOG|PROGRESS|FEATURE_PHASE|SESSION[-_]STATE|FEEDBACK_LOG|HANDOVER)(_.*)?\.md$",
    re.I,
)
RAW_PROMPT_RE = re.compile(r"^_SOURCE-ORIGINAL-PROMPT.*\.md$", re.I)
PORTABILITY_PATH_RE = re.compile(
    "(?i)(?:[A-Za-z]:\\x5cU" + "sers\\x5c|/U" + "sers/[A-Za-z0-9_.-]+/|/h" + "ome/[A-Za-z0-9_.-]+/)"
)


def is_excluded_path(rel_path: str, extra_prefixes: tuple[str, ...] = ()) -> bool:
    norm = rel_path.replace("\\", "/")
    prefixes = EXCLUDED_PATH_PREFIXES + extra_prefixes
    if any(
        norm.startswith(p) or (p in EXCLUDED_PATH_PREFIXES and f"/{p}" in norm)
        for p in prefixes
    ):
        return True
    base = posixpath.basename(norm)
    if EXCLUDED_BASENAME_RE.match(base):
        return True
    return False


def is_instruction_file(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    base = posixpath.basename(norm)
    if norm == ".github/copilot-instructions.md":
        return True
    return base in INSTRUCTION_FILENAMES


def git_tracked_entries(repo_root: str) -> list[tuple[str, str]]:
    """Return list of (git_mode, rel_path) for tracked files."""
    out = subprocess.check_output(
        ["git", "ls-files", "-z", "-s"], cwd=repo_root
    )
    entries: list[tuple[str, str]] = []
    for rec in out.split(b"\x00"):
        if not rec:
            continue
        meta, path_bytes = rec.split(b"\t", 1)
        mode = meta.decode("ascii").split(" ")[0]
        rel = path_bytes.decode("utf-8", errors="replace").replace("\\", "/")
        entries.append((mode, rel))
    return entries


def normalize_substantive_lines(text: str) -> list[str]:
    lines: list[str] = []
    for raw in text.splitlines():
        s = raw.strip()
        if s.startswith("```") or s.startswith("~~~"):
            continue
        s = re.sub(r"^[#>*\-+]+\s*", "", s)
        s = re.sub(r"\s+", " ", s).strip().lower()
        if len(s) >= 24:
            lines.append(s)
    return lines


def _pair_key(p1: str, p2: str) -> tuple[str, str]:
    a = p1.replace("\\", "/")
    b = p2.replace("\\", "/")
    return (a, b) if a <= b else (b, a)


def load_budget_config(
    repo_root: str,
) -> tuple[dict[str, int], tuple[str, ...], set[tuple[str, str]], set[tuple[str, str]], list[str]]:
    cfg_path = os.path.join(repo_root, ".poteto-budget.json")
    overrides: dict[str, int] = {}
    exclude_prefixes: list[str] = []
    allow_dup_pairs: set[tuple[str, str]] = set()
    allow_overlap_pairs: set[tuple[str, str]] = set()
    errors: list[str] = []
    if not os.path.exists(cfg_path):
        return overrides, (), allow_dup_pairs, allow_overlap_pairs, errors
    try:
        data = json.load(open(cfg_path, encoding="utf-8"))
    except Exception as exc:
        return overrides, (), allow_dup_pairs, allow_overlap_pairs, [
            f".poteto-budget.json invalid JSON: {exc}"
        ]

    today = dt.date.today()
    items = data.get("overrides", data if isinstance(data, list) else [])
    for item in items:
        path = str(item.get("path", "")).replace("\\", "/")
        max_bytes = int(item.get("max_bytes", DEFAULT_ROOT_BUDGET))
        reason = str(item.get("reason", "")).strip()
        expires = str(item.get("expires", "")).strip()
        if not path or not reason or not expires:
            errors.append(
                f".poteto-budget.json entry missing path/reason/expires: {item}"
            )
            continue
        try:
            exp_date = dt.date.fromisoformat(expires)
        except ValueError:
            errors.append(
                f".poteto-budget.json invalid expires date '{expires}' for {path}"
            )
            continue
        if exp_date < today:
            errors.append(
                f".poteto-budget.json exemption expired on {expires} for {path}: {reason}"
            )
            continue
        if max_bytes > MAX_BUDGET_CAP:
            errors.append(
                f".poteto-budget.json max_bytes={max_bytes} exceeds cap {MAX_BUDGET_CAP} for {path}"
            )
            continue
        overrides[path] = max_bytes

    if isinstance(data, dict):
        for pref in data.get("exclude_prefixes", []):
            p = str(pref).replace("\\", "/").lstrip("./")
            if p and not p.endswith("/"):
                p += "/"
            if p:
                exclude_prefixes.append(p)

        for entry in data.get("allow_duplicate_pairs", []):
            paths = entry.get("paths", [])
            reason = str(entry.get("reason", "")).strip()
            if len(paths) != 2 or not reason:
                errors.append(
                    f".poteto-budget.json allow_duplicate_pairs entry requires 2 paths + reason: {entry}"
                )
                continue
            allow_dup_pairs.add(_pair_key(str(paths[0]), str(paths[1])))

        for entry in data.get("allow_overlap_pairs", []):
            paths = entry.get("paths", [])
            reason = str(entry.get("reason", "")).strip()
            expires = str(entry.get("expires", "")).strip()
            if len(paths) != 2 or not reason or not expires:
                errors.append(
                    f".poteto-budget.json allow_overlap_pairs entry requires 2 paths + reason + expires: {entry}"
                )
                continue
            try:
                exp_date = dt.date.fromisoformat(expires)
            except ValueError:
                errors.append(
                    f".poteto-budget.json invalid expires date '{expires}' for overlap {paths}"
                )
                continue
            if exp_date < today:
                errors.append(
                    f".poteto-budget.json overlap exemption expired on {expires} for {paths}: {reason}"
                )
                continue
            allow_overlap_pairs.add(_pair_key(str(paths[0]), str(paths[1])))

    return overrides, tuple(exclude_prefixes), allow_dup_pairs, allow_overlap_pairs, errors


def check_repo(repo_root: str) -> list[str]:
    errors: list[str] = []
    entries = git_tracked_entries(repo_root)
    overrides, extra_prefixes, allow_dup_pairs, allow_overlap_pairs, cfg_errors = load_budget_config(repo_root)
    errors.extend(cfg_errors)

    regular_inst_by_dir: dict[str, list[tuple[str, int]]] = {}
    md_files_for_dedup: list[tuple[str, bytes, list[str]]] = []
    spec_for_overlap: list[tuple[str, set[str]]] = []

    for mode, rel in entries:
        # Fast pre-filter before any stat/disk read (crucial for 30K+ file repos)
        is_inst = is_instruction_file(rel)
        is_md = rel.lower().endswith((".md", ".mdc"))
        if not is_inst and not is_md:
            continue

        full = os.path.join(repo_root, rel)
        if not os.path.isfile(full):
            continue
        is_symlink = mode == "120000"
        base = posixpath.basename(rel)
        parent = posixpath.dirname(rel) or "."
        if rel == ".github/copilot-instructions.md":
            parent = "."

        excluded = is_excluded_path(rel, extra_prefixes)

        # Rule 4: No ephemeral session logs outside excluded/archive dirs
        if not excluded:
            if EPHEMERAL_LOG_RE.match(base) or RAW_PROMPT_RE.match(base):
                errors.append(
                    f"Ephemeral session log outside archive: {rel} (move to docs/archive/)"
                )
            if rel.startswith("docs/audit/") or "/docs/audit/" in rel:
                errors.append(
                    f"Audit dump outside archive: {rel} (move to docs/archive/)"
                )

        if is_symlink:
            continue

        raw = open(full, "rb").read()
        size = len(raw)

        # Rules 1, 2, 5: Instruction files
        if is_inst:
            regular_inst_by_dir.setdefault(parent, []).append((rel, size))
            default_limit = (
                DEFAULT_ROOT_BUDGET if parent == "." else DEFAULT_NESTED_BUDGET
            )
            limit = overrides.get(rel, default_limit)
            if size > limit:
                errors.append(
                    f"Instruction budget exceeded: {rel} is {size} B > {limit} B limit"
                )
            text = raw.decode("utf-8", errors="replace")
            for lineno, line in enumerate(text.splitlines(), start=1):
                if PORTABILITY_PATH_RE.search(line):
                    errors.append(
                        f"Local machine path in {rel}:{lineno}: {line.strip()[:80]}"
                    )

        # Rule 3: Duplicate & overlap checks across non-excluded markdown/rule files
        if not excluded:
            text = raw.decode("utf-8", errors="replace")
            norm_lines = normalize_substantive_lines(text)
            if size >= 512:
                md_files_for_dedup.append((rel, hashlib.sha256(raw).digest(), norm_lines))
            if is_inst or base.upper() == "CONTEXT.MD" or (
                rel.startswith("docs/") and rel.count("/") == 1
            ):
                if len(norm_lines) >= 8:
                    spec_for_overlap.append((rel, set(norm_lines)))

    # Enforce <= 1 regular instruction file per directory
    for parent, items in sorted(regular_inst_by_dir.items()):
        if len(items) > 1:
            names = ", ".join(p for p, _ in items)
            errors.append(
                f"Multiple canonical instruction files in '{parent}': {names} (keep 1 or symlink)"
            )

    # Enforce zero 100% identical non-excluded docs >= 512 B (unless pair is explicitly allowed)
    by_hash: dict[bytes, list[str]] = {}
    for rel, digest, _ in md_files_for_dedup:
        by_hash.setdefault(digest, []).append(rel)
    for digest, paths in by_hash.items():
        if len(paths) > 1:
            sorted_paths = sorted(paths)
            unallowed = []
            for i in range(len(sorted_paths)):
                for j in range(i + 1, len(sorted_paths)):
                    if _pair_key(sorted_paths[i], sorted_paths[j]) not in allow_dup_pairs:
                        unallowed.append((sorted_paths[i], sorted_paths[j]))
            if unallowed:
                involved = sorted({p for pair in unallowed for p in pair})
                errors.append(
                    f"Identical duplicate doc files ({len(involved)} copies): {', '.join(involved)}"
                )

    # Enforce < 50% normalized line overlap (>= 8 shared substantive lines)
    for i in range(len(spec_for_overlap)):
        p1, s1 = spec_for_overlap[i]
        for j in range(i + 1, len(spec_for_overlap)):
            p2, s2 = spec_for_overlap[j]
            pk = _pair_key(p1, p2)
            if pk in allow_dup_pairs or pk in allow_overlap_pairs:
                continue
            shared = len(s1 & s2)
            smaller = min(len(s1), len(s2))
            if shared >= 8 and smaller > 0 and (shared / smaller) >= 0.5:
                pct = int(round(100 * shared / smaller))
                errors.append(
                    f"High doc overlap ({pct}%, {shared} shared lines): {p1} <-> {p2}"
                )

    return errors


def _init_temp_git_repo(files: dict[str, str], symlinks: dict[str, str] | None = None) -> str:
    tmp = tempfile.mkdtemp(prefix="poteto_guard_test_")
    subprocess.run(["git", "init", "-q"], cwd=tmp, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=tmp, check=True)
    subprocess.run(["git", "config", "user.name", "test"], cwd=tmp, check=True)
    for rel, content in files.items():
        fp = os.path.join(tmp, rel)
        os.makedirs(os.path.dirname(fp), exist_ok=True)
        with open(fp, "w", encoding="utf-8", newline="\n") as f:
            f.write(content)
    subprocess.run(["git", "add", "."], cwd=tmp, check=True)
    if symlinks:
        for link_path, target in symlinks.items():
            blob = subprocess.check_output(
                ["git", "hash-object", "-w", "--stdin"],
                input=target.encode("utf-8"),
                cwd=tmp,
            ).decode("ascii").strip()
            subprocess.run(
                ["git", "update-index", "--add", "--cacheinfo", f"120000,{blob},{link_path}"],
                cwd=tmp,
                check=True,
            )
    return tmp


def run_self_test() -> int:
    # 1. Known-good repo (with 120000 symlink alias, README, archived HANDOFF, and non-md files)
    good = _init_temp_git_repo(
        {
            "AGENTS.md": "# Repo\n- Keep invariant A.\n",
            "README.md": "X\n" * 5000,
            "docs/archive/HANDOFF.md": "Long archived handoff\n" * 500,
            "src/app.py": "print('C:\\Users\\edwar\\local_non_md_should_be_skipped')\n",
        },
        symlinks={"CLAUDE.md": "AGENTS.md"},
    )
    errs = check_repo(good)
    assert not errs, f"Expected known-good pass, got: {errs}"

    # 2. Known-bad: oversized AGENTS.md
    bad_size = _init_temp_git_repo({"AGENTS.md": "word " * 600})
    assert any("budget exceeded" in e for e in check_repo(bad_size)), "Failed to catch oversized AGENTS.md"

    # 3. Known-bad: duplicate AGENTS.md + CLAUDE.md
    bad_dup = _init_temp_git_repo({"AGENTS.md": "# A\n", "CLAUDE.md": "# B\n"})
    assert any("Multiple canonical" in e for e in check_repo(bad_dup)), "Failed to catch dual instruction files"

    # 4. Known-bad: root HANDOFF.md
    bad_handoff = _init_temp_git_repo({"AGENTS.md": "# A\n", "HANDOFF.md": "# stale\n"})
    assert any("Ephemeral session log" in e for e in check_repo(bad_handoff)), "Failed to catch root HANDOFF.md"

    # 5. Known-bad: expired exemption
    bad_exp = _init_temp_git_repo({
        "AGENTS.md": "# A\n",
        ".poteto-budget.json": json.dumps({
            "overrides": [{"path": "AGENTS.md", "max_bytes": 3072, "reason": "temp", "expires": "2020-01-01"}]
        }),
    })
    assert any("expired" in e for e in check_repo(bad_exp)), "Failed to catch expired budget exemption"

    # 6. Known-bad: hardcoded local path
    bad_path = _init_temp_git_repo({"AGENTS.md": "Spec at C:\\Users\\demo\\secret.md\n"})
    assert any("Local machine path" in e for e in check_repo(bad_path)), "Failed to catch local machine path"

    # 7. Known-bad: identical duplicate docs >= 512 B
    body = "This is a duplicated architecture specification line.\n" * 20
    bad_hash = _init_temp_git_repo({"docs/a.md": body, "docs/b.md": body})
    assert any("Identical duplicate" in e for e in check_repo(bad_hash)), "Failed to catch identical doc copies"

    # 8. Known-good: exclude_prefixes + allow_duplicate_pairs
    good_cfg = _init_temp_git_repo({
        "AGENTS.md": "# A\n",
        "scripts/benchmark_reports/snap1.md": body,
        "scripts/benchmark_reports/snap2.md": body,
        "backend/legal/PRIVACY.md": body,
        "docs/PRIVACY.md": body,
        ".poteto-budget.json": json.dumps({
            "exclude_prefixes": ["scripts/benchmark_reports/"],
            "allow_duplicate_pairs": [
                {"paths": ["backend/legal/PRIVACY.md", "docs/PRIVACY.md"], "reason": "test_legal_sync"}
            ],
        }),
    })
    errs_cfg = check_repo(good_cfg)
    assert not errs_cfg, f"Expected config exclusions pass, got: {errs_cfg}"

    # 9. Known-bad: expired allow_overlap_pairs
    bad_ov_exp = _init_temp_git_repo({
        "AGENTS.md": "# A\n",
        "docs/a.md": body,
        "docs/b.md": body + "Extra unique line here for overlap testing.\n",
        ".poteto-budget.json": json.dumps({
            "allow_overlap_pairs": [
                {"paths": ["docs/a.md", "docs/b.md"], "reason": "legacy", "expires": "2020-01-01"}
            ]
        }),
    })
    assert any("overlap exemption expired" in e for e in check_repo(bad_ov_exp)), "Failed to catch expired overlap exemption"

    print("poteto_guardrail self-test PASSED (9/9 scenarios verified)")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--repo", default=".")
    args = parser.parse_args()
    if args.self_test:
        return run_self_test()
    errs = check_repo(os.path.abspath(args.repo))
    if errs:
        print("POTETO GUARDRAIL FAILED:", file=sys.stderr)
        for err in errs:
            print(f"  - {err}", file=sys.stderr)
        return 1
    print("Poteto guardrail PASSED.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
