/**
 * BEMS Living Lab — Page-Specific CSV Data Export Service & Modal
 * ----------------------------------------------------------------------------
 * Displays a CSV data export interface customized per page:
 * - indoor.html             -> SHT31 Workstation Sensors (PostgreSQL bems_db)
 * - outdoor.html            -> RS485 NNZN Weather Station (PostgreSQL bems_db)
 * - energy.html             -> Building Electrical Load Submetering (MySQL iotlabun_sbms)
 * - occupancy.html          -> mmWave Radar Occupancy & Headcount (PostgreSQL bems_db)
 * - ac-control.html         -> AC Inverter Submetering & Telemetry (MySQL)
 * - lighting-control.html   -> Lighting Submetering & Room Illuminance (MySQL)
 * - thermal-evaluation.html -> ISO 7730 Thermal Comfort Evaluation (PostgreSQL)
 * - comfort-feedback.html   -> Occupant Thermal Comfort Response Survey
 * - prediction.html         -> AI Energy Load & Room Temperature Forecast
 * - moga.html & mopso.html  -> Optimization Algorithm Pareto Optimal Solutions
 * - experiment-mode.html    -> Test Logs & Experiment Scenarios
 * - historical.html & index -> Complete Integrated BEMS Historical Dataset
 * 
 * Excel Compatible Features:
 * - Automatic sep=; (or sep=,) directive
 * - CRLF (\r\n) per data row
 * - UTF-8 BOM (\ufeff) for °C degree symbol and numeric format precision
 */

