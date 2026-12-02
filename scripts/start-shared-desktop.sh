#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
app=/Applications/ChatGPT.app
binary="$app/Contents/Resources/codex-cli/bin/codex"
node=$(command -v node)
port=${PORT:-8787}
url="http://127.0.0.1:$port"
socket="${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"
desktop_url="ws+unix://localhost$socket:/rpc"

if [ ! -x "$binary" ]; then
  printf '%s\n' '找不到 ChatGPT.app 内置的 Codex。' >&2
  exit 1
fi

"$node" --input-type=module - "$binary" <<'JS'
import {spawnSync} from 'node:child_process';
import {codexProcessEnvironment} from './bridge.mjs';
const result=spawnSync(process.argv[2],['app-server','daemon','start'],{
  env:codexProcessEnvironment(),stdio:'inherit'
});
if(result.error)throw result.error;
process.exitCode=result.status??1;
JS

web_ready() {
  curl -fsS --max-time 1 -D - -o /dev/null "$url/auth/status" 2>/dev/null |
    tr -d '\r' | /usr/bin/grep -Eiq '^X-Codexweb-Desktop-Mode: shared$'
}

if ! web_ready; then
  if curl -sS --max-time 1 -o /dev/null "$url/auth/status" 2>/dev/null; then
    printf '%s\n' "端口 $port 已有服务。请先停止原网页进程，再运行 npm run desktop:shared。" >&2
    exit 1
  fi
  umask 077
  mkdir -p .local
  log=.local/web.log
  touch "$log"
  # Run the web service in its own session so it survives a desktop relaunch.
  CODEXWEB_SHARED_DESKTOP=1 PORT="$port" "$node" --input-type=module - "$log" <<'JS'
import {spawn} from 'node:child_process';
import {closeSync,openSync} from 'node:fs';
const fd=openSync(process.argv[2],'a',0o600);
const child=spawn(process.execPath,['server.mjs'],{detached:true,stdio:['ignore',fd,fd]});
closeSync(fd);
child.unref();
JS
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if web_ready; then break; fi
    sleep 1
  done
fi

if ! web_ready; then
  printf '%s\n' "网页服务未能监听 $url，请查看 .local/web.log。" >&2
  exit 1
fi
printf '%s\n' "Codex Web: $url"

desktop_pid=$(ps -axo pid=,comm= | awk -v executable="$app/Contents/MacOS/ChatGPT" '$2 == executable {print $1; exit}')
if [ -n "$desktop_pid" ]; then
  if ! ps eww -p "$desktop_pid" | /usr/bin/grep -Fq "CODEX_APP_SERVER_WS_URL=$desktop_url"; then
    printf '%s\n' '网页已启动。要启用发送和实时控制，请退出 ChatGPT App，再运行 npm run desktop:shared。'
  fi
else
  /usr/bin/open -a "$app" --env "CODEX_APP_SERVER_WS_URL=$desktop_url" --env CODEX_APP_SERVER_USE_LOCAL_DAEMON=1
fi
