/**
 * BEMS Dashboard — MQTT Client & Real-Time Telemetry Engine
 * Broker   : ws://localhost:9001 (Bridge to 128.199.206.166:1883)
 * Topics   : sht-{a|c|d|e|g|h}/sensor/{temperature|humidity}/state
 *            nnzn-weather/sensor/{tag}_{key}/state
 * All values are stored in window.liveData and all DOM widgets update automatically in real time without refresh.
 */

// ─── Live data store ─────────────────────────────────────────────────────────
window.liveData = {
  sht: {},
  nnzn: {},
  status: {
    broker: "connecting",
    smartroomApiConnected: null,
    nnzn: "unknown",
    nodes: {},
  },
  aggregates: {
    avgTemp: null,
    avgHum: null,
    avgLux: null,
    minTemp: null,
    maxTemp: null,
    dewPoint: null,
    deltaTemp: null,
    comfortStatus: "Awaiting Data",
    iaqStatus: "Awaiting Data",
    activeNodes: 0,
    estimatedPowerKw: 18.4,
  },
  camera: {
    person_detected: false,
    person_count: 0,
    confidence: 0,
    status: "idle",
    met: 1.2,
    activity: "Seated / Light Activity",
    lastSeen: null
  },
  smartroom: {
    ac: {
      online: false,
      ip: null,
      ac_state: "OFF",
      ac_temp: 24,
      fan_speed: 2,
      set_rh: 50,
      ac_mode: "MANUAL",
      ac_fan_mode: "COOL",
      swing: false,
      turbo: false,
      econo: false,
      temperature: null,
      humidity: null,
      lastSeen: null,
      _modeSynced: false
    },
    lamp: {
      brightness1: 0,
      brightness2: 0,
      lux1: null,
      lux2: null,
      lux3: null,
      lux_avg: null,
      mode: "MANUAL",
      motion: false,
      rssi: null,
      uptime: null,
      lastSeen: null,
      _modeSynced: false
    },
    relays: {
      ac: null,
      lp: null,
      pp: null
    }
  }
};

// Initialize node status
Object.keys(APP_CONFIG.MQTT.SHT_NODES).forEach(node => {
  const nodeObj = { temperature: null, humidity: null, lastSeen: null };
  window.liveData.sht[node] = nodeObj;
  window.liveData.status.nodes[node] = "unknown";
  const leg = APP_CONFIG.MQTT.SHT_NODES[node]?.legacy ? `sht-${APP_CONFIG.MQTT.SHT_NODES[node].legacy.toLowerCase()}` : null;
  if (leg) {
    window.liveData.sht[leg] = nodeObj;
    window.liveData.status.nodes[leg] = "unknown";
  }
});
Object.keys(APP_CONFIG.MQTT.NNZN_SENSORS).forEach(key => {
  window.liveData.nnzn[key] = { value: null, lastSeen: null };
});

// Telemetry history for continuous chart
window.liveTelemetryHistory = {
  labels: [],
  indoorTemp: [],
  outdoorTemp: [],
  solar: []
};

// ─── Persistent Last-Seen Cache & Offline Detection ──────────────────────────
const SENSOR_LAST_SEEN_KEY = "bems_sensor_last_seen_v1";
const SENSOR_OFFLINE_AFTER_MS = 180000; // 3 minutes without packet -> considered Offline

function loadLastSeenCache() {
  try {
    const raw = localStorage.getItem(SENSOR_LAST_SEEN_KEY);
    if (!raw) return;
    const cache = JSON.parse(raw);
    if (cache.sht && typeof cache.sht === "object") {
      Object.entries(cache.sht).forEach(([node, ms]) => {
        if (window.liveData.sht[node] && typeof ms === "number" && !window.liveData.sht[node].lastSeen) {
          window.liveData.sht[node].lastSeen = ms;
        }
      });
    }
    if (cache.nnzn && typeof cache.nnzn === "object") {
      Object.entries(cache.nnzn).forEach(([tag, ms]) => {
        if (window.liveData.nnzn[tag] && typeof ms === "number" && !window.liveData.nnzn[tag].lastSeen) {
          window.liveData.nnzn[tag].lastSeen = ms;
        }
      });
    }
  } catch (e) {}
}

let _lastSeenSaveTimer = null;
function scheduleLastSeenSave() {
  if (_lastSeenSaveTimer) return;
  _lastSeenSaveTimer = setTimeout(() => {
    _lastSeenSaveTimer = null;
    try {
      const sht = {};
      Object.keys(APP_CONFIG.MQTT.SHT_NODES).forEach(node => {
        const ms = window.liveData.sht[node]?.lastSeen;
        if (ms) sht[node] = ms;
      });
      const nnzn = {};
      Object.keys(APP_CONFIG.MQTT.NNZN_SENSORS).forEach(tag => {
        const ms = window.liveData.nnzn[tag]?.lastSeen;
        if (ms) nnzn[tag] = ms;
      });
      localStorage.setItem(SENSOR_LAST_SEEN_KEY, JSON.stringify({ sht, nnzn }));
    } catch (e) {}
  }, 1500);
}

async function fetchBackendLastSeen() {
  if (typeof window === "undefined" || !window.location || !/^https?:/.test(window.location.protocol)) return;
  try {
    const res = await fetch("/api/sensors/last-seen");
    if (!res.ok) return;
    const data = await res.json();
    let updated = false;

    if (data.sht && typeof data.sht === "object") {
      Object.entries(data.sht).forEach(([node, info]) => {
        if (!window.liveData.sht[node] || !info?.last_seen) return;
        const ms = Date.parse(info.last_seen);
        if (isNaN(ms)) return;
        if (!window.liveData.sht[node].lastSeen || ms > window.liveData.sht[node].lastSeen) {
          window.liveData.sht[node].lastSeen = ms;
          updated = true;
        }
        if (window.liveData.sht[node].temperature === null && info.temperature !== null && info.temperature !== undefined) {
          window.liveData.sht[node].temperature = info.temperature;
          updated = true;
        }
        if (window.liveData.sht[node].humidity === null && info.humidity !== null && info.humidity !== undefined) {
          window.liveData.sht[node].humidity = info.humidity;
          updated = true;
        }
        const leg = APP_CONFIG.MQTT.SHT_NODES[node]?.legacy ? `sht-${APP_CONFIG.MQTT.SHT_NODES[node].legacy.toLowerCase()}` : null;
        if (leg && window.liveData.sht[leg]) {
          window.liveData.sht[leg].lastSeen = window.liveData.sht[node].lastSeen;
        }
      });
    }

    if (data.nnzn && typeof data.nnzn === "object") {
      Object.entries(data.nnzn).forEach(([tag, info]) => {
        if (!window.liveData.nnzn[tag] || !info?.last_seen) return;
        const ms = Date.parse(info.last_seen);
        if (isNaN(ms)) return;
        if (!window.liveData.nnzn[tag].lastSeen || ms > window.liveData.nnzn[tag].lastSeen) {
          window.liveData.nnzn[tag].lastSeen = ms;
          updated = true;
        }
        if (window.liveData.nnzn[tag].value === null && info.value !== null && info.value !== undefined) {
          window.liveData.nnzn[tag].value = info.value;
          updated = true;
        }
      });
    }

    if (updated) {
      scheduleLastSeenSave();
      updateDom(null, "last-seen");
    }
  } catch (e) {}
}

