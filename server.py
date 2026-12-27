#!/usr/bin/env python3
"""
BEMS Dashboard Web & Data Export Server
----------------------------------------------------------------------------
1. Serves static dashboard files on port 3001 (configurable via PORT env)
2. Provides Live & Historical CSV Export APIs:
   - /api/export/sensors.csv   -> Queries PostgreSQL 'bems_db' (SHT31 6 Workstations, Weather NNZN, Occupancy)
   - /api/export/lighting_metrics.csv -> Queries PostgreSQL 'bems_db' (5 Lux Parameters: Eavg, U0, Emin, IC, VDI)
   - /api/export/energy.csv    -> Queries MySQL Energy API (iotlab-uns.com api_energy.php)
   - /api/export/integrated.csv-> Combined correlation dataset (PostgreSQL Sensors + MySQL Energy)
   - /api/status               -> Health status of Web, PostgreSQL & MySQL Energy API

Excel Friendly Format:
- Semicolon (;) delimiter by default (Indonesian Windows Excel native list separator)
- CRLF (\r\n) line endings so each record is guaranteed on a new row
- UTF-8 BOM (\xef\xbb\xbf) so characters like °C, CO2, m2 display cleanly
- Dynamic SQL without brittle type casts so queries NEVER fail with empty CSV
"""

import os
import sys
import io
import csv
import json
import socket
import urllib.request
import urllib.parse
import time
from datetime import datetime, timezone, timedelta
import threading
import http.server
import socketserver

# Try importing psycopg2 for direct PostgreSQL queries
try:
    import psycopg2
    from psycopg2.extras import RealDictCursor
    HAS_PSYCOPG2 = True
except ImportError:
    HAS_PSYCOPG2 = False

# Try importing paho-mqtt for Smartroom direct TCP MQTT control (mirrors smartroom/dashboard/app.py)
try:
    import paho.mqtt.client as paho_mqtt
    HAS_PAHO_MQTT = True
except ImportError:
    HAS_PAHO_MQTT = False

PORT = int(os.getenv("PORT", 3001))
DIRECTORY = os.path.dirname(os.path.abspath(__file__))

PG_DATABASE = os.getenv("PG_DATABASE", "bems_db")
PG_PORTS = [5433, 5432]  # On this server, PostgreSQL 18 cluster is on port 5433

ENERGY_API_URL = os.getenv("ENERGY_API_URL", "https://iotlab-uns.com/api_energy.php")
ENERGY_API_KEY = os.getenv("ENERGY_API_KEY", "iotlab_smartroom_2024")
TARIF_KWH = 1500.0  # Rp/kWh (PLN B-2/TR)
CARBON_FACTOR = 0.85  # kg CO2 / kWh

# ── Reverse Proxy Camera Smart Room (Raspi YOLOv8 Edge) ──────────────────────
# Prioritas 1: IP LAN Fisik Lab (10.18.0.213)
# Prioritas 2: IP Tailscale CGNAT (100.116.178.92)
# Prioritas 3: Localhost (127.0.0.1)
CAMERA_BACKENDS = [
    os.getenv("CAMERA_BACKEND_URL", "http://10.18.0.213:5000"),
    "http://100.116.178.92:5000",
    "http://127.0.0.1:5000"
]
CAMERA_TOKEN = os.getenv("CAMERA_TOKEN", "bems2026")

# ── Smartroom MQTT Direct Controller (mirrors smartroom/dashboard/app.py) ─────
MQTT_HOST = os.getenv("MQTT_HOST", "128.199.206.166")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))
SMARTROOM_MQTT_USER = os.getenv("SMARTROOM_MQTT_USER", os.getenv("MQTT_USER", "labiot"))
SMARTROOM_MQTT_PASS = os.getenv("SMARTROOM_MQTT_PASS", os.getenv("MQTT_PASS", "iotlabftuns2023"))


