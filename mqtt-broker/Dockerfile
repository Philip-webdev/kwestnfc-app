FROM eclipse-mosquitto:2

# Single public HTTP port: Render routes to the WebSocket listener on 8080.
# Plain MQTT stays on 1883 for clients on the same private network.
COPY mosquitto.conf /mosquitto/config/mosquitto.conf
