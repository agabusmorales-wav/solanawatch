/*
  SolanaWatch - ESP32 Complete Node Firmware (with Wi-Fi, SD logging & Web Telemetry)
  Active Sensors:
  - DHT22 (Air Temp & Humidity)        -> Pin 27
  - DS18B20 (Soil Temp)                -> Pin 15 (NOTE: GPIO 15 is a boot strapping pin)
  - Capacitive Soil Moisture v1.2      -> Pin 35 (ADC1)
  - 12V RS485 Leaf Temp/Humidity       -> MAX485: RO=16, DI=5, RE+DE=33
  - Battery voltage divider            -> Pin 34 (ADC1)  (optional, see switch)
  - Solar panel voltage divider        -> Pin 32 (ADC1)  (optional, see switch)
  - Micro SD module (SPI)              -> SCK=14, MISO=26, MOSI=25, CS=13

  HARDWARE NOTES
  - If the MAX485 runs on 5V, RO must go through a voltage divider
    (10k in series, 2 x 10k to GND) before GPIO16.
  - Keep voltage divider midpoints below 3.0V (max 3.3V on ESP32 ADC) and share
    a common GND with the ESP32 before enabling power monitoring.
  - SD card verified working at 400 kHz with MISO=26, MOSI=25.
  - Soil probe: a raw ADC reading outside SOIL_RAW_MIN_VALID..SOIL_RAW_MAX_VALID
    is treated as "probe not connected" (floating pin) and reported as a fault.
*/

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <SPI.h>
#include <SD.h>
#include <DHT.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <ModbusMaster.h>

// ---------------- Pin Definitions ----------------
#define DHT_PIN          27
#define DHT_TYPE         DHT22
#define ONE_WIRE_BUS     15
#define SOIL_MOIST_PIN   35

// MAX485 Pins (match your wiring)
#define RXD2_PIN         16  // MAX485 RO
#define TXD2_PIN         5   // MAX485 DI
#define MAX485_RE_DE     33  // MAX485 RE + DE (tied together)

// Power monitoring (voltage dividers)
#define BATT_ADC_PIN     34
#define SOLAR_ADC_PIN    32

// SD card module
#define SD_SCK           14
#define SD_MISO          26  // labeled MOSO on the board
#define SD_MOSI          25
#define SD_CS            13

// ---------------- Wi-Fi & Web App Config ----------------
const bool WIFI_ENABLED               = true;   // set false to run offline with SD logging only
const bool WEB_TELEMETRY_ENABLED      = true;   // POST readings to Vercel on log interval
const char* NODE_ID                   = "SOLANA-NODE-01";
const char* WIFI_SSID                 = "T12A_24G";
const char* WIFI_PASSWORD             = "02ECDDD5";
const char* TELEMETRY_URL             = "https://solanawatch-roan.vercel.app/api/telemetry";
const char* TELEMETRY_API_KEY         = "";     // optional: set if your endpoint checks x-api-key
const unsigned long WIFI_CONNECT_TIMEOUT_MS = 10000UL;
const unsigned long WIFI_RETRY_INTERVAL_MS  = 30000UL;
const unsigned long HTTP_TIMEOUT_MS         = 6000UL;
unsigned long lastWifiRetryTime       = 0;

// ---------------- Feature Switches ----------------
const bool BATT_DIVIDER_ENABLED  = true;   // set true once battery divider is wired & checked
const bool SOLAR_DIVIDER_ENABLED = true;   // set true once solar divider is wired & checked
const bool SOIL_DEBUG_RAW        = false;  // print raw soil ADC to help calibration

// ---------------- Calibration & Modbus Config ----------------
const int SOIL_DRY_RAW = 2624;   // measured raw ADC with the probe in dry air
const int SOIL_WET_RAW = 1300;   // raw ADC with the probe in WATER (measure yours)

// Plausibility window for a connected capacitive probe.
// Readings outside this range = probe unplugged / floating pin / wiring fault.
const int SOIL_RAW_MIN_VALID = 800;
const int SOIL_RAW_MAX_VALID = 3300;