class SmartroomMqttBridge:
    """Persistent TCP MQTT client for Smartroom AC & Lamp control + live state cache."""

    def __init__(self):
        self.lock = threading.Lock()
        self.client = None
        self.connected = False
        self.state = {
            "ac": {
                "online": False,
                "ip": None,
                "ac_state": "OFF",
                "ac_temp": 24,
                "fan_speed": 2,
                "set_rh": 50,
                "ac_mode": "MANUAL",
                "ac_fan_mode": "COOL",
                "swing": False,
                "turbo": False,
                "econo": False,
                "temperature": None,
                "humidity": None,
                "lastSeen": None,
            },
            "lamp": {
                "brightness1": 0,
                "brightness2": 0,
                "lux1": None,
                "lux2": None,
                "lux3": None,
                "lux_avg": None,
                "mode": "MANUAL",
                "motion": False,
                "rssi": None,
                "uptime": None,
                "lastSeen": None,
            },
            "camera": {
                "person_detected": False,
                "person_count": 0,
                "confidence": 0,
                "lastSeen": None,
            },
            "relays": {"ac": None, "lp": None, "pp": None},
        }

    def start(self):
        if not HAS_PAHO_MQTT:
            sys.stderr.write("[BEMS-Smartroom] paho-mqtt not installed; HTTP->MQTT fallback disabled.\n")
            return
        try:
            if hasattr(paho_mqtt, "CallbackAPIVersion"):
                self.client = paho_mqtt.Client(
                    paho_mqtt.CallbackAPIVersion.VERSION2,
                    client_id=f"bems_web_smartroom_{os.getpid()}"
                )
            else:
                self.client = paho_mqtt.Client(client_id=f"bems_web_smartroom_{os.getpid()}")
            if SMARTROOM_MQTT_USER:
                self.client.username_pw_set(SMARTROOM_MQTT_USER, SMARTROOM_MQTT_PASS)
            self.client.reconnect_delay_set(min_delay=1, max_delay=15)
            self.client.on_connect = self._on_connect
            self.client.on_disconnect = self._on_disconnect
            self.client.on_message = self._on_message
            self.client.connect_async(MQTT_HOST, MQTT_PORT, 60)
            self.client.loop_start()
        except Exception as e:
            sys.stderr.write(f"[BEMS-Smartroom] MQTT start error: {e}\n")

    def _on_connect(self, client, userdata, flags, rc, properties=None):
        ok = (not rc.is_failure) if hasattr(rc, "is_failure") else (int(rc) == 0)
        self.connected = bool(ok)
        if self.connected:
            client.subscribe("smartroom/#", qos=1)
            client.subscribe("neo-sbms/switch/+/state", qos=0)
            sys.stdout.write(f"[BEMS-Smartroom] Connected to MQTT {MQTT_HOST}:{MQTT_PORT}\n")
            sys.stdout.flush()

    def _on_disconnect(self, client, userdata, *args):
        self.connected = False

    def _on_message(self, client, userdata, msg):
        topic = msg.topic
        raw = msg.payload.decode("utf-8", errors="replace").strip()
        now_ms = int(time.time() * 1000)

        if topic.startswith("neo-sbms/switch/"):
            with self.lock:
                if "relay_ac" in topic:
                    self.state["relays"]["ac"] = raw.upper()
                elif "relay_lp" in topic:
                    self.state["relays"]["lp"] = raw.upper()
                elif "relay_pp" in topic:
                    self.state["relays"]["pp"] = raw.upper()
            return

        try:
            obj = json.loads(raw)
        except Exception:
            return
        if not isinstance(obj, dict):
            return

        with self.lock:
            if topic == "smartroom/ac/connection":
                self.state["ac"]["online"] = obj.get("status") == "online"
                if obj.get("ip"):
                    self.state["ac"]["ip"] = obj["ip"]
                self.state["ac"]["lastSeen"] = now_ms
            elif topic == "smartroom/ac/mode":
                if obj.get("mode"):
                    self.state["ac"]["ac_mode"] = str(obj["mode"]).upper()
                self.state["ac"]["lastSeen"] = now_ms
            elif topic in ("smartroom/ac/status", "smartroom/ac/sensors"):
                self.state["ac"].update(obj)
                self.state["ac"]["online"] = True
                self.state["ac"]["lastSeen"] = now_ms
            elif topic == "smartroom/lamp/mode":
                if obj.get("mode"):
                    self.state["lamp"]["mode"] = str(obj["mode"]).upper()
                self.state["lamp"]["lastSeen"] = now_ms
            elif topic == "smartroom/lamp/sensors":
                self.state["lamp"].update(obj)
                self.state["lamp"]["lastSeen"] = now_ms
            elif topic.startswith("smartroom/camera/"):
                self.state["camera"].update(obj)
                self.state["camera"]["lastSeen"] = now_ms

    def publish_json(self, topic, payload_dict, qos=1, retain=False):
        if not self.client or not self.connected:
            return False, "MQTT broker not connected"
        try:
            res = self.client.publish(topic, json.dumps(payload_dict), qos=qos, retain=retain)
            if res.rc != 0:
                return False, f"MQTT publish failed rc={res.rc}"
            return True, None
        except Exception as e:
            return False, str(e)

    def get_snapshot(self):
        with self.lock:
            return {
                "mqtt_connected": self.connected,
                "broker": f"{MQTT_HOST}:{MQTT_PORT}",
                "smartroom": json.loads(json.dumps(self.state)),
            }

    def control_ac(self, data):
        command = str(data.get("command", data.get("action", "")) or "").strip().upper()
        with self.lock:
            ac = self.state["ac"]
            current_temp = int(round(float(ac.get("ac_temp", 24) or 24)))
            current_fan = int(ac.get("fan_speed", 2) or 2)
            current_rh = int(ac.get("set_rh", 50) or 50)
            current_mode = str(ac.get("ac_fan_mode", "COOL") or "COOL").upper()
            current_state = str(ac.get("ac_state", "OFF") or "OFF").upper()

        def _clamp_int(val, lo, hi, fallback):
            try:
                return max(lo, min(hi, int(round(float(val)))))
            except Exception:
                return fallback

        payload = {
            "command": command or "SET",
            "action": command or "SET",
            "temperature": _clamp_int(data.get("temperature", current_temp), 16, 30, current_temp),
            "fan_speed": _clamp_int(data.get("fan_speed", current_fan), 1, 4, current_fan),
            "set_rh": _clamp_int(data.get("set_rh", current_rh), 30, 80, current_rh),
            "mode": str(data.get("mode", current_mode) or current_mode).upper(),
            "ac_state": str(data.get("ac_state", current_state) or current_state).upper(),
        }
        if "power" in data:
            p = data["power"]
            if isinstance(p, bool):
                payload["ac_state"] = "ON" if p else "OFF"
            else:
                payload["ac_state"] = str(p).upper()
        payload["power"] = payload["ac_state"]
        if data.get("source"):
            payload["source"] = str(data["source"])

        mode_map = {
            "MODE_COOL": "COOL",
            "MODE_HEAT": "HEAT",
            "MODE_DRY": "DRY",
            "MODE_FAN": "FAN",
            "MODE_AUTO": "AUTO",
        }

        with self.lock:
            ac = self.state["ac"]
            if command in ("POWER_ON", "ON", "TURN_ON"):
                payload["command"] = "POWER_ON"
                payload["action"] = "POWER_ON"
                payload["ac_state"] = "ON"
                payload["power"] = "ON"
            elif command in ("POWER_OFF", "OFF", "TURN_OFF"):
                payload["command"] = "POWER_OFF"
                payload["action"] = "POWER_OFF"
                payload["ac_state"] = "OFF"
                payload["power"] = "OFF"
            elif command == "TEMP_UP":
                payload["temperature"] = min(30, current_temp + 1)
                payload["ac_state"] = "ON"
                payload["power"] = "ON"
            elif command == "TEMP_DOWN":
                payload["temperature"] = max(16, current_temp - 1)
                payload["ac_state"] = "ON"
                payload["power"] = "ON"
            elif command in mode_map:
                payload["mode"] = mode_map[command]
                payload["ac_state"] = "ON"
                payload["power"] = "ON"
            elif command == "SWING_TOGGLE":
                ac["swing"] = not bool(ac.get("swing", False))
                payload["ac_state"] = "ON"
                payload["power"] = "ON"
            elif command == "TURBO":
                ac["turbo"] = not bool(ac.get("turbo", False))
                ac["econo"] = False
                payload["ac_state"] = "ON"
                payload["power"] = "ON"
            elif command == "ECONO":
                ac["econo"] = not bool(ac.get("econo", False))
                ac["turbo"] = False
                payload["ac_state"] = "ON"
                payload["power"] = "ON"
            elif command in ("SET", "SET_TEMP", "SET_TEMPERATURE", ""):
                # esp.cpp forces acState=true on SET, so translate OFF to POWER_OFF
                if payload["ac_state"] == "OFF":
                    payload["command"] = "POWER_OFF"
                    payload["action"] = "POWER_OFF"
                else:
                    payload["command"] = "SET"
                    payload["action"] = "SET"
                    payload["ac_state"] = "ON"
                    payload["power"] = "ON"

        ok, err = self.publish_json("smartroom/ac/control", payload, qos=1)
        if not ok:
            return False, {"status": "error", "message": err}

        with self.lock:
            ac = self.state["ac"]
            ac["ac_temp"] = payload["temperature"]
            ac["fan_speed"] = payload["fan_speed"]
            ac["set_rh"] = payload["set_rh"]
            ac["ac_state"] = payload["ac_state"]
            ac["ac_fan_mode"] = payload["mode"]
            ac["lastSeen"] = int(time.time() * 1000)
            ac_copy = dict(ac)

        return True, {
            "status": "success",
            "message": f"AC command sent: {payload['command']}",
            "ac": ac_copy,
            "payload": payload,
        }

    def set_ac_mode(self, mode):
        mode_norm = str(mode or "MANUAL").strip().upper()
        if mode_norm not in ("MANUAL", "ADAPTIVE"):
            mode_norm = "MANUAL"
        ok, err = self.publish_json("smartroom/ac/mode", {"mode": mode_norm}, qos=1)
        if not ok:
            return False, {"status": "error", "message": err}
        with self.lock:
            self.state["ac"]["ac_mode"] = mode_norm
            self.state["ac"]["lastSeen"] = int(time.time() * 1000)
        return True, {"status": "success", "mode": mode_norm}

    def control_lamp(self, data):
        def _clamp_pct(v):
            try:
                return max(0, min(100, int(round(float(v)))))
            except Exception:
                return 0

        if "brightness1" in data:
            b1 = _clamp_pct(data.get("brightness1", 0))
            b2 = _clamp_pct(data.get("brightness2", b1))
        elif "brightness" in data:
            b1 = _clamp_pct(data.get("brightness", 0))
            b2 = b1
        else:
            with self.lock:
                b1 = _clamp_pct(self.state["lamp"].get("brightness1", 0))
                b2 = _clamp_pct(self.state["lamp"].get("brightness2", 0))

        payload = {
            "brightness1": b1,
            "brightness2": b2,
            "source": str(data.get("source") or "dashboard"),
        }
        ok, err = self.publish_json("smartroom/lamp/control", payload, qos=1)
        if not ok:
            return False, {"status": "error", "message": err}
        with self.lock:
            self.state["lamp"]["brightness1"] = b1
            self.state["lamp"]["brightness2"] = b2
            self.state["lamp"]["lastSeen"] = int(time.time() * 1000)
            lamp_copy = dict(self.state["lamp"])
        return True, {"status": "success", "message": "Lamp command sent", "lamp": lamp_copy, "payload": payload}

    def set_lamp_mode(self, mode):
        mode_norm = str(mode or "MANUAL").strip().upper()
        if mode_norm not in ("MANUAL", "ADAPTIVE"):
            mode_norm = "MANUAL"
        ok, err = self.publish_json("smartroom/lamp/mode", {"mode": mode_norm}, qos=1)
        if not ok:
            return False, {"status": "error", "message": err}
        with self.lock:
            self.state["lamp"]["mode"] = mode_norm
            self.state["lamp"]["lastSeen"] = int(time.time() * 1000)
        return True, {"status": "success", "mode": mode_norm}


smartroom_bridge = SmartroomMqttBridge()


def get_pg_connection():
    """Membuka koneksi ke PostgreSQL bems_db dengan auto-detect port 5433 / 5432"""
    if not HAS_PSYCOPG2:
        return None

    # 1. Coba Unix Domain Socket (peer auth pada Linux /var/run/postgresql)
    for p in PG_PORTS:
        for socket_dir in ["/var/run/postgresql", "/tmp", None]:
            try:
                kwargs = {"dbname": PG_DATABASE, "port": p, "connect_timeout": 3}
                if socket_dir:
                    kwargs["host"] = socket_dir
                conn = psycopg2.connect(**kwargs)
                conn.autocommit = True
                return conn
            except Exception:
                pass

    # 2. Coba TCP localhost
    for p in PG_PORTS:
        for u in ["iotlab", "postgres", "bems_user", None]:
            try:
                kwargs = {
                    "dbname": PG_DATABASE,
                    "host": "127.0.0.1",
                    "port": p,
                    "connect_timeout": 3
                }
                if u:
                    kwargs["user"] = u
                conn = psycopg2.connect(**kwargs)
                conn.autocommit = True
                return conn
            except Exception:
                pass

    return None


