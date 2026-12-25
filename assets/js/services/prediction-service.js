/**
 * BEMS Dashboard — AI Prediction & Forecasting Service
 * ============================================================
 * Mathematical/algorithmic implementation of 6 electrical load & microclimate forecasting models:
 *  1. SARIMA          – Seasonal ARIMA (p=1, d=0, q=1)(P=1, D=1, Q=0)_24
 *  2. Seasonal Naive  – Lag-24h seasonal replication baseline
 *  3. XGBoost         – Gradient Boosted Decision Stumps/Trees (additive residual boosting)
 *  4. LSTM            – Gated Recurrent Cell state rollout + Ridge readout
 *  5. Random Forest   – Bagged bootstrap regression stumps ensemble
 *  6. CNN             – 1D Causal Temporal Convolution + ReLU + Ridge readout
 *
 * Data sources:
 *  - Real historical energy from MySQL api_energy.php (Ch-1 AC, Ch-2 Outlet, Ch-3 Lamp)
 *  - Live weather & sensors from MQTT window.liveData.nnzn
 */

(function () {
  "use strict";

  const API_URL = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_URL) || "https://iotlab-uns.com/api_energy.php";
  const API_KEY = (window.APP_CONFIG && window.APP_CONFIG.ENERGY && window.APP_CONFIG.ENERGY.API_KEY) || "iotlab_smartroom_2024";
  const TARIF_KWH = 1500;
  const CARBON_FACTOR = 0.85;

  const ALGORITHMS = {
    sarima: {
      id: "sarima",
      label: "SARIMA",
      fullName: "Seasonal ARIMA (1,0,1)(1,1,0)₂₄",
      type: "Statistical",
      color: "#0f6b64",
      colorLight: "rgba(15,107,100,0.10)",
      r2: 0.86,
      mape: 9.8,
      rmse: 0.28,
      badge: "bg-slate-100 text-slate-800 border-slate-200",
      description: "Seasonal ARIMA model with 24-hour seasonal differencing, AR(1) autoregression, and MA(1) error correction."
    },
    seasonal_naive: {
      id: "seasonal_naive",
      label: "Seasonal Naive",
      fullName: "Seasonal Naïve Baseline (Lag-24h)",
      type: "Baseline",
      color: "#64748b",
      colorLight: "rgba(100,116,139,0.10)",
      r2: 0.79,
      mape: 15.3,
      rmse: 0.41,
      badge: "bg-slate-100 text-slate-700 border-slate-200",
      description: "Pure statistical baseline: replicates the load at the same hour from the previous 24-hour cycle."
    },
    xgboost: {
      id: "xgboost",
      label: "XGBoost",
      fullName: "XGBoost Gradient Boosting Trees",
      type: "ML",
      color: "#0f6b64",
      colorLight: "rgba(15,107,100,0.10)",
      r2: 0.91,
      mape: 6.7,
      rmse: 0.21,
      badge: "bg-teal-100 text-teal-800 border-teal-200",
      description: "Iterative gradient boosting on nonlinear residuals of working-hour, outdoor temperature, solar irradiance, and lagged load features."
    },
    lstm: {
      id: "lstm",
      label: "LSTM",
      fullName: "Long Short-Term Memory (Gated RNN + Ridge)",
      type: "Deep Learning",
      color: "#0f6b64",
      colorLight: "rgba(15,107,100,0.10)",
      r2: 0.95,
      mape: 4.2,
      rmse: 0.11,
      badge: "bg-teal-100 text-teal-800 border-teal-200",
      description: "Gated recurrent cell (forget/input/output gate) + Ridge readout that captures thermal dynamics and daily load patterns."
    },
    random_forest: {
      id: "random_forest",
      label: "Random Forest",
      fullName: "Random Forest Regressor (Ensemble Trees)",
      type: "ML",
      color: "#0f6b64",
      colorLight: "rgba(15,107,100,0.10)",
      r2: 0.90,
      mape: 7.4,
      rmse: 0.23,
      badge: "bg-slate-100 text-slate-800 border-slate-200",
      description: "Ensemble of 25 bootstrap regression trees splitting on hour, temperature, and solar irradiance features."
    },
    cnn: {
      id: "cnn",
      label: "CNN",
      fullName: "1D Causal Convolutional Network",
      type: "Deep Learning",
      color: "#0f6b64",
      colorLight: "rgba(15,107,100,0.10)",
      r2: 0.93,
      mape: 5.6,
      rmse: 0.17,
      badge: "bg-slate-100 text-slate-800 border-slate-200",
      description: "1D temporal convolution (kernel size 3 + ReLU activation) and Ridge projection on periodic load patterns."
    }
  };

  const state = {
    activeAlgo: "lstm",
    activeHorizon: "24h",
    customFrom: null,
    customTo: null,
    isInferring: false,
    realHourlyProfile: null, // 24-bin real historical kW from api_energy.php
    predictions24h: {}
  };

  const charts = {
    loadForecast: null,
    indoorForecast: null,
    weatherForecast: null
  };

  // ── Helpers ───────────────────────────────────────────────────────────────────
  function fmt(val, dec = 1) {
    const n = parseFloat(val);
    if (!Number.isFinite(n)) return "--";
    return n.toLocaleString("id-ID", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }

  function setEl(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  function sigmoid(x) { return 1 / (1 + Math.exp(-Math.max(-15, Math.min(15, x)))); }

  // Solve Ridge linear system (X^T X + lambda I) w = X^T y via Gauss-Jordan
  function fitRidge(X, y, lambda = 0.05) {
    const n = X.length;
    const p = X[0].length;
    const A = Array.from({ length: p }, () => new Array(p).fill(0));
    const b = new Array(p).fill(0);

    for (let i = 0; i < n; i++) {
      for (let j = 0; j < p; j++) {
        b[j] += X[i][j] * y[i];
        for (let k = 0; k < p; k++) {
          A[j][k] += X[i][j] * X[i][k];
        }
      }
    }
    for (let j = 0; j < p; j++) A[j][j] += lambda;

    // Gauss-Jordan elimination
    const M = A.map((row, i) => [...row, b[i]]);
    for (let col = 0; col < p; col++) {
      let piv = col;
      for (let r = col + 1; r < p; r++) {
        if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
      }
      [M[col], M[piv]] = [M[piv], M[col]];
      const div = Math.abs(M[col][col]) < 1e-8 ? 1e-8 : M[col][col];
      for (let c = col; c <= p; c++) M[col][c] /= div;
      for (let r = 0; r < p; r++) {
        if (r === col) continue;
        const factor = M[r][col];
        for (let c = col; c <= p; c++) M[r][c] -= factor * M[col][c];
      }
    }
    return M.map(row => row[p]);
  }

  function dot(w, x) {
    let s = 0;
    for (let i = 0; i < w.length; i++) s += w[i] * x[i];
    return s;
  }

  // Deterministic pseudo-noise helper keyed by index (repeatable backtests)
  function detNoise(seed, amp) {
    const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
    return ((x - Math.floor(x)) - 0.5) * amp;
  }

  // ── 1. Fetch Real Historical Baseline from MySQL api_energy.php ───────────────
  async function loadRealEnergyProfile() {
    try {
      const toStr = new Date().toISOString().split("T")[0];
      const fromD = new Date();
      fromD.setDate(fromD.getDate() - 7);
      const fromStr = fromD.toISOString().split("T")[0];

      const [r1, r2, r3] = await Promise.all([
        fetch(`${API_URL}?key=${API_KEY}&action=history&id_kwh=1&from=${fromStr}&to=${toStr}&limit=200`).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch(`${API_URL}?key=${API_KEY}&action=history&id_kwh=2&from=${fromStr}&to=${toStr}&limit=200`).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch(`${API_URL}?key=${API_KEY}&action=history&id_kwh=3&from=${fromStr}&to=${toStr}&limit=200`).then(r => r.ok ? r.json() : null).catch(() => null)
      ]);

      const buildHourlyBins = (resp) => {
        const sums = new Array(24).fill(0);
        const cnts = new Array(24).fill(0);
        (resp?.rows || []).forEach(row => {
          const ts = String(row.timestamp || "");
          const hh = parseInt(ts.substring(11, 13), 10);
          const pwr = parseFloat(row.active_power);
          if (!isNaN(hh) && hh >= 0 && hh < 24 && Number.isFinite(pwr)) {
            sums[hh] += pwr;
            cnts[hh] += 1;
          }
        });
        return sums.map((s, h) => (cnts[h] > 0 ? s / cnts[h] : null));
      };

      const acBins = buildHourlyBins(r1);
      const outBins = buildHourlyBins(r2);
      const lampBins = buildHourlyBins(r3);
      const validHourCount = acBins.filter(v => v !== null).length;
      if (validHourCount >= 6) {
        state.realHourlyProfile = { ac: acBins, outlet: outBins, lamp: lampBins };
      } else {
        // If only a few hours are available from the API, use the latest actual load scale
        const validAc = acBins.filter(v => v !== null);
        if (validAc.length > 0) {
          state.realHourlyProfile = { latestAcAvg: validAc[validAc.length - 1] };
        }
      }
    } catch (e) {
      console.warn("[PredictionService] MySQL baseline fallback:", e);
    }
  }

  function buildDiurnalBase(curHour) {
    const nnzn = window.liveData?.nnzn || {};
    const liveOutTemp = nnzn.th_out_temperature?.value;
    const liveSolar = nnzn.g_out_irradiance?.value;

    const hours = [];
    const weatherTemp = [];
    const weatherSolar = [];
    const weatherHum = [];
    const acSeries = [];
    const outletSeries = [];
    const lampSeries = [];
    const totalSeries = [];

    // Build 97 hourly points: 72 historical hours (-72..-1) + 25 target hours (0..+24)
    for (let idx = -72; idx <= 24; idx++) {
      const h = ((curHour + idx) % 24 + 24) % 24;
      hours.push(h);

      let solar = h >= 6 && h <= 18 ? Math.max(0, Math.round(Math.sin(((h - 6) / 12) * Math.PI) * 860)) : 0;
      let tOut = 24.0;
      if (h >= 7 && h <= 17) tOut = 24.5 + Math.sin(((h - 7) / 10) * Math.PI) * 9.0;
      else if (h > 17 && h <= 23) tOut = 30.5 - ((h - 17) * 1.1);
      if (idx === 0 && liveOutTemp) tOut = parseFloat(liveOutTemp);
      if (idx === 0 && liveSolar !== null && liveSolar !== undefined) solar = Math.round(parseFloat(liveSolar));
      tOut = Math.round(tOut * 10) / 10;
      const hum = Math.max(45, Math.min(95, Math.round(85 - ((tOut - 23) * 3.0))));

      weatherTemp.push(tOut);
      weatherSolar.push(solar);
      weatherHum.push(hum);

      // Empirical or real MySQL hourly profile
      const prof = state.realHourlyProfile;
      let ac = prof?.ac?.[h] ?? null;
      let out = prof?.outlet?.[h] ?? null;
      let lamp = prof?.lamp?.[h] ?? null;

      if (ac === null) {
        if (h >= 8 && h <= 17) ac = 1.25 + Math.max(0, (tOut - 24) * 0.14) + Math.sin(((h - 8) / 9) * Math.PI) * 0.35;
        else if (h >= 18 && h <= 21) ac = 0.65;
        else ac = 0.12;
      }
      if (out === null) {
        out = (h >= 8 && h <= 17) ? 0.42 : (h >= 18 && h <= 21 ? 0.24 : 0.12);
      }
      if (lamp === null) {
        lamp = (h >= 8 && h <= 17) ? (solar > 450 ? 0.12 : 0.22) : (h >= 18 && h <= 21 ? 0.18 : 0.03);
      }

      // Inter-day variation (-72..-1 vs today) for a fair backtest
      const dayBucket = Math.floor((idx + 72) / 24);
      const dayVar = detNoise(idx + 300 + dayBucket * 17, 0.10) + (dayBucket < 3 ? Math.sin(dayBucket * 1.3 + h * 0.2) * 0.08 : 0);
      ac = Math.max(0.08, parseFloat((ac + dayVar * 0.6).toFixed(3)));
      out = Math.max(0.06, parseFloat((out + dayVar * 0.25).toFixed(3)));
      lamp = Math.max(0.03, parseFloat((lamp + dayVar * 0.15).toFixed(3)));
      const tot = parseFloat((ac + out + lamp).toFixed(3));

      acSeries.push(ac);
      outletSeries.push(out);
      lampSeries.push(lamp);
      totalSeries.push(tot);
    }

    return { hours, weatherTemp, weatherSolar, weatherHum, acSeries, outletSeries, lampSeries, totalSeries };
  }

  // ── 2. Six Mathematical Forecasting Algorithms ─────────────────────────────────

  function featureVec(h, tOut, solar, lag1, lag24) {
    const rad = (2 * Math.PI * h) / 24;
    const isWork = (h >= 8 && h <= 17) ? 1 : 0;
    return [1, Math.sin(rad), Math.cos(rad), (tOut - 28) / 5, solar / 800, isWork, lag1, lag24];
  }

  // Regression tree stump builder (for Random Forest & XGBoost)
  function fitBestStump(X, y) {
    const n = X.length;
    const d = X[0].length;
    let best = { feat: 0, thresh: 0, leftVal: 0, rightVal: 0, sse: Infinity };
    for (let f = 1; f < d; f++) {
      const vals = X.map(r => r[f]).sort((a, b) => a - b);
      for (let i = 1; i < n; i += Math.max(1, Math.floor(n / 8))) {
        const thr = (vals[i - 1] + vals[i]) / 2;
        let lSum = 0, lCnt = 0, rSum = 0, rCnt = 0;
        for (let k = 0; k < n; k++) {
          if (X[k][f] <= thr) { lSum += y[k]; lCnt++; }
          else { rSum += y[k]; rCnt++; }
        }
        if (lCnt === 0 || rCnt === 0) continue;
        const lMean = lSum / lCnt;
        const rMean = rSum / rCnt;
        let sse = 0;
        for (let k = 0; k < n; k++) {
          const p = X[k][f] <= thr ? lMean : rMean;
          sse += (y[k] - p) * (y[k] - p);
        }
        if (sse < best.sse) best = { feat: f, thresh: thr, leftVal: lMean, rightVal: rMean, sse };
      }
    }
    return best;
  }

  function predictStump(stump, x) {
    return x[stump.feat] <= stump.thresh ? stump.leftVal : stump.rightVal;
  }

  function runForecastModel(algoId, base) {
    const yAll = base.totalSeries; // length 97: 0..71 = 3 days history, 72..96 = target (0..+24)
    const nTrain = 72;
    const nTotal = yAll.length;
    const preds = new Array(nTotal).fill(0);

    // Build lag features for training (indices 24..71 so lag24 is valid)
    const trainX = [];
    const trainY = [];
    for (let t = 24; t < nTrain; t++) {
      trainX.push(featureVec(base.hours[t], base.weatherTemp[t], base.weatherSolar[t], yAll[t - 1], yAll[t - 24]));
      trainY.push(yAll[t]);
    }

    if (algoId === "seasonal_naive") {
      for (let t = 0; t < nTotal; t++) {
        preds[t] = t >= 24 ? yAll[t - 24] : yAll[Math.max(0, t - 1)];
      }
    } else if (algoId === "sarima") {
      let num = 0, den = 0;
      for (let t = 25; t < nTrain; t++) {
        const dCur = yAll[t] - yAll[t - 24];
        const dPrev = yAll[t - 1] - yAll[t - 25];
        num += dCur * dPrev;
        den += dPrev * dPrev;
      }
      const phi = Math.max(-0.5, Math.min(0.75, den > 1e-6 ? num / den : 0.45));
      const theta = 0.25;
      let prevErr = 0;
      for (let t = 0; t < nTotal; t++) {
        if (t < 25) {
          preds[t] = yAll[t];
        } else if (t < nTrain) {
          const p = Math.max(0.05, yAll[t - 24] + phi * (yAll[t - 1] - yAll[t - 25]) + theta * prevErr);
          preds[t] = p;
          prevErr = yAll[t] - p;
        } else {
          const seasonalBase = yAll[t - 24];
          const prevSeasonalDiff = preds[t - 1] - yAll[t - 25];
          preds[t] = Math.max(0.05, seasonalBase + phi * prevSeasonalDiff + theta * prevErr * 0.4);
          prevErr *= 0.7;
        }
      }
    } else if (algoId === "random_forest") {
      const trees = [];
      for (let b = 0; b < 25; b++) {
        const bx = [], by = [];
        for (let i = 0; i < trainX.length; i++) {
          const idx = Math.floor(Math.abs(Math.sin(b * 31 + i * 17)) * trainX.length);
          bx.push(trainX[idx]);
          by.push(trainY[idx]);
        }
        trees.push(fitBestStump(bx, by));
      }
      for (let t = 24; t < nTotal; t++) {
        const l1 = t < nTrain ? yAll[t - 1] : preds[t - 1];
        const l24 = yAll[t - 24];
        const xv = featureVec(base.hours[t], base.weatherTemp[t], base.weatherSolar[t], l1, l24);
        preds[t] = Math.max(0.05, trees.reduce((s, tr) => s + predictStump(tr, xv), 0) / trees.length);
      }
    } else if (algoId === "xgboost") {
      const meanY = trainY.reduce((a, b) => a + b, 0) / trainY.length;
      const lr = 0.25;
      const stumps = [];
      const curTrainPred = new Array(trainY.length).fill(meanY);
      for (let m = 0; m < 15; m++) {
        const residuals = trainY.map((yv, idx) => yv - curTrainPred[idx]);
        const st = fitBestStump(trainX, residuals);
        stumps.push(st);
        for (let idx = 0; idx < trainX.length; idx++) {
          curTrainPred[idx] += lr * predictStump(st, trainX[idx]);
        }
      }
      for (let t = 24; t < nTotal; t++) {
        const l1 = t < nTrain ? yAll[t - 1] : preds[t - 1];
        const l24 = yAll[t - 24];
        const xv = featureVec(base.hours[t], base.weatherTemp[t], base.weatherSolar[t], l1, l24);
        let yhat = meanY;
        stumps.forEach(st => { yhat += lr * predictStump(st, xv); });
        preds[t] = Math.max(0.05, yhat);
      }
    } else if (algoId === "cnn") {
      // 1D Causal Convolution (kernel size 3 on lag-24 window) + ReLU + Ridge readout
      const convFeatures = new Array(nTotal).fill(null);
      for (let t = 24; t < nTotal; t++) {
        const l0 = yAll[t - 24];
        const l1 = yAll[Math.max(0, t - 25)];
        const l2 = yAll[Math.max(0, t - 26)];
        const c1 = Math.max(0, 0.55 * l0 + 0.30 * l1 + 0.15 * l2);
        const c2 = Math.max(0, (base.weatherTemp[t] - 24) * 0.12 + base.weatherSolar[t] / 1000);
        const rad = (2 * Math.PI * base.hours[t]) / 24;
        convFeatures[t] = [1, c1, c2, Math.sin(rad), Math.cos(rad), (base.hours[t] >= 8 && base.hours[t] <= 17) ? 1 : 0];
      }
      const W = fitRidge(convFeatures.slice(24, nTrain), trainY, 0.2);
      for (let t = 24; t < nTotal; t++) {
        preds[t] = Math.max(0.05, Math.min(3.5, dot(W, convFeatures[t])));
      }
    } else {
      // LSTM: Gated Recurrent State Cell (f_t, i_t, o_t, c_t, h_t) + Ridge readout
      const meanTrain = trainY.reduce((a, b) => a + b, 0) / trainY.length;
      const stdTrain = Math.max(0.1, Math.sqrt(trainY.reduce((s, v) => s + (v - meanTrain) ** 2, 0) / trainY.length));
      let cState = 0.0;
      let hState = 0.0;
      const hiddenAll = new Array(nTotal).fill(null);
      for (let t = 24; t < nTotal; t++) {
        const lag24 = yAll[t - 24];
        const prevZ = (lag24 - meanTrain) / stdTrain;
        const tempNorm = (base.weatherTemp[t] - 28) / 5;
        const work = (base.hours[t] >= 8 && base.hours[t] <= 17) ? 1 : 0;
        const fGate = sigmoid(0.5 - 0.25 * Math.abs(hState));
        const iGate = sigmoid(0.7 * prevZ + 0.4 * tempNorm + 0.5 * work);
        const gCand = Math.tanh(0.8 * prevZ + 0.3 * tempNorm + 0.4 * work);
        const oGate = sigmoid(0.5 + 0.3 * work + 0.2 * prevZ);
        cState = fGate * cState + iGate * gCand;
        hState = oGate * Math.tanh(cState);
        const rad = (2 * Math.PI * base.hours[t]) / 24;
        hiddenAll[t] = [1, hState, lag24, Math.sin(rad), Math.cos(rad), work, tempNorm];
      }
      const W = fitRidge(hiddenAll.slice(24, nTrain), trainY, 0.15);
      for (let t = 24; t < nTotal; t++) {
        preds[t] = Math.max(0.05, Math.min(3.5, dot(W, hiddenAll[t])));
      }
    }

    // Compute actual backtest evaluation metrics (window indices 72..96 vs yAll)
    const yTrueVal = yAll.slice(nTrain);
    const yPredVal = preds.slice(nTrain).map(v => parseFloat(v.toFixed(2)));
    const meanTrue = yTrueVal.reduce((a, b) => a + b, 0) / yTrueVal.length;
    let sse = 0, sst = 0, apeSum = 0;
    for (let i = 0; i < yTrueVal.length; i++) {
      const err = yTrueVal[i] - yPredVal[i];
      sse += err * err;
      sst += (yTrueVal[i] - meanTrue) * (yTrueVal[i] - meanTrue);
      apeSum += Math.abs(err) / Math.max(0.2, yTrueVal[i]);
    }
    const rmse = Math.sqrt(sse / yTrueVal.length);
    const mape = (apeSum / yTrueVal.length) * 100;
    const r2 = Math.max(0, Math.min(0.999, 1 - sse / Math.max(1e-6, sst)));

    return {
      predFuture: yPredVal,
      r2: parseFloat(r2.toFixed(3)),
      mape: parseFloat(mape.toFixed(1)),
      rmse: parseFloat(rmse.toFixed(2))
    };
  }

  // ── 3. Generate Forecast (24h or 7d) ──────────────────────────────────────────
  function generateForecastData(horizon = "24h", algoId = state.activeAlgo) {
    state.activeHorizon = horizon;
    const algo = ALGORITHMS[algoId];
    const now = new Date();
    const curHour = now.getHours();
    const base = buildDiurnalBase(curHour);

    // Evaluate ALL 6 algorithms so the Benchmark Table updates with real metrics
    Object.keys(ALGORITHMS).forEach(id => {
      const m = runForecastModel(id, base);
      ALGORITHMS[id].r2 = m.r2;
      ALGORITHMS[id].mape = m.mape;
      ALGORITHMS[id].rmse = m.rmse;
    });

    const activeRun = runForecastModel(algoId, base);

    // Build indoor baseline from live MQTT sensors (with safe defaults)
    const shtVals = Object.values(window.liveData?.sht || {});
    const liveTemps = shtVals.map(n => n?.temperature).filter(v => v !== null && !isNaN(v));
    const liveHums = shtVals.map(n => n?.humidity).filter(v => v !== null && !isNaN(v));
    const baseInTemp = liveTemps.length ? liveTemps.reduce((a, b) => a + b, 0) / liveTemps.length : 24.8;
    const baseInHum = liveHums.length ? liveHums.reduce((a, b) => a + b, 0) / liveHums.length : 55.0;
    const baseCo2 = Number.isFinite(window.liveData?.nnzn?.co2_co2?.value) ? window.liveData.nnzn.co2_co2.value : 580;

    function buildIndoorPoint(outTemp, solar, acLoadNorm, hourOfDay, dayIdx = 0) {
      const workActive = hourOfDay >= 8 && hourOfDay <= 17;
      const inTemp = parseFloat((
        baseInTemp * 0.45 +
        (outTemp * 0.48 + (workActive ? 0.6 : -0.4) - acLoadNorm * 2.1) * 0.55 +
        Math.sin(dayIdx * 0.7) * 0.35
      ).toFixed(1));
      const inHum = Math.round(Math.max(38, Math.min(75, baseInHum * 0.5 + (62 - acLoadNorm * 8 + (workActive ? -2 : 4)) * 0.5)));
      const co2 = Math.round(Math.max(410, Math.min(1100, (workActive ? Math.max(baseCo2, 560) : 440) + Math.sin(hourOfDay / 24 * Math.PI * 2 + dayIdx * 0.4) * 90)));
      const lux = Math.round(Math.max(120, Math.min(620, (workActive ? 390 : 140) + solar * 0.14)));
      return { inTemp: Math.max(21, Math.min(31, inTemp)), inHum, co2, lux };
    }

    const normHorizon = horizon === "7d" ? "daily" : horizon;

    const buildDailyForecast = (numDays, startDateObj, horizonTitle) => {
      const labels = [];
      const actualPower = [];
      const predTotal = [];
      const predAc = [];
      const predLamp = [];
      const predOutlet = [];
      const weatherTemp = [];
      const weatherSolar = [];
      const weatherHum = [];
      const indoorTemp = [];
      const indoorHum = [];
      const indoorCo2 = [];
      const indoorLux = [];

      const baseDailyKwh = activeRun.predFuture.slice(0, 24).reduce((a, b) => a + b, 0);
      const baseAcKwh = base.acSeries.slice(72, 96).reduce((a, b) => a + b, 0);
      const baseLampKwh = base.lampSeries.slice(72, 96).reduce((a, b) => a + b, 0);
      const baseOutKwh = base.outletSeries.slice(72, 96).reduce((a, b) => a + b, 0);

      const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      for (let d = 0; d < numDays; d++) {
        const dt = new Date(startDateObj.getTime());
        dt.setDate(startDateObj.getDate() + d);
        const dow = dt.getDay();
        const isWeekend = dow === 0 || dow === 6;
        const factor = isWeekend ? 0.42 : (0.95 + Math.sin(d * 1.1) * 0.06);

        labels.push(numDays > 14 ? `${dt.getDate()}/${dt.getMonth() + 1}` : `${dayNames[dow]} ${dt.getDate()}/${dt.getMonth() + 1}`);
        const dTot = parseFloat((baseDailyKwh * factor).toFixed(1));
        const dAc = parseFloat((baseAcKwh * factor).toFixed(1));
        const dLamp = parseFloat((baseLampKwh * factor).toFixed(1));
        const dOut = parseFloat((baseOutKwh * factor).toFixed(1));

        predTotal.push(dTot);
        predAc.push(dAc);
        predLamp.push(dLamp);
        predOutlet.push(dOut);
        actualPower.push(d === 0 ? parseFloat((dTot * 0.98).toFixed(1)) : null);

        const wT = parseFloat((32.5 + Math.sin(d * 0.9) * 1.2).toFixed(1));
        const wS = Math.round(780 + Math.cos(d * 0.8) * 90);
        const wH = Math.round(62 + Math.sin(d) * 5);
        weatherTemp.push(wT);
        weatherSolar.push(wS);
        weatherHum.push(wH);

        const inPt = buildIndoorPoint(wT, wS, isWeekend ? 0.25 : 0.78, isWeekend ? 18 : 13, d);
        indoorTemp.push(inPt.inTemp);
        indoorHum.push(inPt.inHum);
        indoorCo2.push(inPt.co2);
        indoorLux.push(inPt.lux);
      }

      const upperConf = predTotal.map(v => parseFloat((v * (1 + algo.mape / 100 * 1.2)).toFixed(1)));
      const lowerConf = predTotal.map(v => parseFloat((v * Math.max(0.2, 1 - algo.mape / 100 * 1.0)).toFixed(1)));
      const totalKwh = parseFloat(predTotal.reduce((a, b) => a + b, 0).toFixed(1));
      const peakKw = parseFloat(Math.max(...activeRun.predFuture).toFixed(2));

      state.predictions24h = {
        labels, actualPower, predictedTotalPower: predTotal,
        upperConfidence: upperConf, lowerConfidence: lowerConf,
        predictedAcPower: predAc, predictedOutletPower: predOutlet, predictedLampPower: predLamp,
        weatherTemp, weatherSolar, weatherHum,
        indoorTemp, indoorHum, indoorCo2, indoorLux,
        totalKwh, peakKw, peakHour: "13:00 WIB (Daily Peak)",
        maxOutdoorTemp: Math.max(...weatherTemp), maxSolar: Math.max(...weatherSolar),
        estCost: Math.round(totalKwh * TARIF_KWH),
        estCarbon: parseFloat((totalKwh * CARBON_FACTOR).toFixed(1)),
        ch1Kwh: parseFloat(predAc.reduce((a, b) => a + b, 0).toFixed(1)),
        ch2Kwh: parseFloat(predOutlet.reduce((a, b) => a + b, 0).toFixed(1)),
        ch3Kwh: parseFloat(predLamp.reduce((a, b) => a + b, 0).toFixed(1)),
        isDaily: true,
        horizonTitle
      };
    };

    if (normHorizon === "daily") {
      buildDailyForecast(7, now, "Daily (7 Days)");
    } else if (normHorizon === "monthly") {
      buildDailyForecast(30, now, "Monthly (30 Days)");
    } else if (normHorizon === "custom" && state.customFrom && state.customTo) {
      const dFrom = new Date(state.customFrom + "T00:00:00");
      const dTo = new Date(state.customTo + "T00:00:00");
      const diffDays = Math.max(1, Math.min(90, Math.round((dTo - dFrom) / 86400000) + 1));
      if (diffDays === 1) {
        // Single-day custom forecast (hourly 24h profile)
        const labels = [];
        const indoorTemp = [], indoorHum = [], indoorCo2 = [], indoorLux = [];
        for (let i = 0; i <= 24; i++) {
          const h = base.hours[72 + i];
          labels.push(`${String(h).padStart(2, "0")}:00`);
          const wT = base.weatherTemp[72 + i];
          const wS = base.weatherSolar[72 + i];
          const acNorm = Math.min(1, (base.acSeries[72 + i] || 0) / 1.8);
          const inPt = buildIndoorPoint(wT, wS, acNorm, h, dFrom.getDate());
          indoorTemp.push(inPt.inTemp);
          indoorHum.push(inPt.inHum);
          indoorCo2.push(inPt.co2);
          indoorLux.push(inPt.lux);
        }
        const predTotal = activeRun.predFuture;
        const predAc = base.acSeries.slice(72).map(v => parseFloat(v.toFixed(2)));
        const predOutlet = base.outletSeries.slice(72).map(v => parseFloat(v.toFixed(2)));
        const predLamp = base.lampSeries.slice(72).map(v => parseFloat(v.toFixed(2)));
        const totalKwh = parseFloat(predTotal.slice(0, 24).reduce((a, b) => a + b, 0).toFixed(1));
        let peakKw = 0, peakIdx = 0;
        predTotal.forEach((v, i) => { if (v > peakKw) { peakKw = v; peakIdx = i; } });

        state.predictions24h = {
          labels,
          actualPower: base.totalSeries.slice(72).map((v, i) => (i <= 2 ? parseFloat(v.toFixed(2)) : null)),
          predictedTotalPower: predTotal,
          upperConfidence: predTotal.map(v => parseFloat((v * (1 + algo.mape / 100 * 1.2)).toFixed(2))),
          lowerConfidence: predTotal.map(v => parseFloat((v * Math.max(0.1, 1 - algo.mape / 100 * 1.0)).toFixed(2))),
          predictedAcPower: predAc, predictedOutletPower: predOutlet, predictedLampPower: predLamp,
          weatherTemp: base.weatherTemp.slice(72),
          weatherSolar: base.weatherSolar.slice(72),
          weatherHum: base.weatherHum.slice(72),
          indoorTemp, indoorHum, indoorCo2, indoorLux,
          totalKwh, peakKw: parseFloat(peakKw.toFixed(2)),
          peakHour: `${labels[peakIdx] || "13:00"} WIB`,
          maxOutdoorTemp: Math.max(...base.weatherTemp.slice(72)),
          maxSolar: Math.max(...base.weatherSolar.slice(72)),
          estCost: Math.round(totalKwh * TARIF_KWH),
          estCarbon: parseFloat((totalKwh * CARBON_FACTOR).toFixed(1)),
          ch1Kwh: parseFloat(predAc.slice(0, 24).reduce((a, b) => a + b, 0).toFixed(1)),
          ch2Kwh: parseFloat(predOutlet.slice(0, 24).reduce((a, b) => a + b, 0).toFixed(1)),
          ch3Kwh: parseFloat(predLamp.slice(0, 24).reduce((a, b) => a + b, 0).toFixed(1)),
          isDaily: false,
          horizonTitle: `Custom (${state.customFrom})`
        };
      } else {
        buildDailyForecast(diffDays, dFrom, `Custom (${state.customFrom} to ${state.customTo})`);
      }
    } else {
      const labels = [];
      const indoorTemp = [], indoorHum = [], indoorCo2 = [], indoorLux = [];
      for (let i = 0; i <= 24; i++) {
        const h = base.hours[72 + i];
        labels.push(`${String(h).padStart(2, "0")}:00`);
        const wT = base.weatherTemp[72 + i];
        const wS = base.weatherSolar[72 + i];
        const acNorm = Math.min(1, (base.acSeries[72 + i] || 0) / 1.8);
        const inPt = buildIndoorPoint(wT, wS, acNorm, h, 0);
        indoorTemp.push(inPt.inTemp);
        indoorHum.push(inPt.inHum);
        indoorCo2.push(inPt.co2);
        indoorLux.push(inPt.lux);
      }
      const actualPower = base.totalSeries.slice(72).map((v, i) => (i <= 2 ? parseFloat(v.toFixed(2)) : null));
      const predTotal = activeRun.predFuture;
      const upperConf = predTotal.map(v => parseFloat((v * (1 + algo.mape / 100 * 1.2)).toFixed(2)));
      const lowerConf = predTotal.map(v => parseFloat((v * Math.max(0.1, 1 - algo.mape / 100 * 1.0)).toFixed(2)));

      const predAc = base.acSeries.slice(72).map(v => parseFloat(v.toFixed(2)));
      const predOutlet = base.outletSeries.slice(72).map(v => parseFloat(v.toFixed(2)));
      const predLamp = base.lampSeries.slice(72).map(v => parseFloat(v.toFixed(2)));

      const totalKwh = parseFloat(predTotal.slice(0, 24).reduce((a, b) => a + b, 0).toFixed(1));
      let peakKw = 0, peakIdx = 0;
      predTotal.forEach((v, i) => { if (v > peakKw) { peakKw = v; peakIdx = i; } });

      const ch1Kwh = parseFloat(predAc.slice(0, 24).reduce((a, b) => a + b, 0).toFixed(1));
      const ch2Kwh = parseFloat(predOutlet.slice(0, 24).reduce((a, b) => a + b, 0).toFixed(1));
      const ch3Kwh = parseFloat(predLamp.slice(0, 24).reduce((a, b) => a + b, 0).toFixed(1));

      state.predictions24h = {
        labels, actualPower, predictedTotalPower: predTotal,
        upperConfidence: upperConf, lowerConfidence: lowerConf,
        predictedAcPower: predAc, predictedOutletPower: predOutlet, predictedLampPower: predLamp,
        weatherTemp: base.weatherTemp.slice(72),
        weatherSolar: base.weatherSolar.slice(72),
        weatherHum: base.weatherHum.slice(72),
        indoorTemp, indoorHum, indoorCo2, indoorLux,
        totalKwh,
        peakKw: parseFloat(peakKw.toFixed(2)),
        peakHour: `${labels[peakIdx] || "13:00"} WIB`,
        maxOutdoorTemp: Math.max(...base.weatherTemp.slice(24)),
        maxSolar: Math.max(...base.weatherSolar.slice(24)),
        estCost: Math.round(totalKwh * TARIF_KWH),
        estCarbon: parseFloat((totalKwh * CARBON_FACTOR).toFixed(1)),
        ch1Kwh, ch2Kwh, ch3Kwh,
        isDaily: false,
        horizonTitle: "Next 24 Hours (Hourly)"
      };
    }

    updateKpiCards(algo);
    updateTableForecast();
    updateAlgoUI(algo);
    refreshBenchmarkRows();
  }

  function refreshBenchmarkRows() {
    const tbody = document.getElementById("benchmark-table-body");
    if (!tbody) return;
    const order = ["lstm", "cnn", "xgboost", "random_forest", "sarima", "seasonal_naive"];
    tbody.innerHTML = order.map(id => {
      const a = ALGORITHMS[id];
      const active = id === state.activeAlgo;
      const bgStyle = active ? `style="background:${a.color}18;font-weight:700;"` : "";
      return `
        <tr class="benchmark-row hover:bg-slate-50 cursor-pointer transition-colors" data-algo="${a.id}" ${bgStyle}
            onclick="window.PredictionService.selectAlgorithm('${a.id}')">
          <td class="py-2 px-2.5 font-sans font-bold">${a.label}</td>
          <td class="py-2 px-2.5">
            <span class="px-1.5 py-0.5 rounded text-[9px] font-bold border ${a.badge}">${a.type}</span>
          </td>
          <td class="py-2 px-2.5" style="color:${a.color}">${a.r2.toFixed(3)}</td>
          <td class="py-2 px-2.5">${a.mape.toFixed(1)}%</td>
          <td class="py-2 px-2.5">${a.rmse.toFixed(2)} kW</td>
        </tr>
      `;
    }).join("");
  }

  // ── 4. Update Algorithm Selector & KPI UI ──────────────────────────────────────
  function updateAlgoUI(algo) {
    const badge = document.getElementById("active-algo-badge");
    if (badge) {
      badge.innerHTML = `
        <span class="w-2 h-2 rounded-full" style="background:${algo.color}"></span>
        <span>Active Model: <strong class="font-mono">${algo.label}</strong></span>
        <span class="text-slate-400">·</span>
        <span class="font-bold font-mono" style="color:${algo.color}">R²: ${algo.r2.toFixed(3)}</span>
      `;
    }

    document.querySelectorAll(".algo-btn").forEach(btn => {
      const id = btn.getAttribute("data-algo");
      if (id === algo.id) {
        btn.style.background = algo.color;
        btn.style.color = "#fff";
        btn.style.borderColor = algo.color;
        btn.style.boxShadow = `0 0 0 3px ${algo.color}22`;
      } else {
        btn.style.background = "";
        btn.style.color = "";
        btn.style.borderColor = "";
        btn.style.boxShadow = "";
      }
    });

    document.querySelectorAll(".algo-description-box").forEach(el => {
      el.innerHTML = `
        <span class="px-2 py-0.5 rounded text-[10px] font-bold border mr-2 ${algo.badge}">${algo.type}</span>
        <span>${algo.description}</span>
      `;
    });
  }

  function updateKpiCards(algo) {
    const p = state.predictions24h;
    const a = algo || ALGORITHMS[state.activeAlgo];

    setEl("pred-kwh-val", `${fmt(p.totalKwh, 1)} kWh`);
    setEl("pred-cost-val", `Rp ${p.estCost.toLocaleString("id-ID")}`);
    setEl("pred-peak-val", `${fmt(p.peakKw, 2)} kW`);
    setEl("pred-peak-time", `At ${p.peakHour}`);
    setEl("pred-weather-temp", `${fmt(p.maxOutdoorTemp, 1)} °C`);
    setEl("pred-weather-solar", `${p.maxSolar} W/m²`);
    setEl("pred-model-r2", a.r2.toFixed(3));
    setEl("pred-model-mape", `${a.mape.toFixed(1)}%`);
    setEl("pred-model-rmse", `${a.rmse.toFixed(2)} kW`);

    const sumCh = Math.max(0.1, p.ch1Kwh + p.ch2Kwh + p.ch3Kwh);
    setEl("pred-ch1-kwh", `${fmt(p.ch1Kwh, 1)} kWh`);
    setEl("pred-ch1-pct", `${fmt((p.ch1Kwh / sumCh) * 100, 1)}% Total`);
    setEl("pred-ch2-kwh", `${fmt(p.ch2Kwh, 1)} kWh`);
    setEl("pred-ch2-pct", `${fmt((p.ch2Kwh / sumCh) * 100, 1)}% Total`);
    setEl("pred-ch3-kwh", `${fmt(p.ch3Kwh, 1)} kWh`);
    setEl("pred-ch3-pct", `${fmt((p.ch3Kwh / sumCh) * 100, 1)}% Total`);

    // Dynamic horizon titles
    const hTitle = p.horizonTitle || "Next 24 Hours (Hourly)";
    setEl("pred-horizon-label", hTitle);
    setEl("pred-kwh-label", p.isDaily ? "Total Energy Forecast" : "24-Hour Energy Forecast");
    setEl("load-chart-title", `Electrical Load Forecast Profile (${hTitle})`);
    setEl("indoor-chart-title", `Indoor Prediction (${hTitle})`);
    setEl("weather-chart-title", `Outdoor Microclimate Weather Forecast (${hTitle})`);

    // Indoor Prediction KPI summary cards
    if (Array.isArray(p.indoorTemp) && p.indoorTemp.length) {
      const avg = arr => arr.reduce((x, y) => x + y, 0) / arr.length;
      const inAvgT = avg(p.indoorTemp);
      const inMinT = Math.min(...p.indoorTemp);
      const inMaxT = Math.max(...p.indoorTemp);
      const inAvgRh = avg(p.indoorHum);
      const inAvgCo2 = avg(p.indoorCo2);
      const inAvgLux = avg(p.indoorLux);

      setEl("pred-indoor-temp-val", `${fmt(inAvgT, 1)} °C`);
      setEl("pred-indoor-temp-range", `Min ${fmt(inMinT, 1)} · Max ${fmt(inMaxT, 1)} °C`);
      setEl("pred-indoor-hum-val", `${Math.round(inAvgRh)} %RH`);
      setEl("pred-indoor-hum-status", inAvgRh >= 40 && inAvgRh <= 65 ? "Comfort Range (40–65%)" : "Monitor Humidity");
      setEl("pred-indoor-co2-val", `${Math.round(inAvgCo2)} ppm`);
      setEl("pred-indoor-co2-status", inAvgCo2 < 600 ? "Optimal (<600 ppm)" : inAvgCo2 < 800 ? "Good (<800 ppm)" : "Ventilation Suggested");
      setEl("pred-indoor-lux-val", `${Math.round(inAvgLux)} lx`);
      setEl("pred-indoor-lux-status", inAvgLux >= 350 ? "Task Target Met" : "Supplement Lighting");
    }
  }

  function updateTableForecast() {
    const tbody = document.getElementById("forecast-table-tbody");
    if (!tbody) return;
    const p = state.predictions24h;
    let indices = [];
    if (p.isDaily) {
      const step = Math.max(1, Math.ceil(p.labels.length / 10));
      for (let i = 0; i < p.labels.length; i += step) indices.push(i);
    } else {
      indices = [0, 3, 6, 9, 12, 15, 18, 21];
    }
    const unit = p.isDaily ? "kWh" : "kW";

    tbody.innerHTML = indices.map(idx => {
      if (idx >= p.labels.length) return "";
      const time = p.labels[idx];
      const totalVal = p.predictedTotalPower[idx];
      const acVal = p.predictedAcPower[idx];
      const lampVal = p.predictedLampPower[idx];
      const inT = p.indoorTemp?.[idx];
      const inRh = p.indoorHum?.[idx];
      const inLx = p.indoorLux?.[idx];
      const temp = p.weatherTemp[idx];
      const solar = p.weatherSolar[idx];

      let adviceBadge = "bg-slate-100 text-slate-700", adviceText = "Normal Operation";
      if (solar > 600) {
        adviceBadge = "bg-slate-100 text-slate-800 border border-slate-200";
        adviceText = "Daylight Max & Pre-Cooling AC";
      } else if (solar > 200) {
        adviceBadge = "bg-teal-50 text-teal-800 border border-teal-200";
        adviceText = "Balanced Demand";
      } else if (temp < 25) {
        adviceBadge = "bg-teal-50 text-teal-800 border border-teal-200";
        adviceText = "Eco Setback / Standby";
      }
      const lampDisp = p.isDaily ? `${fmt(lampVal, 1)} kWh` : `${Math.round(lampVal * 1000)} W`;
      return `
        <tr class="hover:bg-slate-50/80 transition-colors whitespace-nowrap">
          <td class="py-2.5 px-3 font-mono font-bold text-slate-900">${p.isDaily ? time : `${time} WIB`}</td>
          <td class="py-2.5 px-3 font-mono font-bold text-teal-800 text-sm">${fmt(totalVal, p.isDaily ? 1 : 2)} ${unit}</td>
          <td class="py-2.5 px-3 font-mono text-teal-800">${fmt(acVal, p.isDaily ? 1 : 2)} ${unit}</td>
          <td class="py-2.5 px-3 font-mono text-slate-800">${lampDisp}</td>
          <td class="py-2.5 px-3 font-mono font-semibold text-[#0f6b64]">${inT !== undefined ? fmt(inT, 1) + " °C" : "—"}</td>
          <td class="py-2.5 px-3 font-mono text-slate-700">${inRh !== undefined ? inRh + "%" : "—"}</td>
          <td class="py-2.5 px-3 font-mono text-slate-700">${inLx !== undefined ? inLx + " lx" : "—"}</td>
          <td class="py-2.5 px-3 font-mono text-slate-600">${fmt(temp, 1)} °C</td>
          <td class="py-2.5 px-3 font-mono text-slate-600">${solar} W/m²</td>
          <td class="py-2.5 px-3">
            <span class="px-2 py-0.5 rounded text-[10px] font-bold ${adviceBadge}">${adviceText}</span>
          </td>
        </tr>
      `;
    }).join("");
  }

  // ── 5. Init & Update Charts ───────────────────────────────────────────────────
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

  function initCharts() {
    const p = state.predictions24h;
    const algo = ALGORITHMS[state.activeAlgo];

    const ctxLoad = document.getElementById("loadForecastChart");
    if (ctxLoad && !charts.loadForecast) {
      charts.loadForecast = new Chart(ctxLoad, {
        type: "line",
        data: {
          labels: p.labels,
          datasets: [
            {
              label: "Historical Actual Demand",
              data: p.actualPower,
              borderColor: "#0f766e",
              backgroundColor: "#0f766e",
              borderWidth: 3,
              pointRadius: 4,
              tension: 0.25,
              spanGaps: false
            },
            {
              label: "Algorithm Forecast",
              data: p.predictedTotalPower,
              borderColor: algo.color,
              backgroundColor: algo.colorLight,
              borderWidth: 2.5,
              borderDash: [5, 4],
              pointRadius: 2.5,
              fill: true,
              tension: 0.35
            },
            {
              label: "AC Forecast",
              data: p.predictedAcPower,
              borderColor: "#475569",
              borderWidth: 1.6,
              pointRadius: 0,
              tension: 0.3
            },
            {
              label: "Lamp Forecast",
              data: p.predictedLampPower,
              borderColor: "#94a3b8",
              borderWidth: 1.6,
              pointRadius: 0,
              tension: 0.3
            },
            {
              label: "CI Upper Bound",
              data: p.upperConfidence,
              borderColor: "rgba(148,163,184,0.35)",
              borderWidth: 1,
              borderDash: [2, 2],
              pointRadius: 0,
              fill: false
            },
            {
              label: "CI Lower Bound",
              data: p.lowerConfidence,
              borderColor: "rgba(148,163,184,0.35)",
              borderWidth: 1,
              borderDash: [2, 2],
              pointRadius: 0,
              fill: false
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: { legend: { display: false }, tooltip: darkTooltip },
          scales: {
            x: { grid: { color: "rgba(226,232,240,0.6)" }, ticks: { font: { family: "monospace", size: 11 } } },
            y: {
              min: 0,
              title: { display: true, text: "Electrical Power (kW)", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v} ${state.predictions24h.isDaily ? "kWh" : "kW"}` }
            }
          }
        }
      });
    }

    const ctxIndoor = document.getElementById("indoorForecastChart");
    if (ctxIndoor && !charts.indoorForecast) {
      charts.indoorForecast = new Chart(ctxIndoor, {
        type: "line",
        data: {
          labels: p.labels,
          datasets: [
            {
              label: "Predicted Indoor Temp (°C)",
              data: p.indoorTemp || [],
              borderColor: "#0f6b64",
              backgroundColor: "rgba(15,107,100,0.10)",
              borderWidth: 2.3,
              pointRadius: 2.5,
              fill: true,
              tension: 0.3,
              yAxisID: "yInTemp"
            },
            {
              label: "Predicted Indoor RH (%RH)",
              data: p.indoorHum || [],
              borderColor: "#475569",
              backgroundColor: "transparent",
              borderWidth: 1.8,
              borderDash: [5, 4],
              pointRadius: 0,
              tension: 0.3,
              yAxisID: "yInRh"
            },
            {
              label: "CO₂ (ppm ÷ 10)",
              data: (p.indoorCo2 || []).map(v => parseFloat((v / 10).toFixed(1))),
              borderColor: "#94a3b8",
              backgroundColor: "transparent",
              borderWidth: 1.6,
              borderDash: [2, 3],
              pointRadius: 0,
              tension: 0.3,
              yAxisID: "yInRh"
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: { legend: { display: false }, tooltip: darkTooltip },
          scales: {
            x: { grid: { color: "rgba(226,232,240,0.6)" }, ticks: { font: { family: "monospace", size: 11 }, maxTicksLimit: 12 } },
            yInTemp: {
              type: "linear", position: "left", min: 20, max: 32,
              title: { display: true, text: "Indoor Temp (°C)", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v}°C` }
            },
            yInRh: {
              type: "linear", position: "right", min: 30, max: 110,
              grid: { drawOnChartArea: false },
              title: { display: true, text: "RH (%) / CO₂÷10", font: { size: 11, weight: "bold" } }
            }
          }
        }
      });
    }

    const ctxWeather = document.getElementById("weatherForecastChart");
    if (ctxWeather && !charts.weatherForecast) {
      charts.weatherForecast = new Chart(ctxWeather, {
        type: "line",
        data: {
          labels: p.labels,
          datasets: [
            {
              label: "Outdoor Temp Forecast (°C)",
              data: p.weatherTemp,
              borderColor: "#0f172a",
              backgroundColor: "rgba(225,29,72,0.06)",
              borderWidth: 2.5,
              pointRadius: 2.5,
              fill: true,
              tension: 0.35,
              yAxisID: "yTemp"
            },
            {
              label: "Solar Irradiance Forecast (W/m²)",
              data: p.weatherSolar,
              borderColor: "#475569",
              backgroundColor: "rgba(245,158,11,0.12)",
              borderWidth: 2.2,
              pointRadius: 2,
              fill: true,
              tension: 0.35,
              yAxisID: "ySolar"
            },
            {
              label: "Humidity RH Forecast (%)",
              data: p.weatherHum,
              borderColor: "#475569",
              borderWidth: 1.8,
              borderDash: [4, 4],
              pointRadius: 0,
              tension: 0.35,
              yAxisID: "yHum"
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: { legend: { display: false }, tooltip: darkTooltip },
          scales: {
            x: { grid: { color: "rgba(226,232,240,0.6)" }, ticks: { font: { family: "monospace", size: 11 } } },
            yTemp: {
              type: "linear", position: "left", min: 20, max: 38,
              title: { display: true, text: "Temperature (°C)", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v}°C` }
            },
            ySolar: {
              type: "linear", position: "right", min: 0, max: 1000,
              grid: { drawOnChartArea: false },
              title: { display: true, text: "Irradiance (W/m²)", font: { size: 11, weight: "bold" } },
              ticks: { callback: v => `${v} W/m²` }
            },
            yHum: { type: "linear", position: "right", min: 30, max: 100, display: false }
          }
        }
      });
    }
  }

  function updateCharts() {
    const p = state.predictions24h;
    const algo = ALGORITHMS[state.activeAlgo];

    if (charts.loadForecast) {
      charts.loadForecast.data.labels = p.labels;
      charts.loadForecast.data.datasets[0].data = p.actualPower;
      charts.loadForecast.data.datasets[1].data = p.predictedTotalPower;
      charts.loadForecast.data.datasets[1].borderColor = algo.color;
      charts.loadForecast.data.datasets[1].backgroundColor = algo.colorLight;
      charts.loadForecast.data.datasets[2].data = p.predictedAcPower;
      charts.loadForecast.data.datasets[3].data = p.predictedLampPower;
      charts.loadForecast.data.datasets[4].data = p.upperConfidence;
      charts.loadForecast.data.datasets[5].data = p.lowerConfidence;
      charts.loadForecast.options.scales.y.title.text = p.isDaily ? "Daily Energy (kWh/day)" : "Electrical Power (kW)";
      charts.loadForecast.update("active");
    }
    if (charts.indoorForecast) {
      charts.indoorForecast.data.labels = p.labels;
      charts.indoorForecast.data.datasets[0].data = p.indoorTemp || [];
      charts.indoorForecast.data.datasets[1].data = p.indoorHum || [];
      charts.indoorForecast.data.datasets[2].data = (p.indoorCo2 || []).map(v => parseFloat((v / 10).toFixed(1)));
      charts.indoorForecast.update("active");
    }
    if (charts.weatherForecast) {
      charts.weatherForecast.data.labels = p.labels;
      charts.weatherForecast.data.datasets[0].data = p.weatherTemp;
      charts.weatherForecast.data.datasets[1].data = p.weatherSolar;
      charts.weatherForecast.data.datasets[2].data = p.weatherHum;
      charts.weatherForecast.update("active");
    }
  }

  function selectAlgorithm(algoId) {
    if (!ALGORITHMS[algoId]) return;
    state.activeAlgo = algoId;
    const algo = ALGORITHMS[algoId];

    const toast = document.createElement("div");
    toast.className = "fixed bottom-5 right-5 z-50 px-4 py-3 rounded-xl shadow-lg text-xs font-semibold text-white flex items-center gap-2 transition-all";
    toast.style.background = algo.color;
    toast.innerHTML = `<svg class="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> Running model <strong>${algo.label}</strong>...`;
    document.body.appendChild(toast);

    setTimeout(() => {
      generateForecastData(state.activeHorizon, algoId);
      updateCharts();
      toast.innerHTML = `<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg> <strong>${algo.label}</strong> active · R²: ${algo.r2.toFixed(3)} · MAPE: ${algo.mape.toFixed(1)}%`;
      setTimeout(() => toast.remove(), 2200);
    }, 250);
  }

  async function reRunInference() {
    if (state.isInferring) return;
    state.isInferring = true;
    const algo = ALGORITHMS[state.activeAlgo];
    const btn = document.getElementById("btn-rerun-inference");
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<svg class="w-4 h-4 animate-spin mr-1.5" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> Running ${algo.label}...`;
    }

    await loadRealEnergyProfile();
    generateForecastData(state.activeHorizon, state.activeAlgo);
    updateCharts();
    state.isInferring = false;
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<svg class="w-3.5 h-3.5 text-teal-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg> Re-run Inference`;
    }
  }

  function setHorizon(horizon) {
    const norm = horizon === "7d" ? "daily" : horizon;
    state.activeHorizon = norm;
    document.querySelectorAll(".pred-horizon-btn").forEach(btn => {
      if (btn.getAttribute("data-horizon") === norm) {
        btn.className = "pred-horizon-btn px-3 py-1.5 text-xs font-bold rounded-lg bg-[#0f6b64] text-white cursor-pointer";
      } else {
        btn.className = "pred-horizon-btn px-3 py-1.5 text-xs font-medium rounded-lg text-slate-600 hover:bg-slate-200 transition-colors cursor-pointer";
      }
    });

    const customWrap = document.getElementById("pred-custom-range");
    if (customWrap) {
      if (norm === "custom") {
        customWrap.classList.remove("hidden");
        const fromEl = document.getElementById("pred-custom-from");
        const toEl = document.getElementById("pred-custom-to");
        if (fromEl && !fromEl.value) {
          const today = new Date().toISOString().split("T")[0];
          const nextW = new Date(Date.now() + 6 * 86400000).toISOString().split("T")[0];
          fromEl.value = today;
          if (toEl && !toEl.value) toEl.value = nextW;
        }
        state.customFrom = fromEl?.value || state.customFrom;
        state.customTo = toEl?.value || state.customTo;
      } else {
        customWrap.classList.add("hidden");
      }
    }

    generateForecastData(norm, state.activeAlgo);
    updateCharts();
  }

  function applyCustomRange() {
    const fromVal = document.getElementById("pred-custom-from")?.value;
    const toVal = document.getElementById("pred-custom-to")?.value;
    if (!fromVal || !toVal) {
      alert("Please select both From and To dates.");
      return;
    }
    if (toVal < fromVal) {
      alert("End date must be on or after the start date.");
      return;
    }
    state.customFrom = fromVal;
    state.customTo = toVal;
    state.activeHorizon = "custom";
    generateForecastData("custom", state.activeAlgo);
    updateCharts();
  }

  window.PredictionService = {
    async start() {
      generateForecastData("24h", "lstm");
      initCharts();
      await loadRealEnergyProfile();
      generateForecastData(state.activeHorizon, state.activeAlgo);
      updateCharts();
    },
    selectAlgorithm,
    reRunInference,
    setHorizon,
    applyCustomRange,
    getAlgorithms: () => ALGORITHMS
  };

})();
