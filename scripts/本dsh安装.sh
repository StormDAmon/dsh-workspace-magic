#!/usr/bin/env bash
# 把当前工作区的 dsh-workspace-magic 打包并安装到本机 DSH profile（本地安装，不经 npm）
#
# 用法：
#   scripts/本dsh安装.sh                    打包当前代码，安装到 desktop 和 web 两个 profile
#   scripts/本dsh安装.sh --profile desktop  只安装到指定 profile（可重复：--profile a --profile b）
#   scripts/本dsh安装.sh --dry-run          只打包并打印将要执行的步骤，不改动任何 profile
#   scripts/本dsh安装.sh --help             打印这段用法
#
# 做了什么：
#   1. 用 pnpm pack 把当前工作区打成 tarball（不经过 npm 缓存，不受 ~/.npm 权限问题影响）；
#   2. 把 tarball 存进每个目标 profile 自己的目录下（.plugin-local/<包名>-<版本>.tgz），
#      这样 package.json 里记的 file: 路径不会因为 /tmp 被清理而失效；
#   3. 在 profile 目录里执行 pnpm add <tarball>，与插件管理器用的是同一套机制；
#   4. 把包名登记进 profile package.json 的 dsh.profile.bundles，否则装了也不会加载。
#
# desktop profile 被 Electron 应用独占，`dsh plugin --profile desktop` 会被拒绝，
# 所以这里直接在 profile 目录里调 pnpm，绕过这层限制。安装后需要重启 DSH 或刷新页面。
#
# 兼容 macOS 自带的 bash 3.2，不使用 bash 4+ 语法。
set -euo pipefail
cd "$(dirname "$0")/.."

info() { printf '\033[36m[本dsh安装]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[本dsh安装]\033[0m %s\n' "$*" >&2; }
fail() { printf '\033[31m[本dsh安装]\033[0m %s\n' "$*" >&2; exit 1; }

