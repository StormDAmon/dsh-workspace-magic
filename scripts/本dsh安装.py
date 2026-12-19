#!/usr/bin/env python3
"""把当前工作区的 dsh-workspace-magic 打包并安装到本机 DSH profile（本地安装，不经 npm）

用法：
  python scripts/本dsh安装.py                    打包当前代码，安装到 desktop 和 web 两个 profile
  python scripts/本dsh安装.py --profile desktop  只安装到指定 profile（可重复：--profile a --profile b）
  python scripts/本dsh安装.py --dry-run          只打包并打印将要执行的步骤，不改动任何 profile
  python scripts/本dsh安装.py --help             打印这段用法

做了什么：
  1. 用 pnpm pack 把当前工作区打成 tarball（不经过 npm 缓存，不受 ~/.npm 权限问题影响）；
  2. 把 tarball 存进每个目标 profile 自己的目录下（.plugin-local/<包名>-<版本>.tgz），
     这样 package.json 里记的 file: 路径不会因为 /tmp 被清理而失效；
  3. 在 profile 目录里执行 pnpm add <tarball>，与插件管理器用的是同一套机制；
  4. 把包名登记进 profile package.json 的 dsh.profile.bundles，否则装了也不会加载。

desktop profile 被 Electron 应用独占，`dsh plugin --profile desktop` 会被拒绝，
所以这里直接在 profile 目录里调 pnpm，绕过这层限制。安装后需要重启 DSH 或刷新页面。

纯 Python 标准库实现，Windows / macOS / Linux 通用；需要本机装有 pnpm。
"""

from __future__ import annotations

import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

# 切到包根目录，与原 bash 脚本 `cd "$(dirname "$0")/.."` 一致
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)

PATCH_NAME_RE = re.compile(r"^\s*name:\s*[\"']?([^\"'\s#]+)[\"']?\s*$", re.M)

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
    print(_paint("[本dsh安装]", "36") + " " + message)


def warn(message: str) -> None:
    print(_paint("[本dsh安装]", "33") + " " + message, file=sys.stderr)


def fail(message: str) -> None:
    print(_paint("[本dsh安装]", "31") + " " + message, file=sys.stderr)
    raise SystemExit(1)


def _load_json(path: str) -> dict:
    with open(path, encoding="utf-8-sig") as f:
        return json.load(f)


def register_bundle(profile_dir: str, pkg_name: str) -> str:
    """把包名登记进 dsh.profile.bundles（已存在则不动），原地改写以保留其它字段与格式。"""
    file_path = os.path.join(profile_dir, "package.json")
    pkg = _load_json(file_path)
    dsh = pkg.setdefault("dsh", {})
    profile = dsh.setdefault("profile", {})
    bundles = profile.get("bundles")
    if not isinstance(bundles, list):
        bundles = []
    if pkg_name in bundles:
        return "exists"
    bundles.append(pkg_name)
    profile["bundles"] = bundles
    with open(file_path, "w", encoding="utf-8", newline="") as f:
        json.dump(pkg, f, ensure_ascii=False, indent=2)
        f.write("\n")
    return "added"


def current_dependency(profile_dir: str, pkg_name: str) -> str:
    try:
        dependencies = _load_json(os.path.join(profile_dir, "package.json")).get("dependencies") or {}
    except (OSError, ValueError):
        return ""
    if not isinstance(dependencies, dict):
        return ""
    return str(dependencies.get(pkg_name) or "")