const uint8_t SENSOR_SLAVE_ID = 1;       // check datasheet
const unsigned long MODBUS_BAUD = 4800;  // check datasheet (often 4800 or 9600)
ModbusMaster node;

// ---------------- Power Monitoring Config ----------------
// Ratio = (R1 + R2) / R2 = (100k + 10k) / 10k = 11
const float BATT_DIVIDER_RATIO  = 11.0;
const float SOLAR_DIVIDER_RATIO = 11.0;
const float BATT_CAL  = 1.00;   // tune against a multimeter
const float SOLAR_CAL = 1.00;

const float SOLAR_DARK_V     = 2.0;    // below this = night / no sun
const float CHARGE_MARGIN_V  = 0.3;    // panel must exceed battery by this to charge
const float BATT_LOW_V       = 11.8;   // low-battery warning (suits lead-acid)
const float TREND_DEADBAND_V = 0.05;   // ignore changes smaller than this
const float ADC_SATURATED_V  = 30.0;   // above this the divider is miswired or floating
const unsigned long TREND_WINDOW_MS = 5UL * 60UL * 1000UL;  // 5 min

enum PowerState { PWR_NO_SUN, PWR_SUN_WEAK, PWR_CHARGING };

// ---------------- Sampling / Logging Intervals ----------------
const unsigned long SAMPLE_INTERVAL_MS = 5000UL;
const unsigned long LOG_INTERVAL_MS    = 60000UL;  // write to SD & POST once a minute
unsigned long lastSampleTime = 0;
unsigned long lastLogTime    = 0;

// ---------------- SD Config ----------------
const char* LOG_FILE = "/solanawatch.csv";
const uint32_t SD_CLOCK_HZ = 400000;   // 400 kHz: the only speed that worked in testing
bool sdOk = false;

// ---------------- Peripherals ----------------
DHT dht(DHT_PIN, DHT_TYPE);
OneWire oneWire(ONE_WIRE_BUS);
DallasTemperature ds18b20(&oneWire);

// ---------------- Data Structure ----------------
struct SensorData {
  float airTemp;
  float airHumidity;
  float soilTemp;
  float soilMoisture;
  int   soilRaw;
  bool  soilOk;
  float leafTemp;
  float leafHumidity;
  float batteryV;
  float solarV;
  bool  battValid;
  bool  solarValid;
  float batteryTrendV;
  bool  trendValid;
  PowerState powerState;
  bool  dhtOk;
  bool  dsOk;
  uint8_t leafStatus;      // Modbus result code (0 = OK)
  bool  wifiConnected;
  String wifiSsid;
  String wifiIp;
  int   wifiRssi;
  unsigned long timestamp;
};

// RS485 direction control
void preTransmission()  { digitalWrite(MAX485_RE_DE, HIGH); }
void postTransmission() { digitalWrite(MAX485_RE_DE, LOW); }

// =====================================================================
//  WI-FI & WEB TELEMETRY
// =====================================================================

void connectWiFiInitial() {
  if (!WIFI_ENABLED) {
    Serial.println("Wi-Fi disabled in firmware config");
    return;
  }

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("Connecting to Wi-Fi SSID \"%s\"", WIFI_SSID);

  unsigned long startAttempt = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startAttempt < WIFI_CONNECT_TIMEOUT_MS) {
    delay(500);
    Serial.print('.');
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("Wi-Fi connected: %s | IP: %s | RSSI: %d dBm\n",
                  WiFi.SSID().c_str(),
                  WiFi.localIP().toString().c_str(),
                  WiFi.RSSI());
  } else {
    Serial.println("[WARN] Initial Wi-Fi connection timed out - continuing with SD logging");
    lastWifiRetryTime = millis();
  }
}

void maintainWiFi(unsigned long currentMillis) {
  if (!WIFI_ENABLED) return;
  if (WiFi.status() == WL_CONNECTED) return;

  if (currentMillis - lastWifiRetryTime >= WIFI_RETRY_INTERVAL_MS) {
    lastWifiRetryTime = currentMillis;
    Serial.printf("[Wi-Fi] Reconnecting to \"%s\"...\n", WIFI_SSID);
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }
}