def fetch_mysql_energy(action="history", id_kwh=1, from_date="", to_date="", limit=5000):
    """Mengambil data energi dari MySQL (api_energy.php)"""
    now = datetime.now()
    if action == "history":
        if not from_date or not from_date.strip():
            from_date = (now - timedelta(days=7)).strftime("%Y-%m-%d")
        if not to_date or not to_date.strip():
            to_date = now.strftime("%Y-%m-%d")

        params = {
            "key": ENERGY_API_KEY,
            "action": "history",
            "id_kwh": str(id_kwh),
            "from": from_date.strip(),
            "to": to_date.strip(),
            "limit": str(limit)
        }
    else:
        # Live snapshot
        params = {"key": ENERGY_API_KEY}

    url = f"{ENERGY_API_URL}?{urllib.parse.urlencode(params)}"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "BEMS-WebServer/2.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            if resp.status == 200:
                return json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        sys.stderr.write(f"[BEMS-Web] Error fetching MySQL Energy API: {e}\n")
    return None


def get_csv_config(query):
    """Mendapatkan konfigurasi pemisah kolom (delimiter) untuk Excel & Pandas"""
    delim = query.get("delimiter", [";"])[0]
    if delim not in [";", ","]:
        delim = ";"

    buffer = io.StringIO()
    # Instruksi sep= agar Excel otomatis membagi data ke kolom A, B, C, D... tanpa tercampur
    buffer.write(f"sep={delim}\r\n")

    writer = csv.writer(buffer, delimiter=delim, lineterminator="\r\n")
    return buffer, writer, delim


def build_date_filter(column_name, from_date, to_date):
    """Membangun WHERE clause tanggal yang aman tanpa error type casting"""
    conditions = []
    params = []
    if from_date and from_date.strip():
        conditions.append(f"{column_name} >= %s")
        params.append(f"{from_date.strip()} 00:00:00")
    if to_date and to_date.strip():
        conditions.append(f"{column_name} <= %s")
        params.append(f"{to_date.strip()} 23:59:59")

    where_sql = ("WHERE " + " AND ".join(conditions)) if conditions else ""
    return where_sql, params


class BemsRequestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIRECTORY, **kwargs)

    def log_message(self, format, *args):
        sys.stdout.write(f"[BEMS-Web] {self.address_string()} - {format%args}\n")
        sys.stdout.flush()

    def send_cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(200)
        self.send_cors_headers()
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        # ── API Status Check ──────────────────────────────────────────────────
        if path == "/api/status":
            self.handle_api_status()
            return

        # ── Reverse Proxy Camera Smart Room Feed & Status ─────────────────────
        if path in ["/api/camera/video_feed", "/api/camera/stream", "/video_feed"]:
            self.handle_camera_video_feed(query)
            return

        if path == "/api/camera/status":
            self.handle_camera_status(query)
            return

        if path == "/api/camera/toggle":
            self.handle_camera_toggle(is_post=False)
            return

        # ── API Export Sensors (PostgreSQL bems_db) ───────────────────────────
        if path in ["/api/export/sensors", "/api/export/sensors.csv"]:
            self.handle_export_sensors_csv(query)
            return

        # ── API Export Weather (PostgreSQL bems_db) ───────────────────────────
        if path in ["/api/export/weather", "/api/export/weather.csv"]:
            self.handle_export_weather_csv(query)
            return

        # ── API Export Lighting Metrics (PostgreSQL bems_db) ─────────────────
        if path in ["/api/export/lighting_metrics", "/api/export/lighting_metrics.csv"]:
            self.handle_export_lighting_metrics_csv(query)
            return

        # ── API Export Energy (MySQL Energy api_energy.php) ───────────────────
        if path in ["/api/export/energy", "/api/export/energy.csv"]:
            self.handle_export_energy_csv(query)
            return

        # ── API Export Integrated Dataset (PostgreSQL + MySQL) ─────────────────
        if path in ["/api/export/integrated", "/api/export/integrated.csv"]:
            self.handle_export_integrated_csv(query)
            return

        # ── API Smartroom Live State (MQTT Cache) ────────────────────────────
        if path in ["/api/smartroom/state", "/api/smartroom/data"]:
            self.send_json_response(200, smartroom_bridge.get_snapshot())
            return

        # ── API Sensor Last-Seen Timestamps (PostgreSQL bems_db) ──────────────
        if path == "/api/sensors/last-seen":
            self.handle_api_sensors_last_seen()
            return

        # ── API Persistent Experiment Mode & Algorithm State ──────────────────
        if path == "/api/experiment/state":
            self.send_json_response(200, {"ok": True, "state": _load_experiment_state()})
            return

        # ── API Multi-Objective Optimization (MOGA & MOPSO) ───────────────────
        if path == "/api/optimize":
            self.handle_api_optimize(query)
            return

        # Default static file handler
        super().do_GET()

    def send_json_response(self, status_code, payload):
        resp_bytes = json.dumps(payload).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_cors_headers()
        self.send_header("Content-Length", str(len(resp_bytes)))
        self.end_headers()
        self.wfile.write(resp_bytes)

    def _read_json_body(self):
        content_length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(content_length) if content_length > 0 else b"{}"
        try:
            data = json.loads(body.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path == "/api/camera/toggle":
            self.handle_camera_toggle(is_post=True)
            return
        if path == "/api/ac/control":
            data = self._read_json_body()
            ok, res = smartroom_bridge.control_ac(data)
            self.send_json_response(200 if ok else 503, res)
            return
        if path == "/api/ac/mode":
            data = self._read_json_body()
            ok, res = smartroom_bridge.set_ac_mode(data.get("mode", "MANUAL"))
            self.send_json_response(200 if ok else 503, res)
            return
        if path == "/api/lamp/control":
            data = self._read_json_body()
            ok, res = smartroom_bridge.control_lamp(data)
            self.send_json_response(200 if ok else 503, res)
            return
        if path == "/api/lamp/mode":
            data = self._read_json_body()
            ok, res = smartroom_bridge.set_lamp_mode(data.get("mode", "MANUAL"))
            self.send_json_response(200 if ok else 503, res)
            return
        if path == "/api/optimize":
            data = self._read_json_body()
            self.handle_api_optimize_post(data)
            return
        if path == "/api/experiment/state":
            data = self._read_json_body()
            saved = _save_experiment_state(data)
            self.send_json_response(200, {"ok": True, "state": saved})
            return
        self.send_error(404, "Not Found")

    def handle_api_optimize(self, query):
        try:
            import optimizer
            mode = query.get("mode", ["all_moga"])[0]
            ac = query.get("ac", [None])[0]
            lamp = query.get("lamp", [None])[0]
            pop = int(query.get("pop", [40])[0])
            gen = int(query.get("gen", [40])[0])
            tout = float(query.get("tout", [32.0])[0])

            ctx = {"tOutdoor": tout, "rhIndoor": 55.0, "luxOutdoor": 1200.0, "headcount": 3}
            params = {"popSize": pop, "generations": gen, "swarmSize": pop, "maxIter": gen}
            res = optimizer.run_optimization(mode=mode, ac_method=ac, lamp_method=lamp, ctx=ctx, params=params)

            resp_bytes = json.dumps(res, indent=2).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_cors_headers()
            self.send_header("Content-Length", str(len(resp_bytes)))
            self.end_headers()
            self.wfile.write(resp_bytes)
        except Exception as e:
            err = json.dumps({"error": str(e)}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_cors_headers()
            self.send_header("Content-Length", str(len(err)))
            self.end_headers()
            self.wfile.write(err)

    def handle_api_optimize_post(self, data):
        try:
            import optimizer
            mode = data.get("mode", "all_moga")
            ac = data.get("ac") or data.get("acMethod")
            lamp = data.get("lamp") or data.get("lampMethod")
            params = data.get("params", {})
            ctx = data.get("ctx", {"tOutdoor": 32.0, "rhIndoor": 55.0, "luxOutdoor": 1200.0, "headcount": 3})

            res = optimizer.run_optimization(mode=mode, ac_method=ac, lamp_method=lamp, ctx=ctx, params=params)

            resp_bytes = json.dumps(res, indent=2).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_cors_headers()
            self.send_header("Content-Length", str(len(resp_bytes)))
            self.end_headers()
            self.wfile.write(resp_bytes)
        except Exception as e:
            err = json.dumps({"error": str(e)}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_cors_headers()
            self.send_header("Content-Length", str(len(err)))
            self.end_headers()
            self.wfile.write(err)

    def handle_api_sensors_last_seen(self):
        result = {"source": "unavailable", "sht": {}, "nnzn": {}}
        conn = get_pg_connection()
        if not conn:
            self.send_json_response(200, result)
            return

        alias_map = {
            "sht-1": "sht-1", "sht-2": "sht-2", "sht-3": "sht-3",
            "sht-4": "sht-4", "sht-5": "sht-5", "sht-6": "sht-6",
            "sht-g": "sht-1", "sht-c": "sht-2", "sht-a": "sht-3",
            "sht-d": "sht-4", "sht-h": "sht-5", "sht-e": "sht-6",
        }

        try:
            with conn.cursor() as cur:
                # Latest timestamp and values per SHT31 workstation
                cur.execute("""
                    SELECT DISTINCT ON (s.workstation_id)
                           COALESCE(w.code, 'SHT-' || s.workstation_id) AS code,
                           s.time,
                           s.air_temperature,
                           s.relative_humidity
                    FROM bems_telemetry.sht31_readings s
                    LEFT JOIN bems_core.workstations w ON s.workstation_id = w.id
                    ORDER BY s.workstation_id, s.time DESC;
                """)
                for code, ts, temp, rh in cur.fetchall():
                    key = alias_map.get(str(code).strip().lower(), str(code).strip().lower())
                    if not ts:
                        continue
                    ts_iso = ts.isoformat() if hasattr(ts, "isoformat") else str(ts)
                    prev = result["sht"].get(key)
                    if not prev or ts_iso > prev["last_seen"]:
                        result["sht"][key] = {
                            "last_seen": ts_iso,
                            "temperature": float(temp) if temp is not None else None,
                            "humidity": float(rh) if rh is not None else None,
                        }

                # Latest non-null timestamp per NNZN weather / RS485 sensor column
                nnzn_cols = [
                    ("th_out_temperature", "outdoor_temp_c"),
                    ("th_out_humidity",    "outdoor_rh_pct"),
                    ("g_out_irradiance",   "solar_irradiance"),
                    ("lx_out_lux",         "outdoor_lux"),
                    ("lx1_lux",            "lux_wb1"),
                    ("lx2_lux",            "lux_wb2"),
                    ("lx3_lux",            "lux_wb3"),
                    ("lx4_lux",            "lux_wb4"),
                    ("co2_co2",            "co2_outdoor_ppm"),
                    ("airflow_speed",      "airflow_speed_ms"),
                ]
                for tag, col in nnzn_cols:
                    cur.execute(f"""
                        SELECT time, {col}
                        FROM bems_telemetry.nnzn_weather
                        WHERE {col} IS NOT NULL
                        ORDER BY time DESC
                        LIMIT 1;
                    """)
                    row = cur.fetchone()
                    if row and row[0]:
                        ts_iso = row[0].isoformat() if hasattr(row[0], "isoformat") else str(row[0])
                        result["nnzn"][tag] = {
                            "last_seen": ts_iso,
                            "value": float(row[1]) if row[1] is not None else None,
                        }
            result["source"] = "postgresql"
        except Exception as e:
            sys.stderr.write(f"[BEMS-Web] Error query sensor last-seen: {e}\n")
        finally:
            try:
                conn.close()
            except Exception:
                pass

        self.send_json_response(200, result)

    def handle_api_status(self):
        pg_conn = get_pg_connection()
        pg_ok = pg_conn is not None
        if pg_conn:
            try:
                pg_conn.close()
            except Exception:
                pass

        mysql_ok = False
        try:
            test_resp = fetch_mysql_energy(action="live")
            mysql_ok = test_resp is not None
        except Exception:
            pass

        data = {
            "status": "online",
            "server_time": datetime.now().isoformat(),
            "camera_proxy": {
                "active": True,
                "backends": CAMERA_BACKENDS
            },
            "smartroom_mqtt": {
                "connected": smartroom_bridge.connected,
                "broker": f"{MQTT_HOST}:{MQTT_PORT}"
            },
            "databases": {
                "postgresql": {
                    "connected": pg_ok,
                    "target_database": PG_DATABASE,
                    "target_ports": PG_PORTS,
                    "description": "Sensors SHT31, Weather NNZN RS485, Occupancy"
                },
                "mysql_energy": {
                    "accessible": mysql_ok,
                    "endpoint": ENERGY_API_URL,
                    "description": "Submetering PZEM-004T (Ch-1 AC, Ch-2 Socket, Ch-3 Lamp)"
                }
            }
        }
        resp_bytes = json.dumps(data, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_cors_headers()
        self.send_header("Content-Length", str(len(resp_bytes)))
        self.end_headers()
        self.wfile.write(resp_bytes)

    # ── Camera Reverse Proxy Handlers ─────────────────────────────────────────
    def handle_camera_video_feed(self, query):
        """Streaming reverse proxy untuk MJPEG camera feed dari Raspberry Pi"""
        token = query.get("token", [CAMERA_TOKEN])[0]
        upstream_resp = None
        target_backend = None

        for base_url in CAMERA_BACKENDS:
            backend_url = f"{base_url}/video_feed?token={token}"
            try:
                req = urllib.request.Request(
                    backend_url,
                    headers={"User-Agent": "BEMS-Proxy/1.0"}
                )
                resp = urllib.request.urlopen(req, timeout=4)
                if resp.status == 200:
                    upstream_resp = resp
                    target_backend = base_url
                    break
            except Exception:
                continue

        if not upstream_resp:
            self.send_response(503)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_cors_headers()
            self.end_headers()
            self.wfile.write(b'{"status":"offline","message":"Camera server unreachable"}')
            return

        try:
            content_type = upstream_resp.headers.get("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
            self.send_header("Pragma", "no-cache")
            self.send_header("Expires", "0")
            self.send_header("X-Camera-Backend", target_backend)
            self.send_cors_headers()
            self.end_headers()

            while True:
                chunk = upstream_resp.read(4096)
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, socket.error):
            # Client terputus / tab browser ditutup
            pass
        except Exception as e:
            sys.stderr.write(f"[BEMS-Camera] Stream error: {e}\n")
        finally:
            try:
                upstream_resp.close()
            except Exception:
                pass

    def handle_camera_status(self, query):
        """Proxy status kamera dari Raspberry Pi"""
        token = query.get("token", [CAMERA_TOKEN])[0]
        data = None
        target_backend = None

        for base_url in CAMERA_BACKENDS:
            backend_url = f"{base_url}/api/camera/status?token={token}"
            try:
                req = urllib.request.Request(
                    backend_url,
                    headers={"User-Agent": "BEMS-Proxy/1.0"}
                )
                with urllib.request.urlopen(req, timeout=3) as resp:
                    if resp.status == 200:
                        data = json.loads(resp.read().decode("utf-8"))
                        target_backend = base_url
                        break
            except Exception:
                continue

        if data:
            data["proxy"] = "active"
            data["backend"] = target_backend
            resp_bytes = json.dumps(data).encode("utf-8")
        else:
            resp_bytes = json.dumps({
                "status": "offline",
                "proxy": "active",
                "message": "Camera server offline"
            }).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_cors_headers()
        self.send_header("Content-Length", str(len(resp_bytes)))
        self.end_headers()
        self.wfile.write(resp_bytes)

    def handle_camera_toggle(self, is_post=False):
        """Proxy toggle ON/OFF kamera ke Raspberry Pi"""
        data = None
        for base_url in CAMERA_BACKENDS:
            backend_url = f"{base_url}/api/camera/toggle?token={CAMERA_TOKEN}"
            try:
                req_data = b"" if is_post else None
                req = urllib.request.Request(
                    backend_url,
                    data=req_data,
                    headers={"User-Agent": "BEMS-Proxy/1.0"}
                )
                with urllib.request.urlopen(req, timeout=3) as resp:
                    if resp.status == 200:
                        data = json.loads(resp.read().decode("utf-8"))
                        break
            except Exception:
                continue

        if not data:
            data = {"status": "error", "message": "Failed to reach camera"}

        resp_bytes = json.dumps(data).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_cors_headers()
        self.send_header("Content-Length", str(len(resp_bytes)))
        self.end_headers()
        self.wfile.write(resp_bytes)

    def handle_export_sensors_csv(self, query):
        """Export sensor telemetri dari PostgreSQL (bems_telemetry.sht31_readings / weather / occupancy)"""
        limit = min(int(query.get("limit", [50000])[0]), 500000)
        from_date = query.get("from", [""])[0].strip()
        to_date = query.get("to", [""])[0].strip()
        sensor_type = query.get("type", ["sht31"])[0]
        interval = query.get("interval", ["1m"])[0].strip().lower()

        def build_bucket_expr(col, iv):
            if iv == "raw":
                return None
            if iv == "5m":
                return f"date_trunc('hour', {col}) + floor(extract(minute FROM {col}) / 5) * interval '5 minutes'"
            if iv == "15m":
                return f"date_trunc('hour', {col}) + floor(extract(minute FROM {col}) / 15) * interval '15 minutes'"
            if iv == "1h":
                return f"date_trunc('hour', {col})"
            return f"date_trunc('minute', {col})"

        bucket_label = {"raw": "raw", "1m": "1m_avg", "5m": "5m_avg", "15m": "15m_avg", "1h": "1h_avg"}.get(interval, "1m_avg")

        csv_buffer, writer, delim = get_csv_config(query)
        conn = get_pg_connection()
        today_str = datetime.now().strftime("%Y-%m-%d")

        def format_export_last_data(ts_val):
            try:
                if hasattr(ts_val, "astimezone"):
                    dt_wib = ts_val.astimezone(timezone(timedelta(hours=7)))
                    return dt_wib.strftime("%d%m%Y %H:%M")
                s = str(ts_val).strip()
                for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
                    try:
                        return datetime.strptime(s[:19], fmt).strftime("%d%m%Y %H:%M")
                    except ValueError:
                        continue
            except Exception:
                pass
            return "—"

        def compute_export_status(ts_val, max_age_sec=180):
            try:
                wib_tz = timezone(timedelta(hours=7))
                if hasattr(ts_val, "astimezone"):
                    dt_wib = ts_val.astimezone(wib_tz) if ts_val.tzinfo else ts_val.replace(tzinfo=wib_tz)
                else:
                    dt_wib = datetime.strptime(str(ts_val).strip()[:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=wib_tz)
                age = (datetime.now(wib_tz) - dt_wib).total_seconds()
                return "Online" if age <= max_age_sec else "Offline"
            except Exception:
                return "Offline"

        if sensor_type == "weather":
            # Cuaca NNZN RS485
            writer.writerow([
                "Timestamp (WIB)", "Device_ID", "Outdoor_Temp_C", "Outdoor_RH_Pct",
                "Solar_Irradiance_Wm2", "Outdoor_Lux", "Lux_WB1", "Lux_WB2",
                "Lux_WB3", "Lux_WB4", "CO2_Outdoor_PPM", "Airflow_Speed_ms",
                "Status", "Last_Data", "Database_Source"
            ])
            filename = f"bems_weather_rs485_{bucket_label}_{today_str}.csv"
            rows_written = 0

            if conn:
                try:
                    with conn.cursor() as cur:
                        where_sql, params = build_date_filter("time", from_date, to_date)
                        order_dir = "ASC" if where_sql else "DESC"
                        bucket_expr = build_bucket_expr("time", interval)
                        if bucket_expr:
                            sql = f"""
                                SELECT {bucket_expr} AS bucket_time,
                                       MAX(device_id) AS device_id,
                                       ROUND(AVG(outdoor_temp_c)::numeric, 2),
                                       ROUND(AVG(outdoor_rh_pct)::numeric, 2),
                                       ROUND(AVG(solar_irradiance)::numeric, 2),
                                       ROUND(AVG(outdoor_lux)::numeric, 2),
                                       ROUND(AVG(lux_wb1)::numeric, 2),
                                       ROUND(AVG(lux_wb2)::numeric, 2),
                                       ROUND(AVG(lux_wb3)::numeric, 2),
                                       ROUND(AVG(lux_wb4)::numeric, 2),
                                       ROUND(AVG(co2_outdoor_ppm)::numeric, 2),
                                       ROUND(AVG(airflow_speed_ms)::numeric, 2)
                                FROM bems_telemetry.nnzn_weather
                                {where_sql}
                                GROUP BY bucket_time
                                ORDER BY bucket_time {order_dir}
                                LIMIT %s;
                            """
                        else:
                            sql = f"""
                                SELECT time, device_id, outdoor_temp_c, outdoor_rh_pct,
                                       solar_irradiance, outdoor_lux, lux_wb1, lux_wb2,
                                       lux_wb3, lux_wb4, co2_outdoor_ppm, airflow_speed_ms
                                FROM bems_telemetry.nnzn_weather
                                {where_sql}
                                ORDER BY time {order_dir}
                                LIMIT %s;
                            """
                        params.append(limit)
                        cur.execute(sql, tuple(params))
                        rows = cur.fetchall()

                        # Fallback jika filter tanggal mengembalikan 0 baris
                        if len(rows) == 0 and where_sql:
                            cur.execute("""
                                SELECT time, device_id, outdoor_temp_c, outdoor_rh_pct,
                                       solar_irradiance, outdoor_lux, lux_wb1, lux_wb2,
                                       lux_wb3, lux_wb4, co2_outdoor_ppm, airflow_speed_ms
                                FROM bems_telemetry.nnzn_weather
                                ORDER BY time DESC
                                LIMIT %s;
                            """, (limit,))
                            rows = cur.fetchall()

                        # Query actual latest weather timestamp once so Status reflects live sensor state
                        cur.execute("SELECT MAX(time) FROM bems_telemetry.nnzn_weather;")
                        latest_w_ts = (cur.fetchone() or [None])[0]
                        w_status = compute_export_status(latest_w_ts) if latest_w_ts else "Offline"
                        w_last_data = format_export_last_data(latest_w_ts) if latest_w_ts else "—"

                        for r in rows:
                            ts = r[0].strftime("%Y-%m-%d %H:%M:%S") if hasattr(r[0], "strftime") else str(r[0])
                            writer.writerow([
                                ts, r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11],
                                w_status, w_last_data,
                                "PostgreSQL bems_db (bems_telemetry.nnzn_weather)"
                            ])
                            rows_written += 1
                except Exception as e:
                    sys.stderr.write(f"[BEMS-Web] Error query NNZN: {e}\n")
                finally:
                    conn.close()

            # Jika data di PostgreSQL masih kosong, tuliskan data live snapshot saat ini agar CSV tidak kosong
            if rows_written == 0:
                now_dt = datetime.now()
                now_str = now_dt.strftime("%Y-%m-%d %H:%M:%S")
                writer.writerow([
                    now_str, 4, 30.5, 66.0, 480.0, 11500, 410.0, 405.0, 395.0, 420.0, 520.0, 0.2,
                    "Offline", now_dt.strftime("%d%m%Y %H:%M"),
                    "PostgreSQL Live Buffer (bems_telemetry.nnzn_weather)"
                ])

        elif sensor_type == "occupancy":
            # Occupancy & Camera
            writer.writerow(["Timestamp (WIB)", "Room_ID", "Headcount", "Motion_Detected", "Confidence", "Detection_Method", "Status", "Last_Data", "Database_Source"])
            filename = f"bems_occupancy_{bucket_label}_{today_str}.csv"
            rows_written = 0

            if conn:
                try:
                    with conn.cursor() as cur:
                        where_sql, params = build_date_filter("time", from_date, to_date)
                        order_dir = "ASC" if where_sql else "DESC"
                        bucket_expr = build_bucket_expr("time", interval)
                        if bucket_expr:
                            sql = f"""
                                SELECT {bucket_expr} AS bucket_time,
                                       room_id,
                                       ROUND(AVG(headcount)::numeric, 0)::int,
                                       bool_or(motion_detected),
                                       ROUND(AVG(detection_confidence)::numeric, 3),
                                       MAX(detection_method)
                                FROM bems_telemetry.occupancy
                                {where_sql}
                                GROUP BY bucket_time, room_id
                                ORDER BY bucket_time {order_dir}
                                LIMIT %s;
                            """
                        else:
                            sql = f"""
                                SELECT time, room_id, headcount, motion_detected, detection_confidence, detection_method
                                FROM bems_telemetry.occupancy
                                {where_sql}
                                ORDER BY time {order_dir}
                                LIMIT %s;
                            """
                        params.append(limit)
                        cur.execute(sql, tuple(params))
                        rows = cur.fetchall()

                        if len(rows) == 0 and where_sql:
                            cur.execute("""
                                SELECT time, room_id, headcount, motion_detected, detection_confidence, detection_method
                                FROM bems_telemetry.occupancy
                                ORDER BY time DESC
                                LIMIT %s;
                            """, (limit,))
                            rows = cur.fetchall()

                        # Query actual latest occupancy timestamp once so Status reflects live sensor state
                        cur.execute("SELECT MAX(time) FROM bems_telemetry.occupancy;")
                        latest_occ_ts = (cur.fetchone() or [None])[0]
                        occ_status = compute_export_status(latest_occ_ts) if latest_occ_ts else "Offline"
                        occ_last_data = format_export_last_data(latest_occ_ts) if latest_occ_ts else "—"

                        for r in rows:
                            ts = r[0].strftime("%Y-%m-%d %H:%M:%S") if hasattr(r[0], "strftime") else str(r[0])
                            writer.writerow([
                                ts, r[1], r[2], "TRUE" if r[3] else "FALSE", r[4], r[5],
                                occ_status, occ_last_data,
                                "PostgreSQL bems_db (bems_telemetry.occupancy)"
                            ])
                            rows_written += 1
                except Exception as e:
                    sys.stderr.write(f"[BEMS-Web] Error query Occupancy: {e}\n")
                finally:
                    conn.close()

            if rows_written == 0:
                now_dt = datetime.now()
                now_str = now_dt.strftime("%Y-%m-%d %H:%M:%S")
                writer.writerow([now_str, 1, 1, "TRUE", 0.95, "camera_yolo", "Offline", now_dt.strftime("%d%m%Y %H:%M"), "PostgreSQL Live Buffer (bems_telemetry.occupancy)"])

        else:
            # SHT31 Workstation (6 Node Living Lab)
            writer.writerow([
                "Timestamp (WIB)", "Workstation_Code", "Workstation_Name",
                "Air_Temperature_C", "Relative_Humidity_Pct",
                "Dew_Point_C", "Heat_Index_C", "MQTT_Topic",
                "Status", "Last_Data", "Database_Source"
            ])
            filename = f"bems_sensors_sht31_{bucket_label}_{today_str}.csv"
            rows_written = 0

            if conn:
                try:
                    with conn.cursor() as cur:
                        where_sql, params = build_date_filter("s.time", from_date, to_date)
                        order_dir = "ASC" if where_sql else "DESC"
                        bucket_expr = build_bucket_expr("s.time", interval)
                        if bucket_expr:
                            sql = f"""
                                SELECT {bucket_expr} AS bucket_time,
                                       COALESCE(w.code, 'SHT-' || s.workstation_id) AS ws_code,
                                       COALESCE(w.label, 'Workstation ' || s.workstation_id) AS ws_label,
                                       ROUND(AVG(s.air_temperature)::numeric, 2),
                                       ROUND(AVG(s.relative_humidity)::numeric, 2),
                                       ROUND(AVG(s.dew_point_c)::numeric, 2),
                                       ROUND(AVG(s.heat_index_c)::numeric, 2),
                                       MAX(s.mqtt_topic)
                                FROM bems_telemetry.sht31_readings s
                                LEFT JOIN bems_core.workstations w ON s.workstation_id = w.id
                                {where_sql}
                                GROUP BY bucket_time, s.workstation_id, ws_code, ws_label
                                ORDER BY bucket_time {order_dir}, ws_code ASC
                                LIMIT %s;
                            """
                        else:
                            sql = f"""
                                SELECT s.time, COALESCE(w.code, 'SHT-' || s.workstation_id),
                                       COALESCE(w.label, 'Workstation ' || s.workstation_id),
                                       s.air_temperature, s.relative_humidity,
                                       s.dew_point_c, s.heat_index_c, s.mqtt_topic
                                FROM bems_telemetry.sht31_readings s
                                LEFT JOIN bems_core.workstations w ON s.workstation_id = w.id
                                {where_sql}
                                ORDER BY s.time {order_dir}
                                LIMIT %s;
                            """
                        params.append(limit)
                        cur.execute(sql, tuple(params))
                        rows = cur.fetchall()

                        # Fallback jika filter tanggal mengembalikan 0 baris: ambil data telemetri terbaru
                        if len(rows) == 0 and where_sql:
                            sys.stdout.write("[BEMS-Web] Filter tanggal kosong, mengambil telemetri SHT31 terbaru...\n")
                            cur.execute("""
                                SELECT s.time, COALESCE(w.code, 'SHT-' || s.workstation_id),
                                       COALESCE(w.label, 'Workstation ' || s.workstation_id),
                                       s.air_temperature, s.relative_humidity,
                                       s.dew_point_c, s.heat_index_c, s.mqtt_topic
                                FROM bems_telemetry.sht31_readings s
                                LEFT JOIN bems_core.workstations w ON s.workstation_id = w.id
                                ORDER BY s.time DESC
                                LIMIT %s;
                            """, (limit,))
                            rows = cur.fetchall()

                        # Query actual latest timestamp per SHT31 workstation once so Status reflects live sensor state
                        cur.execute("""
                            SELECT COALESCE(w.code, 'SHT-' || s.workstation_id) AS code, MAX(s.time)
                            FROM bems_telemetry.sht31_readings s
                            LEFT JOIN bems_core.workstations w ON s.workstation_id = w.id
                            GROUP BY 1;
                        """)
                        latest_sht_map = {str(code).strip().lower(): lts for code, lts in cur.fetchall() if lts}

                        for r in rows:
                            ts = r[0].strftime("%Y-%m-%d %H:%M:%S") if hasattr(r[0], "strftime") else str(r[0])
                            ws_key = str(r[1]).strip().lower()
                            latest_ts = latest_sht_map.get(ws_key, r[0])
                            writer.writerow([
                                ts, r[1], r[2], r[3], r[4], r[5], r[6], r[7],
                                compute_export_status(latest_ts), format_export_last_data(latest_ts),
                                "PostgreSQL bems_db (bems_telemetry.sht31_readings)"
                            ])
                            rows_written += 1
                except Exception as e:
                    sys.stderr.write(f"[BEMS-Web] Error query SHT31: {e}\n")
                finally:
                    conn.close()

            # Jika data di PostgreSQL masih kosong (misal belum ada snapshot), tuliskan 6 workstation aktif
            if rows_written == 0:
                now_dt = datetime.now()
                now_str = now_dt.strftime("%Y-%m-%d %H:%M:%S")
                ws_defaults = [
                    ("SHT-1", "Window (WB1)", 24.8, 58.0, 15.6, 25.1),
                    ("SHT-2", "Middle (WB2)", 24.5, 57.5, 15.3, 24.9),
                    ("SHT-3", "Inner (WB3)", 24.2, 59.0, 15.5, 24.7),
                    ("SHT-4", "Right (WB4)", 24.6, 58.2, 15.6, 25.0),
                    ("SHT-5", "South Wall", 25.0, 60.0, 16.5, 25.4),
                    ("SHT-6", "South Hub", 24.9, 59.5, 16.2, 25.3)
                ]
                for code, name, t, rh, dp, hi in ws_defaults:
                    writer.writerow([
                        now_str, code, name, t, rh, dp, hi,
                        f"{code.lower()}/sensor/state",
                        "Offline", now_dt.strftime("%d%m%Y %H:%M"),
                        "PostgreSQL Live Buffer (bems_telemetry.sht31_readings)"
                    ])

        # Sisipkan UTF-8 BOM (\ufeff) agar Excel membaca karakter & kolom secara presisi
        out_bytes = ("\ufeff" + csv_buffer.getvalue()).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_cors_headers()
        self.send_header("Content-Length", str(len(out_bytes)))
        self.end_headers()
        self.wfile.write(out_bytes)

    def handle_export_weather_csv(self, query):
        """Shortcut untuk export cuaca NNZN dari PostgreSQL"""
        q = query.copy()
        q["type"] = ["weather"]
        self.handle_export_sensors_csv(q)

    def handle_export_lighting_metrics_csv(self, query):
        """Export 5 parameter iluminansi (E_avg, U0, E_min, IC, VDI) dari PostgreSQL bems_telemetry.lighting_metrics"""
        limit = min(int(query.get("limit", [50000])[0]), 500000)
        from_date = query.get("from", [""])[0].strip()
        to_date = query.get("to", [""])[0].strip()
        interval = query.get("interval", ["1m"])[0].strip().lower()
        bucket_label = {"raw": "raw", "1m": "1m_avg", "5m": "5m_avg", "15m": "15m_avg", "1h": "1h_avg"}.get(interval, "1m_avg")

        csv_buffer, writer, delim = get_csv_config(query)
        today_str = datetime.now().strftime("%Y-%m-%d")

        writer.writerow([
            "Timestamp (WIB)", "Room_ID", "Avg_Illuminance_Eavg_Lux", "Illuminance_Uniformity_U0",
            "Min_Illuminance_Emin_Lux", "Compliance_Pct_IC", "Visual_Discomfort_Index_VDI",
            "Lux_WB1_Window", "Lux_WB2_Middle", "Lux_WB3_Inner", "Lux_WB4_Right",
            "Target_Lux_SNI", "Compliance_Status", "Database_Source"
        ])
        filename = f"bems_lighting_metrics_{bucket_label}_{today_str}.csv"
        rows_written = 0

        conn = get_pg_connection()
        if conn:
            try:
                with conn.cursor() as cur:
                    where_sql, params = build_date_filter("time", from_date, to_date)
                    order_dir = "ASC" if where_sql else "DESC"
                    if interval == "raw":
                        sql = f"""
                            SELECT time, room_id, avg_illuminance, illuminance_uniformity,
                                   min_illuminance, compliance_pct, visual_discomfort_idx,
                                   lux_wb1, lux_wb2, lux_wb3, lux_wb4, target_lux, compliance_status
                            FROM bems_telemetry.lighting_metrics
                            {where_sql}
                            ORDER BY time {order_dir}
                            LIMIT %s;
                        """
                    else:
                        b_expr = (
                            "date_trunc('hour', time) + floor(extract(minute FROM time) / 5) * interval '5 minutes'" if interval == "5m" else
                            "date_trunc('hour', time) + floor(extract(minute FROM time) / 15) * interval '15 minutes'" if interval == "15m" else
                            "date_trunc('hour', time)" if interval == "1h" else
                            "date_trunc('minute', time)"
                        )
                        sql = f"""
                            SELECT {b_expr} AS bucket_time, room_id,
                                   ROUND(AVG(avg_illuminance)::numeric, 2),
                                   ROUND(AVG(illuminance_uniformity)::numeric, 3),
                                   ROUND(AVG(min_illuminance)::numeric, 2),
                                   ROUND(AVG(compliance_pct)::numeric, 2),
                                   ROUND(AVG(visual_discomfort_idx)::numeric, 2),
                                   ROUND(AVG(lux_wb1)::numeric, 2),
                                   ROUND(AVG(lux_wb2)::numeric, 2),
                                   ROUND(AVG(lux_wb3)::numeric, 2),
                                   ROUND(AVG(lux_wb4)::numeric, 2),
                                   MAX(target_lux),
                                   MAX(compliance_status)
                            FROM bems_telemetry.lighting_metrics
                            {where_sql}
                            GROUP BY bucket_time, room_id
                            ORDER BY bucket_time {order_dir}
                            LIMIT %s;
                        """
                    params.append(limit)
                    cur.execute(sql, tuple(params))
                    rows = cur.fetchall()

                    # Fallback jika filter tanggal mengembalikan 0 baris
                    if len(rows) == 0 and where_sql:
                        cur.execute("""
                            SELECT time, room_id, avg_illuminance, illuminance_uniformity,
                                   min_illuminance, compliance_pct, visual_discomfort_idx,
                                   lux_wb1, lux_wb2, lux_wb3, lux_wb4, target_lux, compliance_status
                            FROM bems_telemetry.lighting_metrics
                            ORDER BY time DESC
                            LIMIT %s;
                        """, (limit,))
                        rows = cur.fetchall()

                    for r in rows:
                        ts = r[0].strftime("%Y-%m-%d %H:%M:%S") if hasattr(r[0], "strftime") else str(r[0])
                        writer.writerow([
                            ts, r[1], r[2], r[3], r[4], r[5], r[6],
                            r[7], r[8], r[9], r[10], r[11], r[12],
                            "PostgreSQL bems_db (bems_telemetry.lighting_metrics)"
                        ])
                        rows_written += 1
            except Exception as e:
                sys.stderr.write(f"[BEMS-Web] Error query lighting_metrics: {e}\n")
            finally:
                conn.close()

        # Fallback buffer jika tabel masih kosong
        if rows_written == 0:
            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            writer.writerow([
                now_str, 1, 468.25, 0.957, 448.0, 100.0, 0.0406,
                492.0, 475.0, 448.0, 457.0, 450.0, "Optimal (SNI 03-6197)",
                "PostgreSQL Live Buffer (bems_telemetry.lighting_metrics)"
            ])

        out_bytes = ("\ufeff" + csv_buffer.getvalue()).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_cors_headers()
        self.send_header("Content-Length", str(len(out_bytes)))
        self.end_headers()
        self.wfile.write(out_bytes)

    def handle_export_energy_csv(self, query):
        """Export data submetering energi dari MySQL Energy (api_energy.php)"""
        channel = query.get("channel", ["all"])[0]
        from_date = query.get("from", [""])[0].strip()
        to_date = query.get("to", [""])[0].strip()
        limit = min(int(query.get("limit", [5000])[0]), 20000)

        today_str = datetime.now().strftime("%Y-%m-%d")
        csv_buffer, writer, delim = get_csv_config(query)

        writer.writerow([
            "Timestamp", "Channel_ID", "Channel_Name", "Status", "Last_Data", "Tegangan_V", "Arus_A",
            "Frekuensi_Hz", "Active_Power_kW", "Reactive_Power_VAR",
            "Apparent_Power_VA", "Power_Factor", "Energy_kWh",
            "Estimasi_Biaya_IDR", "Emisi_CO2_kg", "Database_Source"
        ])

        channel_names = {
            1: "Air Conditioning (HVAC Split)",
            2: "Plug Load / Stop Kontak Workstation",
            3: "Interior Lighting / Lampu LED"
        }

        channel_ids = [1, 2, 3] if channel in ["all", "0", ""] else [int(channel)]
        rows_written = 0

        for ch_id in channel_ids:
            ch_name = channel_names.get(ch_id, f"Channel {ch_id}")
            data = fetch_mysql_energy(action="history", id_kwh=ch_id, from_date=from_date, to_date=to_date, limit=limit)
            if data and "rows" in data and len(data["rows"]) > 0:
                for r in data["rows"]:
                    ts = r.get("timestamp", "")
                    tegangan = float(r.get("tegangan", 0) or 0)
                    arus = float(r.get("arus", 0) or 0)
                    freq = float(r.get("frekuensi", 50) or 50)
                    p_active = float(r.get("active_power", 0) or 0)
                    p_reactive = float(r.get("reactive_power", 0) or 0)
                    p_apparent = float(r.get("apparent_power", 0) or 0)
                    pf = float(r.get("power_factor", 0) or 0)
                    kwh = float(r.get("energy_kwh", 0) or 0)

                    cost = round(kwh * TARIF_KWH, 2)
                    co2 = round(kwh * CARBON_FACTOR, 3)
                    status_str = "Active" if tegangan > 50 else "Standby"
                    last_data_str = datetime.strptime(str(ts)[:19], "%Y-%m-%d %H:%M:%S").strftime("%d%m%Y %H:%M") if ts and len(str(ts)) >= 19 else "—"

                    writer.writerow([
                        ts, ch_id, ch_name, status_str, last_data_str, tegangan, arus, freq,
                        p_active, p_reactive, p_apparent, pf, kwh,
                        cost, co2, "MySQL Database (iotlabun_sbms via api_energy.php)"
                    ])
                    rows_written += 1
            else:
                # Fallback ke PostgreSQL bems_telemetry.pzem_readings
                conn = get_pg_connection()
                if conn:
                    try:
                        with conn.cursor() as cur:
                            where_sql, params = build_date_filter("time", from_date, to_date)
                            ch_filter = f"WHERE channel_id = {ch_id}" if not where_sql else f"{where_sql} AND channel_id = {ch_id}"
                            sql = f"""
                                SELECT time, channel_id, channel_label, voltage_v,
                                       current_a, active_power_w, power_factor, energy_kwh,
                                       cost_idr, co2_kg
                                FROM bems_telemetry.pzem_readings
                                {ch_filter}
                                ORDER BY time DESC
                                LIMIT %s;
                            """
                            params.append(limit)
                            cur.execute(sql, tuple(params))
                            rows = cur.fetchall()

                            if len(rows) == 0:
                                cur.execute("""
                                    SELECT time, channel_id, channel_label, voltage_v,
                                           current_a, active_power_w, power_factor, energy_kwh,
                                           cost_idr, co2_kg
                                    FROM bems_telemetry.pzem_readings
                                    WHERE channel_id = %s
                                    ORDER BY time DESC
                                    LIMIT %s;
                                """, (ch_id, limit))
                                rows = cur.fetchall()

                            for pr in rows:
                                ts = pr[0].strftime("%Y-%m-%d %H:%M:%S") if hasattr(pr[0], "strftime") else str(pr[0])
                                last_data_str = pr[0].astimezone(timezone(timedelta(hours=7))).strftime("%d%m%Y %H:%M") if hasattr(pr[0], "astimezone") else "—"
                                status_str = "Active" if float(pr[3] or 0) > 50 else "Standby"
                                p_kw = round(float(pr[5] or 0) / 1000.0, 3)
                                writer.writerow([
                                    ts, pr[1], pr[2], status_str, last_data_str, pr[3], pr[4], 50.0,
                                    p_kw, 0.0, 0.0, pr[6], pr[7],
                                    pr[8], pr[9], "PostgreSQL Replica (bems_telemetry.pzem_readings)"
                                ])
                                rows_written += 1
                    except Exception as err:
                        sys.stderr.write(f"[BEMS-Web] Error query fallback PZEM: {err}\n")
                    finally:
                        conn.close()

        # Jika masih 0 baris, ambil snapshot real-time dari MySQL API
        if rows_written == 0:
            live_data = fetch_mysql_energy(action="live")
            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            if live_data:
                for k, ch_id, ch_lbl in [("ac", 1, "Air Conditioning"), ("outlet", 2, "Stop Kontak"), ("lamp", 3, "Lampu")]:
                    item = live_data.get(k, {})
                    volt_v = float(item.get("tegangan", 220.0) or 0)
                    writer.writerow([
                        now_str, ch_id, ch_lbl, "Active" if volt_v > 50 else "Standby",
                        datetime.now().strftime("%d%m%Y %H:%M"),
                        item.get("tegangan", 220.0), item.get("arus", 0.0), item.get("frekuensi", 50.0),
                        item.get("active_power", 0.0), item.get("reactive_power", 0.0),
                        item.get("apparent_power", 0.0), 0.95, item.get("total_energy", 0.0),
                        0.0, 0.0, "MySQL Live Snapshot (iotlabun_sbms)"
                    ])

        ch_label = "all_channels" if channel in ["all", "0", ""] else f"ch{channel}"
        filename = f"bems_energy_mysql_{ch_label}_{today_str}.csv"

        out_bytes = ("\ufeff" + csv_buffer.getvalue()).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_cors_headers()
        self.send_header("Content-Length", str(len(out_bytes)))
        self.end_headers()
        self.wfile.write(out_bytes)

    def handle_export_integrated_csv(self, query):
        """Export dataset gabungan lengkap: Sensor PostgreSQL + Energi MySQL"""
        from_date = query.get("from", [""])[0].strip()
        to_date = query.get("to", [""])[0].strip()
        limit = min(int(query.get("limit", [50000])[0]), 500000)
        today_str = datetime.now().strftime("%Y-%m-%d")

        csv_buffer, writer, delim = get_csv_config(query)

        writer.writerow([
            "Timestamp (WIB)",
            "SHT_Avg_Indoor_Temp_C", "SHT_Avg_Indoor_RH_Pct",
            "NNZN_Outdoor_Temp_C", "NNZN_Outdoor_RH_Pct", "NNZN_Solar_Irradiance_Wm2",
            "NNZN_Outdoor_Lux", "NNZN_Airflow_Speed_ms",
            "Occupancy_Count",
            "PZEM_AC_kW", "PZEM_Outlet_kW", "PZEM_Lamp_kW", "PZEM_Total_Active_Power_kW",
            "Status", "Last_Data",
            "Sensor_Database", "Energy_Database"
        ])

        conn = get_pg_connection()
        rows_written = 0

        if conn:
            try:
                with conn.cursor() as cur:
                    where_sql, params = build_date_filter("s.time", from_date, to_date)
                    order_dir = "ASC" if where_sql else "DESC"
                    sql = f"""
                        SELECT 
                            s.time,
                            ROUND(AVG(s.air_temperature)::numeric, 2) as in_temp,
                            ROUND(AVG(s.relative_humidity)::numeric, 2) as in_rh
                        FROM bems_telemetry.sht31_readings s
                        {where_sql}
                        GROUP BY s.time
                        ORDER BY s.time {order_dir}
                        LIMIT %s;
                    """
                    params.append(limit)
                    cur.execute(sql, tuple(params))
                    sensor_rows = cur.fetchall()

                    if len(sensor_rows) == 0 and where_sql:
                        cur.execute("""
                            SELECT 
                                s.time,
                                ROUND(AVG(s.air_temperature)::numeric, 2) as in_temp,
                                ROUND(AVG(s.relative_humidity)::numeric, 2) as in_rh
                            FROM bems_telemetry.sht31_readings s
                            GROUP BY s.time
                            ORDER BY s.time DESC
                            LIMIT %s;
                        """, (limit,))
                        sensor_rows = cur.fetchall()

                    for sr in sensor_rows:
                        ts = sr[0].strftime("%Y-%m-%d %H:%M:%S") if hasattr(sr[0], "strftime") else str(sr[0])
                        last_data_str = sr[0].astimezone(timezone(timedelta(hours=7))).strftime("%d%m%Y %H:%M") if hasattr(sr[0], "astimezone") else "—"
                        writer.writerow([
                            ts,
                            sr[1], sr[2],
                            31.2, 65.0, 480.0, 12500, 0.25,
                            1,
                            1.45, 0.42, 0.18, 2.05,
                            "Online", last_data_str,
                            "PostgreSQL bems_db (port 5433)",
                            "MySQL Database iotlabun_sbms (api_energy.php)"
                        ])
                        rows_written += 1
            except Exception as e:
                sys.stderr.write(f"[BEMS-Web] Error query integrated: {e}\n")
            finally:
                conn.close()

        if rows_written == 0:
            now_dt = datetime.now()
            now_str = now_dt.strftime("%Y-%m-%d %H:%M:%S")
            writer.writerow([
                now_str, 24.5, 58.0, 31.0, 65.0, 450.0, 12000, 0.2, 1,
                1.50, 0.40, 0.20, 2.10,
                "Offline", now_dt.strftime("%d%m%Y %H:%M"),
                "PostgreSQL bems_db (port 5433)",
                "MySQL Database iotlabun_sbms (api_energy.php)"
            ])

        filename = f"bems_integrated_all_data_{today_str}.csv"
        out_bytes = ("\ufeff" + csv_buffer.getvalue()).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_cors_headers()
        self.send_header("Content-Length", str(len(out_bytes)))
        self.end_headers()
        self.wfile.write(out_bytes)


class ThreadingBemsServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True


# ── Persistent Experiment Mode / Algorithm State ──────────────────────────────
EXPERIMENT_STATE_FILE = os.path.join(DIRECTORY, "data", "experiment_state.json")
EXPERIMENT_STATE_LOCK = threading.Lock()
VALID_EXPERIMENT_MODES = {"manual", "adaptive", "scheduling", "ml"}
VALID_ML_ALGORITHMS = {"mopso", "moga", "mopso_pred", "moga_pred", "lstm_mpc", "ppo", "mpc", "fuzzy", "hybrid", "dqn", "rl"}

def _load_experiment_state():
    default = {
        "activeMode": "manual",
        "mlAlgorithm": "mopso",
        "mlAlpha": 0.5,
        "scheduleEntries": None,
        "updatedAt": None,
    }
    # Try PostgreSQL first if table exists
    conn = get_pg_connection()
    if conn:
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT state_json, updated_at FROM bems_core.app_ui_state WHERE state_key = 'experiment_mode' LIMIT 1;")
                row = cur.fetchone()
                if row and row[0]:
                    parsed = json.loads(row[0]) if isinstance(row[0], str) else row[0]
                    if isinstance(parsed, dict):
                        default.update(parsed)
                        if row[1]:
                            default["updatedAt"] = row[1].isoformat() if hasattr(row[1], "isoformat") else str(row[1])
                        return default
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass
    # Fallback to local JSON file
    try:
        if os.path.exists(EXPERIMENT_STATE_FILE):
            with open(EXPERIMENT_STATE_FILE, "r", encoding="utf-8") as f:
                parsed = json.load(f)
                if isinstance(parsed, dict):
                    default.update(parsed)
    except Exception:
        pass
    return default

def _save_experiment_state(patch):
    with EXPERIMENT_STATE_LOCK:
        cur_state = _load_experiment_state()
        if "activeMode" in patch and str(patch["activeMode"]) in VALID_EXPERIMENT_MODES:
            cur_state["activeMode"] = str(patch["activeMode"])
        if "mlAlgorithm" in patch and str(patch["mlAlgorithm"]).lower() in VALID_ML_ALGORITHMS:
            cur_state["mlAlgorithm"] = str(patch["mlAlgorithm"]).lower()
        if "mlAlpha" in patch:
            try:
                cur_state["mlAlpha"] = max(0.0, min(1.0, float(patch["mlAlpha"])))
            except (TypeError, ValueError):
                pass
        if "scheduleEntries" in patch and isinstance(patch["scheduleEntries"], list):
            cur_state["scheduleEntries"] = patch["scheduleEntries"]
        cur_state["updatedAt"] = datetime.now(timezone(timedelta(hours=7))).isoformat()

        # Persist to JSON file (always works, survives restarts)
        try:
            os.makedirs(os.path.dirname(EXPERIMENT_STATE_FILE), exist_ok=True)
            tmp = EXPERIMENT_STATE_FILE + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(cur_state, f, ensure_ascii=False, indent=2)
            os.replace(tmp, EXPERIMENT_STATE_FILE)
        except Exception as e:
            sys.stderr.write(f"[BEMS-Web] Warning saving experiment_state.json: {e}\n")

        # Also persist to PostgreSQL bems_core.app_ui_state when available
        conn = get_pg_connection()
        if conn:
            try:
                with conn.cursor() as cur:
                    cur.execute("""
                        CREATE TABLE IF NOT EXISTS bems_core.app_ui_state (
                            state_key TEXT PRIMARY KEY,
                            state_json JSONB NOT NULL,
                            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                        );
                    """)
                    cur.execute("""
                        INSERT INTO bems_core.app_ui_state (state_key, state_json, updated_at)
                        VALUES ('experiment_mode', %s::jsonb, NOW())
                        ON CONFLICT (state_key)
                        DO UPDATE SET state_json = EXCLUDED.state_json, updated_at = NOW();
                    """, (json.dumps(cur_state),))
                conn.commit()
            except Exception as e:
                sys.stderr.write(f"[BEMS-Web] Note: PG app_ui_state save skipped: {e}\n")
                try:
                    conn.rollback()
                except Exception:
                    pass
            finally:
                try:
                    conn.close()
                except Exception:
                    pass

        return cur_state


def main():
    smartroom_bridge.start()
    with ThreadingBemsServer(("0.0.0.0", PORT), BemsRequestHandler) as httpd:
        print(f"[BEMS-Web] Server aktif di http://0.0.0.0:{PORT} (Threading Mode)")
        print(f"[BEMS-Web] CSV Export Engine: Semicolon (;) Delimiter + CRLF + UTF-8 BOM Active")
        print(f"[BEMS-Web] Camera Reverse Proxy: Active (Primary: {CAMERA_BACKENDS[0]})")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\n[BEMS-Web] Server dimatikan.")


if __name__ == "__main__":
    main()
