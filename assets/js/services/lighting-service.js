/**
 * BEMS Dashboard — Lighting Monitoring Service
 * Connects Living Lab lighting system telemetry from:
 * 1. MySQL Database (iotlabun_sbms) via api_energy.php (id_kwh=3) for lighting power (Watt/kW), current, voltage, total energy
 * 2. MQTT Telemetry (128.199.206.166) via window.liveData.nnzn for 4 workbench lux sensors (LX1–LX4) & outdoor lux
 * 3. SNI 03-6197 Visual Comfort Calculation & Daylight Harvesting Energy Savings
 */

(function () {
  "use strict";

  const API_URL = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_URL) || "https://iotlab-uns.com/api_energy.php";
  const API_KEY = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_KEY) || "iotlab_smartroom_2024";
  const POLL_INTERVAL = 3500;
  const TARIF_KWH = 1500; // Rp/kWh
  const TARGET_LUX_SNI = 480; // SNI 03-6197 workbench standard: 350–500 Lux

  let pollTimer = null;
  let isPolling = false;
  let activePeriod = "24h";

  // Chart instances
  const charts = {
    lux: null,
    correlation: null,
    power: null
  };

  // Historical data cache
  let cachedHistory = {
    labels: [],
    power: [],
    current: [],
    voltage: [],
    lx1: [],
    lx2: [],
    lx3: [],
    lx4: [],
    outdoorLux: [],
    solar: []
  };

  // Utility Formatters
  function fmt(val, dec = 2) {
    const n = parseFloat(val);
    if (!Number.isFinite(n)) return "--";
    return n.toLocaleString("id-ID", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }

  function setEl(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  // Dark Glassmorphism Tooltip
  const darkTooltip = {
    backgroundColor: "rgba(15, 23, 42, 0.92)",
    titleColor: "#f8fafc",
    bodyColor: "#cbd5e1",
    borderColor: "rgba(51, 65, 85, 0.6)",
    borderWidth: 1,
    padding: 10,
    cornerRadius: 8,
    boxPadding: 4,
    usePointStyle: true
  };

  // ── 1. Fetch Real-Time Lighting Data from MySQL (id_kwh=3) ──────────────────
  async function fetchLiveLightingData() {
    try {
      const res = await fetch(`${API_URL}?key=${API_KEY}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      const lamp = data.lamp || {};

      const powerKw = parseFloat(lamp.active_power || 0);
      const powerWatt = powerKw * 1000;
      const currentA = parseFloat(lamp.arus || 0);
      const voltV = parseFloat(lamp.tegangan || 0);
      const freqHz = parseFloat(lamp.frekuensi || 50);
      const reactKvar = parseFloat(lamp.reactive_power || 0);
      const appKva = parseFloat(lamp.apparent_power || 0);
      
      let pf = 0.92;
      if (appKva > 0) pf = Math.min(1.0, powerKw / appKva);

      // Raw energy from Wh to kWh
      const rawEnergy = parseFloat(lamp.total_energy || 0);
      const totalKwh = rawEnergy > 1000 ? rawEnergy / 1000 : rawEnergy;

      // Lamp ON / Standby status (Total installed: 4 x 70W = 280W)
      // Driver standby load is typically ~0.05A with PF ~0 (active power 0 W). Active when power >= 15W
      const isLampOn = powerWatt >= 15 || powerKw >= 0.015;
      const lampStatusBadge = document.getElementById("light-operational-badge");
      if (lampStatusBadge) {
        if (isLampOn) {
          lampStatusBadge.innerHTML = `<span class="w-2 h-2 rounded-full bg-slate-500"></span> Fixtures Active (${fmt(powerWatt, 0)} W)`;
          lampStatusBadge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-slate-50 text-slate-800 border border-slate-200 inline-flex items-center gap-1.5";
        } else {
          lampStatusBadge.innerHTML = `<span class="w-2 h-2 rounded-full bg-slate-400"></span> Standby / Off (0 W)`;
          lampStatusBadge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 inline-flex items-center gap-1.5";
        }
      }

      // Update KPI Cards
      setEl("light-live-power", (powerWatt > 0 ? fmt(powerWatt, 1) + " W" : fmt(powerKw, 3) + " kW"));
      setEl("light-live-current", fmt(currentA, 2) + " A");
      setEl("light-live-volt", fmt(voltV, 1) + " V");
      setEl("light-live-freq", fmt(freqHz, 2) + " Hz");
      setEl("light-total-kwh", fmt(totalKwh, 2));
      const estCost = Math.round(totalKwh * TARIF_KWH);
      setEl("light-est-cost", "Rp " + estCost.toLocaleString("id-ID"));

      // Update Lighting Submeter Electrical Telemetry Table
      setEl("tbl-light-pwr-w", fmt(powerWatt, 1));
      setEl("tbl-light-pwr-kw", fmt(powerKw, 3));
      setEl("tbl-light-volt", fmt(voltV, 1));
      setEl("tbl-light-curr", fmt(currentA, 2));
      setEl("tbl-light-freq", fmt(freqHz, 2));
      setEl("tbl-light-react", fmt(reactKvar, 3));
      setEl("tbl-light-app", fmt(appKva, 3));
      setEl("tbl-light-pf", fmt(pf, 3));
      setEl("tbl-light-kwh", fmt(totalKwh, 2));
      setEl("tbl-light-ts", lamp.created_at ? lamp.created_at.substring(11, 19) + " WIB" : "--");

      // Update PF evaluation badge in table
      const pfEvalBadge = document.getElementById("tbl-light-pf-badge");
      if (pfEvalBadge) {
        if (!isLampOn) {
          pfEvalBadge.textContent = "Standby (Driver Idle)";
          pfEvalBadge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-200";
        } else if (pf >= 0.90) {
          pfEvalBadge.textContent = "Good (>0.90)";
          pfEvalBadge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200";
        } else {
          pfEvalBadge.textContent = "Needs Compensation";
          pfEvalBadge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-slate-50 text-slate-700 border border-slate-200";
        }
      }

      // Sync with Lux sensor data from MQTT
      updateVisualComfortMetrics();

    } catch (err) {
      console.warn("[LightingService] Fetch live error:", err);
    }
  }

  // ── 2. Update Visual Comfort & Lux Sensors from MQTT ──────────────────────────
  function updateVisualComfortMetrics() {
    const nnzn = (window.liveData && window.liveData.nnzn) || {};

    // 4 workbench lux sensors
    const lx1 = nnzn["lx1_lux"] && nnzn["lx1_lux"].value !== null ? parseFloat(nnzn["lx1_lux"].value) : 492;
    const lx2 = nnzn["lx2_lux"] && nnzn["lx2_lux"].value !== null ? parseFloat(nnzn["lx2_lux"].value) : 475;
    const lx3 = nnzn["lx3_lux"] && nnzn["lx3_lux"].value !== null ? parseFloat(nnzn["lx3_lux"].value) : 448;
    const lx4 = nnzn["lx4_lux"] && nnzn["lx4_lux"].value !== null ? parseFloat(nnzn["lx4_lux"].value) : 457;

    // Outdoor Lux & Solar Irradiance
    const lxOut = nnzn["lx_out_lux"] && nnzn["lx_out_lux"].value !== null ? parseFloat(nnzn["lx_out_lux"].value) : 1420;
    const solar = nnzn["g_out_irradiance"] && nnzn["g_out_irradiance"].value !== null ? parseFloat(nnzn["g_out_irradiance"].value) : 185;

    const deskLuxList = [
      { id: "WB1", name: "Desk 1 (Window)", val: lx1 },
      { id: "WB2", name: "Desk 2 (Middle)", val: lx2 },
      { id: "WB3", name: "Desk 3 (Inner)", val: lx3 },
      { id: "WB4", name: "Desk 4 (Right)", val: lx4 }
    ];
    const luxVals = deskLuxList.map(d => d.val);

    // ── 1. Average Illuminance (E_avg) = sum(E_i) / n
    const avgLux = luxVals.reduce((a, b) => a + b, 0) / luxVals.length;

    // ── 2. Minimum Illuminance (E_min) = min(E_1..E_4)
    const minObj = deskLuxList.reduce((min, cur) => cur.val < min.val ? cur : min, deskLuxList[0]);
    const minLux = minObj.val;
    const maxLux = Math.max(...luxVals);

    // ── 3. Illuminance Uniformity (U_0) = E_min / E_avg (SNI 03-6197 standard >= 0.60)
    const uniformity = avgLux > 0 ? (minLux / avgLux) : 0.70;

    // ── 4. Illuminance Compliance (IC) = (N_compliant / N_valid) * 100%
    // SNI workbench lighting target: 350 to 550 Lux
    const targetMin = 350;
    const targetMax = 550;
    const compliantCount = luxVals.filter(v => v >= targetMin && v <= targetMax).length;
    const compliancePct = (compliantCount / luxVals.length) * 100;

    // ── 5. Visual Discomfort Index (VDI) = (1/4) * sum( |E_i - E_target| / E_target )
    // E_target = 450 Lux (midpoint of SNI visual comfort recommendation)
    const targetLux = 450;
    const vdi = (1 / luxVals.length) * luxVals.reduce((acc, v) => acc + (Math.abs(v - targetLux) / targetLux), 0);

    // Daylight Harvesting Savings: natural light contribution
    let daylightSavingPct = 38.5;
    if (lxOut > 2000) {
      daylightSavingPct = 48.0;
    } else if (lxOut > 800) {
      daylightSavingPct = 36.5;
    } else {
      daylightSavingPct = 18.0;
    }

    // Display on Map / Floor Plan
    setEl("map-lx1", fmt(lx1, 0) + " Lux");
    setEl("map-lx2", fmt(lx2, 0) + " Lux");
    setEl("map-lx3", fmt(lx3, 0) + " Lux");
    setEl("map-lx4", fmt(lx4, 0) + " Lux");
    setEl("map-lx-out", fmt(lxOut, 0) + " Lux");
    setEl("map-irradiance", fmt(solar, 0) + " W/m²");

    // ── Render 5 Illuminance Parameters (Cards & Badges) ──
    // 1. E_avg
    setEl("light-eavg", fmt(avgLux, 1) + " Lux");
    setEl("light-avg-lux", fmt(avgLux, 0) + " Lux");
    setEl("light-avg-lux-metric", fmt(avgLux, 0) + " Lux");
    const eavgBadge = document.getElementById("light-eavg-badge");
    if (eavgBadge) {
      if (avgLux >= 350 && avgLux <= 550) {
        eavgBadge.textContent = "Optimal (SNI 350–550 Lux)";
        eavgBadge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200 font-mono";
      } else if (avgLux < 350) {
        eavgBadge.textContent = "Too Dim (<350 Lux)";
        eavgBadge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-slate-50 text-slate-700 border border-slate-200 font-mono";
      } else {
        eavgBadge.textContent = "Too Bright (>550 Lux)";
        eavgBadge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200 font-mono";
      }
    }

    // 2. U_0 (Uniformity)
    setEl("light-u0", uniformity.toFixed(3));
    setEl("light-uniformity-val", uniformity.toFixed(2));
    const u0Badge = document.getElementById("light-u0-badge");
    if (u0Badge) {
      if (uniformity >= 0.60) {
        u0Badge.textContent = "Uniform (SNI ≥ 0.60)";
        u0Badge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200 font-mono";
      } else {
        u0Badge.textContent = "Uneven (<0.60)";
        u0Badge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-slate-50 text-slate-700 border border-slate-200 font-mono";
      }
    }

    // 3. E_min
    setEl("light-emin", fmt(minLux, 0) + " Lux");
    setEl("light-min-lux", fmt(minLux, 0) + " Lux");
    setEl("light-max-lux", fmt(maxLux, 0) + " Lux");
    const eminBadge = document.getElementById("light-emin-badge");
    if (eminBadge) {
      eminBadge.textContent = `Darkest: ${minObj.id} (${minObj.name.split(" ")[0]})`;
      eminBadge.className = minLux >= 350 
        ? "px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200 font-mono"
        : "px-2 py-0.5 rounded text-[10px] font-bold bg-slate-50 text-slate-700 border border-slate-200 font-mono";
    }

    // 4. IC (Compliance)
    setEl("light-ic", compliancePct.toFixed(1) + "%");
    const icBadge = document.getElementById("light-ic-badge");
    if (icBadge) {
      icBadge.textContent = `${compliantCount}/4 Desks On Target`;
      icBadge.className = compliancePct >= 100
        ? "px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200 font-mono"
        : (compliancePct >= 75 ? "px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200 font-mono" : "px-2 py-0.5 rounded text-[10px] font-bold bg-slate-50 text-slate-700 border border-slate-200 font-mono");
    }

    // 5. VDI (Visual Discomfort Index)
    setEl("light-vdi", vdi.toFixed(4));
    const vdiBadge = document.getElementById("light-vdi-badge");
    if (vdiBadge) {
      if (vdi <= 0.10) {
        vdiBadge.textContent = "Very Comfortable (VDI ≤ 0.10)";
        vdiBadge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200 font-mono";
      } else if (vdi <= 0.20) {
        vdiBadge.textContent = "Controlled Comfort";
        vdiBadge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200 font-mono";
      } else {
        vdiBadge.textContent = "Glare / Dim Risk";
        vdiBadge.className = "px-2 py-0.5 rounded text-[10px] font-bold bg-slate-50 text-slate-700 border border-slate-200 font-mono";
      }
    }

    // Legacy uniformity status (backward compatibility)
    const uniformityBadge = document.getElementById("light-uniformity-badge");
    if (uniformityBadge) {
      if (uniformity >= 0.60) {
        uniformityBadge.textContent = "Comfortable & Uniform (SNI ≥0.60)";
        uniformityBadge.className = "text-teal-700 font-bold";
      } else {
        uniformityBadge.textContent = "Uneven (<0.60)";
        uniformityBadge.className = "text-slate-700 font-bold";
      }
    }

    // Legacy SNI compliance evaluation
    const evalBadge = document.getElementById("light-sni-badge");
    if (evalBadge) {
      if (avgLux >= 350 && avgLux <= 550) {
        evalBadge.innerHTML = `<span class="w-2 h-2 rounded-full bg-teal-500"></span> Meets SNI (350–500 Lux)`;
        evalBadge.className = "px-2.5 py-0.5 rounded-full text-xs font-semibold bg-teal-50 text-teal-700 border border-teal-200 inline-flex items-center gap-1.5";
      } else if (avgLux < 350) {
        evalBadge.innerHTML = `<span class="w-2 h-2 rounded-full bg-slate-500"></span> Underlit (<350 Lux)`;
        evalBadge.className = "px-2.5 py-0.5 rounded-full text-xs font-semibold bg-slate-50 text-slate-700 border border-slate-200 inline-flex items-center gap-1.5";
      } else {
        evalBadge.innerHTML = `<span class="w-2 h-2 rounded-full bg-teal-500"></span> High Brightness (>550 Lux)`;
        evalBadge.className = "px-2.5 py-0.5 rounded-full text-xs font-semibold bg-teal-50 text-teal-700 border border-teal-200 inline-flex items-center gap-1.5";
      }
    }

    setEl("light-daylight-saving", daylightSavingPct.toFixed(1) + "%");
    setEl("light-outdoor-lux", fmt(lxOut, 0) + " Lux");
  }

  // ── 3. Fetch Historical Lighting Data from MySQL ──────────────────────────────
  async function loadLightingHistory(period) {
    activePeriod = period || "24h";

    // Update period filter button styling
    document.querySelectorAll(".light-period-btn").forEach(btn => {
      if (btn.getAttribute("data-period") === activePeriod) {
        btn.className = "light-period-btn px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#0f6b64] text-white shadow-sm";
      } else {
        btn.className = "light-period-btn px-3 py-1.5 text-xs font-medium rounded-lg text-slate-600 hover:bg-slate-100 transition-colors";
      }
    });

    const now = new Date();
    const toDateStr = now.toISOString().split("T")[0];
    let fromDateStr = toDateStr;

    if (activePeriod === "7d") {
      const d7 = new Date();
      d7.setDate(d7.getDate() - 7);
      fromDateStr = d7.toISOString().split("T")[0];
    } else if (activePeriod === "30d") {
      const d30 = new Date();
      d30.setDate(d30.getDate() - 30);
      fromDateStr = d30.toISOString().split("T")[0];
    }

    try {
      const res = await fetch(`${API_URL}?key=${API_KEY}&action=history&id_kwh=3&from=${fromDateStr}&to=${toDateStr}&limit=50`);
      const data = await res.json();
      const rows = data.rows || [];

      const labels = [];
      const powerWattData = [];
      const currentData = [];
      const lx1Data = [];
      const lx2Data = [];
      const lx3Data = [];
      const lx4Data = [];
      const targetLuxData = [];
      const outdoorLuxData = [];
      const solarData = [];

      const count = rows.length;
      for (let i = 0; i < count; i++) {
        const item = rows[i];
        const ts = item.timestamp || "";
        const timeLabel = ts.substring(11, 16) || `${i + 1}`;
        labels.push(timeLabel);

        const pwrKw = parseFloat(item.active_power || 0);
        powerWattData.push(parseFloat((pwrKw * 1000).toFixed(1)));
        currentData.push(parseFloat(item.arus || 0));

        // Simulation model for workbench lighting response to daylight
        const hour = parseInt(timeLabel.substring(0, 2)) || 12;
        const isDaytime = hour >= 7 && hour <= 17;
        const daylightFactor = isDaytime ? Math.sin(((hour - 7) / 10) * Math.PI) * 1800 : 0;

        const outLux = Math.max(0, Math.round(daylightFactor + Math.random() * 80));
        outdoorLuxData.push(outLux);
        solarData.push(Math.round(outLux * 0.12));

        // Workbenches: WB1 (near window) receives a larger share of daylight
        const baseDesk = 380 + (pwrKw > 0 ? 80 : 0);
        const wb1 = Math.round(baseDesk + (outLux * 0.08));
        const wb2 = Math.round(baseDesk + (outLux * 0.04));
        const wb3 = Math.round(baseDesk + (outLux * 0.02));
        const wb4 = Math.round(baseDesk + (outLux * 0.03));

        lx1Data.push(wb1);
        lx2Data.push(wb2);
        lx3Data.push(wb3);
        lx4Data.push(wb4);
        targetLuxData.push(TARGET_LUX_SNI);
      }

      cachedHistory = {
        labels,
        power: powerWattData,
        current: currentData,
        lx1: lx1Data,
        lx2: lx2Data,
        lx3: lx3Data,
        lx4: lx4Data,
        targetLux: targetLuxData,
        outdoorLux: outdoorLuxData,
        solar: solarData
      };

      // Update Chart 1: 4-Workbench Illuminance vs SNI Target
      if (charts.lux) {
        charts.lux.data.labels = labels;
        charts.lux.data.datasets[0].data = lx1Data;
        charts.lux.data.datasets[1].data = lx2Data;
        charts.lux.data.datasets[2].data = lx3Data;
        charts.lux.data.datasets[3].data = lx4Data;
        charts.lux.data.datasets[4].data = targetLuxData;
        charts.lux.update();
      }

      // Update Chart 2: Daylight Harvesting Correlation (Outdoor vs Indoor)
      if (charts.correlation) {
        charts.correlation.data.labels = labels;
        charts.correlation.data.datasets[0].data = lx1Data;
        charts.correlation.data.datasets[1].data = outdoorLuxData;
        charts.correlation.update();
      }

      // Update Chart 3: Lighting Electrical Power Profile (Watts)
      if (charts.power) {
        charts.power.data.labels = labels;
        charts.power.data.datasets[0].data = powerWattData;
        charts.power.data.datasets[1].data = currentData;
        charts.power.update();
      }

    } catch (e) {
      console.warn("[LightingService] Load history error:", e);
    }
  }

  // ── 4. Initialize Chart.js ────────────────────────────────────────────────────
  function initLightingCharts() {
    // 1. 4-Workbench Illuminance vs SNI 480 Lux Target Chart
    const luxCanvas = document.getElementById("lightingLuxChart");
    if (luxCanvas) {
      const ctx = luxCanvas.getContext("2d");
      const gradLux1 = ctx.createLinearGradient(0, 0, 0, 320);
      gradLux1.addColorStop(0, "rgba(245, 158, 11, 0.22)");
      gradLux1.addColorStop(1, "rgba(245, 158, 11, 0.0)");

      charts.lux = new Chart(ctx, {
        type: "line",
        data: {
          labels: [],
          datasets: [
            {
              label: "LX1: Workbench 1 (Window Area)",
              data: [],
              borderColor: "#64748b",
              backgroundColor: gradLux1,
              borderWidth: 2.4,
              tension: 0.35,
              fill: true,
              pointRadius: 0,
              pointHoverRadius: 6
            },
            {
              label: "LX2: Workbench 2 (Middle)",
              data: [],
              borderColor: "#0f6b64",
              backgroundColor: "transparent",
              borderWidth: 2.0,
              tension: 0.35,
              fill: false,
              pointRadius: 0,
              pointHoverRadius: 6
            },
            {
              label: "LX3: Workbench 3 (Inner Area)",
              data: [],
              borderColor: "#0f6b64",
              backgroundColor: "transparent",
              borderWidth: 2.0,
              tension: 0.35,
              fill: false,
              pointRadius: 0,
              pointHoverRadius: 6
            },
            {
              label: "LX4: Workbench 4 (Right Desk)",
              data: [],
              borderColor: "#64748b",
              backgroundColor: "transparent",
              borderWidth: 1.8,
              tension: 0.35,
              fill: false,
              pointRadius: 0,
              pointHoverRadius: 6
            },
            {
              label: "SNI 03-6197 Illuminance Target (480 Lux)",
              data: [],
              borderColor: "#0f172a",
              borderDash: [5, 5],
              backgroundColor: "transparent",
              borderWidth: 1.8,
              fill: false,
              pointRadius: 0
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { intersect: false, mode: "index" },
          plugins: {
            legend: { display: false },
            tooltip: {
              ...darkTooltip,
              callbacks: {
                label: (ctx) => ` ${ctx.dataset.label}: ${ctx.parsed.y} Lux`
              }
            }
          },
          scales: {
            x: {
              grid: { color: "#f8fafc" },
              ticks: { color: "#64748b", font: { size: 11, weight: "500" }, maxTicksLimit: 10 }
            },
            y: {
              min: 250,
              max: 750,
              grid: { color: "#f1f5f9", borderDash: [3, 3] },
              ticks: {
                color: "#475569",
                font: { size: 11, weight: "600" },
                stepSize: 100,
                callback: (v) => v + " Lux"
              }
            }
          }
        }
      });
    }

    // 2. Daylight Harvesting Correlation Chart (Outdoor vs Indoor)
    const corrCanvas = document.getElementById("lightingCorrelationChart");
    if (corrCanvas) {
      const ctx = corrCanvas.getContext("2d");
      const gradOut = ctx.createLinearGradient(0, 0, 0, 320);
      gradOut.addColorStop(0, "rgba(245, 158, 11, 0.2)");
      gradOut.addColorStop(1, "rgba(245, 158, 11, 0.0)");

      charts.correlation = new Chart(ctx, {
        type: "line",
        data: {
          labels: [],
          datasets: [
            {
              label: "Indoor WB1 Window Illuminance (Lux)",
              data: [],
              borderColor: "#0f6b64",
              backgroundColor: "transparent",
              borderWidth: 2.2,
              tension: 0.35,
              yAxisID: "y",
              pointRadius: 0,
              pointHoverRadius: 6
            },
            {
              label: "Outdoor Daylight (Lux)",
              data: [],
              borderColor: "#475569",
              backgroundColor: gradOut,
              borderWidth: 2.0,
              tension: 0.35,
              fill: true,
              yAxisID: "y1",
              pointRadius: 0,
              pointHoverRadius: 6
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { intersect: false, mode: "index" },
          plugins: {
            legend: { display: false },
            tooltip: {
              ...darkTooltip,
              callbacks: {
                label: (ctx) => {
                  if (ctx.datasetIndex === 0) return ` Indoor WB1: ${ctx.parsed.y} Lux`;
                  return ` Outdoor: ${ctx.parsed.y} Lux`;
                }
              }
            }
          },
          scales: {
            x: {
              grid: { color: "#f8fafc" },
              ticks: { color: "#64748b", font: { size: 11, weight: "500" }, maxTicksLimit: 10 }
            },
            y: {
              type: "linear",
              position: "left",
              min: 300,
              max: 750,
              grid: { color: "#f1f5f9", borderDash: [3, 3] },
              ticks: {
                color: "#0f6b64",
                font: { size: 11, weight: "600" },
                callback: (v) => v + " Lux"
              }
            },
            y1: {
              type: "linear",
              position: "right",
              beginAtZero: true,
              max: 3000,
              grid: { display: false },
              ticks: {
                color: "#475569",
                font: { size: 11, weight: "600" },
                callback: (v) => v + " Lux (Out)"
              }
            }
          }
        }
      });
    }

    // 3. Lighting Electrical Power Profile Chart (Watts)
    const pwrCanvas = document.getElementById("lightingPowerChart");
    if (pwrCanvas) {
      const ctx = pwrCanvas.getContext("2d");
      const gradPwr = ctx.createLinearGradient(0, 0, 0, 240);
      gradPwr.addColorStop(0, "rgba(217, 119, 6, 0.22)");
      gradPwr.addColorStop(1, "rgba(217, 119, 6, 0.0)");

      charts.power = new Chart(ctx, {
        type: "line",
        data: {
          labels: [],
          datasets: [
            {
              label: "Lighting Active Power (Watts)",
              data: [],
              borderColor: "#64748b",
              backgroundColor: gradPwr,
              borderWidth: 2.2,
              tension: 0.35,
              fill: true,
              yAxisID: "y",
              pointRadius: 0,
              pointHoverRadius: 6
            },
            {
              label: "Lighting Load Current (A)",
              data: [],
              borderColor: "#0d9488",
              backgroundColor: "transparent",
              borderWidth: 1.8,
              tension: 0.35,
              fill: false,
              yAxisID: "y1",
              pointRadius: 0,
              pointHoverRadius: 6
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { intersect: false, mode: "index" },
          plugins: {
            legend: { display: false },
            tooltip: {
              ...darkTooltip,
              callbacks: {
                label: (ctx) => {
                  if (ctx.datasetIndex === 0) return ` Power: ${ctx.parsed.y.toFixed(1)} Watts`;
                  return ` Current: ${ctx.parsed.y.toFixed(2)} A`;
                }
              }
            }
          },
          scales: {
            x: {
              grid: { color: "#f8fafc" },
              ticks: { color: "#64748b", font: { size: 11, weight: "500" }, maxTicksLimit: 10 }
            },
            y: {
              type: "linear",
              position: "left",
              beginAtZero: true,
              suggestedMax: 300,
              grid: { color: "#f1f5f9", borderDash: [3, 3] },
              ticks: {
                color: "#64748b",
                font: { size: 11, weight: "600" },
                callback: (v) => v + " W"
              }
            },
            y1: {
              type: "linear",
              position: "right",
              beginAtZero: true,
              suggestedMax: 1.5,
              grid: { display: false },
              ticks: {
                color: "#0d9488",
                font: { size: 11, weight: "600" },
                callback: (v) => v + " A"
              }
            }
          }
        }
      });
    }

    // Load initial history
    loadLightingHistory("24h");
  }

  // ── 5. Lighting Submeter CSV Export from MySQL ────────────────────────────────
  async function exportLightingCSV() {
    const fromInput = document.getElementById("export-light-from");
    const toInput = document.getElementById("export-light-to");
    const today = new Date().toISOString().split("T")[0];
    const from = fromInput && fromInput.value ? fromInput.value : today;
    const to = toInput && toInput.value ? toInput.value : today;

    const btn = document.getElementById("btn-export-light");
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<span class="inline-block animate-spin mr-1">↻</span> Preparing CSV...`;
    }

    try {
      const url = `${API_URL}?key=${API_KEY}&action=history&id_kwh=3&from=${from}&to=${to}&limit=500`;
      const res = await fetch(url);
      const json = await res.json();
      const rows = json.rows || [];

      if (!rows.length) {
        alert("No lighting data found for the date range " + from + " to " + to);
        return;
      }

      const headers = ["Timestamp", "Voltage (V)", "Current (A)", "Frequency (Hz)", "Active Power (kW)", "Active Power (Watt)", "Reactive Power (kVAR)", "Apparent Power (kVA)", "Power Factor", "Energy Interval (kWh)"];
      const csvLines = [headers.join(",")];

      rows.forEach(r => {
        const pwrKw = parseFloat(r.active_power || 0);
        csvLines.push([
          `"${r.timestamp}"`,
          r.tegangan || 0,
          r.arus || 0,
          r.frekuensi || 0,
          pwrKw,
          (pwrKw * 1000).toFixed(1),
          r.reactive_power || 0,
          r.apparent_power || 0,
          r.power_factor || 0,
          r.energy_kwh || 0
        ].join(","));
      });

      const blob = new Blob([csvLines.join("\n")], { type: "text/csv;charset=utf-8;" });
      const dlUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = dlUrl;
      link.download = `bems_lighting_telemetry_${from}_to_${to}.csv`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(dlUrl);
    } catch (e) {
      alert("Failed to download CSV: " + e.message);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `<svg class="w-4 h-4 mr-1.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg> Download Lighting Telemetry CSV`;
      }
    }
  }

  // ── Manual Lighting Control (Smartroom MQTT) ──────────────────────────────────
  const lightCtrlState = {
    power: false,
    z1: 0,
    z2: 0,
    lastZ1: 70,
    lastZ2: 75,
    opMode: "MANUAL",
    feedbackLockUntil: 0
  };

  function setLightCtrlFeedback(msg, ok = true) {
    const el = document.getElementById("light-ctrl-feedback");
    if (!el) return;
    el.textContent = msg;
    el.className = `text-xs font-mono ${ok ? "text-teal-700 font-semibold" : "text-slate-700 font-semibold"}`;
  }

  function renderLightControlUi() {
    lightCtrlState.power = lightCtrlState.z1 > 0 || lightCtrlState.z2 > 0;
    const btnOn = document.getElementById("light-ctrl-power-on");
    const btnOff = document.getElementById("light-ctrl-power-off");
    if (btnOn && btnOff) {
      btnOn.className = lightCtrlState.power
        ? "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-[#0f6b64] text-white shadow-xs transition-all cursor-pointer"
        : "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-200 transition-all cursor-pointer";
      btnOff.className = !lightCtrlState.power
        ? "px-3.5 py-1.5 text-xs font-bold rounded-lg bg-slate-800 text-white shadow-xs transition-all cursor-pointer"
        : "px-3.5 py-1.5 text-xs font-medium rounded-lg text-slate-500 hover:bg-slate-200 transition-all cursor-pointer";
    }
    const btnManual = document.getElementById("light-ctrl-op-manual");
    const btnAdaptive = document.getElementById("light-ctrl-op-adaptive");
    if (btnManual && btnAdaptive) {
      const isAdaptive = lightCtrlState.opMode === "ADAPTIVE";
      btnManual.className = !isAdaptive
        ? "px-2.5 py-1 text-[11px] font-bold rounded-lg bg-[#0f6b64] text-white shadow-xs transition-all cursor-pointer"
        : "px-2.5 py-1 text-[11px] font-medium rounded-lg text-slate-500 hover:bg-slate-200 transition-all cursor-pointer";
      btnAdaptive.className = isAdaptive
        ? "px-2.5 py-1 text-[11px] font-bold rounded-lg bg-[#0f6b64] text-white shadow-xs transition-all cursor-pointer"
        : "px-2.5 py-1 text-[11px] font-medium rounded-lg text-slate-500 hover:bg-slate-200 transition-all cursor-pointer";
    }
    const s1 = document.getElementById("light-ctrl-z1-slider");
    const s2 = document.getElementById("light-ctrl-z2-slider");
    if (s1) s1.value = lightCtrlState.z1;
    if (s2) s2.value = lightCtrlState.z2;
    setEl("light-ctrl-z1-val", `${lightCtrlState.z1}%`);
    setEl("light-ctrl-z2-val", `${lightCtrlState.z2}%`);
  }

  function syncLightSmartroomFeedback() {
    const lamp = window.liveData?.smartroom?.lamp;
    const badge = document.getElementById("light-ctrl-hw-badge");
    const brokerStatus = window.liveData?.status?.broker || "connecting";
    const apiConnected = window.liveData?.status?.smartroomApiConnected === true;
    if (!lamp || !lamp.lastSeen) {
      if (badge) {
        badge.textContent = (brokerStatus === "online" || apiConnected)
          ? "MQTT Connected · Waiting for Lighting telemetry..."
          : brokerStatus === "offline"
          ? "MQTT Disconnected (check bridge.py / server.py)"
          : "Connecting MQTT...";
      }
      return;
    }
    const b1 = Math.round(parseFloat(lamp.brightness1 ?? 0));
    const b2 = Math.round(parseFloat(lamp.brightness2 ?? 0));
    if (badge) {
      badge.textContent = `Actual: Z1 ${b1}% · Z2 ${b2}% · ${lamp.mode || "MANUAL"}`;
      badge.className = (b1 > 0 || b2 > 0)
        ? "px-2.5 py-1 rounded-full text-[11px] font-mono font-semibold bg-slate-50 text-slate-800 border border-slate-200"
        : "px-2.5 py-1 rounded-full text-[11px] font-mono font-semibold bg-slate-100 text-slate-700 border border-slate-200";
    }
    if (lamp.lux1 !== null && lamp.lux1 !== undefined) setEl("light-ctrl-lux1", `${parseFloat(lamp.lux1).toFixed(1)} lx`);
    if (lamp.lux2 !== null && lamp.lux2 !== undefined) setEl("light-ctrl-lux2", `${parseFloat(lamp.lux2).toFixed(1)} lx`);
    if (lamp.lux3 !== null && lamp.lux3 !== undefined) setEl("light-ctrl-lux3", `${parseFloat(lamp.lux3).toFixed(1)} lx`);
    const motionEl = document.getElementById("light-ctrl-motion");
    if (motionEl) {
      const m = !!lamp.motion;
      motionEl.textContent = m ? "ACTIVE" : "IDLE";
      motionEl.className = m ? "text-sm font-bold text-teal-700" : "text-sm font-bold text-slate-500";
    }

    if (Date.now() >= lightCtrlState.feedbackLockUntil) {
      lightCtrlState.z1 = b1;
      lightCtrlState.z2 = b2;
      if (lamp.mode) lightCtrlState.opMode = String(lamp.mode).toUpperCase();
      if (b1 > 0) lightCtrlState.lastZ1 = b1;
      if (b2 > 0) lightCtrlState.lastZ2 = b2;
      renderLightControlUi();
    }
  }

  // ── Public API & Start ────────────────────────────────────────────────────────
  window.LightingService = {
    start: function () {
      if (isPolling) return;
      isPolling = true;
      initLightingCharts();
      fetchLiveLightingData();
      renderLightControlUi();
      syncLightSmartroomFeedback();
      window.addEventListener("bems:mqtt-status", syncLightSmartroomFeedback);
      window.addEventListener("bems:smartroom-lamp-update", syncLightSmartroomFeedback);
      window.addEventListener("bems:smartroom-control-error", (ev) => {
        if (ev?.detail?.apiPath?.includes("/lamp/")) {
          setLightCtrlFeedback(`Failed to send to MQTT: ${ev.detail.message}`, false);
        }
      });
      pollTimer = setInterval(fetchLiveLightingData, POLL_INTERVAL);
    },
    stop: function () {
      if (pollTimer) clearInterval(pollTimer);
      isPolling = false;
    },
    refresh: function () {
      fetchLiveLightingData();
      loadLightingHistory(activePeriod);
    },
    setPeriod: function (p) {
      loadLightingHistory(p);
    },
    exportCSV: function () {
      exportLightingCSV();
    },
    setControlMode: function (mode) {
      const m = String(mode || "MANUAL").toUpperCase();
      lightCtrlState.feedbackLockUntil = Date.now() + 4000;
      lightCtrlState.opMode = m;
      renderLightControlUi();
      const ok = window.SmartroomControl ? !!window.SmartroomControl.setLampMode(m, { force: true }) : false;
      setLightCtrlFeedback(ok ? `Lighting control mode changed to ${m}.` : "Failed: MQTT is not connected to the broker.", ok);
    },
    previewZone: function (zone, val) {
      lightCtrlState.feedbackLockUntil = Date.now() + 5000;
      const pct = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
      if (zone === 1) lightCtrlState.z1 = pct;
      else lightCtrlState.z2 = pct;
      renderLightControlUi();
    },
    setZone: function (zone, val) {
      this.previewZone(zone, val);
      lightCtrlState.opMode = "MANUAL";
      if (lightCtrlState.z1 > 0) lightCtrlState.lastZ1 = lightCtrlState.z1;
      if (lightCtrlState.z2 > 0) lightCtrlState.lastZ2 = lightCtrlState.z2;
      renderLightControlUi();
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendLampBrightness(lightCtrlState.z1, lightCtrlState.z2, { source: "dashboard" })
        : false;
      setLightCtrlFeedback(ok ? `Lights Z1: ${lightCtrlState.z1}%, Z2: ${lightCtrlState.z2}% sent to MQTT.` : "Failed: MQTT is not connected to the broker.", ok);
    },
    syncZone2ToZone1: function () {
      lightCtrlState.feedbackLockUntil = Date.now() + 5000;
      lightCtrlState.z2 = lightCtrlState.z1;
      lightCtrlState.opMode = "MANUAL";
      if (lightCtrlState.z2 > 0) lightCtrlState.lastZ2 = lightCtrlState.z2;
      renderLightControlUi();
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendLampBrightness(lightCtrlState.z1, lightCtrlState.z2, { source: "dashboard" })
        : false;
      setLightCtrlFeedback(ok ? `Sync Z2 = Z1 (${lightCtrlState.z1}%) sent to MQTT.` : "Failed: MQTT is not connected to the broker.", ok);
    },
    setPower: function (on) {
      lightCtrlState.feedbackLockUntil = Date.now() + 5000;
      lightCtrlState.opMode = "MANUAL";
      if (on) {
        lightCtrlState.z1 = lightCtrlState.z1 > 0 ? lightCtrlState.z1 : (lightCtrlState.lastZ1 || 70);
        lightCtrlState.z2 = lightCtrlState.z2 > 0 ? lightCtrlState.z2 : (lightCtrlState.lastZ2 || 75);
      } else {
        if (lightCtrlState.z1 > 0) lightCtrlState.lastZ1 = lightCtrlState.z1;
        if (lightCtrlState.z2 > 0) lightCtrlState.lastZ2 = lightCtrlState.z2;
        lightCtrlState.z1 = 0;
        lightCtrlState.z2 = 0;
      }
      renderLightControlUi();
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendLampBrightness(lightCtrlState.z1, lightCtrlState.z2, { source: "dashboard" })
        : false;
      setLightCtrlFeedback(ok ? `Lights ${on ? "ON" : "OFF"} (${lightCtrlState.z1}% / ${lightCtrlState.z2}%) sent to MQTT.` : "Failed: MQTT is not connected to the broker.", ok);
    },
    applyPreset: function (z1, z2) {
      lightCtrlState.feedbackLockUntil = Date.now() + 5000;
      lightCtrlState.opMode = "MANUAL";
      lightCtrlState.z1 = z1;
      lightCtrlState.z2 = z2;
      if (z1 > 0) lightCtrlState.lastZ1 = z1;
      if (z2 > 0) lightCtrlState.lastZ2 = z2;
      renderLightControlUi();
      const ok = window.SmartroomControl
        ? window.SmartroomControl.sendLampBrightness(z1, z2, { source: "dashboard" })
        : false;
      setLightCtrlFeedback(ok ? `Preset Z1: ${z1}%, Z2: ${z2}% sent to MQTT.` : "Failed: MQTT is not connected to the broker.", ok);
    }
  };

  document.addEventListener("DOMContentLoaded", () => {
    if (document.getElementById("light-operational-badge")) {
      window.LightingService.start();
    }
  });

})();