String jsonFloatOrNull(float val, bool valid) {
  if (!valid || isnan(val)) return "null";
  return String(val, 2);
}

String jsonEscape(const String& s) {
  String out;
  out.reserve(s.length() + 4);
  for (size_t i = 0; i < s.length(); i++) {
    char c = s.charAt(i);
    if (c == '"' || c == '\\') {
      out += '\\';
      out += c;
    } else if (c >= 0x20) {
      out += c;
    }
  }
  return out;
}

String buildTelemetryJson(const SensorData& d) {
  String payload = "{";
  payload += "\"node_id\":\"" + jsonEscape(NODE_ID) + "\",";
  payload += "\"uptime_s\":" + String(d.timestamp / 1000) + ",";
  payload += "\"air_temp_c\":" + jsonFloatOrNull(d.airTemp, d.dhtOk) + ",";
  payload += "\"air_rh_pct\":" + jsonFloatOrNull(d.airHumidity, d.dhtOk) + ",";
  payload += "\"soil_temp_c\":" + jsonFloatOrNull(d.soilTemp, d.dsOk) + ",";
  payload += "\"soil_moist_pct\":" + jsonFloatOrNull(d.soilMoisture, d.soilOk) + ",";
  payload += "\"leaf_temp_c\":" + jsonFloatOrNull(d.leafTemp, d.leafStatus == 0) + ",";
  payload += "\"leaf_rh_pct\":" + jsonFloatOrNull(d.leafHumidity, d.leafStatus == 0) + ",";
  payload += "\"batt_v\":" + jsonFloatOrNull(d.batteryV, d.battValid) + ",";
  payload += "\"solar_v\":" + jsonFloatOrNull(d.solarV, d.solarValid) + ",";
  payload += "\"power_state\":" + ((d.battValid && d.solarValid) ? String((int)d.powerState) : "null") + ",";
  payload += "\"wifi_ssid\":\"" + jsonEscape(d.wifiSsid) + "\",";
  payload += "\"wifi_rssi\":" + String(d.wifiRssi);
  payload += "}";
  return payload;
}

void sendToWebApp(const SensorData& d) {
  String payload = buildTelemetryJson(d);
  Serial.print("[JSON] ");
  Serial.println(payload);

  if (!WIFI_ENABLED || !WEB_TELEMETRY_ENABLED || !d.wifiConnected) return;

  WiFiClientSecure client;
  client.setInsecure();  // switch to CA bundle once endpoint & payload are verified

  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);

  if (!http.begin(client, TELEMETRY_URL)) {
    Serial.println("[HTTP] Failed to initialize client");
    return;
  }

  http.addHeader("Content-Type", "application/json");
  if (strlen(TELEMETRY_API_KEY) > 0) {
    http.addHeader("x-api-key", TELEMETRY_API_KEY);
  }

  int httpCode = http.POST(payload);
  if (httpCode > 0) {
    Serial.printf("[HTTP] POST %d\n", httpCode);
    if (httpCode < 200 || httpCode >= 300) {
      Serial.printf("[HTTP] Error body: %s\n", http.getString().c_str());
    }
  } else {
    Serial.printf("[HTTP] POST failed: %s\n", http.errorToString(httpCode).c_str());
  }

  http.end();
}

// =====================================================================
//  SD CARD LOGGING
// =====================================================================

void initSD() {
  SD.end();
  SPI.end();
  SPI.begin(SD_SCK, SD_MISO, SD_MOSI, SD_CS);
  sdOk = SD.begin(SD_CS, SPI, SD_CLOCK_HZ);
  if (!sdOk) {
    Serial.println("[ERROR] SD init failed - check wiring, VCC voltage and FAT32 format");
    return;
  }

  Serial.printf("SD card type: %d (1=MMC 2=SD 3=SDHC), size: %llu MB\n",
                SD.cardType(), SD.cardSize() / (1024ULL * 1024ULL));

  if (!SD.exists(LOG_FILE)) {
    File f = SD.open(LOG_FILE, FILE_WRITE);
    if (f) {
      f.println("uptime_s,air_temp_c,air_rh_pct,soil_temp_c,soil_moist_pct,"
                "leaf_temp_c,leaf_rh_pct,batt_v,solar_v,power_state,wifi_ssid");
      f.close();
    }
  }
  Serial.println("SD card ready");
}