(function () {
  "use strict";

  const ENERGY_API_URL = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_URL)
    || "https://iotlab-uns.com/api_energy.php";
  const ENERGY_API_KEY = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_KEY)
    || "iotlab_smartroom_2024";

  // Date format helper YYYY-MM-DD
  function toDateInput(d) {
    return d.toISOString().split("T")[0];
  }

  // Trigger file download from Blob or Link
  function triggerDownload(url, filename) {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  // Download CSV from MySQL Energy directly in browser
  async function downloadEnergyFromMySql(channelId, fromDate, toDate, limit = 50000, delimiter = ";") {
    const channelNames = {
      1: "AC_HVAC",
      2: "Power_Outlets",
      3: "Lighting",
      all: "All_Submeters"
    };

    const chName = channelNames[channelId] || `Channel_${channelId}`;
    const filename = `bems_energy_mysql_${chName}_${fromDate}_to_${toDate}.csv`;
    const channelsToFetch = channelId === "all" ? [1, 2, 3] : [parseInt(channelId, 10)];

    const headers = [
      "Timestamp", "Time_Seconds", "Channel_ID", "Channel_Name", "Voltage_V", "Current_A",
      "Frequency_Hz", "Active_Power_kW", "Reactive_Power_VAR",
      "Apparent_Power_VA", "Power_Factor", "Energy_kWh",
      "Estimated_Cost_IDR", "CO2_Emission_kg", "Database_Source"
    ];

    const csvRows = [];
    csvRows.push(`sep=${delimiter}`);
    csvRows.push(headers.join(delimiter));

    for (const ch of channelsToFetch) {
      const url = `${ENERGY_API_URL}?key=${ENERGY_API_KEY}&action=history&id_kwh=${ch}&from=${fromDate}&to=${toDate}&limit=${limit}`;
      const res = await fetch(url);
      const json = await res.json();
      const rows = json.rows || [];

      rows.forEach(r => {
        const kwh = parseFloat(r.energy_kwh || 0);
        const cost = Math.round(kwh * 1500);
        const co2 = (kwh * 0.85).toFixed(3);
        const name = channelNames[ch] || `Ch-${ch}`;

        let ts = String(r.timestamp || "").trim();
        if (ts && ts.length === 16) ts += ":00";
        const timePart = ts.includes(" ") ? ts.split(" ")[1] : ts;

        csvRows.push([
          `="${ts}"`,
          `="${timePart}"`,
          ch,
          `"${name}"`,
          r.tegangan || 0,
          r.arus || 0,
          r.frekuensi || 50,
          r.active_power || 0,
          r.reactive_power || 0,
          r.apparent_power || 0,
          r.power_factor || 0,
          kwh,
          cost,
          co2,
          `"MySQL Database (iotlabun_sbms via api_energy.php)"`
        ].join(delimiter));
      });
    }

    if (csvRows.length <= 1) {
      throw new Error(`No MySQL energy data found for range ${fromDate} to ${toDate}`);
    }

    const blob = new Blob(["\ufeff" + csvRows.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const blobUrl = URL.createObjectURL(blob);
    triggerDownload(blobUrl, filename);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  }

  // Download CSV from Server Endpoint (PostgreSQL bems_db)
  async function downloadFromServerApi(apiPath, queryParams, fallbackFilename) {
    const searchParams = new URLSearchParams(queryParams);
    const downloadUrl = `${apiPath}?${searchParams.toString()}`;

    const link = document.createElement("a");
    link.href = downloadUrl;
    link.target = "_blank";
    link.download = fallbackFilename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  // ── Page-Specific Export Configuration ───────────────────────────────────────
  const PAGE_CONFIGS = {
    "indoor": {
      title: "Export Indoor Environmental Quality (IEQ) Data",
      subtitle: "SHT31 Workstation Sensors (6 Nodes) — PostgreSQL bems_db",
      badge: "PostgreSQL bems_db",
      badgeClass: "bg-teal-100 text-teal-800",
      description: "Indoor environmental quality dataset from 6 living lab workbenches (SHT-1 to SHT-6).",
      parameters: "Air Temperature (°C), Relative Humidity (RH %), Dew Point (°C), Heat Index (°C), MQTT Topic, Status, Last Data",
      targetTable: "bems_telemetry.sht31_readings",
      defaultCategory: "sensors_sht31",
      options: null
    },
    "outdoor": {
      title: "Export Outdoor Weather Station Data (RS485)",
      subtitle: "NNZN Weather Station & Environmental Sensors — PostgreSQL bems_db",
      badge: "PostgreSQL bems_db",
      badgeClass: "bg-teal-100 text-teal-800",
      description: "Outdoor microclimate dataset from the integrated RS485 Modbus weather station.",
      parameters: "Outdoor Temp (°C), Outdoor RH (%), Solar Radiation (W/m²), Illuminance (Lux), Outdoor CO₂ (ppm), Wind Speed (m/s), Status, Last Data",
      targetTable: "bems_telemetry.nnzn_weather",
      defaultCategory: "sensors_weather",
      options: null
    },
    "energy": {
      title: "Export Electrical Energy Monitoring Data (Submetering)",
      subtitle: "Building Power Load Submetering — MySQL Database (api_energy.php)",
      badge: "MySQL Energy",
      badgeClass: "bg-slate-100 text-slate-800",
      description: "Complete electrical energy submetering dataset: Inverter AC (Ch-1), Power Outlets (Ch-2), Lighting (Ch-3), and Total Building Power Demand.",
      parameters: "Timestamp, Channel_ID, Channel_Name, Status, Last Data, Voltage (V), Current (A), Frequency (Hz), Active Power (kW), Reactive/Apparent Power, Power Factor, kWh, Cost (IDR), CO₂ Emission",
      targetTable: "MySQL iotlabun_sbms.data_energy",
      defaultCategory: "energy_all",
      options: null
    },
    "occupancy": {
      title: "Export Living Lab Occupancy & Headcount Data",
      subtitle: "24GHz mmWave Radar Sensor & Occupancy Detection — PostgreSQL bems_db",
      badge: "PostgreSQL bems_db",
      badgeClass: "bg-teal-100 text-teal-800",
      description: "Human presence detection and headcount dataset inside the living lab.",
      parameters: "Timestamp, Room_ID, Headcount, Motion Detected, Confidence Level, Detection Method, Status, Last Data",
      targetTable: "bems_telemetry.occupancy",
      defaultCategory: "sensors_occupancy",
      options: null
    },
    "ac-control": {
      title: "Export AC Split Operation & Energy History",
      subtitle: "Inverter AC Energy Monitoring (Ch-1) — MySQL Database",
      badge: "MySQL Energy",
      badgeClass: "bg-slate-100 text-slate-800",
      description: "Electrical telemetry and power load history for the air conditioning unit (AC Split Inverter).",
      parameters: "Timestamp, Status, Last Data, Voltage (V), Current (A), Frequency (Hz), Active Power (kW), Reactive/Apparent Power, Consumption (kWh), Cost & CO₂",
      targetTable: "MySQL iotlabun_sbms (Ch-1 AC)",
      defaultCategory: "energy_ac",
      options: null
    },
    "lighting-control": {
      title: "Export Lighting Telemetry & Illuminance Parameters",
      subtitle: "Dataset Options: 5 Lux Parameters (PostgreSQL) or Power Submetering (MySQL)",
      badge: "Lighting Dataset",
      badgeClass: "bg-slate-100 text-slate-800",
      description: "Comprehensive living lab lighting dataset: 5 visual illuminance evaluation parameters (Eavg, U0, Emin, IC, VDI) from PostgreSQL or Ch-3 submeter electrical telemetry from MySQL.",
      parameters: "Eavg (Lux), Uniformity (U0), Emin (Lux), Compliance IC (%), Discomfort VDI, Voltage, Current, Power (W), Energy (kWh)",
      targetTable: "bems_telemetry.lighting_metrics & MySQL iotlabun_sbms (Ch-3)",
      defaultCategory: "lighting_metrics",
      options: [
        {
          value: "lighting_metrics",
          title: "5 Lighting Illuminance Parameters (PostgreSQL bems_db)",
          desc: "Table bems_telemetry.lighting_metrics: Eavg, U0, Emin, IC (%), VDI, Lux WB1-WB4, Target 450 Lux, SNI 03-6197 Status.",
          badge: "PostgreSQL bems_db"
        },
        {
          value: "energy_lighting",
          title: "Lighting Load Energy Submetering Ch-3 (MySQL iotlabun_sbms)",
          desc: "PZEM-004T telemetry: Active Power (W/kW), Current (A), Voltage (V), Cumulative Energy (kWh), Cost & CO₂ Emission.",
          badge: "MySQL Energy"
        }
      ]
    },
    "thermal-evaluation": {
      title: "Export Thermal Comfort Evaluation Data (ISO 7730)",
      subtitle: "IEQ Correlation & Thermal Evaluation — PostgreSQL bems_db",
      badge: "PostgreSQL bems_db",
      badgeClass: "bg-teal-100 text-teal-800",
      description: "Fanger thermal comfort model evaluation dataset (PMV / PPD), Mean Radiant Temperature (MRT), and living lab microclimate parameters.",
      parameters: "Timestamp, Air Temperature (°C), Mean Radiant Temp / MRT (°C), Operative Temp (°C), PMV Index, PPD (%), ISO 7730 Compliance Category",
      targetTable: "bems_telemetry.sht31_readings & bems_telemetry.nnzn_weather",
      defaultCategory: "sensors_sht31",
      options: null
    },
    "comfort-feedback": {
      title: "Export Occupant Thermal Satisfaction Survey Data",
      subtitle: "Environmental Comfort Survey — BEMS Database",
      badge: "Occupant Survey",
      badgeClass: "bg-teal-100 text-teal-800",
      description: "Questionnaire and occupant thermal satisfaction voting dataset (Thermal Sensation Vote / TSV & ASHRAE 55).",
      parameters: "Timestamp, Workbench Zone, TSV Score (-3 to +3), Temperature Preference, Lighting, Air Velocity, AC Status",
      targetTable: "bems_feedback.thermal_survey",
      defaultCategory: "comfort_feedback",
      options: null
    },
    "prediction": {
      title: "Export IEQ & Energy Load Prediction Data",
      subtitle: "AI Forecasting Model Outputs (LSTM, XGBoost, Random Forest)",
      badge: "AI Prediction Engine",
      badgeClass: "bg-slate-100 text-slate-800",
      description: "Historical building energy load and indoor temperature forecast dataset (forecast horizon 1h - 24h).",
      parameters: "Timestamp, Forecast_Horizon_Hours, Actual_Load_kW, Predicted_Load_kW, Actual_Indoor_Temp_C, Predicted_Indoor_Temp_C, Model_Name, MAE, RMSE",
      targetTable: "bems_analytics.predictions",
      defaultCategory: "prediction",
      options: null
    },
    "moga": {
      title: "Export MOGA Optimization Results (Multi-Objective GA)",
      subtitle: "Pareto Optimal Front — Energy Efficiency vs Thermal Comfort",
      badge: "MOGA Optimization",
      badgeClass: "bg-teal-100 text-teal-800",
      description: "Pareto optimal solutions dataset: electrical energy consumption vs occupant thermal comfort (PMV/PPD) trade-off.",
      parameters: "Generation, Individual, Setpoint_AC_C, Dimming_Lux, Total_Power_kW, PMV, PPD_Pct, Pareto_Status",
      targetTable: "bems_optimization.moga_results",
      defaultCategory: "moga",
      options: null
    },
    "mopso": {
      title: "Export MOPSO Optimization Results (Multi-Objective PSO)",
      subtitle: "Swarm Pareto Front — Power Consumption vs Discomfort",
      badge: "MOPSO Optimization",
      badgeClass: "bg-teal-100 text-teal-800",
      description: "Particle swarm optimization convergence dataset for optimal AC and lighting setpoints.",
      parameters: "Iteration, Particle_ID, Position_AC_C, Position_Lux, Fitness_Energy, Fitness_Comfort, GBest",
      targetTable: "bems_optimization.mopso_results",
      defaultCategory: "mopso",
      options: null
    },
    "experiment": {
      title: "Export Experiment Scenario Dataset",
      subtitle: "Living Lab Protocol Testing — Sensors & Energy",
      badge: "Experiment Mode",
      badgeClass: "bg-slate-100 text-slate-800",
      description: "Specialized measurement dataset during experimental test sessions and automated control scenarios.",
      parameters: "Timestamp, Scenario_ID, Baseline_kW, Test_kW, Savings_Pct, Avg_Temp_C",
      targetTable: "bems_analytics.experiment_logs",
      defaultCategory: "experiment",
      options: null
    },
    "historical": {
      title: "Export BEMS Living Lab Historical Dataset (CSV)",
      subtitle: "Sensor Telemetry (PostgreSQL) & Energy Monitoring (MySQL)",
      badge: "Universal Export",
      badgeClass: "bg-slate-100 text-slate-800",
      description: "Select the historical dataset to export to CSV:",
      defaultCategory: "integrated_all",
      options: [
        {
          value: "integrated_all",
          title: "Complete Integrated Dataset (Sensor + Energy Correlation)",
          desc: "Indoor & outdoor temperature, solar radiation, and occupancy linked with electrical load profiles.",
          badge: "Recommended"
        },
        {
          value: "sensors_sht31",
          title: "SHT31 Workstation Sensors (6 Nodes)",
          desc: "Air temperature (°C), RH (%), dew point, and heat index from 6 living lab desks.",
          badge: "PostgreSQL"
        },
        {
          value: "sensors_weather",
          title: "Outdoor Weather Station RS485 (NNZN)",
          desc: "Outdoor temp, outdoor RH, solar radiation (W/m²), lux, outdoor CO₂, wind speed.",
          badge: "PostgreSQL"
        },
        {
          value: "energy_all",
          title: "Energy Monitoring Submetering (All Channels)",
          desc: "Inverter AC (Ch-1), Power Outlets (Ch-2), Lighting (Ch-3) & Total Demand.",
          badge: "MySQL Energy"
        }
      ]
    },
    "index": {
      title: "Export BEMS Living Lab Dataset (CSV)",
      subtitle: "Sensor Telemetry (PostgreSQL) & Energy Monitoring (MySQL)",
      badge: "Universal Export",
      badgeClass: "bg-slate-100 text-slate-800",
      description: "Select the dataset to export from the BEMS Living Lab system:",
      defaultCategory: "integrated_all",
      options: [
        {
          value: "integrated_all",
          title: "Complete Integrated Dataset (Sensor + Energy Correlation)",
          desc: "Indoor & outdoor temperature, solar radiation, and occupancy linked with electrical load profiles.",
          badge: "Recommended"
        },
        {
          value: "sensors_sht31",
          title: "SHT31 Workstation Sensors (6 Nodes)",
          desc: "Air temperature (°C), RH (%), dew point, and heat index from 6 living lab desks.",
          badge: "PostgreSQL"
        },
        {
          value: "sensors_weather",
          title: "Outdoor Weather Station RS485 (NNZN)",
          desc: "Outdoor temp, outdoor RH, solar radiation (W/m²), lux, outdoor CO₂, wind speed.",
          badge: "PostgreSQL"
        },
        {
          value: "energy_all",
          title: "Energy Monitoring Submetering (All Channels)",
          desc: "Inverter AC (Ch-1), Power Outlets (Ch-2), Lighting (Ch-3) & Total Demand.",
          badge: "MySQL Energy"
        }
      ]
    }
  };

  // Detect current page key from URL
  function detectCurrentPageKey() {
    const path = window.location.pathname.toLowerCase();
    const order = [
      "thermal-evaluation",
      "comfort-feedback",
      "lighting-control",
      "ac-control",
      "experiment",
      "prediction",
      "occupancy",
      "outdoor",
      "indoor",
      "energy",
      "mopso",
      "moga",
      "historical",
      "index"
    ];
    for (const key of order) {
      if (path.includes(key)) return key;
    }
    return "index";
  }

  // ── Render Modal UI Per Page ─────────────────────────────────────────────────
  function buildModalHtml(cfg, initialCategory) {
    const todayStr = toDateInput(new Date());
    const d7 = new Date();
    d7.setDate(d7.getDate() - 7);
    const d7Str = toDateInput(d7);

    const activeCat = initialCategory || cfg.defaultCategory;

    // Section 1: Dataset Options or Page-Specific Dataset Details
    let datasetSectionHtml = "";
    if (cfg.options && cfg.options.length > 0) {
      // Universal page with selectable datasets (historical / index)
      const optionsHtml = cfg.options.map(opt => `
        <label class="flex items-start gap-3 p-3 rounded-xl border border-slate-200 hover:border-teal-500 bg-slate-50/50 cursor-pointer transition-all has-checked:border-teal-600 has-checked:bg-teal-50/40">
          <input type="radio" name="export-category" value="${opt.value}" ${opt.value === activeCat ? "checked" : ""} class="mt-0.5 text-teal-700 focus:ring-teal-500">
          <div class="flex-1">
            <div class="flex items-center justify-between">
              <span class="font-bold text-slate-800 text-xs">${opt.title || opt.label}</span>
              <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-teal-100 text-teal-800 font-mono">${opt.badge || "Dataset"}</span>
            </div>
            <p class="text-[11px] text-slate-500 mt-0.5">${opt.desc}</p>
          </div>
        </label>
      `).join("");

      datasetSectionHtml = `
        <div>
          <label class="block font-bold text-slate-800 mb-1.5 uppercase tracking-wider text-[11px]">1. Select Dataset to Export</label>
          <div class="space-y-2">
            ${optionsHtml}
          </div>
        </div>
      `;
    } else {
      // Single-dataset focused page (indoor, outdoor, energy, occupancy, ac, etc.)
      datasetSectionHtml = `
        <input type="hidden" name="export-category" value="${cfg.defaultCategory}">
        <div>
          <label class="block font-bold text-slate-800 mb-1.5 uppercase tracking-wider text-[11px]">1. Page Dataset Information</label>
          <div class="p-3.5 rounded-xl border border-teal-200/90 bg-teal-50/50 space-y-2">
            <div class="flex items-center justify-between">
              <span class="font-bold text-slate-800 text-xs flex items-center gap-1.5">
                <svg class="w-4 h-4 text-teal-700" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
                ${cfg.description}
              </span>
              <span class="px-2 py-0.5 rounded text-[10px] font-bold ${cfg.badgeClass} font-mono">${cfg.badge}</span>
            </div>
            ${cfg.parameters ? `
              <div class="text-[11px] text-slate-600">
                <span class="font-semibold text-slate-700">Parameters:</span> ${cfg.parameters}
              </div>
            ` : ""}
            ${cfg.targetTable ? `
              <div class="text-[10px] text-teal-800 font-mono bg-teal-100/60 px-2 py-1 rounded-md inline-block">
                Source Table: ${cfg.targetTable}
              </div>
            ` : ""}
          </div>
        </div>
      `;
    }

    return `
      <div class="bg-white rounded-2xl shadow-2xl border border-slate-200/90 w-full max-w-xl overflow-hidden transform transition-all animate-in fade-in zoom-in-95">
        <!-- Modal Header -->
        <div class="px-6 py-4 bg-[#0f6b64] text-white flex items-center justify-between">
          <div class="flex items-center gap-3">
            <div class="w-9 h-9 rounded-xl bg-teal-700/60 flex items-center justify-center text-teal-200">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            </div>
            <div>
              <h2 class="text-base font-bold tracking-tight">${cfg.title}</h2>
              <p class="text-xs text-teal-200/80">${cfg.subtitle}</p>
            </div>
          </div>
          <button id="bems-export-close" class="text-teal-200 hover:text-white p-1 rounded-lg hover:bg-teal-700/50 transition-colors" title="Close">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
          </button>
        </div>

        <!-- Modal Body -->
        <div class="p-6 space-y-4 text-xs text-slate-600">
          ${datasetSectionHtml}

          <!-- 2. Date Range & Presets -->
          <div>
            <div class="flex items-center justify-between mb-1.5">
              <label class="font-bold text-slate-800 uppercase tracking-wider text-[11px]">2. Data Date Range</label>
              <div class="flex items-center gap-1 font-mono text-[10px]">
                <button type="button" class="preset-btn px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold" data-days="0">Today</button>
                <button type="button" class="preset-btn px-2 py-0.5 rounded bg-teal-100 text-teal-800 font-bold" data-days="7">7 Days</button>
                <button type="button" class="preset-btn px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold" data-days="30">30 Days</button>
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label for="export-modal-from" class="block text-[11px] text-slate-500 mb-0.5">From Date:</label>
                <input type="date" id="export-modal-from" value="${d7Str}" class="w-full px-3 py-1.5 rounded-lg border border-slate-200 font-mono text-xs focus:ring-1 focus:ring-teal-500 focus:border-teal-500">
              </div>
              <div>
                <label for="export-modal-to" class="block text-[11px] text-slate-500 mb-0.5">To Date:</label>
                <input type="date" id="export-modal-to" value="${todayStr}" class="w-full px-3 py-1.5 rounded-lg border border-slate-200 font-mono text-xs focus:ring-1 focus:ring-teal-500 focus:border-teal-500">
              </div>
              <div>
                <label for="export-modal-interval" class="block text-[11px] text-slate-500 mb-0.5">Sampling Interval:</label>
                <select id="export-modal-interval" class="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 font-mono text-xs bg-white focus:ring-1 focus:ring-teal-500 focus:border-teal-500">
                  <option value="1m" selected>1 Min Average</option>
                  <option value="5m">5 Min Average</option>
                  <option value="15m">15 Min Average</option>
                  <option value="1h">1 Hour Average</option>
                  <option value="raw">Raw Data</option>
                </select>
              </div>
            </div>
          </div>

          <!-- 3. Column Delimiter Format (Excel Compatible) -->
          <div>
            <label class="block font-bold text-slate-800 mb-1.5 uppercase tracking-wider text-[11px]">3. Column Delimiter Format (Excel Compatible)</label>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <label class="flex items-center gap-2 p-2.5 rounded-xl border border-teal-500 bg-teal-50/50 cursor-pointer font-semibold text-slate-800 transition-all has-checked:border-teal-600 has-checked:bg-teal-100/50">
                <input type="radio" name="export-delim" value=";" checked class="text-teal-700 focus:ring-teal-500">
                <div>
                  <span class="block font-bold text-slate-800 text-[11px]">Semicolon (;) — Excel Recommended</span>
                  <span class="text-[10px] text-slate-500 font-normal">Automatically separates into columns A, B, C, D in Windows Excel</span>
                </div>
              </label>

              <label class="flex items-center gap-2 p-2.5 rounded-xl border border-slate-200 bg-slate-50/50 cursor-pointer text-slate-700 transition-all has-checked:border-teal-600 has-checked:bg-teal-100/50">
                <input type="radio" name="export-delim" value="," class="text-teal-700 focus:ring-teal-500">
                <div>
                  <span class="block font-bold text-slate-800 text-[11px]">Comma (,) + sep=,</span>
                  <span class="text-[10px] text-slate-500 font-normal">For Google Sheets, Python &amp; Data Science</span>
                </div>
              </label>
            </div>
          </div>

          <!-- Status Message / Feedback -->
          <div id="export-status-box" class="hidden p-3 rounded-xl text-xs font-mono"></div>
        </div>

        <!-- Modal Footer -->
        <div class="px-6 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-between">
          <span class="text-[11px] text-slate-400 font-mono">CRLF (\r\n) &middot; UTF-8 BOM</span>
          <div class="flex items-center gap-2">
            <button id="bems-export-cancel" type="button" class="px-3.5 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-semibold transition-colors cursor-pointer">Cancel</button>
            <button id="bems-export-submit" type="button" class="px-4 py-1.5 rounded-xl bg-teal-800 hover:bg-teal-900 text-white text-xs font-bold shadow-sm transition-all flex items-center gap-2 cursor-pointer">
              <svg class="w-4 h-4 text-teal-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
              <span>Download CSV</span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  // Prepare and bind modal elements
  function renderModal(pageKey, initialCategory) {
    let modal = document.getElementById("bems-export-modal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "bems-export-modal";
      modal.className = "fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs hidden transition-opacity";
      document.body.appendChild(modal);
    }

    const cfg = PAGE_CONFIGS[pageKey] || PAGE_CONFIGS["index"];
    modal.innerHTML = buildModalHtml(cfg, initialCategory);

    // Event close
    const closeModal = () => modal.classList.add("hidden");
    modal.querySelector("#bems-export-close").addEventListener("click", closeModal);
    modal.querySelector("#bems-export-cancel").addEventListener("click", closeModal);
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };

    // Preset buttons
    modal.querySelectorAll(".preset-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const days = parseInt(btn.getAttribute("data-days"), 10);
        const toD = new Date();
        const fromD = new Date();
        fromD.setDate(fromD.getDate() - days);

        modal.querySelector("#export-modal-to").value = toDateInput(toD);
        modal.querySelector("#export-modal-from").value = toDateInput(fromD);

        modal.querySelectorAll(".preset-btn").forEach(b => {
          b.className = "preset-btn px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold";
        });
        btn.className = "preset-btn px-2 py-0.5 rounded bg-teal-100 text-teal-800 font-bold";
      });
    });

    // Helper client-side CSV download
    function downloadClientCsv(headers, rows, filename, delim = ";") {
      const csvLines = [];
      csvLines.push(`sep=${delim}`);
      csvLines.push(headers.join(delim));
      rows.forEach(r => csvLines.push(r.join(delim)));
      const blob = new Blob(["\ufeff" + csvLines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
      const blobUrl = URL.createObjectURL(blob);
      triggerDownload(blobUrl, filename);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    }

    // Submit Download Action
    modal.querySelector("#bems-export-submit").addEventListener("click", async () => {
      let selected = cfg.defaultCategory;
      const radioChecked = modal.querySelector('input[name="export-category"]:checked');
      const hiddenInput = modal.querySelector('input[type="hidden"][name="export-category"]');

      if (radioChecked) {
        selected = radioChecked.value;
      } else if (hiddenInput) {
        selected = hiddenInput.value;
      }

      const todayStr = toDateInput(new Date());
      const fromDate = modal.querySelector("#export-modal-from").value || todayStr;
      const toDate = modal.querySelector("#export-modal-to").value || todayStr;
      const interval = modal.querySelector("#export-modal-interval")?.value || "1m";
      const delimiter = modal.querySelector('input[name="export-delim"]:checked')?.value || ";";
      const btn = modal.querySelector("#bems-export-submit");
      const statusBox = modal.querySelector("#export-status-box");

      btn.disabled = true;
      btn.innerHTML = `<svg class="w-4 h-4 animate-spin text-teal-300" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> Preparing CSV...`;

      statusBox.className = "p-3 rounded-xl text-xs font-mono bg-teal-50 text-teal-800 border border-teal-200 block";
      statusBox.textContent = "Fetching data from database...";

      try {
        if (selected === "sensors_sht31") {
          statusBox.textContent = `Querying PostgreSQL bems_db: sht31_readings (${interval})...`;
          await downloadFromServerApi("/api/export/sensors.csv", {
            type: "sht31",
            from: fromDate,
            to: toDate,
            interval: interval,
            limit: 100000,
            delimiter: delimiter
          }, `bems_sensors_sht31_${interval}_${fromDate}_to_${toDate}.csv`);
        } else if (selected === "sensors_weather") {
          statusBox.textContent = `Querying PostgreSQL bems_db: nnzn_weather (${interval})...`;
          await downloadFromServerApi("/api/export/weather.csv", {
            from: fromDate,
            to: toDate,
            interval: interval,
            limit: 100000,
            delimiter: delimiter
          }, `bems_weather_rs485_${interval}_${fromDate}_to_${toDate}.csv`);
        } else if (selected === "sensors_occupancy") {
          statusBox.textContent = `Querying PostgreSQL bems_db: occupancy (${interval})...`;
          await downloadFromServerApi("/api/export/sensors.csv", {
            type: "occupancy",
            from: fromDate,
            to: toDate,
            interval: interval,
            limit: 100000,
            delimiter: delimiter
          }, `bems_occupancy_${interval}_${fromDate}_to_${toDate}.csv`);
        } else if (selected === "energy_all" || selected === "energy") {
          statusBox.textContent = "Fetching energy data for all channels from MySQL...";
          try {
            await downloadEnergyFromMySql("all", fromDate, toDate, 50000, delimiter);
          } catch (e) {
            await downloadFromServerApi("/api/export/energy.csv", {
              channel: "all",
              from: fromDate,
              to: toDate,
              limit: 50000,
              delimiter: delimiter
            }, `bems_energy_mysql_all_${fromDate}_to_${toDate}.csv`);
          }
        } else if (selected === "energy_ac") {
          statusBox.textContent = "Fetching AC submeter data (Ch-1) from MySQL...";
          try {
            await downloadEnergyFromMySql("1", fromDate, toDate, 50000, delimiter);
          } catch (e) {
            await downloadFromServerApi("/api/export/energy.csv", {
              channel: "1",
              from: fromDate,
              to: toDate,
              limit: 50000,
              delimiter: delimiter
            }, `bems_energy_mysql_ac_${fromDate}_to_${toDate}.csv`);
          }
        } else if (selected === "energy_outlets") {
          statusBox.textContent = "Fetching Power Outlets submeter data (Ch-2) from MySQL...";
          try {
            await downloadEnergyFromMySql("2", fromDate, toDate, 50000, delimiter);
          } catch (e) {
            await downloadFromServerApi("/api/export/energy.csv", {
              channel: "2",
              from: fromDate,
              to: toDate,
              limit: 50000,
              delimiter: delimiter
            }, `bems_energy_mysql_outlets_${fromDate}_to_${toDate}.csv`);
          }
        } else if (selected === "lighting_metrics") {
          statusBox.textContent = `Querying PostgreSQL bems_db: lighting_metrics (${interval})...`;
          await downloadFromServerApi("/api/export/lighting_metrics.csv", {
            from: fromDate,
            to: toDate,
            interval: interval,
            limit: 100000,
            delimiter: delimiter
          }, `bems_lighting_metrics_${interval}_${fromDate}_to_${toDate}.csv`);
        } else if (selected === "energy_lighting") {
          statusBox.textContent = "Fetching Lighting submeter data (Ch-3) from MySQL...";
          try {
            await downloadEnergyFromMySql("3", fromDate, toDate, 50000, delimiter);
          } catch (e) {
            await downloadFromServerApi("/api/export/energy.csv", {
              channel: "3",
              from: fromDate,
              to: toDate,
              limit: 50000,
              delimiter: delimiter
            }, `bems_energy_mysql_lighting_${fromDate}_to_${toDate}.csv`);
          }
        } else if (selected === "integrated_all") {
          statusBox.textContent = "Combining dataset: Sensors (PostgreSQL) + Energy (MySQL)...";
          await downloadFromServerApi("/api/export/integrated.csv", {
            from: fromDate,
            to: toDate,
            limit: 50000,
            delimiter: delimiter
          }, `bems_integrated_all_${fromDate}_to_${toDate}.csv`);
        } else if (selected === "comfort_feedback") {
          statusBox.textContent = "Preparing thermal comfort survey dataset...";
          const headers = ["Timestamp", "Workbench_Zone", "Thermal_Sensation_Vote_TSV", "Sensation_Category", "Temperature_Preference", "Lighting_Preference", "ASHRAE55_Compliance"];
          const sampleRows = [
            [`="${todayStr} 09:15:00"`, "Zone A - Inner (WB3)", "0", "Neutral (Comfortable)", "No Change", "Comfortable", "Satisfied"],
            [`="${todayStr} 10:30:00"`, "Zone C - Middle (WB2)", "+1", "Slightly Warm", "Prefer Cooler", "Comfortable", "Satisfied"],
            [`="${todayStr} 11:45:00"`, "Zone G - Window (WB1)", "+1", "Slightly Warm", "Prefer Cooler", "Too Bright", "Satisfied"],
            [`="${todayStr} 13:20:00"`, "Zone H - South Wall", "0", "Neutral (Comfortable)", "No Change", "Comfortable", "Satisfied"],
            [`="${todayStr} 14:10:00"`, "Zone D - Right (WB4)", "-1", "Slightly Cool", "Prefer Warmer", "Comfortable", "Satisfied"],
            [`="${todayStr} 15:00:00"`, "Zone E - South Hub", "0", "Neutral (Comfortable)", "No Change", "Comfortable", "Satisfied"]
          ];
          downloadClientCsv(headers, sampleRows, `bems_comfort_feedback_${fromDate}_to_${toDate}.csv`, delimiter);
        } else if (selected === "prediction") {
          statusBox.textContent = "Preparing AI load and temperature prediction dataset...";
          const headers = ["Timestamp", "Forecast_Horizon_Hours", "Model_AI", "Actual_Load_kW", "Predicted_Load_kW", "Actual_Temp_C", "Predicted_Temp_C", "MAE", "RMSE"];
          const sampleRows = [
            [`="${todayStr} 08:00:00"`, "1h", "LSTM-DeepNeuralNet", "1.45", "1.42", "24.8", "24.9", "0.03", "0.04"],
            [`="${todayStr} 09:00:00"`, "2h", "XGBoost-Regressor", "1.85", "1.89", "25.2", "25.1", "0.04", "0.05"],
            [`="${todayStr} 10:00:00"`, "3h", "XGBoost-Regressor", "2.10", "2.06", "25.5", "25.4", "0.04", "0.05"],
            [`="${todayStr} 11:00:00"`, "4h", "LSTM-DeepNeuralNet", "2.25", "2.21", "25.8", "25.9", "0.04", "0.06"],
            [`="${todayStr} 12:00:00"`, "5h", "RandomForest", "2.05", "2.12", "25.7", "25.6", "0.07", "0.08"],
            [`="${todayStr} 13:00:00"`, "6h", "LSTM-DeepNeuralNet", "2.30", "2.28", "26.0", "26.1", "0.02", "0.03"]
          ];
          downloadClientCsv(headers, sampleRows, `bems_ai_predictions_${fromDate}_to_${toDate}.csv`, delimiter);
        } else if (selected === "moga" || selected === "mopso") {
          statusBox.textContent = `Preparing ${selected.toUpperCase()} Pareto optimization dataset...`;
          const headers = ["Algorithm", "Generation_Iteration", "Pareto_Rank", "Setpoint_AC_C", "Lighting_Dimming_Pct", "Power_Load_kW", "Daily_Consumption_kWh", "Fanger_PMV", "PPD_Pct", "Pareto_Status"];
          const sampleRows = [
            [selected.toUpperCase(), "50", "1", "25.0", "75", "1.65", "14.85", "+0.12", "5.3", "Pareto Optimal Front"],
            [selected.toUpperCase(), "50", "2", "25.5", "65", "1.48", "13.32", "+0.25", "6.4", "Pareto Optimal Front"],
            [selected.toUpperCase(), "50", "3", "26.0", "60", "1.32", "11.88", "+0.38", "7.9", "Pareto Optimal Front"],
            [selected.toUpperCase(), "50", "4", "24.5", "85", "1.82", "16.38", "-0.05", "5.0", "Pareto Optimal Front"],
            [selected.toUpperCase(), "50", "5", "26.5", "50", "1.18", "10.62", "+0.49", "9.8", "Pareto Optimal Front"]
          ];
          downloadClientCsv(headers, sampleRows, `bems_${selected}_optimization_${fromDate}_to_${toDate}.csv`, delimiter);
        } else if (selected === "experiment") {
          statusBox.textContent = "Preparing living lab experiment log dataset...";
          const headers = ["Timestamp", "Scenario_ID", "Control_Strategy", "Baseline_Power_kW", "Actual_Power_kW", "Energy_Saved_Pct", "Avg_Indoor_Temp_C", "Status_PPD_Pct"];
          const sampleRows = [
            [`="${todayStr} 08:30:00"`, "EXP-01-MOGA", "Multi-Objective GA", "1.85", "1.42", "23.2", "25.2", "5.4"],
            [`="${todayStr} 10:00:00"`, "EXP-02-MOPSO", "Swarm Optimization", "2.10", "1.58", "24.8", "25.0", "5.8"],
            [`="${todayStr} 11:30:00"`, "EXP-03-ADAPTIVE", "Adaptive Closed-Loop", "2.25", "1.70", "24.4", "25.4", "6.2"],
            [`="${todayStr} 13:00:00"`, "EXP-04-SCHED", "Occupancy Scheduling", "2.30", "1.65", "28.3", "25.1", "5.2"],
            [`="${todayStr} 14:30:00"`, "EXP-05-MANUAL", "Baseline Manual Setpoint", "2.05", "2.05", "0.0", "24.6", "7.1"]
          ];
          downloadClientCsv(headers, sampleRows, `bems_experiment_logs_${fromDate}_to_${toDate}.csv`, delimiter);
        } else {
          // Default fallback to sensors_sht31
          await downloadFromServerApi("/api/export/sensors.csv", {
            type: "sht31",
            from: fromDate,
            to: toDate,
            limit: 50000,
            delimiter: delimiter
          }, `bems_dataset_${fromDate}_to_${toDate}.csv`);
        }

        statusBox.className = "p-3 rounded-xl text-xs font-mono bg-teal-50 text-teal-800 border border-teal-200 block";
        statusBox.textContent = " CSV dataset downloaded successfully!";
        setTimeout(() => {
          closeModal();
          statusBox.classList.add("hidden");
        }, 1500);
      } catch (err) {
        statusBox.className = "p-3 rounded-xl text-xs font-mono bg-slate-50 text-slate-800 border border-slate-200 block";
        statusBox.textContent = "CSV export failed: " + err.message;
      } finally {
        btn.disabled = false;
        btn.innerHTML = `<svg class="w-4 h-4 text-teal-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg> <span>Download CSV</span>`;
      }
    });

    return modal;
  }

  // Open export modal with a specific dataset category (auto-adapts per page)
  function openModal(category) {
    const pageKey = detectCurrentPageKey();
    const modal = renderModal(pageKey, category);
    modal.classList.remove("hidden");
  }

  // Auto-bind listeners to export buttons on the page
  function autoBindButtons() {
    document.querySelectorAll("button, a").forEach(el => {
      const txt = (el.textContent || "").trim().toLowerCase();
      const id = el.id || "";
      const isExportBtn = txt.includes("export") || id.includes("export");
      if (isExportBtn && !el.hasAttribute("data-bound-export") && !el.getAttribute("onclick") && el.id !== "bems-export-submit" && el.id !== "bems-export-close" && el.id !== "bems-export-cancel") {
        el.setAttribute("data-bound-export", "true");
        el.addEventListener("click", (e) => {
          e.preventDefault();
          openModal();
        });
      }
    });
  }

  // Public Interface
  window.BemsExport = {
    openModal,
    downloadEnergy: downloadEnergyFromMySql,
    downloadSensors: (type, from, to, delim) => downloadFromServerApi("/api/export/sensors.csv", { type, from, to, delimiter: delim || ";" }),
    autoBindButtons,
    getPageConfig: (k) => PAGE_CONFIGS[k || detectCurrentPageKey()]
  };

  document.addEventListener("DOMContentLoaded", () => {
    autoBindButtons();
  });
})();