/** Format epoch ms / ISO string as compact "DDMMYYYY HH:MM" in WIB (Asia/Jakarta) */
function formatDateTimeCompactWib(tsVal) {
  if (!tsVal) return "—";
  const d = new Date(tsVal);
  if (isNaN(d.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (type) => parts.find(p => p.type === type)?.value || "00";
  return `${get("day")}${get("month")}${get("year")} ${get("hour")}:${get("minute")}`;
}

/** Format epoch ms / ISO string as "Last data: DDMMYYYY HH:MM" in WIB (Asia/Jakarta) */
function formatLastDataWib(tsVal) {
  const compact = formatDateTimeCompactWib(tsVal);
  return compact === "—" ? "Last data: --" : `Last data: ${compact}`;
}

// Expose shared helpers for Monitoring pages (indoor, outdoor, occupancy, energy)
window.BemsTelemetry = {
  formatDateTimeCompactWib,
  formatLastDataWib,
  getShtEffectiveStatus: (node) => getShtEffectiveStatus(node),
  getNnznSensorOnline: (tag) => getNnznSensorOnline(tag),
  fetchBackendLastSeen,
  OFFLINE_AFTER_MS: SENSOR_OFFLINE_AFTER_MS,
};

function getShtEffectiveStatus(node) {
  const raw = window.liveData.status.nodes[node];
  const lastSeen = window.liveData.sht[node]?.lastSeen;
  if (raw === "offline") return "offline";
  if (lastSeen && (Date.now() - lastSeen) > SENSOR_OFFLINE_AFTER_MS) return "offline";
  if (raw === "online") return "online";
  return lastSeen ? "offline" : "unknown";
}

function getNnznSensorOnline(tag) {
  if (window.liveData.status.nnzn === "offline") return false;
  const lastSeen = window.liveData.nnzn[tag]?.lastSeen;
  if (!lastSeen) return false;
  return (Date.now() - lastSeen) <= SENSOR_OFFLINE_AFTER_MS;
}

function updateOfflineLastDataEl(elId, isOnline, lastSeen, showWhenUnknown = true) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (isOnline) {
    el.textContent = "";
    el.classList.add("hidden");
  } else if (lastSeen || showWhenUnknown) {
    el.textContent = formatLastDataWib(lastSeen);
    el.classList.remove("hidden");
  }
}

function updateMiniStatusPill(elId, isOnline) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (isOnline) {
    el.textContent = "Live";
    el.className = "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-teal-50 text-[#0f6b64] border border-teal-200";
  } else {
    el.textContent = "Offline";
    el.className = "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-500 border border-slate-200";
  }
}

// ─── DOM & Animation Helpers ─────────────────────────────────────────────────
function setText(id, text) {
  const el = document.getElementById(id);
  if (!el || text === undefined || text === null) return;
  const str = String(text);
  if (el.textContent !== str) {
    el.textContent = str;
  }
}

function setWidth(id, pct) {
  const el = document.getElementById(id);
  if (!el) return;
  const clamped = Math.max(0, Math.min(100, pct));
  el.style.width = clamped + "%";
}

function setClass(id, cls) {
  const el = document.getElementById(id);
  if (el) {
    el.className = el.className.replace(/\blive-(ok|warn|bad|off|unknown)\b/g, "");
    el.classList.add(cls);
  }
}

function setBadge(id, text, type) {
  const el = document.getElementById(id);
  if (!el || !text) return;
  el.textContent = text;
  el.className = "px-2 py-0.5 text-[11px] font-semibold rounded-full transition-colors " +
    (type === "ok" ? "bg-teal-50 text-teal-700 border border-teal-200" :
     type === "warn" ? "bg-slate-50 text-slate-700 border border-slate-200" :
     type === "bad" ? "bg-slate-50 text-slate-700 border border-slate-200" :
     "bg-slate-100 text-slate-600 border border-slate-200");
}

/** Format timestamp as "HH:MM:SS WIB" */
function nowWib() {
  return new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta", hour12: false });
}

/** Calculate average across all SHT nodes */
function shtAvg(key) {
  const vals = Object.values(window.liveData.sht)
    .map(n => n[key])
    .filter(v => v !== null && !isNaN(v));
  if (!vals.length) return null;
  return vals.reduce((s, v) => s + v, 0) / vals.length;
}

/** Min & Max SHT temperature */
function shtMinMaxTemp() {
  const vals = Object.values(window.liveData.sht)
    .map(n => n.temperature)
    .filter(v => v !== null && !isNaN(v));
  if (!vals.length) return { min: null, max: null };
  return {
    min: Math.min(...vals),
    max: Math.max(...vals)
  };
}

/** Average indoor illuminance from lx1-lx4 */
function indoorLuxAvg() {
  const keys = ["lx1_lux", "lx2_lux", "lx3_lux", "lx4_lux"];
  const vals = keys.map(k => window.liveData.nnzn[k]?.value).filter(v => v !== null && !isNaN(v));
  if (!vals.length) return null;
  return vals.reduce((s, v) => s + v, 0) / vals.length;
}

/** Dew Point calculation using the Magnus formula */
function calcDewPoint(temp, rh) {
  if (temp === null || rh === null) return null;
  const a = 17.27;
  const b = 237.7;
  const alpha = ((a * temp) / (b + temp)) + Math.log(rh / 100.0);
  return (b * alpha) / (a - alpha);
}

/** ASHRAE 55 Thermal Comfort Evaluation */
function evalComfort(temp, rh) {
  if (temp === null) return { text: "Awaiting Data", type: "neutral" };
  if (temp < 23.0) return { text: "Cool (<23°C)", type: "neutral" };
  if (temp <= 26.5 && (rh === null || (rh >= 35 && rh <= 65))) return { text: "Optimal (ASHRAE 55)", type: "ok" };
  if (temp <= 28.5) return { text: "Comfortably Warm (27–28.5°C)", type: "ok" };
  if (temp <= 30.5) return { text: "Warm / Supplementary Cooling", type: "warn" };
  return { text: "Hot / Action Required", type: "bad" };
}

