FROM hivemq/hivemq4:4.57.0

# Render routes a single public HTTP port. Put the MQTT-over-WebSocket
# listener on 8080 (the routed port) and move the Control Center to 8081.
COPY config.xml /opt/hivemq/conf/config.xml