def main(argv: list[str]) -> int:
    _setup_stdio()
    _setup_color()

    # ---------- 参数 ----------
    dry_run = False
    profiles: list[str] = []
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg == "--dry-run":
            dry_run = True
        elif arg == "--profile":
            index += 1
            if index >= len(argv):
                fail("--profile 需要跟一个 profile 名")
            profiles.append(argv[index])
        elif arg in ("-h", "--help"):
            print(__doc__.strip())
            return 0
        else:
            fail(f"未知参数：{arg}（使用 --help 查看用法）")
        index += 1
    if not profiles:
        profiles = ["desktop", "web"]

    # ---------- 预检 ----------
    pnpm = shutil.which("pnpm")
    if not pnpm:
        fail("未找到 pnpm，请先安装 pnpm（DSH 插件管理器同样依赖它）")
    if not os.path.isfile("package.json"):
        fail("未找到 package.json，请在包根目录运行")

    pkg = _load_json("package.json")
    pkg_name = str(pkg.get("name") or "")
    pkg_version = str(pkg.get("version") or "")
    if not pkg_name or not pkg_version:
        fail("package.json 缺少 name 或 version")
    if pkg_name != "dsh-workspace-magic":
        fail(f"当前包名是 {pkg_name}，这个脚本只为 dsh-workspace-magic 服务")

    # patch 文件与 insert 的 name 必须对得上，否则装上后加载不到（与 发布npm.py 的预检一致）
    dsh = pkg.get("dsh") or {}
    bundle = dsh.get("bundle") if isinstance(dsh, dict) else None
    patch = bundle.get("patch") if isinstance(bundle, dict) else None
    if not (isinstance(patch, str) and patch and os.path.isfile(patch)):
        fail(f"cordis patch 文件不存在：{patch or '（未声明）'}")
    with open(patch, encoding="utf-8-sig") as f:
        names_in_patch = PATCH_NAME_RE.findall(f.read())
    if pkg_name not in names_in_patch:
        fail(f"{patch} 里 insert 的 name（{' '.join(names_in_patch)}）与包名 {pkg_name} 不一致")

    dsh_home = os.environ.get("DSH_HOME") or os.path.join(os.path.expanduser("~"), ".dsh")
    profiles_root = os.path.join(dsh_home, "profiles")
    if not os.path.isdir(profiles_root):
        fail(f"未找到 DSH profiles 目录：{profiles_root}")
    # 目标 profile 必须已经存在；不替用户凭空创建（DSH 的 profile 需要正确的初始结构）
    for name in profiles:
        profile_pkg = os.path.join(profiles_root, name, "package.json")
        if not os.path.isfile(profile_pkg):
            fail(f"profile 不存在或未初始化：{name}（{profile_pkg}）")

    # ---------- 1. 打包 ----------
    # 用临时目录接 tarball，避免把 .tgz 留在仓库里（.gitignore 虽已忽略 *.tgz，仍不落盘为好）
    pack_dir = tempfile.mkdtemp(prefix="dsh-local-install.")
    failed = False
    try:
        info(f"打包 {pkg_name}@{pkg_version} …")
        # pnpm v9+ 输出 tarball 的完整路径，更早版本只输出文件名；两种都兼容。
        # 不吞掉 stderr，失败时能让用户直接看到 pnpm 的报错。
        packed_run = subprocess.run(
            [pnpm, "pack", "--pack-destination", pack_dir],
            capture_output=True,
            text=True,
            errors="replace",
        )
        if packed_run.returncode != 0:
            fail(f"pnpm pack 失败（退出码 {packed_run.returncode}）：{(packed_run.stdout + packed_run.stderr).strip()}")
        packed = ""
        for stream_text in (packed_run.stdout, packed_run.stderr):
            lines = [line.strip() for line in stream_text.splitlines() if line.strip()]
            if lines:
                packed = lines[-1]
                break
        if not os.path.isfile(packed):
            packed = os.path.join(pack_dir, packed)
        if not os.path.isfile(packed):
            fail(f"pnpm pack 没有产出 tarball（pnpm 输出：{packed}）")
        tarball_name = os.path.basename(packed)
        info(f"已打包：{tarball_name}")

        # ---------- 2~4. 逐个 profile 安装 ----------
        for name in profiles:
            profile_dir = os.path.join(profiles_root, name)
            local_dir = os.path.join(profile_dir, ".plugin-local")
            dest_tgz = os.path.join(local_dir, tarball_name)

            print()
            info(f"── profile：{name} ──")
            info(f"目录：{profile_dir}")

            # 当前装的版本（可能没装）
            current = current_dependency(profile_dir, pkg_name)
            if current:
                info(f"当前已安装：{current}")
            else:
                info(f"当前未安装 {pkg_name}")

            if dry_run:
                info("演练：正式运行时会执行")
                info(f"  mkdir -p {local_dir} && cp {packed} {dest_tgz}")
                info(f"  (cd {profile_dir} && pnpm add {dest_tgz})")
                info(f"  并把 {pkg_name} 登记进 package.json 的 dsh.profile.bundles")
                continue

            # 2. tarball 存进 profile 自己的目录，路径永久有效
            os.makedirs(local_dir, exist_ok=True)
            shutil.copyfile(packed, dest_tgz)

            # 3. 在 profile 目录里安装。与插件管理器一致：走 pnpm，不手动碰 node_modules。
            info("执行 pnpm add …")
            add_run = subprocess.run([pnpm, "add", dest_tgz], cwd=profile_dir)
            if add_run.returncode != 0:
                warn(f"pnpm add 失败，profile {name} 未改动（tarball 已放在 {dest_tgz}，可手动重试）")
                failed = True
                continue

            # 4. 登记 bundle
            if register_bundle(profile_dir, pkg_name) == "added":
                info("已登记到 dsh.profile.bundles")
            else:
                info(f"dsh.profile.bundles 已包含 {pkg_name}，无需改动")

            # 清掉旧版本遗留的 tarball，只保留当前版本的
            for old_tgz in glob.glob(os.path.join(local_dir, pkg_name + "-*.tgz")):
                if os.path.abspath(old_tgz) != os.path.abspath(dest_tgz):
                    try:
                        os.remove(old_tgz)
                    except OSError:
                        pass

            info(f"完成：{pkg_name}@{pkg_version} → {name}")
    finally:
        shutil.rmtree(pack_dir, ignore_errors=True)

    print()
    if dry_run:
        info("演练结束，未改动任何 profile。去掉 --dry-run 即正式安装。")
        return 0
    if failed:
        fail("部分 profile 安装失败，请查看上方输出")
    info("全部完成。请重启 DeepSeek Harness（或刷新页面）以加载新版本。")
    info("提示：desktop profile 由 Electron 应用独占，本脚本直接在其目录调 pnpm；")
    info("      若之后在插件管理器里对同一 profile 做了安装/升级，以插件管理器的结果为准。")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