void csvFloat(File &f, float v, bool valid = true) {
  if (valid && !isnan(v)) f.print(v, 2);
  f.print(',');
}

// power_state: 0 = no sun, 1 = sun too weak, 2 = charging (empty if unavailable)
void logToSD(const SensorData& d) {
  if (!sdOk) return;

  File f = SD.open(LOG_FILE, FILE_APPEND);
  if (!f) {
    Serial.println("[ERROR] SD write failed - will retry init");
    sdOk = false;
    return;
  }

  f.print(d.timestamp / 1000);
  f.print(',');
  csvFloat(f, d.airTemp, d.dhtOk);
  csvFloat(f, d.airHumidity, d.dhtOk);
  csvFloat(f, d.soilTemp, d.dsOk);
  csvFloat(f, d.soilMoisture, d.soilOk);
  csvFloat(f, d.leafTemp, d.leafStatus == 0);
  csvFloat(f, d.leafHumidity, d.leafStatus == 0);
  csvFloat(f, d.batteryV, d.battValid);
  csvFloat(f, d.solarV, d.solarValid);
  if (d.battValid && d.solarValid) f.print((int)d.powerState);
  f.print(',');
  if (d.wifiConnected) f.print(d.wifiSsid);
  f.println();
  f.close();
  Serial.println("[SD] Logged");
}

// =====================================================================
//  SOLAR / BATTERY DETECTION
// =====================================================================

float readDividerVoltage(int pin, float ratio, float cal) {
  uint32_t sum = 0;
  for (int i = 0; i < 16; i++) {
    sum += analogReadMilliVolts(pin);
    delay(2);
  }
  float mv = sum / 16.0;
  return (mv / 1000.0) * ratio * cal;
}

PowerState detectSolarState(float solarV, float batteryV) {
  if (solarV < SOLAR_DARK_V)               return PWR_NO_SUN;
  if (solarV < batteryV + CHARGE_MARGIN_V) return PWR_SUN_WEAK;
  return PWR_CHARGING;
}

void updateBatteryTrend(float batteryV, float &trendV, bool &valid) {
  static float refV = NAN;
  static unsigned long refTime = 0;
  static float lastTrend = 0;
  static bool haveTrend = false;

  if (isnan(refV)) {
    refV = batteryV;
    refTime = millis();
  } else if (millis() - refTime >= TREND_WINDOW_MS) {
    lastTrend = batteryV - refV;
    haveTrend = true;
    refV = batteryV;
    refTime = millis();
  }
  trendV = lastTrend;
  valid  = haveTrend;
}

// =====================================================================

