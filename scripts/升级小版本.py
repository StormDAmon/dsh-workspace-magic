#!/usr/bin/env python3
"""升级 package.json 的修订版本号（patch），例如 0.3.3 → 0.3.4

用法：
  python scripts/升级小版本.py             升级修订版本号
  python scripts/升级小版本.py --dry-run   只显示升级后的版本号，不修改文件
  python scripts/升级小版本.py --help      打印这段用法

若存在 package-lock.json，会同步更新其中的版本号。
不执行 npm 发布、Git 提交或 Git 标签操作。
纯 Python 标准库实现，Windows / macOS / Linux 通用，无需 Node.js。
"""

from __future__ import annotations

import json
import os
import re
import sys

# 切到包根目录，与原 bash 脚本 `cd "$(dirname "$0")/.."` 一致
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)

SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)([+-][0-9A-Za-z.-]+)?$")
VERSION_FIELD_RE = re.compile(r"(\"version\"\s*:\s*\")[^\"]*(\")")

USE_COLOR = False


def _setup_stdio() -> None:
    # 输出被重定向到文件/管道时避免因终端编码不一致而报错
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")


def _setup_color() -> None:
    global USE_COLOR
    if os.environ.get("NO_COLOR") is not None or not sys.stdout.isatty():
        return
    if os.name != "nt":
        USE_COLOR = True
        return
    # Windows 经典控制台需要手动开启 ANSI 转义支持
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.GetStdHandle(-11)
        mode = ctypes.c_uint32()
        if kernel32.GetConsoleMode(handle, ctypes.byref(mode)) and kernel32.SetConsoleMode(handle, mode.value | 0x0004):
            USE_COLOR = True
    except Exception:
        USE_COLOR = False


def _paint(text: str, code: str) -> str:
    return f"\033[{code}m{text}\033[0m" if USE_COLOR else text


def info(message: str) -> None:
    print(_paint("[升级小版本]", "36") + " " + message)


def fail(message: str) -> None:
    print(_paint("[升级小版本]", "31") + " " + message, file=sys.stderr)
    raise SystemExit(1)


def write_version(next_version: str) -> None:
    """只替换 package.json 里的版本号字符串，保留原有格式；lock 文件按 JSON 重排。"""
    with open("package.json", encoding="utf-8") as f:
        text = f.read()
    replaced, count = VERSION_FIELD_RE.subn(lambda m: m.group(1) + next_version + m.group(2), text, count=1)
    if count == 0:
        fail("package.json 中找不到 version 字段")
    with open("package.json", "w", encoding="utf-8", newline="") as f:
        f.write(replaced)

    if os.path.isfile("package-lock.json"):
        with open("package-lock.json", encoding="utf-8-sig") as f:
            lock = json.load(f)
        lock["version"] = next_version
        packages = lock.get("packages")
        if isinstance(packages, dict) and "" in packages and isinstance(packages[""], dict):
            packages[""]["version"] = next_version
        with open("package-lock.json", "w", encoding="utf-8", newline="") as f:
            json.dump(lock, f, ensure_ascii=False, indent=2)
            f.write("\n")


def main(argv: list[str]) -> int:
    _setup_stdio()
    _setup_color()

    dry_run = False
    for arg in argv:
        if arg == "--dry-run":
            dry_run = True
        elif arg in ("-h", "--help"):
            print(__doc__.strip())
            return 0
        else:
            fail(f"未知参数：{arg}（使用 --help 查看用法）")

    if not os.path.isfile("package.json"):
        fail("未找到 package.json，请在包根目录运行")
    with open("package.json", encoding="utf-8-sig") as f:
        old_version = str(json.load(f).get("version") or "")

    matched = SEMVER_RE.match(old_version)
    if not matched:
        fail(f"package.json 的 version 不是合法的语义化版本：{old_version}")
    next_version = f"{matched.group(1)}.{matched.group(2)}.{int(matched.group(3)) + 1}"

    if dry_run:
        info(f"演练：{old_version} → {next_version}（未修改文件）")
        return 0

    write_version(next_version)
    info(f"版本已升级：{old_version} → {next_version}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
