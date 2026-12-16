#!/bin/bash
# solver-cdp-watchdog.sh
# Сторож CDP браузеров qwen2api-chrome-solver-*.
#
# Две разные поломки, у каждой своё лечение:
#   1. Умер socat-мост (после ребута, рестарта контейнера): chromium внутри
#      отвечает на 127.0.0.1:9561, а проброшенный host-порт 95xx — нет.
#      Лечение: поднять мост заново (docker exec -d socat), контейнер не трогать.
#   2. Завис сам chromium (16.12.2026: acc4-qoder молча пролежал 3 суток):
#      не отвечает даже внутренний 9561. Лечение: сохранить профиль из RAM на
#      диск (chrome-profile-sync), docker restart, поднять мост, проверить.
#
# Профиль живёт в tmpfs и разворачивается entrypoint'ом из копии на диске,
# поэтому без синка перед рестартом теряется всё, что изменилось с прошлого
# прогона таймера. Мост после рестарта сам не появляется — без шага 2 сторож
# перезапускал бы контейнер каждые 5 минут по кругу.
#
# Установка (crontab -e от user):
#   @reboot sleep 180 && /home/user/Qwen2API/bypass/solver-cdp-watchdog.sh boot
#   */5 * * * * /home/user/Qwen2API/bypass/solver-cdp-watchdog.sh
#
# Лог: /home/user/Qwen2API/bypass/solver-cdp-watchdog.log

LOG="/home/user/Qwen2API/bypass/solver-cdp-watchdog.log"
LOCK="/tmp/solver-cdp-watchdog.lock"
RECHECK_DELAY=10      # сек между двумя проверками перед рестартом
CURL_TIMEOUT=5
INNER_PORT=9561       # --remote-debugging-port chromium внутри всех солверов
MIN_AGE=180           # контейнер моложе — ещё поднимается, не трогаем
UP_WAIT=120           # сколько ждать chromium после рестарта
MODE="${1:-cron}"     # boot | cron

ts() { date "+%Y-%m-%d %H:%M:%S"; }
log() { echo "$(ts) $*" >> "$LOG"; }

# Не даём двум копиям работать одновременно (boot + cron)
exec 9>"$LOCK"
flock -n 9 || exit 0

# Кап на размер лога (~200KB): оставляем хвост
if [ -f "$LOG" ] && [ "$(stat -c%s "$LOG" 2>/dev/null || echo 0)" -gt 200000 ]; then
    tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

host_alive() {
    curl -s -m "$CURL_TIMEOUT" -o /dev/null -w "%{http_code}" \
        "http://127.0.0.1:$1/json/version" 2>/dev/null | grep -q "^200$"
}

inner_alive() {
    timeout $((CURL_TIMEOUT + 5)) docker exec "$1" sh -c \
        "curl -s -m $CURL_TIMEOUT -o /dev/null -w '%{http_code}' http://127.0.0.1:$INNER_PORT/json/version" \
        2>/dev/null | grep -q "^200$"
}

start_socat() {
    docker exec -d "$1" socat "TCP-LISTEN:$2,fork,reuseaddr" "TCP:127.0.0.1:$INNER_PORT" >/dev/null 2>&1
}

# host-порт CDP контейнера: единственный проброшенный порт из диапазона 95xx
container_cdp_port() {
    docker inspect "$1" \
        --format '{{range $p, $b := .NetworkSettings.Ports}}{{if $b}}{{(index $b 0).HostPort}} {{end}}{{end}}' \
        2>/dev/null | tr ' ' '\n' | grep -E '^95[0-9]{2}$' | head -1
}

container_age() {
    local started
    started=$(docker inspect -f '{{.State.StartedAt}}' "$1" 2>/dev/null)
    echo $(( $(date +%s) - $(date -d "$started" +%s 2>/dev/null || echo 0) ))
}

CONTAINERS=$(docker ps --filter "name=qwen2api-chrome-solver" --format '{{.Names}}')
[ -z "$CONTAINERS" ] && { log "WARN: контейнеры qwen2api-chrome-solver-* не найдены"; exit 0; }

declare -A HUNG_PORT
for c in $CONTAINERS; do
    port=$(container_cdp_port "$c")
    if [ -z "$port" ]; then
        log "WARN: $c — не нашёл проброшенный CDP-порт, пропуск"
        continue
    fi
    host_alive "$port" && continue
    if inner_alive "$c"; then
        start_socat "$c" "$port"
        sleep 2
        host_alive "$port" && log "SOCAT: $c (:$port) — мост был мёртв, поднят заново" \
                           || log "ERROR: $c (:$port) — chromium жив, но мост не поднимается"
        continue
    fi
    HUNG_PORT[$c]=$port
done

# Всё живо — тихо выходим (в boot-режиме отметимся в логе)
if [ ${#HUNG_PORT[@]} -eq 0 ]; then
    [ "$MODE" = "boot" ] && log "BOOT: все CDP живы, рестарт не нужен"
    exit 0
fi

# Повторная проверка — отсекаем транзиентные тормоза
sleep "$RECHECK_DELAY"
synced=0
for c in "${!HUNG_PORT[@]}"; do
    port=${HUNG_PORT[$c]}
    if inner_alive "$c"; then
        log "INFO: $c (:$port) ожил при повторной проверке — не трогаем"
        continue
    fi
    age=$(container_age "$c")
    if [ "$age" -lt "$MIN_AGE" ]; then
        log "INFO: $c (:$port) стартовал $age с назад — ждём, не трогаем"
        continue
    fi
    if [ "$synced" -eq 0 ]; then
        sudo -n systemctl start chrome-profile-sync.service >/dev/null 2>&1 \
            && log "SYNC: профили сохранены из RAM перед рестартом" \
            || log "WARN: chrome-profile-sync не удался — рестарт с последней копией с диска"
        synced=1
    fi
    log "RESTART: $c (:$port) — chromium не отвечает даже внутри, docker restart"
    if ! docker restart "$c" >/dev/null 2>&1; then
        log "ERROR: docker restart $c не удался"
        continue
    fi
    for _ in $(seq 1 $((UP_WAIT / 5))); do inner_alive "$c" && break; sleep 5; done
    start_socat "$c" "$port"
    sleep 2
    host_alive "$port" && log "OK: $c (:$port) перезапущен, мост поднят" \
                       || log "ERROR: $c (:$port) после рестарта CDP не отвечает"
done
exit 0
