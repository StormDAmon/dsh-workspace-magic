#!/usr/bin/env python3
"""发布 npm 包：预检 → 检查登录 → 检查远端版本 → 必要时递增小版本号 → 发布 → 核验

用法：
  python scripts/发布npm.py               正式发布（latest）
  python scripts/发布npm.py --dry-run     只演练：不改版本号、不发布
  python scripts/发布npm.py --otp 123456  手动传入一次性验证码（原样透传给 npm publish）
  python scripts/发布npm.py --tag beta    发布到其它 dist-tag（未识别的参数原样透传给 npm publish）
  python scripts/发布npm.py --help        打印这段用法

两步验证：账号为 auth-and-writes 时 npm 会打印一个浏览器验证链接并等待
完成验证，在本机终端里运行、按提示验证即可。非交互环境（CI、无浏览器）
请用 --otp 传入验证码，或改用自动化 token。

纯 Python 标准库实现，Windows / macOS / Linux 通用；需要本机装有 npm（Node.js）。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time

# 切到包根目录，与原 bash 脚本 `cd "$(dirname "$0")/.."` 一致
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)

SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)([+-][0-9A-Za-z.-]+)?$")
VERSION_FIELD_RE = re.compile(r"(\"version\"\s*:\s*\")[^\"]*(\")")
PATCH_NAME_RE = re.compile(r"^\s*name:\s*[\"']?([^\"'\s#]+)[\"']?\s*$", re.M)

USE_COLOR = False
NPM = ""
REGISTRY = ""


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
    print(_paint("[发布npm]", "36") + " " + message)


def warn(message: str) -> None:
    print(_paint("[发布npm]", "33") + " " + message, file=sys.stderr)


def fail(message: str) -> None:
    print(_paint("[发布npm]", "31") + " " + message, file=sys.stderr)
    raise SystemExit(1)


def _load_pkg() -> dict:
    with open("package.json", encoding="utf-8-sig") as f:
        return json.load(f)


def _npm(args: list[str], capture: bool = False) -> subprocess.CompletedProcess:
    """运行 npm；统一带上 publishConfig.registry（为空则用 npm 默认配置）。"""
    cmd = [NPM, *args]
    if REGISTRY:
        cmd += ["--registry", REGISTRY]
    if capture:
        return subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    return subprocess.run(cmd)


def _last_line(text: str) -> str:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    return lines[-1] if lines else ""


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
        # 保持格式，只替换根包和 packages[""] 的版本号
        with open("package-lock.json", encoding="utf-8-sig") as f:
            lock = json.load(f)
        lock["version"] = next_version
        packages = lock.get("packages")
        if isinstance(packages, dict) and "" in packages and isinstance(packages[""], dict):
            packages[""]["version"] = next_version
        with open("package-lock.json", "w", encoding="utf-8", newline="") as f:
            json.dump(lock, f, ensure_ascii=False, indent=2)
            f.write("\n")


# ---------- 版本号比较（与原 Node 实现逻辑一致） ----------

def _parse_version(version: str) -> dict | None:
    matched = re.match(r"^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$", version or "")
    if not matched:
        return None
    return {
        "major": int(matched.group(1)),
        "minor": int(matched.group(2)),
        "patch": int(matched.group(3)),
        "pre": matched.group(4) or "",
    }


def _compare_versions(a: str, b: str) -> int | None:
    pa, pb = _parse_version(a), _parse_version(b)
    if pa is None or pb is None:
        return None
    for key in ("major", "minor", "patch"):
        if pa[key] != pb[key]:
            return 1 if pa[key] > pb[key] else -1
    if pa["pre"] == pb["pre"]:
        return 0
    if not pa["pre"]:
        return 1
    if not pb["pre"]:
        return -1
    xa, xb = pa["pre"].split("."), pb["pre"].split(".")
    for i in range(max(len(xa), len(xb))):
        if i >= len(xa):
            return -1
        if i >= len(xb):
            return 1
        if xa[i] == xb[i]:
            continue
        a_is_num = re.fullmatch(r"[0-9]+", xa[i]) is not None
        b_is_num = re.fullmatch(r"[0-9]+", xb[i]) is not None
        if a_is_num and b_is_num:
            return 1 if int(xa[i]) > int(xb[i]) else -1
        if a_is_num:
            return -1
        if b_is_num:
            return 1
        return 1 if xa[i] > xb[i] else -1
    return 0


def _bump_patch(version: str) -> str:
    parsed = _parse_version(version)
    if parsed is None:
        fail(f"无法解析版本号：{version}")
    # 预发布版本升到同号正式版（0.3.2-beta.1 → 0.3.2），否则 patch +1
    if parsed["pre"]:
        return f"{parsed['major']}.{parsed['minor']}.{parsed['patch']}"
    return f"{parsed['major']}.{parsed['minor']}.{parsed['patch'] + 1}"


def decide_next_version(local: str, remote: str) -> tuple[str, str]:
    """返回 (next_version, action)，action 取值 publish / bump / bump-remote。"""
    if _parse_version(local) is None:
        fail(f"本地版本号不合法：{local}")
    if not remote:
        return local, "publish"
    if _parse_version(remote) is None:
        fail(f"远端版本号不合法：{remote}")
    compared = _compare_versions(local, remote)
    if compared > 0:
        return local, "publish"
    if compared == 0:
        return _bump_patch(local), "bump"
    return _bump_patch(remote), "bump-remote"


def preflight(pkg: dict, pkg_name: str) -> None:
    # private 包发不出去：npm 会直接拒绝
    if pkg.get("private") is True:
        fail("package.json 里 private 为 true，npm 会拒绝发布。去掉该字段后再试。")

    # DSH 插件的必备清单：上架市场时 CI 会检查 dsh.bundle，缺了会被拒
    dsh = pkg.get("dsh") or {}
    bundle = dsh.get("bundle") if isinstance(dsh, dict) else None
    patch = bundle.get("patch") if isinstance(bundle, dict) else None
    if not (isinstance(patch, str) and patch):
        fail("package.json 未声明 dsh.bundle.patch —— 这不是可安装的 DSH 插件，上架市场会被拒。")

    # patch 文件必须真的存在，且 insert 的 name 必须等于包名，否则装上后加载不到
    if not os.path.isfile(patch):
        fail(f"cordis patch 文件不存在：{patch}")
    with open(patch, encoding="utf-8-sig") as f:
        names = PATCH_NAME_RE.findall(f.read())
    if pkg_name not in names:
        fail(f"{patch} 里 insert 的 name（{' '.join(names)}）与包名 {pkg_name} 不一致，装上后加载不到。")

    # 装不进包的东西：源码入口必须存在，且不能把本地运行数据打进去
    entries: list[str] = []

    def _collect(value: object) -> None:
        if isinstance(value, str):
            entries.append(value)
        elif isinstance(value, dict):
            for item in value.values():
                _collect(item)

    _collect(pkg.get("exports") or {})
    for entry in dict.fromkeys(e for e in entries if "*" not in e):
        entry = entry[2:] if entry.startswith("./") else entry
        if not os.path.exists(entry):
            fail(f"package.json 的 exports 指向不存在的文件：{entry}")

    files = pkg.get("files") or []
    if any(isinstance(item, str) and re.search(r"node_modules|\.env|\.tgz", item) for item in files):
        fail("package.json 的 files 里含 node_modules / .env / .tgz 之类不该发布的条目。")

    # 工作区不干净时提醒（不阻止）：发出去的内容和 git 里的可能对不上，
    # 市场评审看的是 GitHub 上的代码
    git = shutil.which("git")
    if git:
        status = subprocess.run([git, "status", "--porcelain"], capture_output=True, text=True, errors="replace")
        if status.returncode == 0 and status.stdout.strip():
            warn("工作区有未提交的改动：npm 打包的是磁盘上的文件，可能与 git 里的不一致。")

    # 发布目标应是 registry.npmjs.org；~/.npmrc 默认指向镜像时 _npm 仍会带上
    # publishConfig.registry，这里只是再确认一次，避免把包发到镜像
    effective = _last_line(_npm(["config", "get", "registry"], capture=True).stdout)
    if effective not in ("https://registry.npmjs.org", "https://registry.npmjs.org/"):
        warn(f"发布目标 registry 是 {effective}，不是 registry.npmjs.org；若这是镜像，发布可能失败。")


def main(argv: list[str]) -> int:
    global NPM, REGISTRY
    _setup_stdio()
    _setup_color()

    # 0. 解析脚本自己的参数；其余参数原样透传给 npm publish
    dry_run = False
    passthru: list[str] = []
    for arg in argv:
        if arg == "--dry-run":
            dry_run = True
        elif arg in ("-h", "--help"):
            print(__doc__.strip())
            return 0
        else:
            passthru.append(arg)

    npm_path = shutil.which("npm")
    if not npm_path:
        fail("未找到 npm，请先安装 Node.js")
    NPM = npm_path
    if not os.path.isfile("package.json"):
        fail("未找到 package.json，请在包根目录运行")

    pkg = _load_pkg()
    pkg_name = str(pkg.get("name") or "")
    pkg_version = str(pkg.get("version") or "")
    REGISTRY = str((pkg.get("publishConfig") or {}).get("registry") or "")
    if not pkg_name or not pkg_version:
        fail("package.json 缺少 name 或 version")
    if not SEMVER_RE.match(pkg_version):
        fail(f"package.json 的 version 不是合法的语义化版本：{pkg_version}")

    # 1. 检查 npm 登录状态，未登录则弹出浏览器登录
    info("检查 npm 登录状态…")
    if _npm(["whoami"], capture=True).returncode != 0:
        warn("本机尚未登录 npm（或登录已失效），正在打开浏览器进行登录…")
        login_args = ["login", "--auth-type=web"]
        if _npm(login_args).returncode != 0:
            fail("npm 登录失败，已取消发布")
        if _npm(["whoami"], capture=True).returncode != 0:
            fail("npm 仍然未登录，已取消发布")
    info(f"已登录 npm，用户：{_last_line(_npm(['whoami'], capture=True).stdout)}")

    # 预检放在登录之后、改版本号之前：预检失败时不会留下一个已升号却没发出去的 package.json
    preflight(pkg, pkg_name)

    # 2. 查询远端版本
    info(f"查询远端版本：{pkg_name} …")
    remote_run = _npm(["view", pkg_name, "version", "--json"], capture=True)
    remote_text = remote_run.stdout if remote_run.returncode == 0 else ""
    remote_version = ""
    if remote_text.strip():
        try:
            value = json.loads(remote_text)
        except ValueError:
            value = None
        if isinstance(value, list):
            remote_version = str(value[-1]) if value else ""
        elif isinstance(value, str):
            remote_version = value
    if remote_version:
        info(f"本地版本：{pkg_version}，远端版本：{remote_version}")
    else:
        info(f"远端还没有该包（或查询不到版本），本地版本：{pkg_version}")

    # 3. 计算要发布的版本：
    #    - 本地 > 远端：直接发布本地版本
    #    - 本地 == 远端：小版本号（patch）+1
    #    - 本地 < 远端：基于远端版本小版本号 +1，保证能覆盖远端
    #    - 远端不存在：直接发布本地版本
    next_version, action = decide_next_version(pkg_version, remote_version)
    if action == "publish":
        info(f"远端版本低于本地或不存在，直接发布本地版本 {next_version}")
    elif action == "bump":
        info(f"远端版本与本地一致（{pkg_version}），递增小版本号 → {next_version}")
    else:
        warn(f"本地版本 {pkg_version} 低于远端 {remote_version}，基于远端递增小版本号 → {next_version}")

    # 4. 版本号有变化时写回 package.json（以及 package-lock.json）。演练模式只提示不落盘。
    if dry_run:
        if next_version != pkg_version:
            info(f"演练：正式发布时会将版本号改为 {next_version}（本次不改）")
    elif next_version != pkg_version:
        write_version(next_version)
        info(f"已将 package.json 版本更新为 {next_version}")

    # 5. 发布
    publish_args = ["publish"]
    if dry_run:
        publish_args.append("--dry-run")
    publish_args += passthru

    if dry_run:
        info("演练：以下是将要发布的内容（不会真的发布）")
        if _npm(publish_args).returncode != 0:
            fail("演练失败：npm publish --dry-run 报错，正式发布会同样失败")
        info("演练完成，未发布。去掉 --dry-run 即正式发布。")
        return 0

    info(f"开始发布 {pkg_name}@{next_version} …")
    warn("账号开启了两步验证：请在弹出的浏览器页面或提示里完成验证。")
    publish_status = _npm(publish_args).returncode
    if publish_status != 0:
        # 典型情形是验证超时或验证码错误。此时版本号可能已经写入 package.json：
        # 说清楚状态，避免误以为"版本号改了就已经发出去了"
        if next_version != pkg_version:
            warn(f"发布失败，但 package.json 的版本号已改为 {next_version}。重新运行会继续发布这个版本；")
            warn(f"若想放弃这次升号，请手动改回 {pkg_version}。")
        fail(f"npm 发布失败（退出码 {publish_status}）。若是验证超时，重新运行并用 --otp <验证码> 传入。")
    info(f"发布成功：{pkg_name}@{next_version}")

    # 6. 核验：刚发布的版本在 registry 上可能要几分钟才完全可见（新包名尤其如此）。
    #    这一步只确认 registry 已登记该版本且 tarball 地址存在，供上架市场前自查。
    info("核验 registry …")
    tarball_url = ""
    for attempt in range(1, 7):
        tarball_url = _last_line(_npm(["view", f"{pkg_name}@{next_version}", "dist.tarball"], capture=True).stdout)
        if tarball_url.startswith("https://"):
            break
        info(f"registry 尚未显示 {next_version}，等待 10 秒后重试（{attempt}/6）…")
        time.sleep(10)
    if not tarball_url.startswith("https://"):
        warn(f"registry 暂未查到 {pkg_name}@{next_version}。新版本通常几分钟内可见，稍后可手动确认：")
        warn(f"  npm view {pkg_name}@{next_version} dist.tarball --registry {REGISTRY or 'https://registry.npmjs.org'}")
    else:
        info(f"registry 已登记 {next_version}：{tarball_url}")
        # 国内镜像可能还停在旧的 latest；提醒一下，并给出让它同步的命令
        info("国内镜像同步可能滞后。上架市场前，可在干净 profile 里实际安装验证：")
        info(f"  dsh plugin --profile <name> add {pkg_name}@{next_version}")

    info("提示：dsh plugin add 在版本发布不满 24 小时内可能选不到它，")
    info(f"      自测请写明版本：dsh plugin add {pkg_name}@{next_version}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
