#!/usr/bin/env bash
# 发布 npm 包：检查登录 → 检查远端版本 → 必要时递增小版本号 → 发布
set -euo pipefail
cd "$(dirname "$0")/.."

info() { printf '\033[36m[发布npm]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[发布npm]\033[0m %s\n' "$*" >&2; }
fail() { printf '\033[31m[发布npm]\033[0m %s\n' "$*" >&2; exit 1; }

command -v npm  >/dev/null 2>&1 || fail "未找到 npm，请先安装 Node.js"
command -v node >/dev/null 2>&1 || fail "未找到 node，请先安装 Node.js"
[[ -f package.json ]] || fail "未找到 package.json，请在包根目录运行"

PKG_NAME=$(node -p "require('./package.json').name")
PKG_VERSION=$(node -p "require('./package.json').version")
REGISTRY=$(node -p "require('./package.json').publishConfig?.registry || ''")
[[ -n "$PKG_NAME" && -n "$PKG_VERSION" ]] || fail "package.json 缺少 name 或 version"

# 统一给 npm 命令带上 publishConfig.registry（为空则用 npm 默认配置）
npmr() {
  if [[ -n "$REGISTRY" ]]; then
    npm "$@" --registry "$REGISTRY"
  else
    npm "$@"
  fi
}

# 1. 检查 npm 登录状态，未登录则弹出浏览器登录
info "检查 npm 登录状态…"
if ! npmr whoami >/dev/null 2>&1; then
  warn "本机尚未登录 npm（或登录已失效），正在打开浏览器进行登录…"
  if [[ -n "$REGISTRY" ]]; then
    npm login --auth-type=web --registry "$REGISTRY" || fail "npm 登录失败，已取消发布"
  else
    npm login --auth-type=web || fail "npm 登录失败，已取消发布"
  fi
  npmr whoami >/dev/null 2>&1 || fail "npm 仍然未登录，已取消发布"
fi
info "已登录 npm，用户：$(npmr whoami)"

# 2. 查询远端版本
info "查询远端版本：$PKG_NAME …"
REMOTE_RAW=$(npmr view "$PKG_NAME" version --json 2>/dev/null || true)
REMOTE_VERSION=$(printf '%s' "$REMOTE_RAW" | node -e '
let s = ""
process.stdin.on("data", d => s += d).on("end", () => {
  let out = ""
  try {
    const v = JSON.parse(s)
    out = Array.isArray(v) ? (v[v.length - 1] || "") : (v || "")
  } catch { out = "" }
  console.log(typeof out === "string" ? out : "")
})
')
if [[ -n "$REMOTE_VERSION" ]]; then
  info "本地版本：${PKG_VERSION}，远端版本：$REMOTE_VERSION"
else
  info "远端还没有该包（或查询不到版本），本地版本：$PKG_VERSION"
fi

# 3. 计算要发布的版本：
#    - 本地 > 远端：直接发布本地版本
#    - 本地 == 远端：小版本号（patch）+1
#    - 本地 < 远端：基于远端版本小版本号 +1，保证能覆盖远端
#    - 远端不存在：直接发布本地版本
DECISION=$(PKG_VERSION="$PKG_VERSION" REMOTE_VERSION="$REMOTE_VERSION" node -e '
const local = process.env.PKG_VERSION
const remote = process.env.REMOTE_VERSION

const parse = v => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v || "")
  if (!m) return null
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] || "" }
}
const cmp = (a, b) => {
  const pa = parse(a), pb = parse(b)
  if (!pa || !pb) return null
  for (const k of ["major", "minor", "patch"]) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1
  }
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  const xa = pa.pre.split("."), xb = pb.pre.split(".")
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1
    if (xb[i] === undefined) return 1
    if (xa[i] === xb[i]) continue
    const na = /^\d+$/.test(xa[i]), nb = /^\d+$/.test(xb[i])
    if (na && nb) return +xa[i] > +xb[i] ? 1 : -1
    if (na) return -1
    if (nb) return 1
    return xa[i] > xb[i] ? 1 : -1
  }
  return 0
}
const bumpPatch = v => {
  const p = parse(v)
  if (!p) throw new Error("无法解析版本号：" + v)
  return `${p.major}.${p.minor}.${p.patch + 1}`
}

const lp = parse(local)
if (!lp) throw new Error("本地版本号不合法：" + local)

let next, action
if (!remote) {
  next = local
  action = "publish"
} else if (!parse(remote)) {
  throw new Error("远端版本号不合法：" + remote)
} else {
  const c = cmp(local, remote)
  if (c > 0) { next = local; action = "publish" }
  else if (c === 0) { next = bumpPatch(local); action = "bump" }
  else { next = bumpPatch(remote); action = "bump-remote" }
}
console.log(JSON.stringify({ next, action }))
')

NEXT_VERSION=$(printf '%s' "$DECISION" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).next')
ACTION=$(printf '%s' "$DECISION" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).action')

case "$ACTION" in
  publish)
    info "远端版本低于本地或不存在，直接发布本地版本 $NEXT_VERSION"
    ;;
  bump)
    info "远端版本与本地一致（${PKG_VERSION}），递增小版本号 → $NEXT_VERSION"
    ;;
  bump-remote)
    warn "本地版本 $PKG_VERSION 低于远端 ${REMOTE_VERSION}，基于远端递增小版本号 → $NEXT_VERSION"
    ;;
esac

# 4. 版本号有变化时写回 package.json（以及 package-lock.json）
if [[ "$NEXT_VERSION" != "$PKG_VERSION" ]]; then
  NEXT_VERSION="$NEXT_VERSION" node -e '
const fs = require("fs")
const next = process.env.NEXT_VERSION
let text = fs.readFileSync("package.json", "utf8")
const re = /("version"\s*:\s*")[^"]*(")/
if (!re.test(text)) { console.error("package.json 中找不到 version 字段"); process.exit(1) }
fs.writeFileSync("package.json", text.replace(re, (_, a, b) => a + next + b))

if (fs.existsSync("package-lock.json")) {
  // 保持格式，只替换根包和 packages[""] 的版本号
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"))
  lock.version = next
  if (lock.packages && lock.packages[""]) lock.packages[""].version = next
  fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n")
}
'
  info "已将 package.json 版本更新为 $NEXT_VERSION"
fi

# 5. 发布
info "开始发布 $PKG_NAME@$NEXT_VERSION …"
if [[ -n "$REGISTRY" ]]; then
  npm publish "$@" --registry "$REGISTRY" || fail "npm 发布失败"
else
  npm publish "$@" || fail "npm 发布失败"
fi
info "发布成功：$PKG_NAME@$NEXT_VERSION"