SensorData readSensors() {
  SensorData data;
  data.timestamp = millis();

  // Wi-Fi status
  data.wifiConnected = WIFI_ENABLED && (WiFi.status() == WL_CONNECTED);
  if (data.wifiConnected) {
    data.wifiSsid = WiFi.SSID();
    data.wifiIp   = WiFi.localIP().toString();
    data.wifiRssi = WiFi.RSSI();
  } else {
    data.wifiSsid = "";
    data.wifiIp   = "";
    data.wifiRssi = 0;
  }

  // 1. DHT22
  data.airHumidity = dht.readHumidity();
  data.airTemp     = dht.readTemperature();
  data.dhtOk = !(isnan(data.airHumidity) || isnan(data.airTemp));
  if (!data.dhtOk) Serial.printf("[ERROR] DHT22 read failed (pin %d)\n", DHT_PIN);

  // 2. DS18B20 soil temp
  ds18b20.requestTemperatures();
  data.soilTemp = ds18b20.getTempCByIndex(0);
  data.dsOk = (data.soilTemp != DEVICE_DISCONNECTED_C);
  if (!data.dsOk) {
    data.soilTemp = NAN;
    Serial.printf("[ERROR] DS18B20 not found (pin %d)\n", ONE_WIRE_BUS);
  }

  // 3. Soil moisture
  data.soilRaw = analogRead(SOIL_MOIST_PIN);
  if (SOIL_DEBUG_RAW) {
    Serial.printf("[DEBUG] Soil raw ADC: %d\n", data.soilRaw);
  }
  data.soilOk = (data.soilRaw >= SOIL_RAW_MIN_VALID && data.soilRaw <= SOIL_RAW_MAX_VALID);
  if (data.soilOk) {
    data.soilMoisture = constrain(map(data.soilRaw, SOIL_DRY_RAW, SOIL_WET_RAW, 0, 100), 0, 100);
  } else {
    data.soilMoisture = NAN;
  }

  // 4. RS485 leaf sensor via Modbus
  data.leafStatus = node.readHoldingRegisters(0x0000, 2);
  if (data.leafStatus == node.ku8MBSuccess) {
    data.leafHumidity = (float)node.getResponseBuffer(0) / 10.0;
    data.leafTemp     = (int16_t)node.getResponseBuffer(1) / 10.0;
  } else {
    data.leafTemp     = NAN;
    data.leafHumidity = NAN;
  }

  // 5. Battery + solar monitoring
  if (BATT_DIVIDER_ENABLED) {
    data.batteryV = readDividerVoltage(BATT_ADC_PIN, BATT_DIVIDER_RATIO, BATT_CAL);
    data.battValid = (!isnan(data.batteryV) && data.batteryV <= ADC_SATURATED_V);
  } else {
    data.batteryV = NAN;
    data.battValid = false;
  }

  if (SOLAR_DIVIDER_ENABLED) {
    data.solarV = readDividerVoltage(SOLAR_ADC_PIN, SOLAR_DIVIDER_RATIO, SOLAR_CAL);
    data.solarValid = (!isnan(data.solarV) && data.solarV <= ADC_SATURATED_V);
  } else {
    data.solarV = NAN;
    data.solarValid = false;
  }

  if (data.battValid && data.solarValid) {
    data.powerState = detectSolarState(data.solarV, data.batteryV);
  } else {
    data.powerState = PWR_NO_SUN;
  }

  if (data.battValid) {
    updateBatteryTrend(data.batteryV, data.batteryTrendV, data.trendValid);
  } else {
    data.batteryTrendV = 0;
    data.trendValid = false;
  }

  return data;
}

