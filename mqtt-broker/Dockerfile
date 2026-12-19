FROM eclipse-mosquitto:2

# Render routes the public URL to the port it passes in $PORT, so the
# WebSocket listener is generated from that value at startup.
COPY mosquitto.conf.template /mosquitto/config/
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["sh", "/entrypoint.sh"]
