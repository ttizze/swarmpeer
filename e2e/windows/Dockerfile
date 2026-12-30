FROM debian:trixie-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends wine wine64 python3 procps >/dev/null
RUN HOME=/root WINEPREFIX=/tmp/w WINEDEBUG=-all timeout 300 wineboot -i; sleep 5; true
