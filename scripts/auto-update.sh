#!/usr/bin/env bash
# Tự cập nhật bot: có commit mới trên origin/main thì pull, cài thư viện (nếu package đổi), CHẠY TEST, rồi mới restart các service systemd.
# Test không đạt => quay về commit cũ và không restart.
# Chạy định kỳ bằng cron (xem README, mục "Tự cập nhật"). Chỉ restart khi thật sự có code mới.
#   BRANCH     nhánh theo dõi (mặc định main)
#   SERVICES   tên các service systemd, cách nhau bằng khoảng trắng (mặc định: bot-sleep-drew.service)
set -u
cd "$(dirname "$0")/.." || exit 1

BRANCH="${BRANCH:-main}"
SERVICES="${SERVICES:-bot-sleep-drew.service}"
LOCK=/tmp/bot-sleep-autoupdate.lock
log() { echo "$(date '+%F %T') [auto-update] $*"; }

# Không chạy chồng 2 lần cùng lúc
exec 9>"$LOCK"
flock -n 9 || exit 0

git fetch -q origin "$BRANCH" || { log "git fetch lỗi (mạng?)"; exit 1; }
LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse "origin/$BRANCH")
[ "$LOCAL" = "$REMOTE" ] && exit 0

log "Có code mới: ${LOCAL:0:7} -> ${REMOTE:0:7}"
CHANGED=$(git diff --name-only "$LOCAL" "$REMOTE")

# Commit này đã từng không qua test thì bỏ qua, không thử lại mỗi lần cron chạy
BAD_FILE=/tmp/bot-sleep-autoupdate.bad
if [ -f "$BAD_FILE" ] && [ "$(cat "$BAD_FILE")" = "$REMOTE" ]; then exit 0; fi

# Chỉ lấy đúng code trên GitHub; file .env của VPS không bị đụng (đã nằm trong .gitignore)
git reset --hard "origin/$BRANCH" -q || { log "git reset lỗi"; exit 1; }

if echo "$CHANGED" | grep -qE '^package(-lock)?\.json$'; then
  log "package đổi -> npm install"
  npm install --omit=dev --no-audit --no-fund || { log "npm install lỗi, quay về ${LOCAL:0:7}, KHÔNG restart"; git reset --hard "$LOCAL" -q; echo "$REMOTE" > "$BAD_FILE"; exit 1; }
fi

# Chạy test trước khi restart: không qua thì quay về code cũ, bot đang chạy không bị đụng
# (đặt SKIP_TESTS=1 để bỏ qua bước này)
if [ "${SKIP_TESTS:-0}" != "1" ]; then
  if ! timeout 300 npm test >/tmp/bot-sleep-autoupdate.test.log 2>&1; then
    log "TEST KHÔNG ĐẠT với ${REMOTE:0:7}, quay về ${LOCAL:0:7}, KHÔNG restart (xem /tmp/bot-sleep-autoupdate.test.log)"
    git reset --hard "$LOCAL" -q
    if echo "$CHANGED" | grep -qE '^package(-lock)?\.json$'; then npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1; fi
    echo "$REMOTE" > "$BAD_FILE"
    exit 1
  fi
fi
rm -f "$BAD_FILE"

for svc in $SERVICES; do
  if systemctl restart "$svc"; then log "đã restart $svc"; else log "restart $svc LỖI (xem: systemctl status $svc)"; fi
done
log "Xong, đang chạy ${REMOTE:0:7}"
