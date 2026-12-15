/**
 * BEMS Dashboard — Operating & Experiment Mode Service
 * Mengelola kendali terintegrasi AC dan Pencahayaan (Lighting) dengan 4 strategi:
 * 1. Manual Control (Langsung atur Setpoint AC, Fan, Swing, dan Dimming PWM Lampu 2-Zona)
 * 2. Adaptive Control (Closed-loop otomatis kenyamanan termal PMV & Daylight Harvesting Lux)
 * 3. Scheduling Operation (Jadwal operasional kelas/praktikum, occupancy auto-off)
 * 4. Machine Learning & AI Optimization (MOPSO, MOGA/NSGA-II, Deep RL, LSTM-MPC, Fuzzy Logic)
 */

(function () {
  "use strict";

  const TARIF_KWH = 1500;
  const API_URL = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_URL) || "https://iotlab-uns.com/api_energy.php";
  const API_KEY = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_KEY) || "iotlab_smartroom_2024";

  // State Utama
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
      autoOffDelay: 15, // menit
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
        comfortIndex: "Kelas A (Sangat Nyaman)",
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
      { id: 4, time: "22:50:18", mode: "Scheduling", target: "Occupancy Gate", value: "3 Orang Terdeteksi", status: "Active Class" }
    ],
    scheduleEntries: [
      { id: 1, name: "Pre-Cooling",          start: "07:30", end: "08:00", days: "Senin–Jumat", acPower: "on",  acSp: 24.0, acFan: "high",  z1: 0,  z2: 0  },
      { id: 2, name: "Kuliah & Praktikum",   start: "08:00", end: "12:00", days: "Senin–Jumat", acPower: "on",  acSp: 24.0, acFan: "auto",  z1: 55, z2: 70 },
      { id: 3, name: "Istirahat Siang",      start: "12:00", end: "13:00", days: "Senin–Jumat", acPower: "on",  acSp: 26.5, acFan: "low",   z1: 20, z2: 30 },
      { id: 4, name: "Sesi Sore / Riset",    start: "13:00", end: "17:00", days: "Senin–Jumat", acPower: "on",  acSp: 24.5, acFan: "auto",  z1: 40, z2: 75 },
      { id: 5, name: "Night Standby",        start: "17:00", end: "07:30", days: "Setiap Hari",  acPower: "off", acSp: 26.5, acFan: "quiet", z1: 0,  z2: 0  }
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
  let adaptiveTimer = null;
  let scheduleTimer = null;
  let lastAppliedScheduleKey = null;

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
  function setMode(mode, shouldPublish = true) {
    if (!["manual", "adaptive", "scheduling", "ml"].includes(mode)) return;
    state.activeMode = mode;

    // Bersihkan timer mode otomatis sebelumnya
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
      manual: { text: "Manual Control Active", cls: "bg-blue-50 text-blue-800 border-blue-200" },
      adaptive: { text: "Adaptive Comfort Loop Active", cls: "bg-emerald-50 text-emerald-800 border-emerald-200" },
      scheduling: { text: "Scheduled Policy Active", cls: "bg-purple-50 text-purple-800 border-purple-200" },
      ml: { text: `${state.ml.algorithm.toUpperCase()} AI Optimization Active`, cls: "bg-amber-50 text-amber-800 border-amber-200" }
    };
    const cur = badgeMap[mode];
    const topBadge = document.getElementById("active-mode-badge");
    if (topBadge && cur) {
      topBadge.innerHTML = `<span class="w-2 h-2 rounded-full bg-current animate-pulse"></span> ${cur.text}`;
      topBadge.className = `px-3 py-1 rounded-full text-xs font-bold font-mono border inline-flex items-center gap-2 ${cur.cls}`;
    }

    // Show/Hide manual actuator console (hanya tampil di mode Manual)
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
      runAdaptiveCycle(true, true);
      adaptiveTimer = setInterval(() => runAdaptiveCycle(true, false), 30000);
    } else if (mode === "scheduling") {
      lastAppliedScheduleKey = null;
      renderScheduleTable();
      evaluateScheduleNow(shouldPublish, false);
      scheduleTimer = setInterval(() => evaluateScheduleNow(true, false), 30000);
    } else if (mode === "ml" && shouldPublish) {
      addAuditLog("AI ENGINE", "Strategy Switch", `Mode Optimasi ${state.ml.algorithm.toUpperCase()} dibuka`, true);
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
    setEl("adaptive-live-occ", `${ctx.headcount} Orang`);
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
      if (ok && force) showToast(`Siklus Adaptif dijalankan: AC ${res.acPower ? res.tset + "°C" : "OFF"}, Z1 ${res.pwmZ1}%, Z2 ${res.pwmZ2}%`, "success");
      else if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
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

  function isDayMatch(daysLabel, dow) {
    if (daysLabel === "Setiap Hari" || daysLabel === "Custom") return true;
    if (daysLabel === "Senin–Jumat") return dow >= 1 && dow <= 5;
    if (daysLabel === "Senin–Sabtu") return dow >= 1 && dow <= 6;
    if (daysLabel === "Sabtu–Minggu") return dow === 0 || dow === 6;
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
      const rowCls = active ? "bg-purple-50/70" : "hover:bg-slate-50/80";
      const acBadge = entry.acPower === "on"
        ? `<span class="px-2 py-0.5 rounded font-mono font-bold bg-blue-50 text-blue-800 border border-blue-200">ON ${Math.round(entry.acSp)}°C</span>`
        : `<span class="px-2 py-0.5 rounded font-mono font-bold bg-slate-100 text-slate-600 border border-slate-200">OFF</span>`;
      const statusBadge = active
        ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">Aktif Sekarang</span>`
        : `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-500">Terjadwal</span>`;
      return `
        <tr class="${rowCls} transition-colors">
          <td class="py-2.5 px-3 font-semibold text-slate-800">${entry.name}</td>
          <td class="py-2.5 px-3 font-mono text-slate-600">${entry.start} – ${entry.end}</td>
          <td class="py-2.5 px-3 text-slate-600">${entry.days}</td>
          <td class="py-2.5 px-3">${acBadge}</td>
          <td class="py-2.5 px-3 font-mono uppercase text-slate-600">${entry.acFan}</td>
          <td class="py-2.5 px-3 font-mono font-semibold text-amber-800">${entry.z1}%</td>
          <td class="py-2.5 px-3 font-mono font-semibold text-blue-800">${entry.z2}%</td>
          <td class="py-2.5 px-3">${statusBadge}</td>
          <td class="py-2.5 px-3 text-right whitespace-nowrap space-x-1">
            <button onclick="window.ExperimentService.applyScheduleEntry(${entry.id})" class="px-2 py-1 rounded bg-purple-50 hover:bg-purple-100 text-purple-700 font-semibold text-[11px] cursor-pointer" title="Terapkan sesi ini sekarang">Run</button>
            <button onclick="window.ExperimentService.deleteScheduleEntry(${entry.id})" class="px-2 py-1 rounded bg-rose-50 hover:bg-rose-100 text-rose-700 font-semibold text-[11px] cursor-pointer" title="Hapus jadwal">🗑</button>
          </td>
        </tr>
      `;
    }).join("");
  }

  function addScheduleEntry() {
    const name = (document.getElementById("sched-name")?.value || "").trim() || `Sesi #${state.scheduleIdCounter}`;
    const start = document.getElementById("sched-start")?.value || "08:00";
    const end = document.getElementById("sched-end")?.value || "12:00";
    const days = document.getElementById("sched-days")?.value || "Senin–Jumat";
    const acPower = document.getElementById("sched-ac-off")?.checked ? "off" : "on";
    const acSp = Math.max(16, Math.min(30, Math.round(parseFloat(document.getElementById("sched-ac-sp")?.value || 24))));
    const acFan = document.getElementById("sched-ac-fan")?.value || "auto";
    const z1 = Math.max(0, Math.min(100, parseInt(document.getElementById("sched-z1")?.value || 0, 10)));
    const z2 = Math.max(0, Math.min(100, parseInt(document.getElementById("sched-z2")?.value || 0, 10)));

    state.scheduleEntries.push({
      id: state.scheduleIdCounter++,
      name, start, end, days, acPower, acSp, acFan, z1, z2
    });
    saveStoredSchedules();
    renderScheduleTable();
    evaluateScheduleNow(false);
    addAuditLog("SCHEDULING", "Tambah Jadwal", `${name} (${start}-${end}, AC ${acPower.toUpperCase()} ${acSp}°C, Z1 ${z1}%, Z2 ${z2}%)`, true);
    showToast(`Jadwal "${name}" berhasil ditambahkan.`, "success");
  }

  function deleteScheduleEntry(id) {
    state.scheduleEntries = state.scheduleEntries.filter(s => s.id !== id);
    saveStoredSchedules();
    renderScheduleTable();
    evaluateScheduleNow(false);
    showToast("Jadwal dihapus.", "success");
  }

  function applyScheduleEntry(id, labelPrefix = "Jadwal") {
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
    if (ok) showToast(`Jadwal "${entry.name}" diterapkan ke AC & Lampu.`, "success");
    else showToast("MQTT belum terhubung ke broker!", "error");
  }

  function evaluateScheduleNow(shouldPublish = false, force = false) {
    renderScheduleTable();
    const clock = getWibClock();
    const active = state.scheduleEntries.find(e => isScheduleActiveNow(e, clock));
    const statusEl = document.getElementById("sched-active-status");
    const vacRule = document.getElementById("sched-occupancy-rule")?.checked;
    const ctx = getLiveContext();

    if (!active) {
      if (statusEl) statusEl.textContent = `WIB ${clock.hhmm} · Tidak ada sesi aktif`;
      return;
    }

    const vacantTriggered = vacRule && ctx.headcount === 0 && ctx.noPersonElapsed >= 900;
    const effectiveKey = `${active.id}:${vacantTriggered ? "vacant" : "occ"}`;

    if (statusEl) {
      statusEl.textContent = vacantTriggered
        ? `WIB ${clock.hhmm} · ${active.name} (Vacant Setback 27°C / 20%)`
        : `WIB ${clock.hhmm} · Aktif: ${active.name}`;
    }

    if (shouldPublish && (force || lastAppliedScheduleKey !== effectiveKey)) {
      lastAppliedScheduleKey = effectiveKey;
      if (vacantTriggered && window.SmartroomControl) {
        const okAc = window.SmartroomControl.sendAcSettings({ temperature: 27, fan: 1, mode: "COOL", power: true });
        const okLamp = window.SmartroomControl.sendLampBrightness(20, 20, { source: "dashboard" });
        addAuditLog("SCHEDULING", "Vacant Space Rule", "Tidak ada orang >15m: AC 27°C, Lampu 20%", okAc && okLamp);
      } else {
        applyScheduleEntry(active.id, "Jadwal Aktif");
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
      if (btnOn) btnOn.className = "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-emerald-600 text-white shadow-xs transition-all";
      if (btnOff) btnOff.className = "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-100 transition-all";
      if (badge) {
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span> AC ON (Aktif)`;
        badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 inline-flex items-center gap-1.5";
      }
    } else {
      if (btnOn) btnOn.className = "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-100 transition-all";
      if (btnOff) btnOff.className = "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-rose-600 text-white shadow-xs transition-all";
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
      if (!ok) showToast("MQTT belum terhubung ke broker. Jalankan bridge.py / server.py!", "error");
      else showToast(`Perintah AC ${on ? "ON" : "OFF"} dikirim ke Smartroom`, "success");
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
        deltaEl.textContent = "Suhu Setpoint setara Suhu Ruangan aktual";
        deltaEl.className = "text-xs text-teal-700 font-medium mt-1";
      } else if (delta < 0) {
        deltaEl.textContent = `Pendinginan aktif: ${Math.abs(delta)} °C di bawah suhu ruangan`;
        deltaEl.className = "text-xs text-blue-700 font-medium mt-1";
      } else {
        deltaEl.textContent = `Setback: +${delta} °C di atas suhu ruangan`;
        deltaEl.className = "text-xs text-amber-700 font-medium mt-1";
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
      if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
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
      if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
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
      if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
    }
  }

  function renderAcFeaturesUi() {
    const items = [
      { id: "btn-ac-swing", lbl: "exp-ac-swing-lbl", on: state.ac.swing, cls: "bg-sky-700 text-white border-sky-700" },
      { id: "btn-ac-turbo", lbl: "exp-ac-turbo-lbl", on: state.ac.turbo, cls: "bg-indigo-700 text-white border-indigo-700" },
      { id: "btn-ac-econo", lbl: "exp-ac-econo-lbl", on: state.ac.econo, cls: "bg-emerald-700 text-white border-emerald-700" }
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
    if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
    else showToast(`Swing ${state.ac.swing ? "ON" : "OFF"} dikirim`, "success");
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
    if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
    else showToast(`Turbo ${state.ac.turbo ? "ON" : "OFF"} dikirim`, "success");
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
    if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
    else showToast(`Econo ${state.ac.econo ? "ON" : "OFF"} dikirim`, "success");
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
      btn.innerHTML = `<svg class="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> Mengirim...`;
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
          `Setting diterapkan — AC: ${state.ac.setpoint}°C (${state.ac.fan.toUpperCase()}), Z1: ${z1}%, Z2: ${z2}%`,
          "success"
        );
      } else {
        showToast("Gagal mengirim: koneksi MQTT WebSocket ke broker belum aktif.", "error");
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
      if (btnOn) btnOn.className = "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-amber-600 text-white shadow-xs transition-all";
      if (btnOff) btnOff.className = "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-100 transition-all";
      if (badge) {
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span> 4 Fixture Aktif (PWM Dimming)`;
        badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 inline-flex items-center gap-1.5";
      }
    } else {
      if (btnOn) btnOn.className = "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-100 transition-all";
      if (btnOff) btnOff.className = "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-rose-600 text-white shadow-xs transition-all";
      if (badge) {
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-slate-400"></span> Seluruh Fixture Padam (0%)`;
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
      if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
      else showToast(`Lampu ${on ? "dinyalakan" : "dimatikan"} (${b1}% / ${b2}%)`, "success");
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
      addAuditLog(state.activeMode.toUpperCase(), "Lighting Zona 1", `${state.lighting.zone1}% (Z2: ${state.lighting.zone2}%)`, ok);
      if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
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
      addAuditLog(state.activeMode.toUpperCase(), "Lighting Zona 2", `${state.lighting.zone2}% (Z1: ${state.lighting.zone1}%)`, ok);
      if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
    }
  }

  function applyLightPreset(preset) {
    state.lampFeedbackLockUntil = Date.now() + 5000;
    state.lighting.preset = preset;
    const presets = {
      daylight: { z1: 30, z2: 75, name: "Daylight Harvesting" },
      class: { z1: 70, z2: 75, name: "Kuliah & Praktikum SNI" },
      presentation: { z1: 15, z2: 25, name: "Presentasi / Layar LCD" },
      eco: { z1: 40, z2: 40, name: "Eco Energy Saver" },
      full: { z1: 100, z2: 100, name: "Maksimal (100% 280W)" }
    };
    const p = presets[preset];
    if (p) {
      renderLightZoneUi(1, p.z1);
      renderLightZoneUi(2, p.z2);
      renderLightPowerUi(true);
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendLampBrightness(p.z1, p.z2, { source: "dashboard" })
        : false;
      addAuditLog(state.activeMode.toUpperCase(), "Preset Pencahayaan", `${p.name} (Z1: ${p.z1}%, Z2: ${p.z2}%)`, ok);
      if (!ok) showToast("MQTT belum terhubung ke broker!", "error");
      else showToast(`Preset ${p.name} diterapkan`, "success");
    }

    document.querySelectorAll(".light-preset-btn").forEach(btn => {
      if (btn.getAttribute("data-preset") === preset) {
        btn.className = "light-preset-btn px-3 py-1.5 text-xs font-bold rounded-lg bg-amber-700 text-white shadow-2xs";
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

    // Perkiraan lux rerata meja kerja berdasarkan persentase dan kontribusi outdoor
    const outLux = state.liveTelemetry.outdoorLux || 1000;
    const dayFactor = Math.min(220, outLux * 0.12);
    const artFactor = (w1 + w2) * 1.55;
    const predLux = Math.round(artFactor + dayFactor);
    setEl("light-pred-lux", `${predLux} Lux`);

    const statusBadge = document.getElementById("light-pred-sni-status");
    if (statusBadge) {
      if (predLux >= 350 && predLux <= 550) {
        statusBadge.textContent = "Sesuai SNI (350-500 Lux)";
        statusBadge.className = "text-emerald-700 font-bold";
      } else if (predLux < 350) {
        statusBadge.textContent = "Kurang Cahaya (<350 Lux)";
        statusBadge.className = "text-amber-700 font-bold";
      } else {
        statusBadge.textContent = "Terlalu Terang (>550 Lux)";
        statusBadge.className = "text-blue-700 font-bold";
      }
    }
  }

  // ── Machine Learning & AI Optimization Module ─────────────────────────────────
  const algorithms = {
    mopso: {
      name: "MOPSO (Multi-Objective Particle Swarm)",
      tag: "Swarm Intelligence",
      badgeClass: "bg-teal-50 text-teal-800 border-teal-200",
      description: "Memanfaatkan kawanan partikel multi-objektif dengan repositori Pareto eksternal untuk menemukan kompromi optimum antara konsumsi energi kWh dan indeks ketidaknyamanan termal PPD ISO 7730.",
      advantages: "Konvergensi cepat, sebaran Pareto merata, komputasi ringan di Raspberry Pi edge.",
      typicalSavings: "22% – 28%",
      hyperparams: "Partikel: 40 | Repositori: 50 | w=0.72 | c1=1.49 | c2=1.49"
    },
    moga: {
      name: "MOGA / NSGA-II (Genetic Algorithm)",
      tag: "Evolutionary Algorithm",
      badgeClass: "bg-blue-50 text-blue-800 border-blue-200",
      description: "Algoritma genetika berbasis non-dominated sorting dan crowding distance. Menggunakan kromosom biner/real untuk memutasi setpoint suhu dan tingkat reduksi lampu secara evolusioner.",
      advantages: "Sangat handal menghindari lokal minimum pada sistem multi-variabel non-linear.",
      typicalSavings: "20% – 26%",
      hyperparams: "Populasi: 50 | Generasi: 60 | Crossover: 0.85 | Mutasi: 0.05"
    },
    rl: {
      name: "Deep Reinforcement Learning (DDPG / PPO)",
      tag: "Neural Agent",
      badgeClass: "bg-purple-50 text-purple-800 border-purple-200",
      description: "Model Actor-Critic kontinu yang belajar aksi kontrol optimal secara online berdasarkan fungsi reward gabungan: R = -(w_e·Energy + w_t·|PMV| + w_l·LuxError).",
      advantages: "Mampu beradaptasi secara dinamis dengan pola cuaca eksternal dan lonjakan hunian tak terduga.",
      typicalSavings: "24% – 31%",
      hyperparams: "Actor LR: 1e-4 | Critic LR: 1e-3 | Gamma: 0.99 | Buffer: 10.000"
    },
    lstm_mpc: {
      name: "LSTM Model Predictive Control (MPC)",
      tag: "Deep Predictive MPC",
      badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
      description: "Memadukan Long Short-Term Memory neural network untuk memprediksi suhu dan beban termal 30–60 menit ke depan, kemudian mengoptimalkan aksi pendinginan bertahap (anti short-cycling).",
      advantages: "Mencegah overshoot suhu dan meminimalkan tarikan daya puncak kompresor saat jam sibuk.",
      typicalSavings: "18% – 25%",
      hyperparams: "Horizon Prediksi: 30m | Hidden Units: 64 | Sequence: 12 Timesteps"
    },
    fuzzy: {
      name: "Takagi-Sugeno Fuzzy Inference (FIS)",
      tag: "Rule-Based Fuzzy",
      badgeClass: "bg-rose-50 text-rose-800 border-rose-200",
      description: "Sistem inferensi fuzzy Takagi-Sugeno dengan fungsi keanggotaan Gaussian yang memetakan deviasi suhu netral tropis, iluminansi outdoor, dan okupansi ke setpoint AC & PWM.",
      advantages: "Sangat transparan, respon halus bebas osilasi, dan cepat dievaluasi di edge.",
      typicalSavings: "16% – 22%",
      hyperparams: "Gaussian Membership | Rules: 5 Thermal + 3 Daylight | Sugeno Weighted Avg"
    }
  };

  function setMlAlgorithm(algoKey) {
    if (!algorithms[algoKey]) return;
    state.ml.algorithm = algoKey;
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
    if (runBtn && !state.ml.isOptimizing) {
      runBtn.innerHTML = `<svg class="w-4 h-4 mr-1.5 text-teal-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg> Jalankan Optimasi ${algoKey.toUpperCase()}`;
    }

    if (state.activeMode === "ml") {
      const topBadge = document.getElementById("active-mode-badge");
      if (topBadge) {
        topBadge.innerHTML = `<span class="w-2 h-2 rounded-full bg-current animate-pulse"></span> ${algoKey.toUpperCase()} AI Optimization Active`;
      }
      addAuditLog("AI ENGINE", "Pilih Algoritma AI", algo.name, true);
    }
  }

  function setMlAlpha(val) {
    const alpha = parseFloat(val);
    state.ml.tradeoffAlpha = isNaN(alpha) ? 0.5 : Math.max(0, Math.min(1, alpha));
    const slider = document.getElementById("ml-alpha-slider");
    if (slider) slider.value = state.ml.tradeoffAlpha;
    setEl("ml-alpha-val", state.ml.tradeoffAlpha.toFixed(2));

    const note = document.getElementById("ml-alpha-note");
    if (note) {
      if (state.ml.tradeoffAlpha < 0.35) {
        note.textContent = "Prioritas Kenyamanan Maksimal (PMV Netral 0.0, Suhu Lebih Sejuk)";
        note.className = "text-xs text-blue-700 font-medium";
      } else if (state.ml.tradeoffAlpha > 0.65) {
        note.textContent = "Prioritas Penghematan Energi Ekstrem (Tset Lebih Tinggi, Daylight Dominan)";
        note.className = "text-xs text-amber-700 font-medium";
      } else {
        note.textContent = "Kompromi Seimbang Pareto Optimal (Standar ISO 7730 & Efisiensi BEMS)";
        note.className = "text-xs text-teal-700 font-medium";
      }
    }
  }

  // Menjalankan optimasi komputasi Machine Learning secara interaktif
  function runMlOptimizer() {
    if (state.ml.isOptimizing) return;
    state.ml.isOptimizing = true;
    state.ml.progress = 0;

    const btn = document.getElementById("btn-run-optimizer");
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<svg class="w-4 h-4 animate-spin mr-1.5" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> Menjalankan ${state.ml.algorithm.toUpperCase()}...`;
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
      if (progText) progText.textContent = `Iterasi ${Math.round((currentStep / totalSteps) * state.ml.iterations)} / ${state.ml.iterations} · Mengevaluasi Model & Pareto (${pct}%)`;

      if (currentStep >= totalSteps) {
        clearInterval(interval);
        finishOptimization();
      }
    }, 100);
  }

  function finishOptimization() {
    state.ml.isOptimizing = false;
    const btn = document.getElementById("btn-run-optimizer");
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<svg class="w-4 h-4 mr-1.5 text-teal-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg> Jalankan Optimasi ${state.ml.algorithm.toUpperCase()}`;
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
      throw new Error("BemsOptEngine belum dimuat.");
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
    setEl("res-ai-algo", state.ml.algorithm.toUpperCase());

    const resultBox = document.getElementById("ml-results-card");
    if (resultBox) {
      resultBox.classList.remove("hidden");
      resultBox.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    addAuditLog("AI ENGINE", `${state.ml.algorithm.toUpperCase()} Konvergen`,
      `Solusi: ${results.recommendedSetpoint}°C / Fan ${results.recommendedFan} / Z1 ${results.recommendedZone1}% / Z2 ${results.recommendedZone2}% (Hemat ${results.energySavingsPct}%)`, true);
    updateParetoChart();
  }

  // Terapkan rekomendasi hasil optimasi AI langsung ke aktuator hardware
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

    addAuditLog("AI ENGINE", "Deploy Policy", `Rekomendasi ${state.ml.algorithm.toUpperCase()}: AC ${res.recommendedSetpoint}°C, Z1 ${res.recommendedZone1}%, Z2 ${res.recommendedZone2}%`, ok);
    if (ok) showToast(`Rekomendasi ${state.ml.algorithm.toUpperCase()} Berhasil Diterapkan ke Ruangan!`, "success");
    else showToast("MQTT belum terhubung ke broker!", "error");
  }

  // ── Helper Toast ──────────────────────────────────────────────────────────────
  function showToast(msg, type = "success") {
    const toast = document.createElement("div");
    toast.className = `fixed bottom-5 right-5 z-50 px-4 py-3 rounded-xl shadow-lg text-xs font-semibold text-white transition-all transform translate-y-2 opacity-0 flex items-center gap-2 ${
      type === "success" ? "bg-teal-800 border border-teal-600" : "bg-rose-800 border border-rose-600"
    }`;
    toast.innerHTML = `<svg class="w-4 h-4 text-emerald-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg> ${msg}`;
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
    addAuditLog("SAFETY", "Emergency Override", "Shutdown AC & Redupkan Lampu ke 20%", okLamp);
    showToast("EMERGENCY OVERRIDE DIAKTIFKAN: AC dimatikan & lampu diredupkan ke 20%!", "error");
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
      status: ok ? "Terkirim (MQTT)" : "Gagal (MQTT Offline)",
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
        ? "bg-rose-50 text-rose-700 border-rose-200"
        : "bg-emerald-50 text-emerald-700 border-emerald-200";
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

  // ── Sync Hardware Feedback dari MQTT Smartroom ────────────────────────────────
  function syncHardwareFeedback() {
    const brokerStatus = window.liveData?.status?.broker || "connecting";
    const apiConnected = window.liveData?.status?.smartroomApiConnected === true;
    const isOnline = brokerStatus === "online" || apiConnected;
    const mqttEl = document.getElementById("exp-mqtt-status");
    if (mqttEl) {
      if (isOnline) {
        mqttEl.textContent = brokerStatus === "online" ? "Terhubung (Online)" : "Terhubung (Backend API)";
        mqttEl.className = "text-emerald-700 font-bold";
      } else if (brokerStatus === "offline") {
        mqttEl.textContent = "Terputus (Offline)";
        mqttEl.className = "text-rose-700 font-bold";
      } else {
        mqttEl.textContent = "Menghubungkan...";
        mqttEl.className = "text-amber-700 font-bold";
      }
    }

    const ac = window.liveData?.smartroom?.ac;
    if (ac && ac.lastSeen) {
      const fanLbl = window.SmartroomControl ? window.SmartroomControl.numberToFanLabel(ac.fan_speed).toUpperCase() : ac.fan_speed;
      setEl("ac-hw-feedback", `Aktual: ${ac.ac_state || "--"} · ${ac.ac_temp ?? "--"}°C · ${ac.ac_fan_mode || "--"} · Fan ${fanLbl} · ${ac.ac_mode || "MANUAL"}`);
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
      setEl("ac-hw-feedback", "MQTT Terhubung · Menunggu telemetri AC...");
    } else if (brokerStatus === "offline") {
      setEl("ac-hw-feedback", "MQTT Terputus (cek bridge.py / server.py)");
    } else {
      setEl("ac-hw-feedback", "Menghubungkan ke broker MQTT...");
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
    // 1. Chart Respon Dinamika Suhu & Daya AC
    const ctxResp = document.getElementById("experimentResponseChart");
    if (ctxResp && !charts.response) {
      charts.response = new Chart(ctxResp, {
        type: "line",
        data: {
          labels: ["0m", "5m", "10m", "15m", "20m", "25m", "30m", "35m", "40m", "45m", "50m", "60m"],
          datasets: [
            {
              label: "Suhu Ruangan Ta (°C)",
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
              label: "Garis Setpoint Target (°C)",
              data: [24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0, 24.0],
              borderColor: "#e11d48",
              borderDash: [5, 4],
              borderWidth: 2,
              pointRadius: 0,
              yAxisID: "yTemp"
            },
            {
              label: "Konsumsi Daya Kompresor (kW)",
              data: [2.15, 2.10, 1.95, 1.70, 1.45, 1.25, 0.95, 0.82, 0.80, 0.85, 0.82, 0.80],
              borderColor: "#2563eb",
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
              title: { display: true, text: "Suhu (°C)", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v}°C` }
            },
            yPower: {
              type: "linear",
              position: "right",
              min: 0,
              max: 3.0,
              grid: { drawOnChartArea: false },
              title: { display: true, text: "Daya Listrik (kW)", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v} kW` }
            }
          }
        }
      });
    }

    // 2. Chart Pareto Front Multi-Objektif untuk Mode AI
    const ctxPareto = document.getElementById("experimentParetoChart");
    if (ctxPareto && !charts.pareto) {
      charts.pareto = new Chart(ctxPareto, {
        type: "scatter",
        data: {
          datasets: [
            {
              label: "Kandidat Solusi Terdominasi",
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
              label: "Kurva Pareto Front Optimal",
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
              label: "Solusi Terpilih (Deploy Ready)",
              data: [{ x: 23.4, y: 5.4 }],
              backgroundColor: "#f59e0b",
              borderColor: "#b45309",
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
                label: ctx => `Penghematan: ${ctx.raw.x}% kWh · PPD Discomfort: ${ctx.raw.y}%`
              }
            }
          },
          scales: {
            x: {
              title: { display: true, text: "Penghematan Energi (%) — Lebih Tinggi Lebih Baik", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v}%` }
            },
            y: {
              title: { display: true, text: "Ketidaknyamanan PPD (%) — Lebih Rendah Lebih Nyaman", font: { size: 11, weight: "bold" } },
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

  // ── Sinkronisasi Data Real-Time Telemetri ──────────────────────────────────────
  async function syncLiveData() {
    try {
      // 1. Fetch live energy dari MySQL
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

    // 2. Fetch live data dari MQTT store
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

    // Lux meja
    const luxList = [];
    ["lx1_lux", "lx2_lux", "lx3_lux", "lx4_lux"].forEach(k => {
      if (nnzn[k] && nnzn[k].value !== null) luxList.push(parseFloat(nnzn[k].value));
    });
    if (luxList.length > 0) {
      state.liveTelemetry.avgLux = Math.round(luxList.reduce((a, b) => a + b, 0) / luxList.length);
    }

    // Okupansi kamera
    if (camera.person_count !== undefined) {
      state.liveTelemetry.personCount = camera.person_count;
    }

    setEl("live-room-temp", `${fmt(state.liveTelemetry.indoorTemp, 1)} °C`);
    setEl("live-desk-lux", `${state.liveTelemetry.avgLux} Lux`);
    setEl("live-occupancy-count", `${state.liveTelemetry.personCount} Orang`);

    updateLightingFeedback();
  }

  // ── Public API ────────────────────────────────────────────────────────────────
  window.ExperimentService = {
    start() {
      loadStoredSchedules();
      setMode("manual", false);
      renderAcPowerUi(true);
      renderAcSetpointUi(24);
      renderAcFanUi("med");
      renderAcModeUi("cool");
      renderAcFeaturesUi();
      renderLightZoneUi(1, 55);
      renderLightZoneUi(2, 70);
      renderLightPowerUi(true);
      setMlAlgorithm("mopso");
      initCharts();
      renderScheduleTable();
      renderAuditLogTable();
      syncLiveData();
      syncHardwareFeedback();
      window.addEventListener("bems:mqtt-status", syncHardwareFeedback);
      window.addEventListener("bems:smartroom-ac-update", syncHardwareFeedback);
      window.addEventListener("bems:smartroom-lamp-update", syncHardwareFeedback);
      window.addEventListener("bems:smartroom-control-error", (ev) => {
        showToast(`MQTT Error: ${ev?.detail?.message || "Gagal mengirim perintah"}`, "error");
      });
      setInterval(() => {
        syncLiveData();
        syncHardwareFeedback();
      }, 4000);
    },
    setMode,
    runAdaptiveCycle,
    addScheduleEntry,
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