/** Indoor Air Quality (IAQ CO2) Evaluation */
function evalIaq(co2) {
  if (co2 === null) return { text: "Awaiting Data", type: "neutral" };
  if (co2 < 600) return { text: "Excellent (<600 ppm)", type: "ok" };
  if (co2 < 800) return { text: "Good (ASHRAE 62.1)", type: "ok" };
  if (co2 <= 1000) return { text: "Moderate (Review Occupancy)", type: "warn" };
  return { text: "Elevated / Ventilate Now", type: "bad" };
}

function thresholdClass(val, warn, bad) {
  if (val === null) return "live-unknown";
  if (val >= bad)   return "live-bad";
  if (val >= warn)  return "live-warn";
  return "live-ok";
}

// ─── Telemetry Chart Pusher ──────────────────────────────────────────────────
function appendTelemetryPoint(avgT, outT, irr) {
  const timeLabel = new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta", hour12: false });
  const hist = window.liveTelemetryHistory;

  // Avoid spamming identical timestamps
  if (hist.labels.length > 0 && hist.labels[hist.labels.length - 1] === timeLabel) {
    return;
  }

  hist.labels.push(timeLabel);
  hist.indoorTemp.push(avgT !== null ? parseFloat(avgT.toFixed(1)) : null);
  hist.outdoorTemp.push(outT !== null ? parseFloat(outT.toFixed(1)) : null);
  hist.solar.push(irr !== null ? parseFloat((irr / 10).toFixed(1)) : 0);

  // Limit to 20 rolling data points
  if (hist.labels.length > 20) {
    hist.labels.shift();
    hist.indoorTemp.shift();
    hist.outdoorTemp.shift();
    hist.solar.shift();
  }

  if (window.liveTelemetryChart) {
    try {
      window.liveTelemetryChart.data.labels = hist.labels;
      window.liveTelemetryChart.data.datasets[0].data = hist.indoorTemp;
      window.liveTelemetryChart.data.datasets[1].data = hist.outdoorTemp;
      window.liveTelemetryChart.data.datasets[2].data = hist.solar;
      window.liveTelemetryChart.update("none"); // update without flicker
    } catch (e) {
      console.warn("[Chart] Error updating chart:", e);
    }
  }
}

