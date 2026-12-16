#!/usr/bin/env bash
# 发布 npm 包：预检 → 检查登录 → 检查远端版本 → 必要时递增小版本号 → 发布 → 核验
#
# 用法：
#   scripts/发布npm.sh               正式发布（latest）
#   scripts/发布npm.sh --dry-run     只演练：不改版本号、不发布
#   scripts/发布npm.sh --otp 123456  手动传入一次性验证码
#   scripts/发布npm.sh --tag beta    发布到其它 dist-tag（未识别的参数原样透传给 npm publish）
#   scripts/发布npm.sh --help        打印这段用法
#
# 两步验证：账号为 auth-and-writes 时 npm 会打印一个浏览器验证链接并等待
# 完成验证，在本机终端里运行、按提示验证即可。非交互环境（CI、无浏览器）
# 请用 --otp 传入验证码，或改用自动化 token。
#
# 兼容 macOS 自带的 bash 3.2，不使用 bash 4+ 语法。
set -euo pipefail
cd "$(dirname "$0")/.."

info() { printf '\033[36m[发布npm]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[发布npm]\033[0m %s\n' "$*" >&2; }
fail() { printf '\033[31m[发布npm]\033[0m %s\n' "$*" >&2; exit 1; }

command -v npm  >/dev/null 2>&1 || fail "未找到 npm，请先安装 Node.js"
command -v node >/dev/null 2>&1 || fail "未找到 node，请先安装 Node.js"
[[ -f package.json ]] || fail "未找到 package.json，请在包根目录运行"

# 0. 解析脚本自己的参数；其余参数原样透传给 npm publish
DRY_RUN=0
PASSTHRU=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      sed -n '2,/^set -euo pipefail/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) PASSTHRU+=("$1") ;;
  esac
  shift
done

