#!/bin/sh
set -e
PORT="${PORT:-8080}"
sed "s/__PORT__/${PORT}/" /mosquitto/config/mosquitto.conf.template > /tmp/mosquitto.conf
echo "mosquitto starting on websocket port ${PORT}"
exec mosquitto -c /tmp/mosquitto.conf