// ─── Main DOM Updater ────────────────────────────────────────────────────────
function updateDom(changedNode, changedKey) {
  const THR = APP_CONFIG.THRESHOLDS;
  const timeStr = nowWib();

  /* ── Broker status ── */
  const brokerDot = document.getElementById("mqtt-broker-status");
  if (brokerDot) {
    brokerDot.className = "mqtt-pulse-dot mqtt-pulse-dot--" + window.liveData.status.broker;
    brokerDot.title     = "MQTT Broker: " + window.liveData.status.broker;
  }
  setText("mqtt-broker-text", window.liveData.status.broker === "online" ? `Connected (${APP_CONFIG.MQTT.BROKER_URL})` : "Disconnected");
  window.dispatchEvent(new CustomEvent("bems:mqtt-status", { detail: { broker: window.liveData.status.broker } }));

  /* ── NNZN bridge status ── */
  const nnznSt = window.liveData.status.nnzn;
  setText("nnzn-bridge-status", nnznSt === "online" ? "Online" : nnznSt === "offline" ? "Offline" : "Connecting");
  const nnznBadge = document.getElementById("nnzn-bridge-badge");
  if (nnznBadge) {
    nnznBadge.className = "px-2 py-0.5 text-xs font-semibold rounded-full " +
      (nnznSt === "online" ? "bg-teal-50 text-teal-700 border border-teal-200" : "bg-slate-100 text-slate-600");
  }

  /* ══════════════════ SHT31 NODES (6 WORKBENCH) ════════════════════════ */
  let activeNodesCount = 0;
  Object.keys(APP_CONFIG.MQTT.SHT_NODES).forEach(node => {
    const data = window.liveData.sht[node] || {};
    const t   = data.temperature;
    const h   = data.humidity;
    const ts  = data.lastSeen ? new Date(data.lastSeen).toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false }) : "—";
    const st  = getShtEffectiveStatus(node);
    const leg = APP_CONFIG.MQTT.SHT_NODES[node]?.legacy ? `sht-${APP_CONFIG.MQTT.SHT_NODES[node].legacy.toLowerCase()}` : null;

    if (st === "online") activeNodesCount++;

    // Temperature & humidity values (update both ID formats: new & legacy)
    const targets = [node];
    if (leg) targets.push(leg);

    targets.forEach(tgt => {
      setText(`sht-${tgt}-temp`, t !== null ? t.toFixed(1) + " °C" : "—");
      setText(`sht-${tgt}-hum`,  h !== null ? h.toFixed(1) + " %RH" : "—");

      const tsEl = document.getElementById(`sht-${tgt}-ts`);
      if (tsEl) {
        if (st === "online") {
          tsEl.textContent = ts !== "—" ? ts : "—";
          tsEl.classList.remove("text-slate-600", "font-medium");
          tsEl.classList.add("text-slate-400");
        } else {
          tsEl.textContent = formatLastDataWib(data.lastSeen);
          tsEl.classList.remove("text-slate-400");
          tsEl.classList.add("text-slate-600", "font-medium");
        }
      }

      // Temperature progress bar (range 20°C - 35°C)
      if (t !== null) {
        const tempPct = Math.max(5, Math.min(100, ((t - 20) / 15) * 100));
        setWidth(`sht-${tgt}-temp-bar`, tempPct);
        const bar = document.getElementById(`sht-${tgt}-temp-bar`);
        if (bar) {
          bar.className = "h-1 rounded-full transition-all duration-500 " +
            (st === "online" ? (t > 27 ? "bg-slate-500" : "bg-[#0f6b64]") : "bg-slate-300");
        }
      }

      // Status pill
      const pel = document.getElementById(`sht-${tgt}-pill`);
      if (pel) {
        pel.textContent = st === "online" ? "Live" : "Offline";
        pel.className   = "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold " +
          (st === "online" ? "bg-teal-50 text-[#0f6b64] border border-teal-200" : "bg-slate-100 text-slate-500 border border-slate-200");
      }

      // Evaluation status per node
      const comf = evalComfort(t, h);
      setText(`sht-${tgt}-comfort`, st === "online" ? comf.text.split(" ")[0] : "—");

      // Temperature text color threshold
      setClass(`sht-${tgt}-temp`, st === "online" ? thresholdClass(t, THR.temp_warn, THR.temp_bad) : "live-unknown");
    });
  });

  /* ══════════════════ NNZN RS485 SENSORS ════════════════════════════════ */
  Object.entries(APP_CONFIG.MQTT.NNZN_SENSORS).forEach(([tag, cfg]) => {
    const entry = window.liveData.nnzn[tag];
    const v     = entry?.value;
    const domId = cfg.domId;

    let display = v !== null && v !== undefined ? v.toFixed(tag.includes("lux") ? 0 : 1) + " " + cfg.unit : "—";
    if (tag === "co2_co2" && v !== null) {
      display = domId === "nnzn-co2" ? String(Math.round(v)) : Math.round(v) + " ppm";
    }
    if (tag === "airflow_speed" && v !== null && domId === "nnzn-airflow") {
      display = v.toFixed(1);
    }

    setText(domId, display);
    if (tag === "airflow_speed") setText("nnzn-airflow-out", v !== null && v !== undefined ? v.toFixed(1) + " m/s" : "—");

    // Progress bar for Workstation Lux (target scale 500 lx)
    if (tag.startsWith("lx") && tag.endsWith("_lux") && v !== null) {
      const luxPct = Math.min(100, (v / 500) * 100);
      setWidth(`${domId}-bar`, luxPct);
    }
  });

  // Per-sensor Offline & Last data: DDMMYYYY HH:MM indicators
  const co2On = getNnznSensorOnline("co2_co2");
  updateMiniStatusPill("nnzn-co2-pill", co2On);
  updateOfflineLastDataEl("nnzn-co2-last-data", co2On, window.liveData.nnzn["co2_co2"]?.lastSeen);

  const airOn = getNnznSensorOnline("airflow_speed");
  updateMiniStatusPill("nnzn-airflow-pill", airOn);
  updateOfflineLastDataEl("nnzn-airflow-last-data", airOn, window.liveData.nnzn["airflow_speed"]?.lastSeen);
  updateOfflineLastDataEl("nnzn-airflow-out-last-data", airOn, window.liveData.nnzn["airflow_speed"]?.lastSeen);

  ["lx1_lux", "lx2_lux", "lx3_lux", "lx4_lux"].forEach((tag, idx) => {
    const on = getNnznSensorOnline(tag);
    updateOfflineLastDataEl(`nnzn-lx${idx + 1}-last-data`, on, window.liveData.nnzn[tag]?.lastSeen);
  });
  const anyLuxOn = ["lx1_lux", "lx2_lux", "lx3_lux", "lx4_lux"].some(t => getNnznSensorOnline(t));
  updateMiniStatusPill("nnzn-lux-pill", anyLuxOn);

  const outThOn = getNnznSensorOnline("th_out_temperature") || getNnznSensorOnline("th_out_humidity");
  const outThLast = Math.max(window.liveData.nnzn["th_out_temperature"]?.lastSeen || 0, window.liveData.nnzn["th_out_humidity"]?.lastSeen || 0) || null;
  updateMiniStatusPill("nnzn-out-th-pill", outThOn);
  updateOfflineLastDataEl("nnzn-out-th-last-data", outThOn, outThLast);

  const irrOn = getNnznSensorOnline("g_out_irradiance");
  updateOfflineLastDataEl("nnzn-irradiance-last-data", irrOn, window.liveData.nnzn["g_out_irradiance"]?.lastSeen);

  const lxOutOn = getNnznSensorOnline("lx_out_lux");
  updateOfflineLastDataEl("nnzn-lx-out-last-data", lxOutOn, window.liveData.nnzn["lx_out_lux"]?.lastSeen);

  // Progress Bar & Level CO2
  const co2Val = window.liveData.nnzn["co2_co2"]?.value;
  if (co2Val !== null && co2Val !== undefined) {
    const co2Pct = Math.min(100, Math.max(10, ((co2Val - 400) / 1000) * 100));
    setWidth("nnzn-co2-bar", co2Pct);
    setWidth("summary-co2-bar", co2Pct);
    const co2Status = evalIaq(co2Val);
    setBadge("nnzn-co2-badge", co2Status.text, co2Status.type);
    setBadge("summary-co2-status", co2Val < 600 ? "Optimal (<600)" : co2Val < 800 ? "Good Quality" : "Warning", co2Status.type);
  }

  // Solar Irradiance
  const irrVal = window.liveData.nnzn["g_out_irradiance"]?.value;
  if (irrVal !== null && irrVal !== undefined) {
    const irrPct = Math.min(100, (irrVal / 1000) * 100);
    setWidth("nnzn-irradiance-bar", irrPct);
  }

  /* ══════════════════ AGGREGATES & EXECUTIVE KPI SUMMARY ═════════════════ */
  const avgTemp = shtAvg("temperature");
  const avgHum  = shtAvg("humidity");
  const avgLux  = indoorLuxAvg();
  const minMaxT = shtMinMaxTemp();
  const outTemp = window.liveData.nnzn["th_out_temperature"]?.value;
  const outHum  = window.liveData.nnzn["th_out_humidity"]?.value;
  const airflow = window.liveData.nnzn["airflow_speed"]?.value;
  const dewP    = calcDewPoint(avgTemp, avgHum);
  const comfort = evalComfort(avgTemp, avgHum);

  // 1. Average Indoor Temperature
  setText("summary-avg-temp", avgTemp !== null ? avgTemp.toFixed(1) : "—");
  setBadge("summary-temp-status", comfort.text.split(" (")[0], comfort.type);
  if (minMaxT.min !== null && minMaxT.max !== null) {
    setText("summary-temp-range", `Min ${minMaxT.min.toFixed(1)}°C · Max ${minMaxT.max.toFixed(1)}°C`);
  }

  // 2. Average Humidity
  setText("summary-avg-hum", avgHum !== null ? avgHum.toFixed(1) : "—");
  setBadge("summary-hum-status", avgHum !== null && avgHum >= 40 && avgHum <= 65 ? "Ideal (40–65%)" : "Standard Comfort", "ok");

  // 3. Lab CO2
  setText("summary-co2", co2Val !== null && co2Val !== undefined ? String(Math.round(co2Val)) : "—");

  // 4. Average Illuminance
  setText("summary-avg-lux", avgLux !== null ? String(Math.round(avgLux)) : "—");
  setBadge("summary-lux-status", avgLux !== null && avgLux >= 350 ? "Task Compliant" : "Daylight Level", "neutral");

  // 5. Outdoor Temp & RH
  setText("summary-out-temp", outTemp !== null && outTemp !== undefined ? outTemp.toFixed(1) : "—");
  setText("summary-out-hum", outHum !== null && outHum !== undefined ? outHum.toFixed(1) + " %RH" : "—");
  if (outTemp !== null && avgTemp !== null) {
    const delta = outTemp - avgTemp;
    const deltaStr = (delta >= 0 ? "+" : "") + delta.toFixed(1) + "°C";
    setText("summary-temp-delta", deltaStr);
    setBadge("summary-delta-temp", `Delta: ${deltaStr}`, delta > 2 ? "warn" : "ok");
  }

  // 6. Irradiance & Active Nodes
  setText("summary-irradiance", irrVal !== null && irrVal !== undefined ? Math.round(irrVal) + " W/m²" : "—");
  setText("summary-active-nodes", `${activeNodesCount} / 6 Active Nodes`);

  // Estimated dynamic power demand (kW)
  let estimatedPower = 21.1;
  if (avgTemp !== null) {
    estimatedPower = 18.0 + Math.max(0, (avgTemp - 26.0) * 1.3);
  }
  setText("summary-power", estimatedPower.toFixed(1));

  /* ══════════════════ DETAILED BUILDING CONDITIONS (MIRROR) ═════════════ */
  setText("summary-avg-temp-2", avgTemp !== null ? avgTemp.toFixed(1) + " °C" : "—");
  setText("summary-avg-hum-2",  avgHum !== null ? avgHum.toFixed(1) + " %RH" : "—");
  setText("summary-co2-2",      co2Val !== null && co2Val !== undefined ? Math.round(co2Val) + " ppm" : "—");
  setText("summary-avg-lux-2",  avgLux !== null ? Math.round(avgLux) + " lx" : "—");
  setText("summary-out-temp-2", outTemp !== null && outTemp !== undefined ? outTemp.toFixed(1) + " °C" : "—");
  setText("summary-airflow-2",  airflow !== null && airflow !== undefined ? airflow.toFixed(1) + " m/s" : "—");
  setText("summary-dewpoint",   dewP !== null ? dewP.toFixed(1) + " °C" : "—");
  setText("summary-comfort-category", comfort.text);

  /* ── Append data point to Live Telemetry Chart ── */
  if (avgTemp !== null || outTemp !== null) {
    appendTelemetryPoint(avgTemp, outTemp, irrVal);
  }

  /* ── Update Timestamps ── */
  setText("mqtt-last-update", timeStr);
  setText("telemetry-last-sync-time", timeStr + " (UTC+7)");
  if (window.BemsClock && typeof window.BemsClock.onDataReceived === "function") {
    window.BemsClock.onDataReceived(timeStr + " (UTC+7)");
  }
  setText("mqtt-last-update-footer", timeStr);
  setText("alert-timestamp", timeStr.split(" ")[0]);
  setText("chart-sub-time", timeStr.split(" ")[0]);
  setText("chart-sub-time-header", timeStr.split(" ")[0]);
  if (irrVal !== null && irrVal !== undefined) {
    setText("chart-sub-rad", Math.round(irrVal) + " W/m²");
  }
  if (avgLux !== null) {
    setText("alert-lux", Math.round(avgLux) + " lx");
  }
}