PKG_NAME=$(node -p "require('./package.json').name")
PKG_VERSION=$(node -p "require('./package.json').version")
REGISTRY=$(node -p "require('./package.json').publishConfig?.registry || ''")
[[ -n "$PKG_NAME" && -n "$PKG_VERSION" ]] || fail "package.json 缺少 name 或 version"
[[ "$PKG_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$ ]] \
  || fail "package.json 的 version 不是合法的语义化版本：$PKG_VERSION"

# 统一给 npm 命令带上 publishConfig.registry（为空则用 npm 默认配置）
npmr() {
  if [[ -n "$REGISTRY" ]]; then
    npm "$@" --registry "$REGISTRY"
  else
    npm "$@"
  fi
}

# 预检：这几项出错时 npm 的报错很难读，提前用一句话说清楚
preflight() {
  # private 包发不出去：npm 会直接拒绝
  if [[ "$(node -p "require('./package.json').private === true")" == "true" ]]; then
    fail "package.json 里 private 为 true，npm 会拒绝发布。去掉该字段后再试。"
  fi

  # DSH 插件的必备清单：上架市场时 CI 会检查 dsh.bundle，缺了会被拒
  if ! node -e '
    const p = require("./package.json")
    const patch = p.dsh && p.dsh.bundle && p.dsh.bundle.patch
    process.exit(typeof patch === "string" && patch ? 0 : 1)
  '; then
    fail "package.json 未声明 dsh.bundle.patch —— 这不是可安装的 DSH 插件，上架市场会被拒。"
  fi

  # patch 文件必须真的存在，且 insert 的 name 必须等于包名，否则装上后加载不到
  local patch name_in_patch
  patch=$(node -p "require('./package.json').dsh.bundle.patch")
  [[ -f "$patch" ]] || fail "cordis patch 文件不存在：$patch"
  name_in_patch=$(node -e '
    const fs = require("fs")
    const text = fs.readFileSync(process.argv[1], "utf8")
    const names = [...text.matchAll(/^\s*name:\s*["\x27]?([^\x27"\s#]+)["\x27]?\s*$/gm)].map(m => m[1])
    console.log(names.join(" "))
  ' "$patch")
  [[ " $name_in_patch " == *" $PKG_NAME "* ]] \
    || fail "$patch 里 insert 的 name（$name_in_patch）与包名 $PKG_NAME 不一致，装上后加载不到。"

  # 装不进包的东西：源码入口必须存在，且不能把本地运行数据打进去
  local entry
  for entry in $(node -p 'Object.values(require("./package.json").exports || {}).join(" ")' | tr ' ' '\n' | grep -v '\*' | sort -u); do
    entry=${entry#./}
    [[ -e "$entry" ]] || fail "package.json 的 exports 指向不存在的文件：$entry"
  done
  if [[ -n "$(node -p 'const f = require("./package.json").files || []; f.filter(x => /node_modules|\.env|\.tgz/.test(x)).join(" ")')" ]]; then
    fail "package.json 的 files 里含 node_modules / .env / .tgz 之类不该发布的条目。"
  fi

  # 工作区不干净时提醒（不阻止）：发出去的内容和 git 里的可能对不上，
  # 市场评审看的是 GitHub 上的代码
  if [[ -n "$(git status --porcelain 2>/dev/null)" ]]; then
    warn "工作区有未提交的改动：npm 打包的是磁盘上的文件，可能与 git 里的不一致。"
  fi

  # 发布目标应是 registry.npmjs.org；~/.npmrc 默认指向镜像时 npmr 仍会带上
  # publishConfig.registry，这里只是再确认一次，避免把包发到镜像
  local effective
  effective=$(npmr config get registry 2>/dev/null | tail -n 1)
  case "$effective" in
    https://registry.npmjs.org|https://registry.npmjs.org/) ;;
    *) warn "发布目标 registry 是 $effective，不是 registry.npmjs.org；若这是镜像，发布可能失败。" ;;
  esac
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

# 预检放在登录之后、改版本号之前：预检失败时不会留下一个已升号却没发出去的 package.json
preflight

# 2. 查询远端版本
# 显式初始化，兼容 set -u；版本计算成功后会覆盖为实际发布版本。
NEXT_VERSION="$PKG_VERSION"
ACTION=""
TARBALL_URL=""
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
  // 预发布版本升到同号正式版（0.3.2-beta.1 → 0.3.2），否则 patch +1
  return p.pre ? `${p.major}.${p.minor}.${p.patch}` : `${p.major}.${p.minor}.${p.patch + 1}`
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
  info "远端版本低于本地或不存在，直接发布本地版本 ${NEXT_VERSION}"
    ;;
  bump)
    info "远端版本与本地一致（${PKG_VERSION}），递增小版本号 → ${NEXT_VERSION}"
    ;;
  bump-remote)
    warn "本地版本 $PKG_VERSION 低于远端 ${REMOTE_VERSION}，基于远端递增小版本号 → ${NEXT_VERSION}"
    ;;
esac

# 4. 版本号有变化时写回 package.json（以及 package-lock.json）。演练模式只提示不落盘。
if [[ "$DRY_RUN" == "1" ]]; then
  if [[ "$NEXT_VERSION" != "$PKG_VERSION" ]]; then
    info "演练：正式发布时会将版本号改为 ${NEXT_VERSION}（本次不改）"
  fi
elif [[ "$NEXT_VERSION" != "$PKG_VERSION" ]]; then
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
  info "已将 package.json 版本更新为 ${NEXT_VERSION}"
fi

# 5. 发布
# 注意：bash 3.2 在 set -u 下展开空数组 "${ARR[@]}" 会报 unbound variable
# （bash 4.4 才修复），所以透传参数必须用 ${ARR[@]+"${ARR[@]}"} 这种写法。
# 为避免在多处重复这个易错写法，统一封装成一个函数。
run_npm_publish() {
  if [[ -n "$REGISTRY" ]]; then
    npm publish "$@" ${PASSTHRU[@]+"${PASSTHRU[@]}"} --registry "$REGISTRY"
  else
    npm publish "$@" ${PASSTHRU[@]+"${PASSTHRU[@]}"}
  fi
}

if [[ "$DRY_RUN" == "1" ]]; then
  info "演练：以下是将要发布的内容（不会真的发布）"
  run_npm_publish --dry-run \
    || fail "演练失败：npm publish --dry-run 报错，正式发布会同样失败"
  info "演练完成，未发布。去掉 --dry-run 即正式发布。"
  exit 0
fi

info "开始发布 $PKG_NAME@${NEXT_VERSION} …"
warn "账号开启了两步验证：请在弹出的浏览器页面或提示里完成验证。"
publish_status=0
run_npm_publish || publish_status=$?
if [[ "$publish_status" != "0" ]]; then
  # 典型情形是验证超时或验证码错误。此时版本号可能已经写入 package.json：
  # 说清楚状态，避免误以为"版本号改了就已经发出去了"
  if [[ "$NEXT_VERSION" != "$PKG_VERSION" ]]; then
    warn "发布失败，但 package.json 的版本号已改为 ${NEXT_VERSION}。重新运行会继续发布这个版本；"
    warn "若想放弃这次升号，请手动改回 $PKG_VERSION。"
  fi
  fail "npm 发布失败（退出码 $publish_status）。若是验证超时，重新运行并用 --otp <验证码> 传入。"
fi
info "发布成功：$PKG_NAME@${NEXT_VERSION}"

# 6. 核验：刚发布的版本在 registry 上可能要几分钟才完全可见（新包名尤其如此）。
#    这一步只确认 registry 已登记该版本且 tarball 地址存在，供上架市场前自查。
info "核验 registry …"
TARBALL_URL=""
for attempt in 1 2 3 4 5 6; do
  TARBALL_URL=$(npmr view "$PKG_NAME@$NEXT_VERSION" dist.tarball 2>/dev/null | tail -n 1 || true)
  if [[ "$TARBALL_URL" == https://* ]]; then break; fi
  # Bash 3.2 会把中文标点的首字节误并入变量名；结束引号以明确变量边界。
  info "registry 尚未显示 ${NEXT_VERSION}"，"等待 10 秒后重试（$attempt/6）…"
  sleep 10
done
if [[ "$TARBALL_URL" != https://* ]]; then
  TARBALL_URL=""
  warn "registry 暂未查到 $PKG_NAME@${NEXT_VERSION}"。新版本通常几分钟内可见，稍后可手动确认：
  warn "  npm view $PKG_NAME@$NEXT_VERSION dist.tarball --registry ${REGISTRY:-https://registry.npmjs.org}"
else
  info "registry 已登记 ${NEXT_VERSION}"："$TARBALL_URL"
  # 国内镜像可能还停在旧的 latest；提醒一下，并给出让它同步的命令
  info "国内镜像同步可能滞后。上架市场前，可在干净 profile 里实际安装验证："
  info "  dsh plugin --profile <name> add ${PKG_NAME}@${NEXT_VERSION}"
fi

info "提示：dsh plugin add 在版本发布不满 24 小时内可能选不到它，"
info "      自测请写明版本：dsh plugin add ${PKG_NAME}@${NEXT_VERSION}"
