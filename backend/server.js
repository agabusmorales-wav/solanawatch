/**
 * ==============================================================================
 * SOLANAWATCH IoT BACKEND & DISEASE EARLY WARNING REST API SERVER
 * ==============================================================================
 * University of Santo Tomas – College of Information and Computing Sciences
 * Department of Information Technology
 * 
 * Ingests live telemetry from field ESP32 edge nodes (Wi-Fi / HTTP POST),
 * executes literature-grounded plant pathology disease risk algorithms
 * (Wallin Severity Values for Late Blight & Hydrothermal Indices for Bacterial Wilt),
 * persists readings, and serves real-time data to SolanaWatch Web & Mobile Apps.
 * ==============================================================================
 */

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 5000;
const DATA_DIR = process.env.SOLANAWATCH_DATA_DIR
  || (process.env.VERCEL ? path.join(os.tmpdir(), 'solanawatch_data') : path.join(__dirname, 'data'));
const DB_FILE = path.join(DATA_DIR, 'telemetry_db.json');

// Ensure data storage directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Turso Distributed libSQL Cloud Database Client (Optional cloud persistence)
let tursoClient = null;
if (process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN) {
  try {
    const { createClient } = require('@libsql/client');
    tursoClient = createClient({
      url: process.env.TURSO_DATABASE_URL,
      authToken: process.env.TURSO_AUTH_TOKEN
    });
    console.log('[Turso] Connected to Turso Distributed Cloud Database.');
  } catch (err) {
    console.warn('[Turso] Client init notice (using local store):', err.message);
  }
}

function buildPowerDiagnostics({ battV, battPct, solarV, powerState, solarWatts }) {
  const powerStateNum = (powerState === 0 || powerState === 1 || powerState === 2)
    ? powerState
    : (solarV !== null && battV !== null ? (solarV < 2.0 ? 0 : solarV < battV + 0.3 ? 1 : 2) : null);

  const isSolar = powerStateNum !== null
    ? powerStateNum === 2
    : (solarV !== null ? solarV >= 13.5 : false);

  let powerStatus = 'UNKNOWN';
  if (powerStateNum === 2) powerStatus = 'SOLAR_CHARGING';
  else if (powerStateNum === 1) powerStatus = 'SUN_WEAK';
  else if (powerStateNum === 0) powerStatus = 'NO_SUN';
  else if (battPct !== null) powerStatus = battPct > 25 ? 'BATTERY_NORMAL' : 'BATTERY_LOW';

  const resolvedSolarWatts = solarWatts !== null && solarWatts !== undefined
    ? solarWatts
    : (solarV === null ? null : (isSolar ? parseFloat(Math.min(20.0, Math.max(0.0, solarV)).toFixed(1)) : 0.0));

  return {
    battery_voltage: battV,
    battery_percent: battPct,
    solar_voltage: solarV,
    solar_watts: resolvedSolarWatts,
    power_state: powerStateNum,
    is_solar_harvesting: isSolar,
    power_status: powerStatus,
    remaining_autonomy_days: battPct !== null ? parseFloat(((battPct / 100) * 47.0).toFixed(1)) : null,
    daily_consumption_wh: 2.30,
    rated_capacity_wh: 153.6,
    battery_chemistry: "LiFePO4 (4S 12.8V 12Ah)"
  };
}

async function initTursoDatabase() {
  if (!tursoClient) return;
  try {
    await tursoClient.execute(`
      CREATE TABLE IF NOT EXISTS sensor_readings_tbl (
        reading_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        air_temperature REAL NOT NULL,
        relative_humidity REAL NOT NULL,
        soil_temperature REAL NOT NULL,
        soil_moisture REAL NOT NULL,
        leaf_wetness_raw INTEGER,
        leaf_wetness_hours REAL,
        battery_voltage REAL,
        battery_percent INTEGER,
        solar_voltage REAL,
        wifi_rssi INTEGER,
        disease_json TEXT,
        UNIQUE(node_id, recorded_at)
      );
    `);
    console.log('[Turso] Table schema verified: sensor_readings_tbl');
    await loadTursoRecords();
  } catch (err) {
    console.error('[Turso] Table init error:', err.message);
  }
}