// ─── MQTT Client Manager ─────────────────────────────────────────────────────
class MqttManager {
  constructor() {
    this.client      = null;
    this.isConnected = false;
  }

  connect() {
    if (typeof mqtt === "undefined") {
      console.error("[MQTT] mqtt.js library not loaded. Check the CDN script in HTML.");
      return;
    }
    if (this.client) {
      return;
    }

    const { BROKER_URL, OPTIONS, TOPICS } = APP_CONFIG.MQTT;
    console.log(`[MQTT] Connecting to ${BROKER_URL} …`);

    try {
      this.client = mqtt.connect(BROKER_URL, OPTIONS);
    } catch (e) {
      console.error("[MQTT] Connection initialization error:", e);
      return;
    }

    this.client.on("connect", () => {
      console.log("[MQTT] Successfully connected to broker.");
      this.isConnected = true;
      window.liveData.status.broker = "online";

      // Subscribe to all data topics
      Object.values(TOPICS).forEach(topic => {
        this.client.subscribe(topic, { qos: 0 }, (err) => {
          if (err) console.error(`[MQTT] Failed to subscribe ${topic}:`, err);
          else     console.log(`[MQTT] Subscribed to: ${topic}`);
        });
      });

      updateDom();
    });

    this.client.on("message", (topic, messageBuffer) => {
      const payload = messageBuffer.toString().trim();
      this._dispatch(topic, payload);
    });

    this.client.on("error", (err) => {
      console.error("[MQTT] Connection error:", err);
    });

    this.client.on("offline", () => {
      console.warn("[MQTT] Broker offline / disconnected.");
      this.isConnected = false;
      window.liveData.status.broker = "offline";
      updateDom();
    });

    this.client.on("reconnect", () => {
      window.liveData.status.broker = "connecting";
      updateDom();
    });
  }

  /**
   * Publish a control command message to the MQTT broker
   */
  publish(topic, message, options = { qos: 0, retain: false }) {
    if (!this.client || !this.isConnected) {
      console.warn(`[MQTT] Publish ignored (connection not ready): ${topic} -> ${message}`);
      return false;
    }
    const payloadStr = typeof message === "object" ? JSON.stringify(message) : String(message);
    this.client.publish(topic, payloadStr, options, (err) => {
      if (err) console.error(`[MQTT] Failed to publish to ${topic}:`, err);
      else console.log(`[MQTT] Published to: ${topic} -> ${payloadStr}`);
    });
    return true;
  }

