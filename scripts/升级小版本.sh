#!/usr/bin/env bash
# 升级 package.json 的修订版本号（patch），例如 0.3.3 → 0.3.4
#
# 用法：
#   scripts/升级小版本.sh             升级修订版本号
#   scripts/升级小版本.sh --dry-run   只显示升级后的版本号，不修改文件
#   scripts/升级小版本.sh --help      打印这段用法
#
# 若存在 package-lock.json，会同步更新其中的版本号。
# 不执行 npm 发布、Git 提交或 Git 标签操作。
# 兼容 macOS 自带的 bash 3.2，不使用 bash 4+ 语法。
set -euo pipefail
cd "$(dirname "$0")/.."

info() { printf '\033[36m[升级小版本]\033[0m %s\n' "$*"; }
fail() { printf '\033[31m[升级小版本]\033[0m %s\n' "$*" >&2; exit 1; }

DRY_RUN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      sed -n '2,/^set -euo pipefail/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) fail "未知参数：$1（使用 --help 查看用法）" ;;
  esac
  shift
done

command -v node >/dev/null 2>&1 || fail "未找到 node，请先安装 Node.js"
[[ -f package.json ]] || fail "未找到 package.json，请在包根目录运行"

OLD_VERSION=$(node -p "require('./package.json').version || ''")
[[ "$OLD_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$ ]] \
  || fail "package.json 的 version 不是合法的语义化版本：$OLD_VERSION"

NEXT_VERSION=$(OLD_VERSION="$OLD_VERSION" node -e '
const match = /^(\d+)\.(\d+)\.(\d+)/.exec(process.env.OLD_VERSION)
console.log(`${match[1]}.${match[2]}.${Number(match[3]) + 1}`)
')

if [[ "$DRY_RUN" == "1" ]]; then
  info "演练：${OLD_VERSION} → ${NEXT_VERSION}（未修改文件）"
  exit 0
fi

NEXT_VERSION="$NEXT_VERSION" node -e '
const fs = require("fs")
const next = process.env.NEXT_VERSION
const text = fs.readFileSync("package.json", "utf8")
const re = /("version"\s*:\s*")[^"]*(")/
if (!re.test(text)) {
  console.error("package.json 中找不到 version 字段")
  process.exit(1)
}
fs.writeFileSync("package.json", text.replace(re, (_, before, after) => before + next + after))

if (fs.existsSync("package-lock.json")) {
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"))
  lock.version = next
  if (lock.packages && lock.packages[""]) lock.packages[""].version = next
  fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n")
}
'

info "版本已升级：${OLD_VERSION} → ${NEXT_VERSION}"