async function persistToTurso(record) {
  if (!tursoClient) return;
  try {
    const nullFields = [];
    if (record.air_temperature === null) nullFields.push('air_temperature');
    if (record.relative_humidity === null) nullFields.push('relative_humidity');
    if (record.soil_temperature === null) nullFields.push('soil_temperature');
    if (record.soil_moisture === null) nullFields.push('soil_moisture');

    const storedDisease = {
      ...(record.disease_analysis || {}),
      _meta: {
        null_fields: nullFields,
        leaf_temperature: record.leaf_temperature ?? null,
        leaf_wetness: record.leaf_wetness ?? null,
        power_state: record.power_state ?? null,
        solar_watts: record.solar_watts ?? null,
        wifi_ssid: record.wifi_ssid ?? null,
        uptime_s: record.uptime_s ?? null,
        sensor_status: record.sensor_status ?? null,
        power_diagnostics: record.power_diagnostics ?? null,
        is_demo: Boolean(record.is_demo)
      }
    };

    await tursoClient.execute({
      sql: `INSERT OR REPLACE INTO sensor_readings_tbl (
        reading_id, node_id, recorded_at, air_temperature, relative_humidity,
        soil_temperature, soil_moisture, leaf_wetness_raw, leaf_wetness_hours,
        battery_voltage, battery_percent, solar_voltage, wifi_rssi, disease_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        record.reading_id,
        record.node_id,
        record.recorded_at,
        record.air_temperature ?? 0,
        record.relative_humidity ?? 0,
        record.soil_temperature ?? 0,
        record.soil_moisture ?? 0,
        record.leaf_wetness_raw ?? null,
        record.leaf_wetness_hours ?? 0,
        record.battery_voltage ?? null,
        record.battery_percent ?? null,
        record.solar_voltage ?? null,
        record.wifi_rssi ?? null,
        JSON.stringify(storedDisease)
      ]
    });
  } catch (err) {
    console.warn('[Turso] Insert warning:', err.message);
  }
}

async function loadTursoRecords(limit = 300) {
  if (!tursoClient) return false;
  try {
    const res = await tursoClient.execute({
      sql: `SELECT * FROM sensor_readings_tbl ORDER BY recorded_at DESC LIMIT ?`,
      args: [limit]
    });
    if (res.rows && res.rows.length > 0) {
      const loaded = res.rows.reverse().map(r => {
        const parsedJson = r.disease_json ? JSON.parse(r.disease_json) : null;
        const meta = parsedJson && parsedJson._meta ? parsedJson._meta : null;
        if (parsedJson && parsedJson._meta) {
          delete parsedJson._meta;
        }
        const nullFields = new Set(meta?.null_fields || []);
        const battV = r.battery_voltage === null || r.battery_voltage === undefined ? null : Number(r.battery_voltage);
        const battPct = r.battery_percent === null || r.battery_percent === undefined ? null : Number(r.battery_percent);
        const solarV = r.solar_voltage === null || r.solar_voltage === undefined ? null : Number(r.solar_voltage);
        const powerState = meta?.power_state ?? null;
        const solarWatts = meta?.solar_watts ?? null;

        return {
          reading_id: r.reading_id,
          node_id: r.node_id,
          recorded_at: r.recorded_at,
          air_temperature: nullFields.has('air_temperature') ? null : Number(r.air_temperature),
          relative_humidity: nullFields.has('relative_humidity') ? null : Number(r.relative_humidity),
          soil_temperature: nullFields.has('soil_temperature') ? null : Number(r.soil_temperature),
          soil_moisture: nullFields.has('soil_moisture') ? null : Number(r.soil_moisture),
          leaf_temperature: meta?.leaf_temperature ?? null,
          leaf_wetness: meta?.leaf_wetness ?? null,
          leaf_wetness_raw: r.leaf_wetness_raw === null || r.leaf_wetness_raw === undefined ? null : Number(r.leaf_wetness_raw),
          leaf_wetness_hours: r.leaf_wetness_hours === null || r.leaf_wetness_hours === undefined ? 0 : Number(r.leaf_wetness_hours),
          battery_voltage: battV,
          battery_percent: battPct,
          solar_voltage: solarV,
          solar_watts: solarWatts,
          power_state: powerState,
          wifi_ssid: meta?.wifi_ssid ?? null,
          wifi_rssi: r.wifi_rssi === null || r.wifi_rssi === undefined ? null : Number(r.wifi_rssi),
          uptime_s: meta?.uptime_s ?? null,
          sensor_status: meta?.sensor_status ?? null,
          power_diagnostics: meta?.power_diagnostics ?? buildPowerDiagnostics({ battV, battPct, solarV, powerState, solarWatts }),
          disease_analysis: parsedJson,
          is_demo: Boolean(meta?.is_demo)
        };
      });

      const realRows = loaded.filter(r => !r.is_demo);
      telemetryReadings = realRows.length > 0 ? realRows : loaded;
      console.log(`[Turso] Loaded ${telemetryReadings.length} records from Cloud Database.`);
      return true;
    }
  } catch (err) {
    console.warn('[Turso] Could not fetch records:', err.message);
  }
  return false;
}

// Middleware
app.use(cors());
app.use(express.json({ limit: '2mb' }));

let initPromise = null;
async function ensureInitialized() {
  if (!initPromise) {
    initPromise = (async () => {
      if (tursoClient) {
        await initTursoDatabase();
      }
      if (telemetryReadings.length === 0) {
        loadDatabase();
      }
    })();
  }
  await initPromise;
}

app.use('/api', async (req, res, next) => {
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  try {
    await ensureInitialized();
  } catch (err) {
    console.warn('[Init] Startup warning:', err.message);
  }
  next();
});

// Serve the static web-app frontend directly
const webAppPath = path.join(__dirname, '..', 'web-app');
app.use(express.static(webAppPath));

// In-Memory Telemetry Storage (persisted to disk)
let telemetryReadings = [];

function loadDatabase() {
  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      telemetryReadings = JSON.parse(raw);
      telemetryReadings.forEach(r => {
        if (!r.power_diagnostics) {
          const battPct = r.battery_percent === null || r.battery_percent === undefined ? null : Math.min(100, Math.max(0, parseInt(r.battery_percent, 10)));
          const battV = r.battery_voltage === null || r.battery_voltage === undefined ? null : parseFloat(r.battery_voltage);
          const solarV = r.solar_voltage === null || r.solar_voltage === undefined ? null : parseFloat(r.solar_voltage);
          r.power_diagnostics = buildPowerDiagnostics({
            battV,
            battPct,
            solarV,
            powerState: r.power_state ?? null,
            solarWatts: r.solar_watts ?? null
          });
        }
      });
      console.log(`[Database] Loaded ${telemetryReadings.length} historical records.`);
    } catch (err) {
      console.error('[Database] Failed to read existing db file, initializing fresh:', err.message);
      seedInitialData();
    }
  } else {
    seedInitialData();
  }
}

async function saveDatabaseAsync(newRecord) {
  try {
    if (newRecord) {
      await persistToTurso(newRecord);
    }
    // Keep maximum 1000 latest records in local JSON store
    if (telemetryReadings.length > 1000) {
      telemetryReadings = telemetryReadings.slice(-1000);
    }
    fs.writeFileSync(DB_FILE, JSON.stringify(telemetryReadings, null, 2), 'utf8');
  } catch (err) {
    console.error('[Database] Error persisting telemetry:', err.message);
  }
}

function saveDatabase(newRecord) {
  saveDatabaseAsync(newRecord).catch(err => {
    console.error('[Database] Async save error:', err.message);
  });
}

// Seed initial realistic 24-hour historical records if brand new database
function seedInitialData() {
  console.log('[Database] Seeding initial baseline telemetry for demonstration...');
  const now = Date.now();
  const seeded = [];

  for (let i = 24; i >= 0; i--) {
    const timestamp = new Date(now - i * 3600 * 1000).toISOString();
    const progress = (24 - i) / 24;

    // Gradual progression into moderate microclimate
    const airT = parseFloat((23.0 - (progress * 2.5) + (Math.sin(i) * 1.2)).toFixed(1));
    const airRH = parseFloat((70.0 + (progress * 18.0) + (Math.cos(i) * 3)).toFixed(1));
    const soilT = parseFloat((25.0 + (progress * 2.0)).toFixed(1));
    const soilM = parseFloat((55.0 + (progress * 14.0)).toFixed(1));
    const lwd = parseFloat((progress * 7.5).toFixed(1));

    const record = processTelemetry({
      _isSeeding: true,
      node_id: "SOLANA-NODE-01",
      recorded_at: timestamp,
      air_temperature: airT,
      relative_humidity: airRH,
      soil_temperature: soilT,
      soil_moisture: soilM,
      leaf_wetness_raw: lwd > 0 ? 1 : 0,
      leaf_wetness_hours: lwd,
      battery_voltage: 13.05,
      battery_percent: 94,
      solar_voltage: 17.8,
      wifi_rssi: -62
    });
    record.is_demo = true;
    seeded.push(record);
  }

  telemetryReadings = seeded;
  saveDatabase();
}

/**
 * ==============================================================================
 * PLANT PATHOLOGY DISEASE RISK COMPUTATION ENGINE
 * ==============================================================================
 */
function evaluateLateBlightRisk(airTemp, airRH, lwdHours) {
  // Adapted Wallin Severity Values (SV) & Leaf Wetness Duration
  let sv = 0;
  let riskLevel = 'LOW';
  
  // Temperature favorability: Optimal 12°C to 22°C (especially 15°C - 20°C)
  const isTempOptimal = (airTemp >= 12.0 && airTemp <= 22.0);
  const isTempConducive = (airTemp >= 10.0 && airTemp <= 25.0);

  if (lwdHours >= 15.0 && isTempOptimal) {
    sv = 4;
    riskLevel = 'HIGH';
  } else if ((lwdHours >= 10.0 && isTempOptimal) || (lwdHours >= 12.0 && airRH >= 90.0)) {
    sv = 3;
    riskLevel = 'HIGH';
  } else if ((lwdHours >= 7.0 && isTempOptimal) || (lwdHours >= 8.0 && isTempConducive)) {
    sv = 2;
    riskLevel = 'MODERATE';
  } else if ((lwdHours >= 5.0 && isTempConducive) || (airRH >= 85.0 && lwdHours >= 4.0)) {
    sv = 1;
    riskLevel = 'MODERATE';
  } else {
    sv = 0;
    riskLevel = 'LOW';
  }

  return {
    severity_value: sv,
    risk_level: riskLevel,
    lwd_hours: lwdHours,
    air_temp: airTemp,
    air_rh: airRH
  };
}

function evaluateBacterialWiltRisk(soilTemp, soilMoisture) {
  // Hydrothermal Soil Index R_BW = (0.50 * S_ST) + (0.50 * S_SM)
  // S_ST: Optimal bacterial multiplication at 28°C - 35°C
  let s_st = 0.2;
  if (soilTemp >= 28.0 && soilTemp <= 35.0) {
    s_st = 1.0;
  } else if ((soilTemp >= 25.0 && soilTemp < 28.0) || (soilTemp > 35.0 && soilTemp <= 38.0)) {
    s_st = 0.6;
  } else if (soilTemp >= 20.0 && soilTemp < 25.0) {
    s_st = 0.35;
  } else {
    s_st = 0.15;
  }

  // S_SM: Saturated / waterlogged root-zone at >= 75% VWC
  let s_sm = 0.2;
  if (soilMoisture >= 75.0) {
    s_sm = 1.0;
  } else if (soilMoisture >= 65.0 && soilMoisture < 75.0) {
    s_sm = 0.70;
  } else if (soilMoisture >= 50.0 && soilMoisture < 65.0) {
    s_sm = 0.40;
  } else {
    s_sm = 0.15;
  }

  const score = parseFloat(((0.50 * s_st) + (0.50 * s_sm)).toFixed(2));
  
  let riskLevel = 'LOW';
  if (score >= 0.70) {
    riskLevel = 'HIGH';
  } else if (score >= 0.40) {
    riskLevel = 'MODERATE';
  } else {
    riskLevel = 'LOW';
  }

  return {
    risk_score: score,
    risk_level: riskLevel,
    soil_temp: soilTemp,
    soil_moisture: soilMoisture,
    s_st_factor: s_st,
    s_sm_factor: s_sm
  };
}

function generateAgronomicAdvisory(lbRisk, bwRisk, lwd, soilM) {
  if (lbRisk.risk_level === 'HIGH' || bwRisk.risk_level === 'HIGH') {
    return {
      status_tier: 'danger-theme',
      badge_text: 'HIGH RISK',
      headline: '🚨 Disease Risk is High',
      description: `Leaves are wet (${lwd}h) and soil is soaked. Fungal spores and bacteria can harm crops today.`,
      advisories: [
        {
          title: "✂️ Prune Lower Leaves",
          desc: "Remove old bottom leaves so fresh wind can dry the plants faster."
        },
        {
          title: "🚫 Stop Watering Today",
          desc: `Soil is already soaked (${soilM}%). Adding more water will damage plant roots.`
        },
        {
          title: "💊 Spray Protective Fungicide",
          desc: "Spray copper or bio-fungicide today to protect before disease enters leaves."
        }
      ]
    };
  } else if (lbRisk.risk_level === 'MODERATE' || bwRisk.risk_level === 'MODERATE') {
    return {
      status_tier: 'warning-theme',
      badge_text: 'CAUTION',
      headline: '⚠️ Caution: Damp Field',
      description: `Moisture is building up on leaves (${lwd}h). Keep an eye on your field today.`,
      advisories: [
        {
          title: "👀 Check Lower Leaves",
          desc: "Check under the leaves for trapped dew and clear thick weeds between rows."
        },
        {
          title: "💧 Water Early Morning Only",
          desc: "Water early in the morning so the crop can dry before nighttime."
        },
        {
          title: "📦 Prepare Bio-Fungicide",
          desc: "Have your protective spray ready in case rain continues tomorrow."
        }
      ]
    };
  } else {
    return {
      status_tier: 'safe-theme',
      badge_text: 'SAFE',
      headline: '🟢 Crops Are Safe & Healthy',
      description: 'Leaves are dry and soil moisture is balanced. No disease threat detected.',
      advisories: [
        {
          title: "🌱 Normal Crop Inspection",
          desc: "Take a regular walk through the field to check plant vigor."
        },
        {
          title: "💧 Water Crops as Normal",
          desc: "Continue your regular watering schedule."
        },
        {
          title: "✅ No Spraying Needed",
          desc: "Save your chemicals and money; weather conditions are safe."
        }
      ]
    };
  }
}

// ==============================================================================
// ALERT NOTIFICATION DISPATCHER (Telegram & Philippine Semaphore SMS)
// ==============================================================================
let lastAlertTimestamp = 0;
const ALERT_COOLDOWN_MS = 20 * 60 * 1000; // 20 minutes cooldown between auto alerts
let lastAlertDetails = {
  last_triggered_at: null,
  channels: {
    telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    semaphore: Boolean(process.env.SEMAPHORE_API_KEY && process.env.SEMAPHORE_PHONE_NUMBER)
  },
  last_status: "STANDBY"
};

async function sendTelegramAlert(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    return { success: false, reason: "Telegram credentials not set (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID)." };
  }
  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message, parse_mode: 'Markdown' })
    });
    const data = await response.json();
    return { success: data.ok, data };
  } catch (err) {
    console.error('[Alerts] Telegram send error:', err.message);
    return { success: false, error: err.message };
  }
}

async function sendSemaphoreSms(message) {
  const apiKey = process.env.SEMAPHORE_API_KEY;
  const number = process.env.SEMAPHORE_PHONE_NUMBER;
  const sender = process.env.SEMAPHORE_SENDER_NAME || 'SolanaWatch';
  if (!apiKey || !number) {
    return { success: false, reason: "Semaphore SMS credentials not set (set SEMAPHORE_API_KEY and SEMAPHORE_PHONE_NUMBER)." };
  }
  try {
    const url = 'https://api.semaphore.co/api/v4/messages';
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apikey: apiKey,
        number: number,
        message: message,
        sendername: sender
      })
    });
    const data = await response.json();
    return { success: true, data };
  } catch (err) {
    console.error('[Alerts] Semaphore SMS error:', err.message);
    return { success: false, error: err.message };
  }
}

async function checkAndTriggerDiseaseAlert(record) {
  const lb = record.disease_analysis?.late_blight;
  const bw = record.disease_analysis?.bacterial_wilt;
  const isHighRisk = (lb && lb.risk_level === 'HIGH') || (bw && bw.risk_level === 'HIGH');
  if (!isHighRisk) return;

  const now = Date.now();
  if (now - lastAlertTimestamp < ALERT_COOLDOWN_MS) {
    return;
  }
  lastAlertTimestamp = now;

  const textMsg = `🚨 *SOLANAWATCH EARLY WARNING ALERT*\n` +
    `📍 Node: ${record.node_id}\n` +
    `🕒 Time: ${new Date().toLocaleTimeString()}\n\n` +
    `⚠️ *Late Blight:* ${lb ? lb.risk_level : 'N/A'} (SV: ${lb ? lb.severity_value : '0'})\n` +
    `⚠️ *Bacterial Wilt:* ${bw ? bw.risk_level : 'N/A'} (Score: ${bw ? bw.risk_score : '0.00'})\n` +
    `🌡️ Air: ${record.air_temperature}°C | RH: ${record.relative_humidity}%\n` +
    `🍃 Leaf Wetness: ${record.leaf_wetness_hours} hrs\n\n` +
    `💡 *Immediate Action:* ${record.disease_analysis?.advisory?.advisories[0]?.title || 'Inspect field'}: ` +
    `${record.disease_analysis?.advisory?.advisories[0]?.desc || 'Prune canopy to promote airflow.'}`;

  console.log('[Alerts] Dispatching high-risk notification to farmers...');
  const tgResult = await sendTelegramAlert(textMsg);
  const smsResult = await sendSemaphoreSms(textMsg.replace(/\*/g, ''));

  lastAlertDetails = {
    last_triggered_at: new Date().toISOString(),
    node_id: record.node_id,
    late_blight_risk: lb?.risk_level,
    bacterial_wilt_risk: bw?.risk_level,
    telegram: tgResult,
    sms: smsResult,
    last_status: "SENT",
    message: textMsg
  };
}

function pickNullableNumber(obj, keys) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const val = obj[key];
    if (val === null) return null;
    if (val === undefined || val === '') continue;
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function estimateLeafWetnessHours(recordedAt, leafRH, airRH) {
  const prev = [...telemetryReadings].reverse().find(r => !r.is_demo);
  if (!prev) {
    const isWetInitial = leafRH !== null ? leafRH >= 85.0 : (airRH !== null ? airRH >= 88.0 : false);
    return isWetInitial ? 0.02 : 0.0;
  }

  const prevLwd = Number.isFinite(prev.leaf_wetness_hours) ? prev.leaf_wetness_hours : 0;
  const dtMs = new Date(recordedAt).getTime() - new Date(prev.recorded_at).getTime();
  const dtHours = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(0.25, dtMs / 3600000) : 0;
  const isWet = leafRH !== null ? leafRH >= 85.0 : (airRH !== null ? airRH >= 88.0 : false);

  const nextLwd = isWet ? (prevLwd + dtHours) : Math.max(0, prevLwd - (dtHours * 0.5));
  return parseFloat(nextLwd.toFixed(2));
}

function voltageToBatteryPercent(battV) {
  if (battV === null || battV === undefined) return null;
  const pct = ((battV - 11.5) / (13.4 - 11.5)) * 100;
  return Math.min(100, Math.max(0, Math.round(pct)));
}

function processTelemetry(raw) {
  const recordedAt = raw.recorded_at || new Date().toISOString();

  const rawAirT = pickNullableNumber(raw, ['air_temperature', 'air_temp_c']);
  const rawAirRH = pickNullableNumber(raw, ['relative_humidity', 'air_rh_pct']);
  const rawSoilT = pickNullableNumber(raw, ['soil_temperature', 'soil_temp_c']);
  const rawSoilM = pickNullableNumber(raw, ['soil_moisture', 'soil_moist_pct']);
  const rawLeafT = pickNullableNumber(raw, ['leaf_temperature', 'leaf_temp_c']);
  const rawLeafRH = pickNullableNumber(raw, ['leaf_wetness', 'leaf_rh_pct']);
  const rawLwdHours = pickNullableNumber(raw, ['leaf_wetness_hours']);
  const rawBattV = pickNullableNumber(raw, ['battery_voltage', 'batt_v']);
  const rawBattPct = pickNullableNumber(raw, ['battery_percent']);
  const rawSolarV = pickNullableNumber(raw, ['solar_voltage', 'solar_v']);
  const rawPowerState = pickNullableNumber(raw, ['power_state']);
  const rawSolarWatts = pickNullableNumber(raw, ['solar_watts']);
  const rawWifiRssi = pickNullableNumber(raw, ['wifi_rssi']);
  const rawUptimeS = pickNullableNumber(raw, ['uptime_s']);

  const airT = rawAirT === undefined ? 24.0 : rawAirT;
  const airRH = rawAirRH === undefined ? 70.0 : rawAirRH;
  const soilT = rawSoilT === undefined ? 24.0 : rawSoilT;
  const soilM = rawSoilM === undefined ? 55.0 : rawSoilM;
  const leafT = rawLeafT === undefined ? null : rawLeafT;
  const leafRH = rawLeafRH === undefined ? null : rawLeafRH;
  const battV = rawBattV === undefined ? 12.8 : rawBattV;
  const solarV = rawSolarV === undefined ? 17.5 : rawSolarV;

  const lwd = rawLwdHours !== undefined && rawLwdHours !== null
    ? rawLwdHours
    : (raw._isSeeding ? 0.0 : estimateLeafWetnessHours(recordedAt, leafRH, airRH));

  const evalAirT = airT ?? 24.0;
  const evalAirRH = airRH ?? 70.0;
  const evalSoilT = soilT ?? 24.0;
  const evalSoilM = soilM ?? 55.0;

  const lbAnalysis = evaluateLateBlightRisk(evalAirT, evalAirRH, lwd);
  const bwAnalysis = evaluateBacterialWiltRisk(evalSoilT, evalSoilM);
  const advisory = generateAgronomicAdvisory(lbAnalysis, bwAnalysis, lwd, evalSoilM);

  const battPct = rawBattPct !== undefined
    ? (rawBattPct === null ? null : Math.min(100, Math.max(0, Math.round(rawBattPct))))
    : voltageToBatteryPercent(battV);

  const powerDiagnostics = buildPowerDiagnostics({
    battV,
    battPct,
    solarV,
    powerState: rawPowerState === undefined ? null : rawPowerState,
    solarWatts: rawSolarWatts === undefined ? null : rawSolarWatts
  });

  const wifiSsid = typeof raw.wifi_ssid === 'string' && raw.wifi_ssid.trim() ? raw.wifi_ssid.trim() : null;
  const leafWetnessRaw = raw.leaf_wetness_raw ?? (leafRH !== null ? (leafRH >= 85.0 ? 1 : 0) : (lwd > 0 ? 1 : 0));

  const record = {
    reading_id: `RDG-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    node_id: raw.node_id || "SOLANA-NODE-01",
    recorded_at: recordedAt,
    air_temperature: airT,
    relative_humidity: airRH,
    soil_temperature: soilT,
    soil_moisture: soilM,
    leaf_temperature: leafT,
    leaf_wetness: leafRH,
    leaf_wetness_raw: leafWetnessRaw,
    leaf_wetness_hours: lwd,
    battery_voltage: battV,
    battery_percent: battPct,
    solar_voltage: solarV,
    solar_watts: powerDiagnostics.solar_watts,
    power_state: powerDiagnostics.power_state,
    wifi_ssid: wifiSsid,
    wifi_rssi: rawWifiRssi === undefined ? -65 : rawWifiRssi,
    uptime_s: rawUptimeS === undefined ? null : rawUptimeS,
    sensor_status: {
      air: airT !== null && airRH !== null,
      soil_temp: soilT !== null,
      soil_moisture: soilM !== null,
      leaf: leafT !== null || leafRH !== null,
      battery: battV !== null,
      solar: solarV !== null
    },
    power_diagnostics: powerDiagnostics,
    disease_analysis: {
      late_blight: lbAnalysis,
      bacterial_wilt: bwAnalysis,
      overall_risk: advisory.status_tier === 'danger-theme' ? 'HIGH' : advisory.status_tier === 'warning-theme' ? 'MODERATE' : 'LOW',
      advisory: advisory
    },
    is_demo: Boolean(raw._isSeeding)
  };

  // Trigger alert if high risk and not in historical seed
  if (!raw._isSeeding) {
    checkAndTriggerDiseaseAlert(record);
  }

  return record;
}

/**
 * ==============================================================================
 * API ENDPOINTS
 * ==============================================================================
 */

// 1. Ingest Telemetry from ESP32 Edge Node
app.post('/api/telemetry', async (req, res) => {
  if (process.env.TELEMETRY_API_KEY) {
    const providedKey = req.get('x-api-key');
    if (providedKey !== process.env.TELEMETRY_API_KEY) {
      return res.status(401).json({ error: "Invalid or missing x-api-key." });
    }
  }

  const payload = req.body;

  if (!payload || (typeof payload === 'object' && !Array.isArray(payload) && Object.keys(payload).length === 0)) {
    return res.status(400).json({ error: "Empty telemetry payload." });
  }

  // Drop seeded demo rows once real hardware or simulator data arrives
  telemetryReadings = telemetryReadings.filter(r => !r.is_demo);

  // Handle batch buffer upload from MicroSD card
  if (Array.isArray(payload)) {
    console.log(`[Ingestion] Received batch of ${payload.length} buffered readings from ESP32.`);
    const processed = [];
    for (const item of payload) {
      const rec = processTelemetry(item);
      telemetryReadings.push(rec);
      processed.push(rec);
      await persistToTurso(rec);
    }
    await saveDatabaseAsync();
    return res.status(201).json({
      status: "success",
      count: processed.length,
      message: "Batch telemetry synced successfully."
    });
  }

  // Handle single reading
  const record = processTelemetry(payload);
  telemetryReadings.push(record);
  await saveDatabaseAsync(record);

  console.log(`[Ingestion] Received reading from ${record.node_id} @ ${record.recorded_at} | Air: ${record.air_temperature}°C, ${record.relative_humidity}% | Soil: ${record.soil_moisture}% | LB: ${record.disease_analysis.late_blight.risk_level}`);

  res.status(201).json({
    status: "success",
    reading_id: record.reading_id,
    recorded_at: record.recorded_at,
    disease_analysis: record.disease_analysis
  });
});

// 2. Fetch Latest Telemetry & Disease Analysis (Used by Web App)
app.get('/api/telemetry/latest', async (req, res) => {
  if (tursoClient) {
    await loadTursoRecords(50);
  }
  if (telemetryReadings.length === 0) {
    seedInitialData();
  }

  const latest = telemetryReadings[telemetryReadings.length - 1];
  res.json({
    status: "success",
    node_id: latest.node_id,
    timestamp: latest.recorded_at,
    telemetry: latest
  });
});

// 3. Fetch Historical Series for Charts
app.get('/api/telemetry/history', async (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 48;
  if (tursoClient) {
    await loadTursoRecords(Math.max(limit, 50));
  }
  const history = telemetryReadings.slice(-limit);

  res.json({
    status: "success",
    count: history.length,
    data: history
  });
});

// 4. Simulator Ingestion (Allows injecting safe, warning, or critical states for testing)
app.post('/api/telemetry/simulate', async (req, res) => {
  const scenario = req.body.scenario || 'safe';
  let sample = {};

  if (scenario === 'high' || scenario === 'critical') {
    sample = {
      air_temperature: 21.4,
      relative_humidity: 94.2,
      soil_temperature: 29.8,
      soil_moisture: 78.4,
      leaf_wetness_hours: 11.8,
      battery_voltage: 12.6,
      battery_percent: 82,
      solar_voltage: 14.2
    };
  } else if (scenario === 'moderate' || scenario === 'warning') {
    sample = {
      air_temperature: 19.8,
      relative_humidity: 88.5,
      soil_temperature: 26.5,
      soil_moisture: 64.2,
      leaf_wetness_hours: 7.4,
      battery_voltage: 12.9,
      battery_percent: 88,
      solar_voltage: 16.5
    };
  } else {
    sample = {
      air_temperature: 26.8,
      relative_humidity: 64.0,
      soil_temperature: 23.4,
      soil_moisture: 52.0,
      leaf_wetness_hours: 1.2,
      battery_voltage: 13.2,
      battery_percent: 96,
      solar_voltage: 18.4
    };
  }

  telemetryReadings = telemetryReadings.filter(r => !r.is_demo);

  // Merge any custom overrides passed in body
  const merged = { ...sample, ...req.body, recorded_at: new Date().toISOString() };
  const record = processTelemetry(merged);
  telemetryReadings.push(record);
  await saveDatabaseAsync(record);

  res.json({
    status: "success",
    scenario_injected: scenario,
    reading: record
  });
});

// 5. System Health & Edge Node Heartbeat Status
app.get('/api/health', async (req, res) => {
  if (tursoClient) {
    await loadTursoRecords(10);
  }
  const latestReal = [...telemetryReadings].reverse().find(r => !r.is_demo) || null;
  const lastSeenMs = latestReal ? Date.now() - new Date(latestReal.recorded_at).getTime() : null;
  const isHardwareOnline = lastSeenMs !== null && lastSeenMs < 15 * 60 * 1000; // seen within 15 mins

  res.json({
    status: "online",
    server_time: new Date().toISOString(),
    persistence: tursoClient ? "turso" : (process.env.VERCEL ? "ephemeral_tmp" : "local_json"),
    records_count: telemetryReadings.length,
    hardware_status: {
      node_id: latestReal ? latestReal.node_id : "NONE",
      online: isHardwareOnline,
      last_reading_time: latestReal ? latestReal.recorded_at : null,
      seconds_since_last_packet: lastSeenMs !== null ? Math.round(lastSeenMs / 1000) : null
    }
  });
});

// 6. CSV Historical Telemetry Export (for Thesis Defense, SPSS, Excel)
app.get('/api/telemetry/export-csv', async (req, res) => {
  if (tursoClient) {
    await loadTursoRecords(300);
  }
  if (telemetryReadings.length === 0) {
    seedInitialData();
  }

  const headers = [
    'Timestamp',
    'Node_ID',
    'Air_Temp_C',
    'Air_RH_Pct',
    'Soil_Temp_C',
    'Soil_Moisture_Pct',
    'Leaf_Wetness_Raw',
    'Leaf_Wetness_Hours',
    'Battery_V',
    'Battery_Pct',
    'Solar_V',
    'WiFi_RSSI_dBm',
    'Late_Blight_Risk',
    'Late_Blight_SV',
    'Bacterial_Wilt_Risk',
    'Bacterial_Wilt_Score',
    'Leaf_Temp_C',
    'Leaf_RH_Pct',
    'Power_State',
    'WiFi_SSID'
  ];

  const rows = telemetryReadings.map(r => {
    const lb = r.disease_analysis?.late_blight || {};
    const bw = r.disease_analysis?.bacterial_wilt || {};
    return [
      `"${r.recorded_at}"`,
      `"${r.node_id}"`,
      r.air_temperature ?? '',
      r.relative_humidity ?? '',
      r.soil_temperature ?? '',
      r.soil_moisture ?? '',
      r.leaf_wetness_raw ?? '',
      r.leaf_wetness_hours ?? '',
      r.battery_voltage ?? '',
      r.battery_percent ?? '',
      r.solar_voltage ?? '',
      r.wifi_rssi ?? '',
      `"${lb.risk_level || 'LOW'}"`,
      lb.severity_value ?? 0,
      `"${bw.risk_level || 'LOW'}"`,
      bw.risk_score ?? 0.0,
      r.leaf_temperature ?? '',
      r.leaf_wetness ?? '',
      r.power_state ?? '',
      `"${r.wifi_ssid || ''}"`
    ].join(',');
  });

  const csvContent = [headers.join(','), ...rows].join('\r\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="SolanaWatch_Telemetry_${Date.now()}.csv"`);
  res.send(csvContent);
});

// ==============================================================================
// 7. 48-HOUR MICROCLIMATIC FORECAST FUSION (Open-Meteo Meteorological API)
// ==============================================================================
let forecastCache = null;
let forecastCacheTime = 0;
const FORECAST_CACHE_DURATION_MS = 30 * 60 * 1000; // 30 minutes cache

app.get('/api/forecast', async (req, res) => {
  // Default coordinates: La Trinidad / Benguet (Major Solanaceae Hub), Philippines
  const lat = req.query.lat || '16.4550';
  const lon = req.query.lon || '120.5985';
  const now = Date.now();

  if (forecastCache && (now - forecastCacheTime < FORECAST_CACHE_DURATION_MS)) {
    return res.json({ status: "success", cached: true, ...forecastCache });
  }

  try {
    const openMeteoUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,rain&forecast_days=2&timezone=Asia%2FManila`;
    const response = await fetch(openMeteoUrl);
    const data = await response.json();

    if (!data.hourly) {
      throw new Error("Invalid response from Open-Meteo API");
    }

    const times = data.hourly.time;
    const temps = data.hourly.temperature_2m;
    const rhs = data.hourly.relative_humidity_2m;
    const rainProbs = data.hourly.precipitation_probability;
    const rains = data.hourly.rain;

    // Analyze next 48 hours for disease favorability
    let highHumidHours = 0;
    let rainHours = 0;
    let maxRainProb = 0;
    let totalRainMm = 0;
    const hourlySummary = [];

    for (let i = 0; i < Math.min(48, times.length); i++) {
      const rh = rhs[i];
      const prob = rainProbs[i] ?? 0;
      const r = rains[i] ?? 0;

      if (rh >= 85) highHumidHours++;
      if (r > 0.2) rainHours++;
      if (prob > maxRainProb) maxRainProb = prob;
      totalRainMm += r;

      if (i < 24) {
        hourlySummary.push({
          time: times[i],
          temp: temps[i],
          rh: rh,
          rain_prob: prob,
          rain_mm: r
        });
      }
    }

    // Evaluate 48h Advance Pathogen Favorability
    let forecastRisk = "LOW";
    let forecastAdvisory = "Optimal clear weather. Low probability of sporulation over the next 48 hours.";
    let advisoryColor = "safe";

    if (highHumidHours >= 14 || maxRainProb >= 70 || totalRainMm >= 15.0) {
      forecastRisk = "HIGH";
      forecastAdvisory = `⚠️ Critical Weather Front: ${highHumidHours}h high RH (≥85%) and ${maxRainProb}% rain probability expected in 48h. High Late Blight risk imminent. Apply protective copper/mancozeb barrier prior to rain onset.`;
      advisoryColor = "danger";
    } else if (highHumidHours >= 6 || maxRainProb >= 40) {
      forecastRisk = "MODERATE";
      forecastAdvisory = `Developing humidity (${highHumidHours}h RH ≥85%, ${maxRainProb}% rain chance). Prepare bio-fungicide and inspect field drainage.`;
      advisoryColor = "warning";
    }

    const result = {
      location: {
        latitude: parseFloat(lat),
        longitude: parseFloat(lon),
        region: "Benguet / Northern Luzon, Philippines"
      },
      forecast_summary: {
        risk_level: forecastRisk,
        advisory_color: advisoryColor,
        advisory: forecastAdvisory,
        max_rain_probability_48h: maxRainProb,
        total_projected_rainfall_mm: parseFloat(totalRainMm.toFixed(1)),
        projected_high_humidity_hours_48h: highHumidHours,
        projected_rain_hours_48h: rainHours,
        hourly_next_24h: hourlySummary
      }
    };

    forecastCache = result;
    forecastCacheTime = now;

    res.json({ status: "success", cached: false, ...result });
  } catch (err) {
    console.warn('[Forecast] Fallback triggered due to fetch failure:', err.message);
    res.json({
      status: "fallback",
      message: "External weather API unreachable, showing synthetic meteorological forecast model.",
      location: { latitude: parseFloat(lat), longitude: parseFloat(lon) },
      forecast_summary: {
        risk_level: "MODERATE",
        advisory_color: "warning",
        advisory: "Partly cloudy with afternoon rain showers (55% chance). Prepare canopy aeration.",
        max_rain_probability_48h: 55,
        total_projected_rainfall_mm: 8.5,
        projected_high_humidity_hours_48h: 8,
        projected_rain_hours_48h: 4,
        hourly_next_24h: []
      }
    });
  }
});

// ==============================================================================
// 8. ALERT SYSTEM API (Test & Live Status for Defense Demo)
// ==============================================================================
app.get('/api/alerts/status', (req, res) => {
  res.json({
    status: "success",
    channels: {
      telegram: {
        configured: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
        chat_id: process.env.TELEGRAM_CHAT_ID ? "Configured" : "Missing"
      },
      semaphore_sms: {
        configured: Boolean(process.env.SEMAPHORE_API_KEY && process.env.SEMAPHORE_PHONE_NUMBER),
        recipient: process.env.SEMAPHORE_PHONE_NUMBER ? "Configured" : "Missing"
      }
    },
    cooldown_seconds_remaining: Math.max(0, Math.round((ALERT_COOLDOWN_MS - (Date.now() - lastAlertTimestamp)) / 1000)),
    last_alert: lastAlertDetails
  });
});

app.post('/api/alerts/test', async (req, res) => {
  const customMessage = req.body?.message || `🚨 [SolanaWatch TEST ALERT]\nSimulated Late Blight HIGH RISK trigger.\nAdapted Wallin SV: 4 | RH: 94.5% | LWD: 12.0h.\nDecision: Apply preventive copper fungicide within 24h.`;
  
  console.log('[Alerts] Sending manual oral defense test alert...');
  const tgResult = await sendTelegramAlert(customMessage);
  const smsResult = await sendSemaphoreSms(customMessage.replace(/\*/g, ''));

  res.json({
    status: "success",
    message: "Test alert dispatched.",
    results: {
      telegram: tgResult,
      semaphore_sms: smsResult
    }
  });
});

// Initialize local database when running standalone (serverless awaits ensureInitialized per request)
if (require.main === module) {
  ensureInitialized().catch(err => console.error('[Startup] Init error:', err.message));
}

// Export express app for Vercel Serverless Function deployment
module.exports = app;

// If run directly (local development or standalone node server), start HTTP listener
if (require.main === module || !process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log('================================================================');
    console.log(`🌿 SolanaWatch IoT REST API Server running on port ${PORT}`);
    console.log(`📡 Local API:     http://localhost:${PORT}/api/telemetry`);
    console.log(`💻 Web Dashboard: http://localhost:${PORT}/`);
    console.log('================================================================');
  });
}