  /**
   * Dispatch each MQTT message to the appropriate liveData slot
   */
  _dispatch(topic, payload) {
    const parts = topic.split("/");

    /* ── SHT31 Status LWT (sht-{x}/status) ── */
    if (parts.length === 2 && parts[1] === "status") {
      const rawNode = parts[0];
      const node = APP_CONFIG.MQTT.SHT_ALIAS?.[rawNode] || rawNode;
      if (node in APP_CONFIG.MQTT.SHT_NODES) {
        window.liveData.status.nodes[node] = payload;
        const leg = APP_CONFIG.MQTT.SHT_NODES[node]?.legacy ? `sht-${APP_CONFIG.MQTT.SHT_NODES[node].legacy.toLowerCase()}` : null;
        if (leg) window.liveData.status.nodes[leg] = payload;
        updateDom(node, "status");
        return;
      }
    }

    /* ── NNZN Bridge Status (nnzn-weather/status) ── */
    if (topic === "nnzn-weather/status") {
      window.liveData.status.nnzn = payload;
      updateDom(null, "nnzn-status");
      return;
    }

    /* ── Smartroom Camera Telemetry (smartroom/camera/...) ── */
    if (topic.startsWith("smartroom/camera/")) {
      try {
        const cdata = JSON.parse(payload);
        if (!window.liveData.camera) window.liveData.camera = {};
        Object.assign(window.liveData.camera, cdata);
        window.liveData.camera.lastSeen = Date.now();
        if (typeof updateCameraDom === "function") {
          updateCameraDom(cdata);
        }
      } catch (e) {
        console.warn("[MQTT] Parse error smartroom camera:", e);
      }
      return;
    }

    /* ── Smartroom AC & Lamp Status / Sensors ── */
    if (topic === "smartroom/ac/status" || topic === "smartroom/ac/sensors" || topic === "smartroom/ac/connection" || topic === "smartroom/ac/mode") {
      try {
        const obj = JSON.parse(payload);
        const ac = window.liveData.smartroom.ac;
        if (topic === "smartroom/ac/connection") {
          ac.online = obj.status === "online";
          if (obj.ip) ac.ip = obj.ip;
        } else if (topic === "smartroom/ac/mode") {
          if (obj.mode) {
            ac.ac_mode = String(obj.mode).toUpperCase();
            ac._modeSynced = true;
          }
        } else {
          Object.assign(ac, obj);
          if (obj.ac_mode) {
            ac.ac_mode = String(obj.ac_mode).toUpperCase();
            ac._modeSynced = true;
          }
          if (obj.ac_fan_mode) ac.ac_fan_mode = String(obj.ac_fan_mode).toUpperCase();
          ac.online = true;
        }
        ac.lastSeen = Date.now();
        window.dispatchEvent(new CustomEvent("bems:smartroom-ac-update", { detail: { topic, data: ac } }));
      } catch (e) {
        console.warn("[MQTT] Parse error smartroom AC:", e);
      }
      return;
    }

    if (topic === "smartroom/lamp/sensors" || topic === "smartroom/lamp/mode") {
      try {
        const obj = JSON.parse(payload);
        const lamp = window.liveData.smartroom.lamp;
        if (topic === "smartroom/lamp/mode") {
          if (obj.mode) {
            lamp.mode = String(obj.mode).toUpperCase();
            lamp._modeSynced = true;
          }
        } else {
          Object.assign(lamp, obj);
          if (obj.mode) {
            lamp.mode = String(obj.mode).toUpperCase();
            lamp._modeSynced = true;
          }
        }
        lamp.lastSeen = Date.now();
        window.dispatchEvent(new CustomEvent("bems:smartroom-lamp-update", { detail: { topic, data: lamp } }));
      } catch (e) {
        console.warn("[MQTT] Parse error smartroom lamp:", e);
      }
      return;
    }

    if (topic === "neo-sbms/switch/relay_ac/state" || topic === "neo-sbms/switch/relay_lp/state" || topic === "neo-sbms/switch/relay_pp/state") {
      const key = topic.includes("relay_ac") ? "ac" : topic.includes("relay_lp") ? "lp" : "pp";
      window.liveData.smartroom.relays[key] = payload.toUpperCase();
      window.dispatchEvent(new CustomEvent("bems:smartroom-relay-update", { detail: { key, state: payload.toUpperCase() } }));
      return;
    }

    /* ── Extract numeric payload ── */
    let val = parseFloat(payload);
    if (isNaN(val)) {
      try {
        const obj = JSON.parse(payload);
        if (obj.value !== undefined) val = parseFloat(obj.value);
        else if (obj.val !== undefined) val = parseFloat(obj.val);
        else if (obj.state !== undefined) val = parseFloat(obj.state);
      } catch (e) {}
    }

    /* ── SHT31 Sensor Data (sht-{x}/sensor/{metric}/state) ── */
    if (parts.length >= 4 && parts[1] === "sensor" && parts[parts.length - 1] === "state") {
      const rawNode = parts[0];
      const node    = APP_CONFIG.MQTT.SHT_ALIAS?.[rawNode] || rawNode;
      const metric  = parts[2].toLowerCase();

      if (node in APP_CONFIG.MQTT.SHT_NODES && !isNaN(val)) {
        window.liveData.status.nodes[node] = "online";
        const leg = APP_CONFIG.MQTT.SHT_NODES[node]?.legacy ? `sht-${APP_CONFIG.MQTT.SHT_NODES[node].legacy.toLowerCase()}` : null;
        if (leg) window.liveData.status.nodes[leg] = "online";

        let prop = null;
        if (metric === "temperature" || metric === "temp" || (metric.includes("temp") && !metric.includes("chip") && !metric.includes("raw"))) {
          prop = "temperature";
        } else if (metric === "humidity" || metric === "hum" || (metric.includes("hum") && !metric.includes("raw"))) {
          prop = "humidity";
        }

        if (prop) {
          window.liveData.sht[node][prop] = val;
          window.liveData.sht[node].lastSeen = Date.now();
          if (leg && window.liveData.sht[leg]) {
            window.liveData.sht[leg][prop] = val;
            window.liveData.sht[leg].lastSeen = Date.now();
          }
          scheduleLastSeenSave();
          updateDom(node, prop);
        }
        return;
      }

      /* ── NNZN RS485 Data (nnzn-weather/sensor/{tag}_{key}/state) ── */
      if (node === "nnzn-weather" && !isNaN(val)) {
        window.liveData.status.nnzn = "online";
        const sensorKey = parts[2];
        if (sensorKey in APP_CONFIG.MQTT.NNZN_SENSORS) {
          window.liveData.nnzn[sensorKey].value    = val;
          window.liveData.nnzn[sensorKey].lastSeen = Date.now();
          scheduleLastSeenSave();
          updateDom(null, sensorKey);
        }
      }
    }
  }
}