void printDashboard(const SensorData& data) {
  Serial.println("\n========================================");
  Serial.printf(" [SOLANAWATCH REPORT] Uptime: %lus\n", data.timestamp / 1000);
  Serial.println("========================================");

  if (data.dhtOk) {
    Serial.printf(" Air Temp:        %.2f C\n", data.airTemp);
    Serial.printf(" Air Humidity:    %.2f %%\n", data.airHumidity);
  } else {
    Serial.println(" Air Temp/RH:     DHT22 FAILED");
  }

  if (data.dsOk) {
    Serial.printf(" Soil Temp:       %.2f C\n", data.soilTemp);
  } else {
    Serial.println(" Soil Temp:       DS18B20 FAILED");
  }

  if (data.soilOk) {
    Serial.printf(" Soil Moisture:   %.2f %%\n", data.soilMoisture);
  } else {
    Serial.println(" Soil Moisture:   PROBE NOT CONNECTED (raw out of valid range)");
  }

  if (data.leafStatus == 0) {
    Serial.printf(" Leaf Temp:       %.2f C\n", data.leafTemp);
    Serial.printf(" Leaf Humidity:   %.2f %%\n", data.leafHumidity);
  } else {
    Serial.printf(" Leaf sensor:     NO RESPONSE (Modbus error 0x%02X)\n", data.leafStatus);
  }

  Serial.println("----------------------------------------");

  if (!BATT_DIVIDER_ENABLED) {
    Serial.println(" Battery:         DISABLED");
  } else if (!data.battValid) {
    Serial.println(" Battery:         INVALID - ADC saturated, check divider");
  } else {
    Serial.printf(" Battery:         %.2f V%s\n", data.batteryV,
                  data.batteryV < BATT_LOW_V ? "  * LOW *" : "");
  }

  if (!SOLAR_DIVIDER_ENABLED) {
    Serial.println(" Solar panel:     DISABLED");
  } else if (!data.solarValid) {
    Serial.println(" Solar panel:     INVALID - ADC saturated, check divider");
  } else {
    Serial.printf(" Solar panel:     %.2f V\n", data.solarV);
  }

  if (data.battValid && data.solarValid) {
    switch (data.powerState) {
      case PWR_NO_SUN:
        Serial.println(" Solar status:    NO SUN (night or panel disconnected)");
        break;
      case PWR_SUN_WEAK:
        Serial.println(" Solar status:    SUN TOO WEAK TO CHARGE (cloudy/shaded/fault)");
        break;
      case PWR_CHARGING:
        Serial.println(" Solar status:    SOLAR AVAILABLE - CHARGING");
        break;
    }
  }

  if (data.battValid) {
    if (data.trendValid) {
      const char* trend = (data.batteryTrendV >  TREND_DEADBAND_V) ? "RISING" :
                          (data.batteryTrendV < -TREND_DEADBAND_V) ? "FALLING" : "STEADY";
      Serial.printf(" Battery trend:   %s (%+.2f V / %lu min)\n",
                    trend, data.batteryTrendV, TREND_WINDOW_MS / 60000UL);
      if (data.solarValid && data.powerState == PWR_CHARGING && data.batteryTrendV < -TREND_DEADBAND_V) {
        Serial.println(" [WARN] Solar present but battery falling: load exceeds charge.");
      }
    } else {
      Serial.println(" Battery trend:   collecting data...");
    }
  }

  Serial.println("----------------------------------------");
  if (!WIFI_ENABLED) {
    Serial.println(" Wi-Fi:           DISABLED");
  } else if (data.wifiConnected) {
    Serial.printf(" Wi-Fi SSID:      %s\n", data.wifiSsid.c_str());
    Serial.printf(" Wi-Fi IP/RSSI:   %s (%d dBm)\n", data.wifiIp.c_str(), data.wifiRssi);
  } else {
    Serial.println(" Wi-Fi:           DISCONNECTED (retrying in background)");
  }

  Serial.printf(" SD card:         %s\n", sdOk ? "OK (logging)" : "NOT READY");
  Serial.println("========================================");
}

void setup() {
  Serial.begin(115200);
  delay(2000);
  Serial.println("\n--- SolanaWatch Node Initializing ---");

  analogSetPinAttenuation(BATT_ADC_PIN, ADC_11db);
  analogSetPinAttenuation(SOLAR_ADC_PIN, ADC_11db);

  dht.begin();
  ds18b20.begin();

  pinMode(MAX485_RE_DE, OUTPUT);
  digitalWrite(MAX485_RE_DE, LOW);

  Serial2.begin(MODBUS_BAUD, SERIAL_8N1, RXD2_PIN, TXD2_PIN);
  node.begin(SENSOR_SLAVE_ID, Serial2);
  node.preTransmission(preTransmission);
  node.postTransmission(postTransmission);

  connectWiFiInitial();
  initSD();
}

void loop() {
  unsigned long currentMillis = millis();
  maintainWiFi(currentMillis);

  if (currentMillis - lastSampleTime >= SAMPLE_INTERVAL_MS || lastSampleTime == 0) {
    lastSampleTime = currentMillis;
    SensorData readings = readSensors();
    printDashboard(readings);

    if (currentMillis - lastLogTime >= LOG_INTERVAL_MS || lastLogTime == 0) {
      lastLogTime = currentMillis;

      if (!sdOk) initSD();
      logToSD(readings);
      sendToWebApp(readings);
    }
  }

  delay(100);
}