# ---------- 参数 ----------
DRY_RUN=0
PROFILES=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --profile)
      [[ $# -ge 2 ]] || fail "--profile 需要跟一个 profile 名"
      PROFILES+=("$2"); shift ;;
    -h|--help)
      sed -n '2,/^set -euo pipefail/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) fail "未知参数：$1（使用 --help 查看用法）" ;;
  esac
  shift
done
if [[ ${#PROFILES[@]} -eq 0 ]]; then
  PROFILES=(desktop web)
fi

# ---------- 预检 ----------
command -v pnpm >/dev/null 2>&1 || fail "未找到 pnpm，请先安装 pnpm（DSH 插件管理器同样依赖它）"
command -v node >/dev/null 2>&1 || fail "未找到 node，请先安装 Node.js"
[[ -f package.json ]] || fail "未找到 package.json，请在包根目录运行"

PKG_NAME=$(node -p "require('./package.json').name")
PKG_VERSION=$(node -p "require('./package.json').version")
[[ -n "$PKG_NAME" && -n "$PKG_VERSION" ]] || fail "package.json 缺少 name 或 version"
[[ "$PKG_NAME" == "dsh-workspace-magic" ]] \
  || fail "当前包名是 ${PKG_NAME}，这个脚本只为 dsh-workspace-magic 服务"

# patch 文件与 insert 的 name 必须对得上，否则装上后加载不到（与 发布npm.sh 的预检一致）
PATCH=$(node -p "require('./package.json').dsh?.bundle?.patch || ''")
[[ -n "$PATCH" && -f "$PATCH" ]] || fail "cordis patch 文件不存在：${PATCH:-（未声明）}"
NAME_IN_PATCH=$(node -e '
  const text = require("fs").readFileSync(process.argv[1], "utf8")
  console.log([...text.matchAll(/^\s*name:\s*["\x27]?([^\x27"\s#]+)["\x27]?\s*$/gm)].map(m => m[1]).join(" "))
' "$PATCH")
[[ " $NAME_IN_PATCH " == *" $PKG_NAME "* ]] \
  || fail "$PATCH 里 insert 的 name（${NAME_IN_PATCH}）与包名 ${PKG_NAME} 不一致"

DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
[[ -d "$DSH_HOME_DIR/profiles" ]] || fail "未找到 DSH profiles 目录：$DSH_HOME_DIR/profiles"

# 目标 profile 必须已经存在；不替用户凭空创建（DSH 的 profile 需要正确的初始结构）
for p in ${PROFILES[@]+"${PROFILES[@]}"}; do
  [[ -f "$DSH_HOME_DIR/profiles/$p/package.json" ]] \
    || fail "profile 不存在或未初始化：${p}（$DSH_HOME_DIR/profiles/$p/package.json）"
done

# ---------- 1. 打包 ----------
# 用临时目录接 tarball，避免把 .tgz 留在仓库里（.gitignore 虽已忽略 *.tgz，仍不落盘为好）
PACK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/dsh-local-install.XXXXXX")
trap 'rm -rf "$PACK_DIR"' EXIT

info "打包 $PKG_NAME@$PKG_VERSION …"
# pnpm v9+ 输出 tarball 的完整路径，更早版本只输出文件名；两种都兼容。
# 不吞掉 stderr，失败时能让用户直接看到 pnpm 的报错。
PACKED=$(pnpm pack --pack-destination "$PACK_DIR" 2>&1 | tail -n 1)
[[ -f "$PACKED" ]] || PACKED="$PACK_DIR/$PACKED"
[[ -f "$PACKED" ]] || fail "pnpm pack 没有产出 tarball（pnpm 输出：${PACKED}）"
TARBALL_NAME=$(basename "$PACKED")
info "已打包：$TARBALL_NAME"

# ---------- 2~4. 逐个 profile 安装 ----------
# 把包名登记进 dsh.profile.bundles（已存在则不动），用 node 原地改写以保留其它字段与格式
register_bundle() {
  local profile_dir="$1"
  node -e '
    const fs = require("fs")
    const [file, name] = process.argv.slice(1)
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"))
    pkg.dsh = pkg.dsh || {}
    pkg.dsh.profile = pkg.dsh.profile || {}
    const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
    if (!bundles.includes(name)) {
      bundles.push(name)
      pkg.dsh.profile.bundles = bundles
      fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n")
      console.log("added")
    } else {
      console.log("exists")
    }
  ' "$profile_dir/package.json" "$PKG_NAME"
}

FAILED=0
for p in ${PROFILES[@]+"${PROFILES[@]}"}; do
  PROFILE_DIR="$DSH_HOME_DIR/profiles/$p"
  LOCAL_DIR="$PROFILE_DIR/.plugin-local"
  DEST_TGZ="$LOCAL_DIR/$TARBALL_NAME"

  echo
  info "── profile：$p ──"
  info "目录：$PROFILE_DIR"

  # 当前装的版本（可能没装）
  CURRENT=$(node -p "require('$PROFILE_DIR/package.json').dependencies?.['$PKG_NAME'] || ''" 2>/dev/null || true)
  if [[ -n "$CURRENT" ]]; then
    info "当前已安装：$CURRENT"
  else
    info "当前未安装 $PKG_NAME"
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    info "演练：正式运行时会执行"
    info "  mkdir -p $LOCAL_DIR && cp $PACKED $DEST_TGZ"
    info "  (cd $PROFILE_DIR && pnpm add $DEST_TGZ)"
    info "  并把 $PKG_NAME 登记进 package.json 的 dsh.profile.bundles"
    continue
  fi

  # 2. tarball 存进 profile 自己的目录，路径永久有效
  mkdir -p "$LOCAL_DIR"
  cp "$PACKED" "$DEST_TGZ"

  # 3. 在 profile 目录里安装。与插件管理器一致：走 pnpm，不手动碰 node_modules。
  info "执行 pnpm add …"
  if ! (cd "$PROFILE_DIR" && pnpm add "$DEST_TGZ"); then
    warn "pnpm add 失败，profile ${p} 未改动（tarball 已放在 ${DEST_TGZ}，可手动重试）"
    FAILED=1
    continue
  fi

  # 4. 登记 bundle
  case "$(register_bundle "$PROFILE_DIR")" in
    added)  info "已登记到 dsh.profile.bundles" ;;
    exists) info "dsh.profile.bundles 已包含 ${PKG_NAME}，无需改动" ;;
  esac

  # 清掉旧版本遗留的 tarball，只保留当前版本的
  find "$LOCAL_DIR" -maxdepth 1 -name "$PKG_NAME-*.tgz" ! -name "$TARBALL_NAME" -delete 2>/dev/null || true

  info "完成：$PKG_NAME@$PKG_VERSION → $p"
done

echo
if [[ "$DRY_RUN" == "1" ]]; then
  info "演练结束，未改动任何 profile。去掉 --dry-run 即正式安装。"
  exit 0
fi
if [[ "$FAILED" != "0" ]]; then
  fail "部分 profile 安装失败，请查看上方输出"
fi

info "全部完成。请重启 DeepSeek Harness（或刷新页面）以加载新版本。"
info "提示：desktop profile 由 Electron 应用独占，本脚本直接在其目录调 pnpm；"
info "      若之后在插件管理器里对同一 profile 做了安装/升级，以插件管理器的结果为准。"