// ─── Smartroom Actuator Control Helper (AC & Lamp — Exact Smartroom Parity) ──
window.SmartroomControl = {
  _apiSyncTimer: null,
  _lastApiStateTs: 0,

  fanToNumber(fan) {
    if (typeof fan === "number" && !isNaN(fan)) return Math.max(1, Math.min(4, Math.round(fan)));
    const s = String(fan || "").toLowerCase();
    if (s === "quiet" || s === "low" || s === "1") return 1;
    if (s === "med" || s === "medium" || s === "2") return 2;
    if (s === "high" || s === "3") return 3;
    if (s === "auto" || s === "4") return 4;
    return 2;
  },
  numberToFanLabel(n) {
    const num = parseInt(n, 10);
    if (num === 1) return "low";
    if (num === 2) return "med";
    if (num === 3) return "high";
    if (num === 4) return "auto";
    return "med";
  },
  isWsConnected() {
    return !!(window.mqttManager && window.mqttManager.isConnected);
  },
  isApiConnected() {
    return window.liveData?.status?.smartroomApiConnected === true;
  },
  isConnected() {
    return this.isWsConnected() || this.isApiConnected();
  },
  _canUseHttpApi() {
    return typeof window !== "undefined" &&
      window.location &&
      (window.location.protocol === "http:" || window.location.protocol === "https:") &&
      window.liveData?.status?.smartroomApiConnected !== false;
  },
  async _postApi(apiPath, payload) {
    try {
      const res = await fetch(apiPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (res.status === 404 || res.status === 405) {
        window.liveData.status.smartroomApiConnected = false;
        return false;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.status === "error") {
        window.dispatchEvent(new CustomEvent("bems:smartroom-control-error", {
          detail: { apiPath, message: data.message || `HTTP ${res.status}` }
        }));
        return false;
      }
      window.liveData.status.smartroomApiConnected = true;
      if (data.ac) {
        Object.assign(window.liveData.smartroom.ac, data.ac);
        window.dispatchEvent(new CustomEvent("bems:smartroom-ac-update", {
          detail: { topic: "api/ac/control", data: window.liveData.smartroom.ac }
        }));
      }
      if (data.lamp) {
        Object.assign(window.liveData.smartroom.lamp, data.lamp);
        window.dispatchEvent(new CustomEvent("bems:smartroom-lamp-update", {
          detail: { topic: "api/lamp/control", data: window.liveData.smartroom.lamp }
        }));
      }
      return true;
    } catch (e) {
      console.warn(`[SmartroomControl] HTTP API error (${apiPath}):`, e);
      return false;
    }
  },
  _send(topic, payloadObj, apiPath, preModePromise = null) {
    if (this.isWsConnected()) {
      return window.mqttManager.publish(topic, payloadObj, { qos: 1, retain: false });
    }
    if (this._canUseHttpApi()) {
      const run = () => this._postApi(apiPath, payloadObj);
      if (preModePromise && typeof preModePromise.then === "function") {
        preModePromise.then(run);
      } else {
        run();
      }
      return true;
    }
    return false;
  },
  async syncFromBackendApi() {
    if (typeof window === "undefined" || !window.location || !window.location.protocol.startsWith("http")) return;
    if (window.liveData?.status?.smartroomApiConnected === false) return;
    try {
      const res = await fetch("/api/smartroom/state", { cache: "no-store" });
      if (res.status === 404 || res.status === 405) {
        window.liveData.status.smartroomApiConnected = false;
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      const wasApi = window.liveData.status.smartroomApiConnected;
      window.liveData.status.smartroomApiConnected = !!data.mqtt_connected;
      if (wasApi !== window.liveData.status.smartroomApiConnected) {
        window.dispatchEvent(new CustomEvent("bems:mqtt-status", { detail: { broker: window.liveData.status.broker, api: window.liveData.status.smartroomApiConnected } }));
      }
      const sr = data.smartroom;
      if (!sr || this.isWsConnected()) return;
      if (sr.ac && sr.ac.lastSeen) {
        Object.assign(window.liveData.smartroom.ac, sr.ac);
        window.dispatchEvent(new CustomEvent("bems:smartroom-ac-update", { detail: { topic: "api/smartroom/state", data: window.liveData.smartroom.ac } }));
      }
      if (sr.lamp && sr.lamp.lastSeen) {
        Object.assign(window.liveData.smartroom.lamp, sr.lamp);
        window.dispatchEvent(new CustomEvent("bems:smartroom-lamp-update", { detail: { topic: "api/smartroom/state", data: window.liveData.smartroom.lamp } }));
      }
      if (sr.camera && sr.camera.lastSeen && window.liveData.camera) {
        Object.assign(window.liveData.camera, sr.camera);
      }
      if (sr.relays) {
        Object.assign(window.liveData.smartroom.relays, sr.relays);
      }
    } catch (e) {
      // Backend server.py might not be running (e.g. static npx serve)
    }
  },
  startBackendSync() {
    if (this._apiSyncTimer) return;
    this.syncFromBackendApi();
    this._apiSyncTimer = setInterval(() => {
      if (!this.isWsConnected()) this.syncFromBackendApi();
    }, 3500);
  },

  setAcMode(mode = "MANUAL", opts = {}) {
    const m = String(mode || "MANUAL").toUpperCase();
    const ac = window.liveData.smartroom.ac;
    if (!opts.force && ac._modeSynced && ac.ac_mode === m) {
      return Promise.resolve(true);
    }
    ac.ac_mode = m;
    ac._modeSynced = true;
    window.dispatchEvent(new CustomEvent("bems:smartroom-ac-update", { detail: { topic: "smartroom/ac/mode", data: ac } }));
    if (this.isWsConnected()) {
      const ok = window.mqttManager.publish("smartroom/ac/mode", { mode: m }, { qos: 1, retain: false });
      return ok ? Promise.resolve(true) : false;
    }
    if (this._canUseHttpApi()) {
      return this._postApi("/api/ac/mode", { mode: m });
    }
    return false;
  },
  _ensureAcManual(opts = {}) {
    if (opts.ensureManual === false) return null;
    const ac = window.liveData.smartroom.ac;
    if (ac._modeSynced && ac.ac_mode === "MANUAL") return null;
    return this.setAcMode("MANUAL");
  },
  _buildAcSnapshot(opts = {}) {
    const ac = window.liveData.smartroom.ac;
    const temp = Math.max(16, Math.min(30, Math.round(parseFloat(opts.temperature ?? ac.ac_temp ?? 24))));
    const fan = this.fanToNumber(opts.fan ?? opts.fan_speed ?? ac.fan_speed ?? 2);
    const setRh = Math.max(30, Math.min(80, Math.round(parseFloat(opts.set_rh ?? ac.set_rh ?? 50))));
    const mode = String(opts.mode ?? ac.ac_fan_mode ?? "COOL").toUpperCase();
    const isOn = opts.power !== undefined ? !!opts.power : (ac.ac_state === "ON");
    return { temp, fan, setRh, mode, isOn, stateStr: isOn ? "ON" : "OFF" };
  },
  sendAcPower(on, opts = {}) {
    const ac = window.liveData.smartroom.ac;
    const snap = this._buildAcSnapshot({ ...opts, power: !!on });
    const cmd = on ? "POWER_ON" : "POWER_OFF";
    const preMode = this._ensureAcManual(opts);
    const payload = {
      command: cmd,
      action: cmd,
      temperature: snap.temp,
      fan_speed: snap.fan,
      set_rh: snap.setRh,
      mode: snap.mode,
      ac_state: snap.stateStr,
      power: snap.stateStr,
      source: opts.source || "dashboard"
    };
    ac.ac_state = snap.stateStr;
    ac.ac_temp = snap.temp;
    ac.fan_speed = snap.fan;
    ac.set_rh = snap.setRh;
    ac.ac_fan_mode = snap.mode;
    ac.lastSeen = Date.now();
    window.dispatchEvent(new CustomEvent("bems:smartroom-ac-update", { detail: { topic: "smartroom/ac/control", data: ac } }));
    return !!this._send("smartroom/ac/control", payload, "/api/ac/control", preMode);
  },
  sendAcSettings(opts = {}) {
    // esp.cpp forces acState=true on SET, so route power===false to POWER_OFF
    if (opts.power === false) {
      return this.sendAcPower(false, opts);
    }
    const ac = window.liveData.smartroom.ac;
    const snap = this._buildAcSnapshot({ ...opts, power: true });
    const preMode = this._ensureAcManual(opts);
    const payload = {
      command: "SET",
      action: "SET",
      temperature: snap.temp,
      set_rh: snap.setRh,
      fan_speed: snap.fan,
      mode: snap.mode,
      ac_state: "ON",
      power: "ON",
      source: opts.source || "dashboard"
    };
    ac.ac_state = "ON";
    ac.ac_temp = snap.temp;
    ac.fan_speed = snap.fan;
    ac.set_rh = snap.setRh;
    ac.ac_fan_mode = snap.mode;
    ac.lastSeen = Date.now();
    window.dispatchEvent(new CustomEvent("bems:smartroom-ac-update", { detail: { topic: "smartroom/ac/control", data: ac } }));
    return !!this._send("smartroom/ac/control", payload, "/api/ac/control", preMode);
  },
  sendAcAction(actionCmd, opts = {}) {
    const cmd = String(actionCmd || "").toUpperCase();
    const ac = window.liveData.smartroom.ac;
    const snap = this._buildAcSnapshot(opts);
    let nextTemp = snap.temp;
    let nextMode = snap.mode;
    let nextState = "ON";
    if (cmd === "POWER_OFF") nextState = "OFF";
    else if (cmd === "TEMP_UP") nextTemp = Math.min(30, nextTemp + 1);
    else if (cmd === "TEMP_DOWN") nextTemp = Math.max(16, nextTemp - 1);
    else if (cmd === "MODE_COOL") nextMode = "COOL";
    else if (cmd === "MODE_HEAT") nextMode = "HEAT";
    else if (cmd === "MODE_DRY") nextMode = "DRY";
    else if (cmd === "MODE_FAN") nextMode = "FAN";
    else if (cmd === "MODE_AUTO") nextMode = "AUTO";
    else if (cmd === "SWING_TOGGLE") ac.swing = !ac.swing;
    else if (cmd === "TURBO") { ac.turbo = !ac.turbo; ac.econo = false; }
    else if (cmd === "ECONO") { ac.econo = !ac.econo; ac.turbo = false; }

    const preMode = this._ensureAcManual(opts);
    const payload = {
      command: cmd,
      action: cmd,
      temperature: nextTemp,
      fan_speed: snap.fan,
      set_rh: snap.setRh,
      mode: nextMode,
      ac_state: nextState,
      power: nextState,
      source: opts.source || "dashboard"
    };
    ac.ac_state = nextState;
    ac.ac_temp = nextTemp;
    ac.fan_speed = snap.fan;
    ac.set_rh = snap.setRh;
    ac.ac_fan_mode = nextMode;
    ac.lastSeen = Date.now();
    window.dispatchEvent(new CustomEvent("bems:smartroom-ac-update", { detail: { topic: "smartroom/ac/control", data: ac } }));
    return !!this._send("smartroom/ac/control", payload, "/api/ac/control", preMode);
  },
  setLampMode(mode = "MANUAL", opts = {}) {
    const m = String(mode || "MANUAL").toUpperCase();
    const lamp = window.liveData.smartroom.lamp;
    if (!opts.force && lamp._modeSynced && lamp.mode === m) {
      return Promise.resolve(true);
    }
    lamp.mode = m;
    lamp._modeSynced = true;
    window.dispatchEvent(new CustomEvent("bems:smartroom-lamp-update", { detail: { topic: "smartroom/lamp/mode", data: lamp } }));
    if (this.isWsConnected()) {
      const ok = window.mqttManager.publish("smartroom/lamp/mode", { mode: m }, { qos: 1, retain: false });
      return ok ? Promise.resolve(true) : false;
    }
    if (this._canUseHttpApi()) {
      return this._postApi("/api/lamp/mode", { mode: m });
    }
    return false;
  },
  _ensureLampManual(opts = {}) {
    if (opts.ensureManual === false) return null;
    const lamp = window.liveData.smartroom.lamp;
    if (lamp._modeSynced && lamp.mode === "MANUAL") return null;
    return this.setLampMode("MANUAL");
  },
  sendLampBrightness(b1, b2, opts = {}) {
    const lamp = window.liveData.smartroom.lamp;
    const v1 = Math.max(0, Math.min(100, Math.round(parseFloat(b1) || 0)));
    const v2 = Math.max(0, Math.min(100, Math.round(parseFloat(b2) || 0)));
    const preMode = this._ensureLampManual(opts);
    const payload = {
      brightness1: v1,
      brightness2: v2,
      source: opts.source || "dashboard"
    };
    lamp.brightness1 = v1;
    lamp.brightness2 = v2;
    lamp.lastSeen = Date.now();
    window.dispatchEvent(new CustomEvent("bems:smartroom-lamp-update", { detail: { topic: "smartroom/lamp/control", data: lamp } }));
    return !!this._send("smartroom/lamp/control", payload, "/api/lamp/control", preMode);
  }
};

// ─── Initialize MQTT when Page Is Ready ──────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  loadLastSeenCache();
  updateDom(null, "init");
  fetchBackendLastSeen();
  window.mqttManager = new MqttManager();
  window.MqttClient = window.mqttManager;
  window.mqttManager.connect();
  window.SmartroomControl.startBackendSync();
  // Periodically re-evaluate offline status and refresh last-seen labels
  setInterval(() => updateDom(null, "tick"), 15000);
});
