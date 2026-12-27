/**
 * BEMS Dashboard — Operating & Experiment Mode Service
 * Manages integrated AC and Lighting control across 4 strategies:
 * 1. Manual Control (Direct adjustment of AC Setpoint, Fan, Swing, and 2-Zone PWM Lighting Dimming)
 * 2. Adaptive Control (Automatic closed-loop PMV thermal comfort & Lux Daylight Harvesting)
 * 3. Scheduling Operation (Class/lab time schedules and occupancy auto-off)
 * 4. Machine Learning & AI Optimization (MOPSO, MOGA/NSGA-II, Deep RL, LSTM-MPC, Fuzzy Logic)
 */

(function () {
  "use strict";

  const TARIF_KWH = 1500;
  const API_URL = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_URL) || "https://iotlab-uns.com/api_energy.php";
  const API_KEY = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_KEY) || "iotlab_smartroom_2024";

  // Primary State
  const state = {
    activeMode: "manual", // manual | adaptive | scheduling | ml
    acFeedbackLockUntil: 0,
    lampFeedbackLockUntil: 0,
    lastAdaptiveCmd: null,
    ac: {
      power: true,
      setpoint: 24,
      fan: "med",
      mode: "cool",
      swing: false,
      turbo: false,
      econo: false,
      status: "running"
    },
    lighting: {
      power: true,
      zone1: 55, // %
      zone2: 70, // %
      lastNonZero1: 55,
      lastNonZero2: 70,
      preset: "custom"
    },
    adaptive: {
      pmvMin: -0.5,
      pmvMax: +0.5,
      targetLux: 480,
      deadband: 0.5,
      daylightHarvesting: true,
      occupancyPriority: "balanced"
    },
    scheduling: {
      activeProfile: "weekday-class",
      autoOffDelay: 15, // minutes
      preCoolMinutes: 20,
      isOccupied: true
    },
    ml: {
      algorithm: "mopso", // mopso | moga | rl | lstm_mpc | fuzzy
      tradeoffAlpha: 0.55, // 0 = Comfort priority, 1 = Energy savings priority
      population: 40,
      iterations: 50,
      isOptimizing: false,
      progress: 0,
      lastRunResults: {
        recommendedSetpoint: 24.8,
        recommendedFan: "Auto",
        recommendedZone1: 38,
        recommendedZone2: 72,
        energySavingsPct: 23.4,
        predictedPmv: +0.12,
        predictedPpd: 5.4,
        comfortIndex: "Class A (Very Comfortable)",
        convergenceGen: 36,
        objectiveValue: 0.184
      }
    },
    liveTelemetry: {
      indoorTemp: 24.2,
      indoorHum: 62.5,
      avgLux: 468,
      outdoorLux: 1420,
      acPowerKw: 1.25,
      lampPowerW: 165,
      totalPowerKw: 1.415,
      personCount: 3
    },
    auditLog: [
      { id: 1, time: "23:40:12", mode: "Manual", target: "AC Setpoint", value: "24.0 °C", status: "Executed (MQTT OK)" },
      { id: 2, time: "23:35:45", mode: "Adaptive", target: "Lighting Z1", value: "55% PWM", status: "Auto Trim (Daylight)" },
      { id: 3, time: "23:15:00", mode: "MOPSO AI", target: "Optimized Policy", value: "Tset: 24.8°C / Z1: 38%", status: "Deployed to Edge" },
      { id: 4, time: "22:50:18", mode: "Scheduling", target: "Occupancy Gate", value: "3 People Detected", status: "Active Class" }
    ],
    scheduleEntries: [
      { id: 1, name: "Pre-Cooling",           start: "07:30", end: "08:00", days: "Mon–Fri",   acPower: "on",  acSp: 24.0, acFan: "high",  z1: 0,  z2: 0  },
      { id: 2, name: "Lecture & Lab Session", start: "08:00", end: "12:00", days: "Mon–Fri",   acPower: "on",  acSp: 24.0, acFan: "auto",  z1: 55, z2: 70 },
      { id: 3, name: "Lunch Break",           start: "12:00", end: "13:00", days: "Mon–Fri",   acPower: "on",  acSp: 26.5, acFan: "low",   z1: 20, z2: 30 },
      { id: 4, name: "Afternoon Research",    start: "13:00", end: "17:00", days: "Mon–Fri",   acPower: "on",  acSp: 24.5, acFan: "auto",  z1: 40, z2: 75 },
      { id: 5, name: "Night Standby",         start: "17:00", end: "07:30", days: "Every Day", acPower: "off", acSp: 26.5, acFan: "quiet", z1: 0,  z2: 0  }
    ],
    scheduleIdCounter: 6
  };

  const charts = {
    response: null,
    pareto: null
  };

  // Formatters
  function fmt(val, dec = 1) {
    const n = parseFloat(val);
    if (!Number.isFinite(n)) return "--";
    return n.toLocaleString("id-ID", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }

  function setEl(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  // Dark Tooltip
  const darkTooltip = {
    backgroundColor: "rgba(15, 23, 42, 0.94)",
    titleColor: "#f8fafc",
    bodyColor: "#cbd5e1",
    borderColor: "rgba(51, 65, 85, 0.6)",
    borderWidth: 1,
    padding: 10,
    cornerRadius: 8,
    usePointStyle: true
  };

  const SCHED_STORAGE_KEY = "bems_schedules_v1";
  const EXP_STATE_STORAGE_KEY = "bems_experiment_state_v1";
  let adaptiveTimer = null;
  let scheduleTimer = null;
  let lastAppliedScheduleKey = null;
  let _expSaveTimer = null;

  function loadStoredExperimentState() {
    try {
      const raw = localStorage.getItem(EXP_STATE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch (e) {}
    return null;
  }

  function saveExperimentState(extra = {}) {
    const payload = {
      activeMode: state.activeMode,
      mlAlgorithm: state.ml.algorithm,
      mlAlpha: state.ml.tradeoffAlpha,
      scheduleEntries: state.scheduleEntries,
      updatedAt: new Date().toISOString(),
      ...extra
    };
    try {
      localStorage.setItem(EXP_STATE_STORAGE_KEY, JSON.stringify(payload));
    } catch (e) {}

    if (typeof window !== "undefined" && window.location && /^https?:/.test(window.location.protocol)) {
      if (_expSaveTimer) clearTimeout(_expSaveTimer);
      _expSaveTimer = setTimeout(() => {
        fetch("/api/experiment/state", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        }).catch(() => {});
      }, 200);
    }
  }

  async function syncBackendExperimentState() {
    if (typeof window === "undefined" || !window.location || !/^https?:/.test(window.location.protocol)) return;
    try {
      const res = await fetch("/api/experiment/state", { cache: "no-store" });
      if (!res.ok) return;
      const json = await res.json();
      const remote = json?.state;
      if (!remote || typeof remote !== "object") return;

      if (Array.isArray(remote.scheduleEntries) && remote.scheduleEntries.length > 0) {
        state.scheduleEntries = remote.scheduleEntries;
        state.scheduleIdCounter = Math.max(...remote.scheduleEntries.map(s => Number(s.id) || 0), 0) + 1;
        try { localStorage.setItem(SCHED_STORAGE_KEY, JSON.stringify(state.scheduleEntries)); } catch (e) {}
        renderScheduleTable();
      }

      if (remote.mlAlgorithm && algorithms[remote.mlAlgorithm] && remote.mlAlgorithm !== state.ml.algorithm) {
        setMlAlgorithm(remote.mlAlgorithm, false);
      }
      if (remote.mlAlpha !== undefined && remote.mlAlpha !== null && !isNaN(parseFloat(remote.mlAlpha))) {
        setMlAlpha(remote.mlAlpha, false);
      }
      if (remote.activeMode && ["manual", "adaptive", "scheduling", "ml"].includes(remote.activeMode) && remote.activeMode !== state.activeMode) {
        setMode(remote.activeMode, false, false);
      }
    } catch (e) {}
  }

  function loadStoredSchedules() {
    try {
      const raw = localStorage.getItem(SCHED_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          state.scheduleEntries = parsed;
          state.scheduleIdCounter = Math.max(...parsed.map(s => Number(s.id) || 0), 0) + 1;
        }
      }
    } catch (e) {}
  }

  function saveStoredSchedules() {
    try {
      localStorage.setItem(SCHED_STORAGE_KEY, JSON.stringify(state.scheduleEntries));
    } catch (e) {}
    saveExperimentState();
  }

  function getLiveContext() {
    const sht = window.liveData?.sht || {};
    const nnzn = window.liveData?.nnzn || {};
    const cam = window.liveData?.camera || {};
    const srAc = window.liveData?.smartroom?.ac || {};

    const temps = [];
    const hums = [];
    Object.values(sht).forEach(n => {
      if (n && n.temperature !== null && !isNaN(n.temperature)) temps.push(parseFloat(n.temperature));
      if (n && n.humidity !== null && !isNaN(n.humidity)) hums.push(parseFloat(n.humidity));
    });

    const tIndoor = temps.length
      ? temps.reduce((a, b) => a + b, 0) / temps.length
      : (srAc.temperature !== null && srAc.temperature !== undefined ? parseFloat(srAc.temperature) : state.liveTelemetry.indoorTemp);
    const rhIndoor = hums.length
      ? hums.reduce((a, b) => a + b, 0) / hums.length
      : (srAc.humidity !== null && srAc.humidity !== undefined ? parseFloat(srAc.humidity) : state.liveTelemetry.indoorHum);
    const tOutdoor = nnzn.th_out_temperature?.value !== null && nnzn.th_out_temperature?.value !== undefined
      ? parseFloat(nnzn.th_out_temperature.value)
      : 32.0;
    const luxOutdoor = nnzn.lx_out_lux?.value !== null && nnzn.lx_out_lux?.value !== undefined
      ? parseFloat(nnzn.lx_out_lux.value)
      : state.liveTelemetry.outdoorLux;
    const headcount = cam.lastSeen ? Number(cam.person_count ?? 0) : state.liveTelemetry.personCount;

    return { tIndoor, rhIndoor, tOutdoor, luxOutdoor, headcount, noPersonElapsed: Number(cam.no_person_elapsed ?? 0) };
  }

  // ── Mode Switcher ─────────────────────────────────────────────────────────────
  function setMode(mode, shouldPublish = true, persist = true) {
    if (!["manual", "adaptive", "scheduling", "ml"].includes(mode)) return;
    state.activeMode = mode;
    if (persist) saveExperimentState();

    // Clear timers from previous automatic mode
    if (adaptiveTimer) { clearInterval(adaptiveTimer); adaptiveTimer = null; }
    if (scheduleTimer) { clearInterval(scheduleTimer); scheduleTimer = null; }

    // Update active tab buttons
    document.querySelectorAll(".mode-tab-btn").forEach(btn => {
      const btnMode = btn.getAttribute("data-mode");
      if (btnMode === mode) {
        btn.className = "mode-tab-btn px-4 py-2.5 rounded-xl font-bold text-xs flex items-center gap-2 transition-all bg-white text-teal-900 shadow-sm border border-teal-200/90";
      } else {
        btn.className = "mode-tab-btn px-4 py-2.5 rounded-xl font-semibold text-xs flex items-center gap-2 transition-all text-slate-500 hover:text-slate-800 hover:bg-white/60";
      }
    });

    // Show/Hide Mode-Specific Configuration Panes
    const panes = ["manual-pane", "adaptive-pane", "scheduling-pane", "ml-pane"];
    panes.forEach(paneId => {
      const pane = document.getElementById(paneId);
      if (pane) {
        if (paneId === `${mode}-pane`) {
          pane.classList.remove("hidden");
        } else {
          pane.classList.add("hidden");
        }
      }
    });

    // Update Mode Status Badges
    const badgeMap = {
      manual: { text: "Manual Control Active", cls: "bg-teal-50 text-teal-800 border-teal-200" },
      adaptive: { text: "Adaptive Comfort Loop Active", cls: "bg-teal-50 text-teal-800 border-teal-200" },
      scheduling: { text: "Scheduled Policy Active", cls: "bg-slate-50 text-slate-800 border-slate-200" },
      ml: { text: `${state.ml.algorithm.toUpperCase()} AI Optimization Active`, cls: "bg-slate-50 text-slate-800 border-slate-200" }
    };
    const cur = badgeMap[mode];
    const topBadge = document.getElementById("active-mode-badge");
    if (topBadge && cur) {
      topBadge.innerHTML = `<span class="w-2 h-2 rounded-full bg-current"></span> ${cur.text}`;
      topBadge.className = `px-3 py-1 rounded-full text-xs font-bold font-mono border inline-flex items-center gap-2 ${cur.cls}`;
    }

    // Show/Hide manual actuator console (shown only in Manual mode)
    const actuatorConsole = document.getElementById("manual-actuator-console");
    if (actuatorConsole) {
      if (mode === "manual") {
        actuatorConsole.classList.remove("hidden");
      } else {
        actuatorConsole.classList.add("hidden");
      }
    }

    if (shouldPublish && window.SmartroomControl) {
      const targetMode = mode === "adaptive" ? "ADAPTIVE" : "MANUAL";
      const okAc = !!window.SmartroomControl.setAcMode(targetMode, { force: true });
      const okLamp = !!window.SmartroomControl.setLampMode(targetMode, { force: true });
      addAuditLog(mode.toUpperCase(), "Strategy Switch", `Mode ${targetMode} (${okAc && okLamp ? "MQTT OK" : "MQTT Offline"})`, okAc && okLamp);
    }

    if (mode === "adaptive") {
      state.lastAdaptiveCmd = null;
      runAdaptiveCycle(shouldPublish, shouldPublish);
      adaptiveTimer = setInterval(() => runAdaptiveCycle(true, false), 30000);
    } else if (mode === "scheduling") {
      lastAppliedScheduleKey = null;
      renderScheduleTable();
      evaluateScheduleNow(shouldPublish, false);
      scheduleTimer = setInterval(() => evaluateScheduleNow(true, false), 30000);
    } else if (mode === "ml" && shouldPublish) {
      addAuditLog("AI ENGINE", "Strategy Switch", `Opened ${state.ml.algorithm.toUpperCase()} optimization mode`, true);
    }
    updateSimulationChart();
  }

  // ── Mode 2: Adaptive Closed-Loop Runner ───────────────────────────────────────
  function runAdaptiveCycle(shouldPublish = false, force = false) {
    if (!window.BemsOptEngine || typeof window.BemsOptEngine.computeAdaptiveStep !== "function") return;
    const ctx = getLiveContext();
    const res = window.BemsOptEngine.computeAdaptiveStep(ctx, {
      targetLux: state.adaptive.targetLux,
      pmvMin: state.adaptive.pmvMin,
      pmvMax: state.adaptive.pmvMax,
      currentSetpoint: state.ac.setpoint,
      respectOccupancy: true
    });

    setEl("adaptive-live-pmv", `${res.pmv >= 0 ? "+" : ""}${res.pmv.toFixed(2)} PMV (${res.ppd.toFixed(1)}%)`);
    setEl("adaptive-live-lux", `${res.pwmZ1}% / ${res.pwmZ2}% (${res.deskLux} Lux)`);
    setEl("adaptive-live-occ", `${ctx.headcount} People`);
    setEl("adaptive-live-reason", res.reason);
    setEl("adaptive-live-cmd", `AC ${res.acPower ? res.tset + "°C" : "OFF"} · Z1 ${res.pwmZ1}% · Z2 ${res.pwmZ2}%`);

    if (shouldPublish) {
      if (!window.SmartroomControl) return;
      const prev = state.lastAdaptiveCmd || {};
      const acChanged = force ||
        prev.acPower !== res.acPower ||
        prev.tset !== res.tset ||
        prev.fan !== res.fan;
      const lampChanged = force ||
        prev.pwmZ1 !== res.pwmZ1 ||
        prev.pwmZ2 !== res.pwmZ2;

      if (!acChanged && !lampChanged) return;

      window.SmartroomControl.setAcMode("ADAPTIVE");
      window.SmartroomControl.setLampMode("ADAPTIVE");

      let okAc = true;
      let okLamp = true;
      if (acChanged) {
        okAc = res.acPower
          ? window.SmartroomControl.sendAcSettings({
              temperature: res.tset,
              fan: res.fan,
              mode: "COOL",
              power: true,
              source: "adaptive",
              ensureManual: false
            })
          : window.SmartroomControl.sendAcPower(false, {
              temperature: res.tset,
              fan: res.fan,
              mode: "COOL",
              source: "adaptive",
              ensureManual: false
            });
      }
      if (lampChanged) {
        okLamp = window.SmartroomControl.sendLampBrightness(res.pwmZ1, res.pwmZ2, {
          source: "adaptive",
          ensureManual: false
        });
      }

      const ok = okAc && okLamp;
      if (ok) {
        state.lastAdaptiveCmd = {
          acPower: res.acPower,
          tset: res.tset,
          fan: res.fan,
          pwmZ1: res.pwmZ1,
          pwmZ2: res.pwmZ2
        };
      }
      addAuditLog("ADAPTIVE", "Closed-Loop Step", `AC ${res.acPower ? res.tset + "°C" : "OFF"} · Z1 ${res.pwmZ1}% · Z2 ${res.pwmZ2}% (PMV ${res.pmv})`, ok);
      if (ok && force) showToast(`Adaptive cycle executed: AC ${res.acPower ? res.tset + "°C" : "OFF"}, Z1 ${res.pwmZ1}%, Z2 ${res.pwmZ2}%`, "success");
      else if (!ok) showToast("MQTT is not connected to the broker!", "error");
    }
  }

  // ── Mode 3: Scheduled Operation Runner ────────────────────────────────────────
  function getWibClock() {
    const now = new Date();
    const wibStr = now.toLocaleString("en-GB", { timeZone: "Asia/Jakarta", hour12: false });
    // Format "DD/MM/YYYY, HH:MM:SS"
    const timePart = wibStr.split(", ")[1] || "00:00:00";
    const [hh, mm] = timePart.split(":").map(Number);
    const dayStr = now.toLocaleDateString("en-US", { timeZone: "Asia/Jakarta", weekday: "short" });
    const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return { minutes: (hh * 60) + mm, hhmm: `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`, dow: dayMap[dayStr] ?? now.getDay() };
  }

  function parseHm(hm) {
    const [h, m] = String(hm || "00:00").split(":").map(Number);
    return (h * 60) + m;
  }

  let editingScheduleId = null;

  function normalizeDaysLabel(daysLabel) {
    const map = {
      "Senin–Jumat": "Mon–Fri",
      "Senin–Sabtu": "Mon–Sat",
      "Setiap Hari": "Every Day",
      "Sabtu–Minggu": "Sat–Sun",
    };
    return map[daysLabel] || daysLabel || "Mon–Fri";
  }

  function isDayMatch(daysLabel, dow) {
    const d = normalizeDaysLabel(daysLabel);
    if (d === "Every Day" || d === "Custom") return true;
    if (d === "Mon–Fri") return dow >= 1 && dow <= 5;
    if (d === "Mon–Sat") return dow >= 1 && dow <= 6;
    if (d === "Sat–Sun") return dow === 0 || dow === 6;
    return true;
  }

  function isScheduleActiveNow(entry, clock) {
    if (!isDayMatch(entry.days, clock.dow)) return false;
    const s = parseHm(entry.start);
    const e = parseHm(entry.end);
    if (s <= e) return clock.minutes >= s && clock.minutes < e;
    return clock.minutes >= s || clock.minutes < e; // overnight e.g. 17:00 - 07:30
  }

  function renderScheduleTable() {
    const tbody = document.getElementById("sched-table-body");
    if (!tbody) return;
    const clock = getWibClock();

    tbody.innerHTML = state.scheduleEntries.map(entry => {
      const active = isScheduleActiveNow(entry, clock);
      const isEditing = editingScheduleId === entry.id;
      const rowCls = isEditing
        ? "bg-teal-50/70"
        : (active ? "bg-slate-50/70" : "hover:bg-slate-50/80");
      const acBadge = entry.acPower === "on"
        ? `<span class="px-2 py-0.5 rounded font-mono font-bold bg-teal-50 text-teal-800 border border-teal-200">ON ${Math.round(entry.acSp)}°C</span>`
        : `<span class="px-2 py-0.5 rounded font-mono font-bold bg-slate-100 text-slate-600 border border-slate-200">OFF</span>`;
      const statusBadge = active
        ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-teal-100 text-teal-800 border border-teal-300">Active Now</span>`
        : `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-500">Scheduled</span>`;
      const displayDays = normalizeDaysLabel(entry.days);
      return `
        <tr class="${rowCls} transition-colors">
          <td class="py-2.5 px-3 font-semibold text-slate-800">${entry.name}</td>
          <td class="py-2.5 px-3 font-mono text-slate-600">${entry.start} – ${entry.end}</td>
          <td class="py-2.5 px-3 text-slate-600">${displayDays}</td>
          <td class="py-2.5 px-3">${acBadge}</td>
          <td class="py-2.5 px-3 font-mono uppercase text-slate-600">${entry.acFan}</td>
          <td class="py-2.5 px-3 font-mono font-semibold text-slate-800">${entry.z1}%</td>
          <td class="py-2.5 px-3 font-mono font-semibold text-teal-800">${entry.z2}%</td>
          <td class="py-2.5 px-3">${statusBadge}</td>
          <td class="py-2.5 px-3 text-right whitespace-nowrap space-x-1">
            <button onclick="window.ExperimentService.editScheduleEntry(${entry.id})" class="px-2 py-1 rounded bg-white hover:bg-teal-50 text-[#0f6b64] border border-teal-200 font-semibold text-[11px] cursor-pointer" title="Edit this schedule">Edit</button>
            <button onclick="window.ExperimentService.applyScheduleEntry(${entry.id})" class="px-2 py-1 rounded bg-slate-50 hover:bg-slate-100 text-slate-700 font-semibold text-[11px] cursor-pointer" title="Apply this schedule now">Run</button>
            <button onclick="window.ExperimentService.deleteScheduleEntry(${entry.id})" class="px-2 py-1 rounded bg-slate-50 hover:bg-slate-100 text-slate-700 font-semibold text-[11px] cursor-pointer" title="Delete schedule">Delete</button>
          </td>
        </tr>
      `;
    }).join("");
  }

  function readScheduleFormValues() {
    const name = (document.getElementById("sched-name")?.value || "").trim() || `Session #${state.scheduleIdCounter}`;
    const start = document.getElementById("sched-start")?.value || "08:00";
    const end = document.getElementById("sched-end")?.value || "12:00";
    const days = normalizeDaysLabel(document.getElementById("sched-days")?.value || "Mon–Fri");
    const acPower = document.getElementById("sched-ac-off")?.checked ? "off" : "on";
    const acSp = Math.max(16, Math.min(30, Math.round(parseFloat(document.getElementById("sched-ac-sp")?.value || 24))));
    const acFan = document.getElementById("sched-ac-fan")?.value || "auto";
    const z1 = Math.max(0, Math.min(100, parseInt(document.getElementById("sched-z1")?.value || 0, 10)));
    const z2 = Math.max(0, Math.min(100, parseInt(document.getElementById("sched-z2")?.value || 0, 10)));
    return { name, start, end, days, acPower, acSp, acFan, z1, z2 };
  }

  function resetScheduleFormMode() {
    editingScheduleId = null;
    const titleEl = document.getElementById("sched-form-title");
    const badgeEl = document.getElementById("sched-editing-badge");
    const submitLabel = document.getElementById("sched-submit-label");
    const cancelBtn = document.getElementById("sched-cancel-btn");
    const formCard = document.getElementById("sched-form-card");
    if (titleEl) {
      titleEl.innerHTML = `<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg> Add New Schedule`;
    }
    if (badgeEl) badgeEl.classList.add("hidden");
    if (submitLabel) submitLabel.textContent = "Add to Schedule";
    if (cancelBtn) cancelBtn.classList.add("hidden");
    if (formCard) {
      formCard.classList.remove("border-[#0f6b64]", "bg-teal-50/30");
      formCard.classList.add("border-slate-200/80", "bg-slate-50/60");
    }
  }

  function editScheduleEntry(id) {
    const entry = state.scheduleEntries.find(s => s.id === id);
    if (!entry) return;
    editingScheduleId = id;

    const setVal = (elId, val) => { const el = document.getElementById(elId); if (el) el.value = val; };
    setVal("sched-name", entry.name);
    setVal("sched-start", entry.start);
    setVal("sched-end", entry.end);
    setVal("sched-days", normalizeDaysLabel(entry.days));
    const onRadio = document.getElementById("sched-ac-on");
    const offRadio = document.getElementById("sched-ac-off");
    if (entry.acPower === "off") { if (offRadio) offRadio.checked = true; }
    else { if (onRadio) onRadio.checked = true; }
    setVal("sched-ac-sp", Math.round(entry.acSp));
    setVal("sched-ac-fan", entry.acFan || "auto");
    setVal("sched-z1", entry.z1);
    setVal("sched-z1-range", entry.z1);
    setVal("sched-z2", entry.z2);
    setVal("sched-z2-range", entry.z2);

    const titleEl = document.getElementById("sched-form-title");
    const badgeEl = document.getElementById("sched-editing-badge");
    const submitLabel = document.getElementById("sched-submit-label");
    const cancelBtn = document.getElementById("sched-cancel-btn");
    const formCard = document.getElementById("sched-form-card");
    if (titleEl) {
      titleEl.innerHTML = `<svg class="w-4 h-4 text-[#0f6b64]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/></svg> Edit Schedule`;
    }
    if (badgeEl) badgeEl.classList.remove("hidden");
    if (submitLabel) submitLabel.textContent = "Save Changes";
    if (cancelBtn) cancelBtn.classList.remove("hidden");
    if (formCard) {
      formCard.classList.remove("border-slate-200/80", "bg-slate-50/60");
      formCard.classList.add("border-[#0f6b64]", "bg-teal-50/30");
      formCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    renderScheduleTable();
  }

  function cancelEditSchedule() {
    resetScheduleFormMode();
    const nameEl = document.getElementById("sched-name");
    if (nameEl) nameEl.value = "";
    renderScheduleTable();
  }

  function saveScheduleEntry() {
    if (editingScheduleId !== null) {
      const idx = state.scheduleEntries.findIndex(s => s.id === editingScheduleId);
      if (idx !== -1) {
        const vals = readScheduleFormValues();
        state.scheduleEntries[idx] = { id: editingScheduleId, ...vals };
        saveStoredSchedules();
        resetScheduleFormMode();
        const nameEl = document.getElementById("sched-name");
        if (nameEl) nameEl.value = "";
        renderScheduleTable();
        evaluateScheduleNow(false);
        addAuditLog("SCHEDULING", "Update Schedule", `${vals.name} (${vals.start}-${vals.end}, AC ${vals.acPower.toUpperCase()} ${vals.acSp}°C, Z1 ${vals.z1}%, Z2 ${vals.z2}%)`, true);
        showToast(`Schedule "${vals.name}" has been updated and saved.`, "success");
        return;
      }
      resetScheduleFormMode();
    }
    addScheduleEntry();
  }

  function addScheduleEntry() {
    const vals = readScheduleFormValues();
    state.scheduleEntries.push({
      id: state.scheduleIdCounter++,
      ...vals
    });
    saveStoredSchedules();
    const nameEl = document.getElementById("sched-name");
    if (nameEl) nameEl.value = "";
    renderScheduleTable();
    evaluateScheduleNow(false);
    addAuditLog("SCHEDULING", "Add Schedule", `${vals.name} (${vals.start}-${vals.end}, AC ${vals.acPower.toUpperCase()} ${vals.acSp}°C, Z1 ${vals.z1}%, Z2 ${vals.z2}%)`, true);
    showToast(`Schedule "${vals.name}" has been added.`, "success");
  }

  function deleteScheduleEntry(id) {
    if (editingScheduleId === id) resetScheduleFormMode();
    state.scheduleEntries = state.scheduleEntries.filter(s => s.id !== id);
    saveStoredSchedules();
    renderScheduleTable();
    evaluateScheduleNow(false);
    showToast("Schedule deleted.", "success");
  }

  function applyScheduleEntry(id, labelPrefix = "Schedule") {
    const entry = state.scheduleEntries.find(s => s.id === id);
    if (!entry) return;
    if (!window.SmartroomControl) return;

    const acOn = entry.acPower === "on";
    const okAc = acOn
      ? window.SmartroomControl.sendAcSettings({ temperature: entry.acSp, fan: entry.acFan, mode: "COOL", power: true })
      : window.SmartroomControl.sendAcPower(false, { temperature: entry.acSp, fan: entry.acFan, mode: "COOL" });
    const okLamp = window.SmartroomControl.sendLampBrightness(entry.z1, entry.z2, { source: "dashboard" });
    const ok = okAc && okLamp;

    addAuditLog("SCHEDULING", `${labelPrefix}: ${entry.name}`, `AC ${acOn ? `ON ${entry.acSp}°C` : "OFF"} · Z1 ${entry.z1}% · Z2 ${entry.z2}%`, ok);
    if (ok) showToast(`Schedule "${entry.name}" applied to AC & Lighting.`, "success");
    else showToast("MQTT is not connected to the broker.", "error");
  }

  function evaluateScheduleNow(shouldPublish = false, force = false) {
    renderScheduleTable();
    const clock = getWibClock();
    const active = state.scheduleEntries.find(e => isScheduleActiveNow(e, clock));
    const statusEl = document.getElementById("sched-active-status");
    const vacRule = document.getElementById("sched-occupancy-rule")?.checked;
    const ctx = getLiveContext();

    if (!active) {
      if (statusEl) statusEl.textContent = `WIB ${clock.hhmm} · No active session`;
      return;
    }

    const vacantTriggered = vacRule && ctx.headcount === 0 && ctx.noPersonElapsed >= 900;
    const effectiveKey = `${active.id}:${vacantTriggered ? "vacant" : "occ"}`;

    if (statusEl) {
      statusEl.textContent = vacantTriggered
        ? `WIB ${clock.hhmm} · ${active.name} (Vacant Setback 27°C / 20%)`
        : `WIB ${clock.hhmm} · Active: ${active.name}`;
    }

    if (shouldPublish && (force || lastAppliedScheduleKey !== effectiveKey)) {
      lastAppliedScheduleKey = effectiveKey;
      if (vacantTriggered && window.SmartroomControl) {
        const okAc = window.SmartroomControl.sendAcSettings({ temperature: 27, fan: 1, mode: "COOL", power: true });
        const okLamp = window.SmartroomControl.sendLampBrightness(20, 20, { source: "dashboard" });
        addAuditLog("SCHEDULING", "Vacant Space Rule", "No occupant for >15m: AC 27°C, Lighting 20%", okAc && okLamp);
      } else {
        applyScheduleEntry(active.id, "Active Schedule");
      }
    }
  }

  // ── AC Actuator Controls ──────────────────────────────────────────────────────
  function renderAcPowerUi(on) {
    state.ac.power = !!on;
    const btnOn = document.getElementById("btn-ac-power-on");
    const btnOff = document.getElementById("btn-ac-power-off");
    const badge = document.getElementById("ac-actuator-badge");

    if (state.ac.power) {
      if (btnOn) btnOn.className = "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-[#0f6b64] text-white shadow-xs transition-all";
      if (btnOff) btnOff.className = "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-100 transition-all";
      if (badge) {
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-teal-500"></span> AC ON (Active)`;
        badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-teal-50 text-teal-800 border border-teal-200 inline-flex items-center gap-1.5";
      }
    } else {
      if (btnOn) btnOn.className = "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-100 transition-all";
      if (btnOff) btnOff.className = "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-slate-800 text-white shadow-xs transition-all";
      if (badge) {
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-slate-400"></span> AC OFF (Standby)`;
        badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 inline-flex items-center gap-1.5";
      }
    }
  }

  function setAcPower(on, shouldPublish = true) {
    state.acFeedbackLockUntil = Date.now() + 5000;
    renderAcPowerUi(on);

    if (shouldPublish) {
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendAcPower(on, { temperature: state.ac.setpoint, fan: state.ac.fan, mode: state.ac.mode })
        : false;
      addAuditLog(state.activeMode.toUpperCase(), "AC Power", on ? "POWER_ON" : "POWER_OFF", ok);
      if (!ok) showToast("MQTT is not connected to the broker. Please run bridge.py / server.py!", "error");
      else showToast(`AC ${on ? "ON" : "OFF"} command sent to Smartroom`, "success");
    }
    updateSimulationChart();
  }

  function renderAcSetpointUi(val) {
    let t = Math.round(parseFloat(val));
    if (isNaN(t)) t = 24;
    if (t < 16) t = 16;
    if (t > 30) t = 30;
    state.ac.setpoint = t;

    const slider = document.getElementById("ac-setpoint-slider");
    if (slider) slider.value = t;
    setEl("ac-setpoint-val", `${t} °C`);
    setEl("ac-setpoint-display-big", String(t));

    const delta = (t - state.liveTelemetry.indoorTemp).toFixed(1);
    const deltaEl = document.getElementById("ac-setpoint-delta");
    if (deltaEl) {
      if (Math.abs(delta) < 0.3) {
        deltaEl.textContent = "Setpoint matches actual room temperature";
        deltaEl.className = "text-xs text-teal-700 font-medium mt-1";
      } else if (delta < 0) {
        deltaEl.textContent = `Active cooling: ${Math.abs(delta)} °C below room temperature`;
        deltaEl.className = "text-xs text-teal-700 font-medium mt-1";
      } else {
        deltaEl.textContent = `Setback: +${delta} °C above room temperature`;
        deltaEl.className = "text-xs text-slate-700 font-medium mt-1";
      }
    }
    updatePendingSummary();
    updateSimulationChart();
  }

  function setAcSetpoint(val, shouldPublish = true) {
    state.acFeedbackLockUntil = Date.now() + 5000;
    if (shouldPublish) renderAcPowerUi(true);
    renderAcSetpointUi(val);
    if (shouldPublish) {
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendAcSettings({ temperature: state.ac.setpoint, fan: state.ac.fan, mode: state.ac.mode, power: true })
        : false;
      addAuditLog(state.activeMode.toUpperCase(), "AC Setpoint", `${state.ac.setpoint} °C`, ok);
      if (!ok) showToast("MQTT is not connected to the broker!", "error");
    }
  }

  function adjustAcSetpoint(step) {
    setAcSetpoint(state.ac.setpoint + step, true);
  }

  function renderAcFanUi(speed) {
    state.ac.fan = speed;
    document.querySelectorAll(".ac-fan-btn").forEach(btn => {
      if (btn.getAttribute("data-fan") === speed) {
        btn.className = "ac-fan-btn px-2.5 py-1 text-xs font-bold rounded-lg bg-teal-800 text-white shadow-2xs";
      } else {
        btn.className = "ac-fan-btn px-2.5 py-1 text-xs font-medium rounded-lg text-slate-600 bg-slate-100 hover:bg-slate-200 transition-colors";
      }
    });
    updatePendingSummary();
  }

  function setAcFan(speed, shouldPublish = true) {
    state.acFeedbackLockUntil = Date.now() + 5000;
    if (shouldPublish) renderAcPowerUi(true);
    renderAcFanUi(speed);
    if (shouldPublish) {
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendAcSettings({ temperature: state.ac.setpoint, fan: state.ac.fan, mode: state.ac.mode, power: true })
        : false;
      addAuditLog(state.activeMode.toUpperCase(), "AC Fan Speed", speed.toUpperCase(), ok);
      if (!ok) showToast("MQTT is not connected to the broker!", "error");
    }
  }

  function renderAcModeUi(acMode) {
    state.ac.mode = acMode;
    document.querySelectorAll(".ac-mode-btn").forEach(btn => {
      if (btn.getAttribute("data-mode") === acMode) {
        btn.className = "ac-mode-btn px-1.5 py-1 text-xs font-bold rounded-lg bg-teal-800 text-white shadow-2xs";
      } else {
        btn.className = "ac-mode-btn px-1.5 py-1 text-xs font-medium rounded-lg text-slate-600 bg-slate-100 hover:bg-slate-200 transition-colors";
      }
    });
    updatePendingSummary();
  }

  function setAcMode(acMode, shouldPublish = true) {
    state.acFeedbackLockUntil = Date.now() + 5000;
    if (shouldPublish) renderAcPowerUi(true);
    renderAcModeUi(acMode);
    if (shouldPublish) {
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendAcSettings({ temperature: state.ac.setpoint, fan: state.ac.fan, mode: state.ac.mode, power: true })
        : false;
      addAuditLog(state.activeMode.toUpperCase(), "AC Mode", acMode.toUpperCase(), ok);
      if (!ok) showToast("MQTT is not connected to the broker!", "error");
    }
  }

  function renderAcFeaturesUi() {
    const items = [
      { id: "btn-ac-swing", lbl: "exp-ac-swing-lbl", on: state.ac.swing, cls: "bg-[#0f6b64] text-white border-[#0f6b64]" },
      { id: "btn-ac-turbo", lbl: "exp-ac-turbo-lbl", on: state.ac.turbo, cls: "bg-[#0f6b64] text-white border-[#0f6b64]" },
      { id: "btn-ac-econo", lbl: "exp-ac-econo-lbl", on: state.ac.econo, cls: "bg-[#0f6b64] text-white border-teal-700" }
    ];
    items.forEach(it => {
      const btn = document.getElementById(it.id);
      const lbl = document.getElementById(it.lbl);
      if (lbl) lbl.textContent = it.on ? "ON" : "OFF";
      if (btn) {
        btn.className = it.on
          ? `px-3 py-1.5 rounded-lg border text-xs font-bold transition-colors cursor-pointer ${it.cls}`
          : "px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-700 transition-colors cursor-pointer";
      }
    });
  }

  function toggleAcSwing() {
    state.acFeedbackLockUntil = Date.now() + 5000;
    state.ac.swing = !state.ac.swing;
    renderAcPowerUi(true);
    renderAcFeaturesUi();
    const ok = window.SmartroomControl
      ? window.SmartroomControl.sendAcAction("SWING_TOGGLE", { temperature: state.ac.setpoint, fan: state.ac.fan, mode: state.ac.mode, power: true })
      : false;
    addAuditLog(state.activeMode.toUpperCase(), "AC Swing", "SWING_TOGGLE", ok);
    if (!ok) showToast("MQTT is not connected to the broker!", "error");
    else showToast(`Swing ${state.ac.swing ? "ON" : "OFF"} sent`, "success");
  }

  function toggleAcTurbo() {
    state.acFeedbackLockUntil = Date.now() + 5000;
    state.ac.turbo = !state.ac.turbo;
    state.ac.econo = false;
    renderAcPowerUi(true);
    renderAcFeaturesUi();
    const ok = window.SmartroomControl
      ? window.SmartroomControl.sendAcAction("TURBO", { temperature: state.ac.setpoint, fan: state.ac.fan, mode: state.ac.mode, power: true })
      : false;
    addAuditLog(state.activeMode.toUpperCase(), "AC Turbo", "TURBO", ok);
    if (!ok) showToast("MQTT is not connected to the broker!", "error");
    else showToast(`Turbo ${state.ac.turbo ? "ON" : "OFF"} sent`, "success");
  }

  function toggleAcEcono() {
    state.acFeedbackLockUntil = Date.now() + 5000;
    state.ac.econo = !state.ac.econo;
    state.ac.turbo = false;
    renderAcPowerUi(true);
    renderAcFeaturesUi();
    const ok = window.SmartroomControl
      ? window.SmartroomControl.sendAcAction("ECONO", { temperature: state.ac.setpoint, fan: state.ac.fan, mode: state.ac.mode, power: true })
      : false;
    addAuditLog(state.activeMode.toUpperCase(), "AC Econo", "ECONO", ok);
    if (!ok) showToast("MQTT is not connected to the broker!", "error");
    else showToast(`Econo ${state.ac.econo ? "ON" : "OFF"} sent`, "success");
  }

  // ── Pending Summary Bar & Apply Manual Setting ─────────────────────────────
  function updatePendingSummary() {
    const ac = state.ac;
    const lt = state.lighting;
    const setEl2 = (id, val) => { const e = document.getElementById(id); if (e) e.textContent = val; };
    setEl2("pending-ac",     `${ac.setpoint} °C`);
    setEl2("pending-fan",    ac.fan.charAt(0).toUpperCase() + ac.fan.slice(1));
    setEl2("pending-acmode", ac.mode.charAt(0).toUpperCase() + ac.mode.slice(1));
    setEl2("pending-z1",     `${lt.zone1}%`);
    setEl2("pending-z2",     `${lt.zone2}%`);
  }

  function applyManualSetting() {
    const btn = document.getElementById("btn-apply-manual");
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<svg class="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> Sending...`;
    }

    const okAc = window.SmartroomControl
      ? window.SmartroomControl.sendAcSettings({ temperature: state.ac.setpoint, fan: state.ac.fan, mode: state.ac.mode, power: state.ac.power })
      : false;
    const z1 = state.lighting.power ? state.lighting.zone1 : 0;
    const z2 = state.lighting.power ? state.lighting.zone2 : 0;
    const okLamp = window.SmartroomControl
      ? window.SmartroomControl.sendLampBrightness(z1, z2, { source: "dashboard" })
      : false;
    const allOk = okAc && okLamp;

    addAuditLog("MANUAL", "Apply Setting",
      `AC ${state.ac.power ? "ON" : "OFF"} ${state.ac.setpoint}°C | Fan: ${state.ac.fan} | Mode: ${state.ac.mode} | Z1: ${z1}% | Z2: ${z2}%`, allOk);

    setTimeout(() => {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg> Apply Setting`;
      }
      if (allOk) {
        showToast(
          `Settings applied — AC: ${state.ac.setpoint}°C (${state.ac.fan.toUpperCase()}), Z1: ${z1}%, Z2: ${z2}%`,
          "success"
        );
      } else {
        showToast("Failed to send: MQTT WebSocket connection to broker is not active.", "error");
      }
    }, 350);
  }

  // ── Lighting Actuator Controls ────────────────────────────────────────────────
  function renderLightPowerUi(on) {
    state.lighting.power = !!on;
    const btnOn = document.getElementById("btn-light-power-on");
    const btnOff = document.getElementById("btn-light-power-off");
    const badge = document.getElementById("light-actuator-badge");

    if (state.lighting.power) {
      if (btnOn) btnOn.className = "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-[#0f6b64] text-white shadow-xs transition-all";
      if (btnOff) btnOff.className = "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-100 transition-all";
      if (badge) {
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-slate-500"></span> 4 Fixtures Active (PWM Dimming)`;
        badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-slate-50 text-slate-800 border border-slate-200 inline-flex items-center gap-1.5";
      }
    } else {
      if (btnOn) btnOn.className = "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-100 transition-all";
      if (btnOff) btnOff.className = "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-slate-800 text-white shadow-xs transition-all";
      if (badge) {
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-slate-400"></span> All Fixtures Off (0%)`;
        badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 inline-flex items-center gap-1.5";
      }
    }
    updateLightingFeedback();
  }

  function setLightPower(on, shouldPublish = true) {
    state.lampFeedbackLockUntil = Date.now() + 5000;
    if (!on) {
      if (state.lighting.zone1 > 0) state.lighting.lastNonZero1 = state.lighting.zone1;
      if (state.lighting.zone2 > 0) state.lighting.lastNonZero2 = state.lighting.zone2;
      renderLightZoneUi(1, 0);
      renderLightZoneUi(2, 0);
    } else {
      const z1 = state.lighting.zone1 > 0 ? state.lighting.zone1 : (state.lighting.lastNonZero1 || 55);
      const z2 = state.lighting.zone2 > 0 ? state.lighting.zone2 : (state.lighting.lastNonZero2 || 70);
      renderLightZoneUi(1, z1);
      renderLightZoneUi(2, z2);
    }
    renderLightPowerUi(on);

    if (shouldPublish) {
      const b1 = on ? state.lighting.zone1 : 0;
      const b2 = on ? state.lighting.zone2 : 0;
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendLampBrightness(b1, b2, { source: "dashboard" })
        : false;
      addAuditLog(state.activeMode.toUpperCase(), "Master Lighting", on ? `ON (Z1: ${b1}%, Z2: ${b2}%)` : "OFF (0% / 0%)", ok);
      if (!ok) showToast("MQTT is not connected to the broker!", "error");
      else showToast(`Lights turned ${on ? "ON" : "OFF"} (${b1}% / ${b2}%)`, "success");
    }
  }

  function renderLightZoneUi(zone, val) {
    const pct = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
    if (zone === 1) {
      state.lighting.zone1 = pct;
      if (pct > 0) state.lighting.lastNonZero1 = pct;
    } else {
      state.lighting.zone2 = pct;
      if (pct > 0) state.lighting.lastNonZero2 = pct;
    }
    const slider = document.getElementById(`light-z${zone}-slider`);
    if (slider) slider.value = pct;
    setEl(`light-z${zone}-val`, `${pct}%`);
    const pwm = Math.round((pct / 100) * 255);
    setEl(`light-z${zone}-pwm`, `PWM ${pwm}/255`);
    const watts = Math.round((pct / 100) * 140);
    setEl(`light-z${zone}-watt`, `${watts} W`);
    state.lighting.power = state.lighting.zone1 > 0 || state.lighting.zone2 > 0;
    updateLightingFeedback();
    updatePendingSummary();
  }

  function setLightZone1(val, shouldPublish = true) {
    state.lampFeedbackLockUntil = Date.now() + 5000;
    renderLightZoneUi(1, val);
    renderLightPowerUi(state.lighting.zone1 > 0 || state.lighting.zone2 > 0);
    if (shouldPublish) {
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendLampBrightness(state.lighting.zone1, state.lighting.zone2, { source: "dashboard" })
        : false;
      addAuditLog(state.activeMode.toUpperCase(), "Lighting Zone 1", `${state.lighting.zone1}% (Z2: ${state.lighting.zone2}%)`, ok);
      if (!ok) showToast("MQTT is not connected to the broker!", "error");
    }
  }

  function setLightZone2(val, shouldPublish = true) {
    state.lampFeedbackLockUntil = Date.now() + 5000;
    renderLightZoneUi(2, val);
    renderLightPowerUi(state.lighting.zone1 > 0 || state.lighting.zone2 > 0);
    if (shouldPublish) {
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendLampBrightness(state.lighting.zone1, state.lighting.zone2, { source: "dashboard" })
        : false;
      addAuditLog(state.activeMode.toUpperCase(), "Lighting Zone 2", `${state.lighting.zone2}% (Z1: ${state.lighting.zone1}%)`, ok);
      if (!ok) showToast("MQTT is not connected to the broker!", "error");
    }
  }

  function applyLightPreset(preset) {
    state.lampFeedbackLockUntil = Date.now() + 5000;
    state.lighting.preset = preset;
    const presets = {
      daylight: { z1: 30, z2: 75, name: "Daylight Harvesting" },
      class: { z1: 70, z2: 75, name: "Lecture & Lab (SNI)" },
      presentation: { z1: 15, z2: 25, name: "Presentation / Projector" },
      eco: { z1: 40, z2: 40, name: "Eco Energy Saver" },
      full: { z1: 100, z2: 100, name: "Maximum (100% 280W)" }
    };
    const p = presets[preset];
    if (p) {
      renderLightZoneUi(1, p.z1);
      renderLightZoneUi(2, p.z2);
      renderLightPowerUi(true);
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendLampBrightness(p.z1, p.z2, { source: "dashboard" })
        : false;
      addAuditLog(state.activeMode.toUpperCase(), "Lighting Preset", `${p.name} (Z1: ${p.z1}%, Z2: ${p.z2}%)`, ok);
      if (!ok) showToast("MQTT is not connected to the broker!", "error");
      else showToast(`Preset "${p.name}" applied`, "success");
    }

    document.querySelectorAll(".light-preset-btn").forEach(btn => {
      if (btn.getAttribute("data-preset") === preset) {
        btn.className = "light-preset-btn px-3 py-1.5 text-xs font-bold rounded-lg bg-[#0f6b64] text-white shadow-2xs";
      } else {
        btn.className = "light-preset-btn px-3 py-1.5 text-xs font-medium rounded-lg text-slate-600 bg-slate-100 hover:bg-slate-200 transition-colors";
      }
    });
  }

  function updateLightingFeedback() {
    if (!state.lighting.power) {
      setEl("light-total-calc-w", "0 W");
      setEl("light-pred-lux", "0 Lux");
      return;
    }
    const w1 = (state.lighting.zone1 / 100) * 140;
    const w2 = (state.lighting.zone2 / 100) * 140;
    const totalW = Math.round(w1 + w2);
    setEl("light-total-calc-w", `${totalW} W`);

    // Estimated average desk lux based on dimming % and outdoor daylight contribution
    const outLux = state.liveTelemetry.outdoorLux || 1000;
    const dayFactor = Math.min(220, outLux * 0.12);
    const artFactor = (w1 + w2) * 1.55;
    const predLux = Math.round(artFactor + dayFactor);
    setEl("light-pred-lux", `${predLux} Lux`);

    const statusBadge = document.getElementById("light-pred-sni-status");
    if (statusBadge) {
      if (predLux >= 350 && predLux <= 550) {
        statusBadge.textContent = "Meets SNI (350–500 Lux)";
        statusBadge.className = "text-teal-700 font-bold";
      } else if (predLux < 350) {
        statusBadge.textContent = "Underlit (<350 Lux)";
        statusBadge.className = "text-slate-700 font-bold";
      } else {
        statusBadge.textContent = "Too Bright (>550 Lux)";
        statusBadge.className = "text-teal-700 font-bold";
      }
    }
  }

  // ── Machine Learning & AI Optimization Module ─────────────────────────────────
  const algorithms = {
    mopso: {
      name: "MOPSO (Multi-Objective Particle Swarm)",
      tag: "Swarm Intelligence",
      badgeClass: "bg-teal-50 text-teal-800 border-teal-200",
      description: "Uses a multi-objective particle swarm with an external Pareto archive to find the optimal trade-off between kWh energy consumption and ISO 7730 PPD thermal discomfort index.",
      advantages: "Fast convergence, even Pareto spread, lightweight computation on Raspberry Pi edge.",
      typicalSavings: "22% – 28%",
      hyperparams: "Particles: 40 | Archive: 50 | w=0.72 | c1=1.49 | c2=1.49"
    },
    moga: {
      name: "MOGA / NSGA-II (Genetic Algorithm)",
      tag: "Evolutionary Algorithm",
      badgeClass: "bg-teal-50 text-teal-800 border-teal-200",
      description: "Genetic algorithm based on non-dominated sorting and crowding distance. Uses binary/real chromosomes to evolve temperature setpoints and lighting dimming levels.",
      advantages: "Highly reliable at avoiding local minima in non-linear multi-variable systems.",
      typicalSavings: "20% – 26%",
      hyperparams: "Population: 50 | Generations: 60 | Crossover: 0.85 | Mutation: 0.05"
    },
    mopso_pred: {
      name: "MOPSO + Prediction (Energy, Indoor, Occupancy, Outdoor)",
      tag: "Predictive Swarm",
      badgeClass: "bg-teal-50 text-teal-800 border-teal-200",
      description: "Combines 30-minute lookahead forecasts (Energy demand, Indoor T/RH, Occupancy count, and Outdoor weather/lux) with Multi-Objective Particle Swarm Optimization for proactive control.",
      advantages: "Prevents reactive overshoot by pre-adjusting AC & lighting before peak load or occupancy shifts.",
      typicalSavings: "25% – 32%",
      hyperparams: "Particles: 48 | Iter: 44 | Inputs: Energy + Indoor + Occupancy + Outdoor (+30m)"
    },
    moga_pred: {
      name: "MOGA + Prediction (Energy, Indoor, Occupancy, Outdoor)",
      tag: "Predictive Genetic",
      badgeClass: "bg-teal-50 text-teal-800 border-teal-200",
      description: "Combines 30-minute lookahead forecasts (Energy demand, Indoor T/RH, Occupancy count, and Outdoor weather/lux) with NSGA-II evolutionary sorting for proactive Pareto setpoints.",
      advantages: "Strong global convergence with proactive comfort & energy balancing under changing loads.",
      typicalSavings: "24% – 31%",
      hyperparams: "Population: 48 | Gen: 44 | Inputs: Energy + Indoor + Occupancy + Outdoor (+30m)"
    },
    rl: {
      name: "Deep Reinforcement Learning (DDPG / PPO)",
      tag: "Neural Agent",
      badgeClass: "bg-slate-50 text-slate-800 border-slate-200",
      description: "Continuous Actor-Critic model that learns optimal control actions online using a combined reward function: R = -(w_e·Energy + w_t·|PMV| + w_l·LuxError).",
      advantages: "Dynamically adapts to external weather patterns and unexpected occupancy spikes.",
      typicalSavings: "24% – 31%",
      hyperparams: "Actor LR: 1e-4 | Critic LR: 1e-3 | Gamma: 0.99 | Buffer: 10,000"
    },
    lstm_mpc: {
      name: "LSTM Model Predictive Control (MPC)",
      tag: "Deep Predictive MPC",
      badgeClass: "bg-slate-50 text-slate-800 border-slate-200",
      description: "Combines a Long Short-Term Memory neural network to forecast temperature and thermal load 30–60 minutes ahead, then optimizes gradual cooling actions (anti short-cycling).",
      advantages: "Prevents temperature overshoot and minimizes compressor peak power draw during busy hours.",
      typicalSavings: "18% – 25%",
      hyperparams: "Prediction Horizon: 30m | Hidden Units: 64 | Sequence: 12 Timesteps"
    },
    fuzzy: {
      name: "Takagi-Sugeno Fuzzy Inference (FIS)",
      tag: "Rule-Based Fuzzy",
      badgeClass: "bg-slate-50 text-slate-800 border-slate-200",
      description: "Takagi-Sugeno fuzzy inference system with Gaussian membership functions mapping tropical neutral temperature deviation, outdoor illuminance, and occupancy to AC setpoint & PWM.",
      advantages: "Highly transparent, smooth oscillation-free response, and fast evaluation at the edge.",
      typicalSavings: "16% – 22%",
      hyperparams: "Gaussian Membership | Rules: 5 Thermal + 3 Daylight | Sugeno Weighted Avg"
    }
  };

  function formatAlgoLabel(algoKey) {
    if (algoKey === "mopso_pred") return "MOPSO + Prediction";
    if (algoKey === "moga_pred") return "MOGA + Prediction";
    if (algoKey === "lstm_mpc") return "LSTM-MPC";
    return String(algoKey || "").toUpperCase();
  }

  function setMlAlgorithm(algoKey, persist = true) {
    if (!algorithms[algoKey]) return;
    state.ml.algorithm = algoKey;
    if (persist) saveExperimentState();
    const algo = algorithms[algoKey];

    // Update active button state
    document.querySelectorAll(".ml-algo-card").forEach(card => {
      if (card.getAttribute("data-algo") === algoKey) {
        card.className = "ml-algo-card p-3 rounded-xl border-2 border-teal-600 bg-teal-50/60 shadow-2xs transition-all cursor-pointer";
      } else {
        card.className = "ml-algo-card p-3 rounded-xl border border-slate-200 bg-white hover:border-slate-300 transition-all cursor-pointer";
      }
    });

    setEl("ml-selected-title", algo.name);
    setEl("ml-selected-desc", algo.description);
    setEl("ml-selected-advantages", algo.advantages);
    setEl("ml-selected-savings", algo.typicalSavings);
    setEl("ml-selected-params", algo.hyperparams);

    const runBtn = document.getElementById("btn-run-optimizer");
    const algoLabel = formatAlgoLabel(algoKey);
    if (runBtn && !state.ml.isOptimizing) {
      runBtn.innerHTML = `<svg class="w-4 h-4 mr-1.5 text-teal-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg> Run ${algoLabel} Optimization`;
    }

    if (state.activeMode === "ml") {
      const topBadge = document.getElementById("active-mode-badge");
      if (topBadge) {
        topBadge.innerHTML = `<span class="w-2 h-2 rounded-full bg-current"></span> ${algoLabel} AI Optimization Active`;
      }
      addAuditLog("AI ENGINE", "Select AI Algorithm", algo.name, true);
    }
  }

  function setMlAlpha(val, persist = true) {
    const alpha = parseFloat(val);
    state.ml.tradeoffAlpha = isNaN(alpha) ? 0.5 : Math.max(0, Math.min(1, alpha));
    if (persist) saveExperimentState();
    const slider = document.getElementById("ml-alpha-slider");
    if (slider) slider.value = state.ml.tradeoffAlpha;
    setEl("ml-alpha-val", state.ml.tradeoffAlpha.toFixed(2));

    const note = document.getElementById("ml-alpha-note");
    if (note) {
      if (state.ml.tradeoffAlpha < 0.35) {
        note.textContent = "Maximum Comfort Priority (Neutral PMV 0.0, Cooler Temp)";
        note.className = "text-xs text-teal-700 font-medium";
      } else if (state.ml.tradeoffAlpha > 0.65) {
        note.textContent = "Maximum Energy Savings Priority (Higher Tset, Daylight Dominant)";
        note.className = "text-xs text-slate-700 font-medium";
      } else {
        note.textContent = "Balanced Pareto Optimal Compromise (ISO 7730 & BEMS Efficiency)";
        note.className = "text-xs text-teal-700 font-medium";
      }
    }
  }

  // Runs interactive Machine Learning optimization simulation
  function runMlOptimizer() {
    if (state.ml.isOptimizing) return;
    state.ml.isOptimizing = true;
    state.ml.progress = 0;

    const btn = document.getElementById("btn-run-optimizer");
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<svg class="w-4 h-4 animate-spin mr-1.5" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> Running ${formatAlgoLabel(state.ml.algorithm)}...`;
    }

    const progBar = document.getElementById("ml-progress-bar");
    const progText = document.getElementById("ml-progress-text");
    const progContainer = document.getElementById("ml-progress-container");
    if (progContainer) progContainer.classList.remove("hidden");

    let currentStep = 0;
    const totalSteps = 8;
    const interval = setInterval(() => {
      currentStep++;
      const pct = Math.round((currentStep / totalSteps) * 100);
      if (progBar) progBar.style.width = `${pct}%`;
      if (progText) progText.textContent = `Iteration ${Math.round((currentStep / totalSteps) * state.ml.iterations)} / ${state.ml.iterations} · Evaluating Model & Pareto (${pct}%)`;

      if (currentStep >= totalSteps) {
        clearInterval(interval);
        finishOptimization();
      }
    }, 100);
  }

  function finishOptimization() {
    state.ml.isOptimizing = false;
    const btn = document.getElementById("btn-run-optimizer");
    const algoLabel = formatAlgoLabel(state.ml.algorithm);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<svg class="w-4 h-4 mr-1.5 text-teal-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg> Run ${algoLabel} Optimization`;
    }

    const progContainer = document.getElementById("ml-progress-container");
    if (progContainer) {
      setTimeout(() => progContainer.classList.add("hidden"), 1500);
    }

    const ctx = getLiveContext();
    let results;
    if (window.BemsOptEngine && typeof window.BemsOptEngine.runExperimentAlgorithm === "function") {
      results = window.BemsOptEngine.runExperimentAlgorithm(state.ml.algorithm, ctx, {
        alpha: state.ml.tradeoffAlpha,
        currentSetpoint: state.ac.setpoint
      });
    } else {
      throw new Error("BemsOptEngine has not been loaded.");
    }

    state.ml.lastRunResults = results;

    // Update UI Results Box
    setEl("res-ai-setpoint", `${results.recommendedSetpoint} °C`);
    setEl("res-ai-fan", results.recommendedFan);
    setEl("res-ai-z1", `${results.recommendedZone1}% PWM`);
    setEl("res-ai-z2", `${results.recommendedZone2}% PWM`);
    setEl("res-ai-savings", `${results.energySavingsPct}%`);
    setEl("res-ai-pmv", results.predictedPmv);
    setEl("res-ai-ppd", `${results.predictedPpd}%`);
    setEl("res-ai-class", results.comfortIndex);
    setEl("res-ai-algo", algoLabel);

    const resultBox = document.getElementById("ml-results-card");
    if (resultBox) {
      resultBox.classList.remove("hidden");
      resultBox.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    const predNote = results.predictionContext
      ? ` | Pred ${results.predictionContext.horizon}: E ${results.predictionContext.energyKw} kW, In ${results.predictionContext.tIndoor}°C/${results.predictionContext.rhIndoor}%, Occ ${results.predictionContext.headcount}, Out ${results.predictionContext.tOutdoor}°C/${results.predictionContext.luxOutdoor} lx`
      : "";
    addAuditLog("AI ENGINE", `${algoLabel} Converged`,
      `Solution: ${results.recommendedSetpoint}°C / Fan ${results.recommendedFan} / Z1 ${results.recommendedZone1}% / Z2 ${results.recommendedZone2}% (Savings ${results.energySavingsPct}%)${predNote}`, true);
    updateParetoChart();
  }

  // Apply AI optimization recommendation directly to hardware actuators
  function deployMlSolution() {
    const res = state.ml.lastRunResults;
    if (!res) return;

    const fanKey = window.SmartroomControl
      ? window.SmartroomControl.numberToFanLabel(res.recommendedFanNum || 2)
      : "med";
    renderAcPowerUi(true);
    renderAcSetpointUi(res.recommendedSetpoint);
    renderAcFanUi(fanKey);
    renderLightZoneUi(1, res.recommendedZone1);
    renderLightZoneUi(2, res.recommendedZone2);
    renderLightPowerUi(res.recommendedZone1 > 0 || res.recommendedZone2 > 0);

    let ok = false;
    if (window.SmartroomControl) {
      const okAcSet = window.SmartroomControl.sendAcSettings({
        temperature: res.recommendedSetpoint,
        fan: fanKey,
        mode: state.ac.mode,
        power: true
      });
      const okLamp = window.SmartroomControl.sendLampBrightness(res.recommendedZone1, res.recommendedZone2, { source: "dashboard" });
      ok = okAcSet && okLamp;
    }

    addAuditLog("AI ENGINE", "Deploy Policy", `${state.ml.algorithm.toUpperCase()} Recommendation: AC ${res.recommendedSetpoint}°C, Z1 ${res.recommendedZone1}%, Z2 ${res.recommendedZone2}%`, ok);
    if (ok) showToast(`${state.ml.algorithm.toUpperCase()} recommendation successfully deployed to the room!`, "success");
    else showToast("MQTT is not connected to the broker!", "error");
  }

  // ── Helper Toast ──────────────────────────────────────────────────────────────
  function showToast(msg, type = "success") {
    const toast = document.createElement("div");
    toast.className = `fixed bottom-5 right-5 z-50 px-4 py-3 rounded-xl shadow-lg text-xs font-semibold text-white transition-all transform translate-y-2 opacity-0 flex items-center gap-2 ${
      type === "success" ? "bg-teal-800 border border-teal-600" : "bg-slate-800 border border-slate-700"
    }`;
    toast.innerHTML = `<svg class="w-4 h-4 text-teal-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg> ${msg}`;
    document.body.appendChild(toast);
    setTimeout(() => {
      toast.classList.remove("translate-y-2", "opacity-0");
    }, 50);
    setTimeout(() => {
      toast.classList.add("translate-y-2", "opacity-0");
      setTimeout(() => toast.remove(), 400);
    }, 3200);
  }

  // ── Emergency Stop ────────────────────────────────────────────────────────────
  function emergencyStop() {
    setAcPower(false, true);
    renderLightZoneUi(1, 20);
    renderLightZoneUi(2, 20);
    renderLightPowerUi(true);
    const okLamp = window.SmartroomControl ? window.SmartroomControl.sendLampBrightness(20, 20, { source: "dashboard" }) : false;
    addAuditLog("SAFETY", "Emergency Override", "Shutdown AC & Dim Lights to 20%", okLamp);
    showToast("EMERGENCY OVERRIDE ACTIVATED: AC turned off & lights dimmed to 20%!", "error");
  }

  // ── Audit Log System ──────────────────────────────────────────────────────────
  function addAuditLog(mode, target, val, ok = true) {
    const now = new Date();
    const timeStr = now.toTimeString().split(" ")[0];
    const item = {
      id: state.auditLog.length + 1,
      time: timeStr,
      mode: mode,
      target: target,
      value: val,
      status: ok ? "Sent (MQTT)" : "Failed (MQTT Offline)",
      ok: !!ok
    };
    state.auditLog.unshift(item);
    if (state.auditLog.length > 8) state.auditLog.pop();
    renderAuditLogTable();
  }

  function renderAuditLogTable() {
    const tbody = document.getElementById("audit-log-tbody");
    if (!tbody) return;
    tbody.innerHTML = state.auditLog.map(row => {
      const badgeCls = row.ok === false
        ? "bg-slate-50 text-slate-700 border-slate-200"
        : "bg-teal-50 text-teal-700 border-teal-200";
      return `
      <tr class="hover:bg-slate-50/80 transition-colors">
        <td class="py-2 px-3 font-mono text-slate-500">${row.time}</td>
        <td class="py-2 px-3 font-bold text-slate-800">${row.mode}</td>
        <td class="py-2 px-3 font-medium text-slate-700">${row.target}</td>
        <td class="py-2 px-3 font-mono font-semibold text-teal-800">${row.value}</td>
        <td class="py-2 px-3">
          <span class="px-2 py-0.5 rounded text-[10px] font-bold border ${badgeCls}">
            ${row.status}
          </span>
        </td>
      </tr>
    `;
    }).join("");
  }

  // ── Sync Hardware Feedback from Smartroom MQTT ────────────────────────────────
  function syncHardwareFeedback() {
    const brokerStatus = window.liveData?.status?.broker || "connecting";
    const apiConnected = window.liveData?.status?.smartroomApiConnected === true;
    const isOnline = brokerStatus === "online" || apiConnected;
    const mqttEl = document.getElementById("exp-mqtt-status");
    if (mqttEl) {
      if (isOnline) {
        mqttEl.textContent = brokerStatus === "online" ? "Connected (Online)" : "Connected (Backend API)";
        mqttEl.className = "text-teal-700 font-bold";
      } else if (brokerStatus === "offline") {
        mqttEl.textContent = "Disconnected (Offline)";
        mqttEl.className = "text-slate-700 font-bold";
      } else {
        mqttEl.textContent = "Connecting...";
        mqttEl.className = "text-slate-700 font-bold";
      }
    }

    const ac = window.liveData?.smartroom?.ac;
    if (ac && ac.lastSeen) {
      const fanLbl = window.SmartroomControl ? window.SmartroomControl.numberToFanLabel(ac.fan_speed).toUpperCase() : ac.fan_speed;
      setEl("ac-hw-feedback", `Actual: ${ac.ac_state || "--"} · ${ac.ac_temp ?? "--"}°C · ${ac.ac_fan_mode || "--"} · Fan ${fanLbl} · ${ac.ac_mode || "MANUAL"}`);
      if (Date.now() >= state.acFeedbackLockUntil) {
        if (ac.ac_state) renderAcPowerUi(ac.ac_state === "ON");
        if (ac.ac_temp) renderAcSetpointUi(ac.ac_temp);
        if (ac.fan_speed && window.SmartroomControl) renderAcFanUi(window.SmartroomControl.numberToFanLabel(ac.fan_speed));
        if (ac.ac_fan_mode) renderAcModeUi(String(ac.ac_fan_mode).toLowerCase());
        state.ac.swing = !!ac.swing;
        state.ac.turbo = !!ac.turbo;
        state.ac.econo = !!ac.econo;
        renderAcFeaturesUi();
      }
    } else if (isOnline) {
      setEl("ac-hw-feedback", "MQTT Connected · Waiting for AC telemetry...");
    } else if (brokerStatus === "offline") {
      setEl("ac-hw-feedback", "MQTT Disconnected (check bridge.py / server.py)");
    } else {
      setEl("ac-hw-feedback", "Connecting to MQTT broker...");
    }

    const lamp = window.liveData?.smartroom?.lamp;
    if (lamp && lamp.lastSeen && Date.now() >= state.lampFeedbackLockUntil) {
      const b1 = Math.round(parseFloat(lamp.brightness1 ?? 0));
      const b2 = Math.round(parseFloat(lamp.brightness2 ?? 0));
      renderLightZoneUi(1, b1);
      renderLightZoneUi(2, b2);
      renderLightPowerUi(b1 > 0 || b2 > 0);
    }
  }

  // ── Real-Time Simulation Charts ───────────────────────────────────────────────
  function initCharts() {
    // 1. Dynamic Temperature & AC Power Response Chart
    const ctxResp = document.getElementById("experimentResponseChart");
    if (ctxResp && !charts.response) {
      charts.response = new Chart(ctxResp, {
        type: "line",
        data: {
          labels: ["0m", "5m", "10m", "15m", "20m", "25m", "30m", "35m", "40m", "45m", "50m", "60m"],
          datasets: [
            {
              label: "Room Temp Ta (°C)",
              data: [26.2, 25.8, 25.3, 24.9, 24.6, 24.3, 24.1, 24.0, 24.0, 24.0, 24.1, 24.0],
              borderColor: "#0f766e",
              backgroundColor: "rgba(15, 118, 110, 0.08)",
              borderWidth: 2.5,
              fill: true,
              tension: 0.35,
              pointRadius: 3,
              yAxisID: "yTemp"
            },
            {
              label: "Target Setpoint Line (°C)",
              data: [24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0],
              borderColor: "#0f172a",
              borderDash: [5, 4],
              borderWidth: 2,
              pointRadius: 0,
              yAxisID: "yTemp"
            },
            {
              label: "Compressor Power (kW)",
              data: [2.15, 2.10, 1.95, 1.70, 1.45, 1.25, 0.95, 0.82, 0.80, 0.85, 0.82, 0.80],
              borderColor: "#0f6b64",
              backgroundColor: "rgba(37, 99, 235, 0.06)",
              borderWidth: 2,
              fill: true,
              tension: 0.3,
              pointRadius: 2,
              yAxisID: "yPower"
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: {
            legend: { display: false },
            tooltip: darkTooltip
          },
          scales: {
            x: {
              grid: { color: "rgba(226, 232, 240, 0.6)" },
              ticks: { font: { family: "monospace", size: 11 } }
            },
            yTemp: {
              type: "linear",
              position: "left",
              min: 20,
              max: 29,
              title: { display: true, text: "Temperature (°C)", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v}°C` }
            },
            yPower: {
              type: "linear",
              position: "right",
              min: 0,
              max: 3.0,
              grid: { drawOnChartArea: false },
              title: { display: true, text: "Electrical Power (kW)", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v} kW` }
            }
          }
        }
      });
    }

    // 2. Multi-Objective Pareto Front Chart for AI Mode
    const ctxPareto = document.getElementById("experimentParetoChart");
    if (ctxPareto && !charts.pareto) {
      charts.pareto = new Chart(ctxPareto, {
        type: "scatter",
        data: {
          datasets: [
            {
              label: "Dominated Candidate Solutions",
              data: [
                { x: 18.5, y: 14.2 }, { x: 19.8, y: 12.8 }, { x: 21.0, y: 11.5 },
                { x: 22.4, y: 9.8 }, { x: 23.5, y: 8.7 }, { x: 25.2, y: 7.9 },
                { x: 26.8, y: 7.2 }, { x: 28.0, y: 6.8 }, { x: 20.2, y: 15.0 },
                { x: 23.0, y: 13.5 }, { x: 25.5, y: 11.0 }, { x: 27.5, y: 9.2 }
              ],
              backgroundColor: "#94a3b8",
              pointRadius: 4.5
            },
            {
              label: "Optimal Pareto Front Curve",
              data: [
                { x: 14.8, y: 12.5 }, { x: 16.2, y: 9.6 }, { x: 18.0, y: 7.5 },
                { x: 20.5, y: 5.8 }, { x: 23.4, y: 5.4 }, { x: 26.5, y: 5.1 }
              ],
              showLine: true,
              borderColor: "#0f766e",
              borderWidth: 2.5,
              backgroundColor: "#0d9488",
              pointRadius: 6,
              tension: 0.2
            },
            {
              label: "Selected Solution (Deploy Ready)",
              data: [{ x: 23.4, y: 5.4 }],
              backgroundColor: "#475569",
              borderColor: "#475569",
              borderWidth: 3,
              pointRadius: 10
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: {
              position: "top",
              labels: { font: { size: 11, family: "sans-serif" }, usePointStyle: true }
            },
            tooltip: {
              ...darkTooltip,
              callbacks: {
                label: ctx => `Energy Savings: ${ctx.raw.x}% kWh · PPD Discomfort: ${ctx.raw.y}%`
              }
            }
          },
          scales: {
            x: {
              title: { display: true, text: "Energy Savings (%) — Higher is Better", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v}%` }
            },
            y: {
              title: { display: true, text: "PPD Discomfort (%) — Lower is Better", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v}%` }
            }
          }
        }
      });
    }
  }

  function updateSimulationChart() {
    if (!charts.response) return;
    const tset = state.ac.setpoint;
    const isAcOn = state.ac.power;

    // Generate dynamic curve towards target setpoint
    const startTemp = 26.0;
    const labels = ["0m", "5m", "10m", "15m", "20m", "25m", "30m", "35m", "40m", "45m", "50m", "60m"];
    const tempData = [];
    const setpointLine = [];
    const powerData = [];

    labels.forEach((_, idx) => {
      setpointLine.push(tset);
      if (!isAcOn) {
        tempData.push(Math.min(28.5, startTemp + (idx * 0.25)));
        powerData.push(0.04);
      } else {
        const decay = Math.exp(-idx / 3.5);
        const curT = tset + (startTemp - tset) * decay;
        tempData.push(parseFloat(curT.toFixed(2)));
        const pwr = 0.8 + (curT - tset) * 0.65;
        powerData.push(parseFloat(Math.max(0.7, pwr).toFixed(2)));
      }
    });

    charts.response.data.datasets[0].data = tempData;
    charts.response.data.datasets[1].data = setpointLine;
    charts.response.data.datasets[2].data = powerData;
    charts.response.update();
  }

  function updateParetoChart() {
    if (!charts.pareto) return;
    const res = state.ml.lastRunResults;
    if (res.paretoChart) {
      if (res.paretoChart.dominated?.length) charts.pareto.data.datasets[0].data = res.paretoChart.dominated;
      if (res.paretoChart.pareto?.length) charts.pareto.data.datasets[1].data = res.paretoChart.pareto;
      charts.pareto.data.datasets[2].data = res.paretoChart.selected || [{ x: res.energySavingsPct, y: res.predictedPpd }];
    } else {
      charts.pareto.data.datasets[2].data = [{ x: res.energySavingsPct, y: res.predictedPpd }];
    }
    charts.pareto.update();
  }

  // ── Real-Time Telemetry Synchronization ───────────────────────────────────────
  async function syncLiveData() {
    try {
      // 1. Fetch live energy from MySQL
      const res = await fetch(`${API_URL}?key=${API_KEY}`, { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        const ac = data.ac || {};
        const lamp = data.lamp || {};

        state.liveTelemetry.acPowerKw = parseFloat(ac.active_power || 1.15);
        const lampKw = parseFloat(lamp.active_power || 0.16);
        state.liveTelemetry.lampPowerW = Math.round(lampKw * 1000);
        state.liveTelemetry.totalPowerKw = state.liveTelemetry.acPowerKw + lampKw;

        setEl("live-ac-power", `${fmt(state.liveTelemetry.acPowerKw, 2)} kW`);
        setEl("live-lamp-power", `${state.liveTelemetry.lampPowerW} W`);
        setEl("live-total-power", `${fmt(state.liveTelemetry.totalPowerKw, 3)} kW`);
      }
    } catch (e) {
      console.warn("[ExperimentService] MySQL fetch warning:", e);
    }

    // 2. Fetch live data from MQTT store
    const sht = (window.liveData && window.liveData.sht) || {};
    const nnzn = (window.liveData && window.liveData.nnzn) || {};
    const camera = (window.liveData && window.liveData.camera) || {};

    // SHT31 room temp
    const temps = [];
    Object.keys(sht).forEach(node => {
      if (sht[node] && sht[node].temperature !== null) {
        temps.push(parseFloat(sht[node].temperature));
      }
    });
    if (temps.length > 0) {
      state.liveTelemetry.indoorTemp = temps.reduce((a, b) => a + b, 0) / temps.length;
    }

    // Desk lux
    const luxList = [];
    ["lx1_lux", "lx2_lux", "lx3_lux", "lx4_lux"].forEach(k => {
      if (nnzn[k] && nnzn[k].value !== null) luxList.push(parseFloat(nnzn[k].value));
    });
    if (luxList.length > 0) {
      state.liveTelemetry.avgLux = Math.round(luxList.reduce((a, b) => a + b, 0) / luxList.length);
    }

    // Camera occupancy
    if (camera.person_count !== undefined) {
      state.liveTelemetry.personCount = camera.person_count;
    }

    setEl("live-room-temp", `${fmt(state.liveTelemetry.indoorTemp, 1)} °C`);
    setEl("live-desk-lux", `${state.liveTelemetry.avgLux} Lux`);
    setEl("live-occupancy-count", `${state.liveTelemetry.personCount} People`);

    updateLightingFeedback();
  }

  // ── Public API ────────────────────────────────────────────────────────────────
  window.ExperimentService = {
    start() {
      loadStoredSchedules();
      const savedState = loadStoredExperimentState() || {};
      const initAlgo = (savedState.mlAlgorithm && algorithms[savedState.mlAlgorithm]) ? savedState.mlAlgorithm : "mopso";
      const initMode = ["manual", "adaptive", "scheduling", "ml"].includes(savedState.activeMode) ? savedState.activeMode : "manual";
      setMlAlgorithm(initAlgo, false);
      if (savedState.mlAlpha !== undefined && savedState.mlAlpha !== null) {
        setMlAlpha(savedState.mlAlpha, false);
      }
      setMode(initMode, false, false);
      renderAcPowerUi(true);
      renderAcSetpointUi(24);
      renderAcFanUi("med");
      renderAcModeUi("cool");
      renderAcFeaturesUi();
      renderLightZoneUi(1, 55);
      renderLightZoneUi(2, 70);
      renderLightPowerUi(true);
      initCharts();
      renderScheduleTable();
      renderAuditLogTable();
      syncLiveData();
      syncHardwareFeedback();
      syncBackendExperimentState();
      window.addEventListener("bems:mqtt-status", syncHardwareFeedback);
      window.addEventListener("bems:smartroom-ac-update", syncHardwareFeedback);
      window.addEventListener("bems:smartroom-lamp-update", syncHardwareFeedback);
      window.addEventListener("bems:smartroom-control-error", (ev) => {
        showToast(`MQTT Error: ${ev?.detail?.message || "Failed to send command"}`, "error");
      });
      setInterval(() => {
        syncLiveData();
        syncHardwareFeedback();
      }, 4000);
    },
    setMode,
    runAdaptiveCycle,
    addScheduleEntry,
    editScheduleEntry,
    saveScheduleEntry,
    cancelEditSchedule,
    deleteScheduleEntry,
    applyScheduleEntry,
    evaluateScheduleNow,
    setAcPower,
    setAcSetpoint,
    adjustAcSetpoint,
    setAcFan,
    setAcMode,
    toggleAcSwing,
    toggleAcTurbo,
    toggleAcEcono,
    setLightPower,
    setLightZone1,
    setLightZone2,
    applyLightPreset,
    setMlAlgorithm,
    setMlAlpha,
    runMlOptimizer,
    deployMlSolution,
    emergencyStop,
    showToast,
    applyManualSetting
  };

})();
