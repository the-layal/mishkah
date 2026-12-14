#include <WiFi.h>
#include <HTTPClient.h>
#include <Adafruit_NeoPixel.h>
#include "driver/touch_pad.h"
#include <math.h>

// ======================== 1. WIFI & REPLIT CONFIG ========================
#define ENABLE_WIFI     false                       // Set true after entering your Wi-Fi credentials below
const char* WIFI_SSID   = "YOUR_WIFI_NAME";
const char* WIFI_PASS   = "YOUR_WIFI_PASSWORD";      // Use NULL for an open (no-password) Wi-Fi network
const char* API_BASE    = "https://mishkah-lamp.replit.app"; // No trailing slash
const char* DEVICE_ID   = "lamp_01";                // Unique ID for this lamp

// ======================== 2. HARDWARE & RING ALIGNMENT =================
#define LED_PIN                 13              // D13 -> Ring 1 DI (Ring 1 DO -> Ring 2 DI)
#define LEDS_PER_RING           16
#define TOTAL_LEDS              32
#define TOUCH_LEFT              TOUCH_PAD_NUM8  // GPIO 33 (D33) -> Connected to Top Ring (Ring 2)
#define TOUCH_RIGHT             TOUCH_PAD_NUM9  // GPIO 32 (D32) -> Connected to Bottom Ring (Ring 1)

// Ring 2 (pixels 16-31) is the upside-down top ring
#define RING1_IS_TOP            false
#define TOP_RING_OFFSET         8               // 180-deg rotation offset (0-15)

// Equalize visual brightness between upside-down top ring and upward bottom ring
#define TOP_RING_BRIGHTNESS     185
#define BOTTOM_RING_BRIGHTNESS  125

Adafruit_NeoPixel strip(TOTAL_LEDS, LED_PIN, NEO_GRB + NEO_KHZ800);

// ======================== 3. TOUCH & GESTURE TIMING ====================
uint16_t triggerLevel = 350;
uint16_t releaseLevel = 550;

const unsigned long holdStartDelayMs = 200;  // Buffer before green completion wipe begins
const unsigned long rotateStepMs     = 125;  // 16 LEDs * 125ms = 2.0s full green rotation
const unsigned long doubleHoldMs     = 750;  // Hold BOTH pads for 0.75s to turn lights OFF/ON
const unsigned long debounceMs       = 200;

bool isTouchedL = false, isTouchedR = false;
bool holdingL   = false, holdingR   = false;
bool bothTouched = false, doubleHoldTriggered = false;

unsigned long touchStartL    = 0, touchStartR    = 0;
unsigned long bothTouchStart = 0;
unsigned long lastReleaseL   = 0, lastReleaseR   = 0;

// Brightness levels for Left short-tap (100%, 60%, 30%)
const float brightnessPresets[3] = {1.0f, 0.60f, 0.30f};
int brightnessIdx = 0;
float currentBrightnessScale = 1.0f;

// ======================== 4. NORMAL LAMP CYCLE (1-5 OPTIONS) ===========
struct RGBColor {
  uint8_t r;
  uint8_t g;
  uint8_t b;
};

#define MAX_NORMAL_PRESETS 5
int numNormalPresets = 3; // Default: 3 cool-to-warm options (configurable 1-5 from app)
RGBColor normalPresets[MAX_NORMAL_PRESETS] = {
  {210, 235, 255}, // 0: Cool Daylight
  {255, 220, 165}, // 1: Neutral Soft White
  {255, 165, 70},  // 2: Cozy Warm Glow
  {255, 135, 40},  // 3: Extra Warm Amber (if enabled in app)
  {255, 105, 20}   // 4: Candlelight (if enabled in app)
};

// -1 = Reminder Mode (active); 0..(numNormalPresets-1) = Normal Lamp Preset index
int normalPresetIdx = -1;
float normalModeBlend = 0.0f;
float currLampR = 210.0f, currLampG = 235.0f, currLampB = 255.0f;

// Sleep mode (double-hold)
bool lampSleepMode = false;
float masterPowerFade = 1.0f;

// Rotational progress (0.0 to 16.0) & smooth cancel-fade state
float wipeProgress1 = 0.0f, wipeProgress2 = 0.0f; // 1 = Bottom Ring, 2 = Top Ring
float cancelGreen1  = 0.0f, cancelGreen2  = 0.0f;
bool appSpinning1   = false, appSpinning2 = false;
int lastAppSpin1    = 0,     lastAppSpin2 = 0;
unsigned long lastFrameMs = 0;

// ======================== 5. REMINDER RING STATE =======================
struct RingState {
  uint8_t r;
  uint8_t g;
  uint8_t b;
  float urgency;   // 0.0 = chosen color, 1.0 = urgent warning orange
  bool done;       // true = completed
  bool active;     // false = no active window in this slot
};

// Ring 1 = Bottom Ring, Ring 2 = Top Ring
RingState ring1 = {255, 175, 40,  0.0f, false, true}; // Warm Gold
RingState ring2 = {50,  190, 220, 0.0f, false, true}; // Sky Teal
bool ringsSynced = false;

// Customizable "Done" color (updated via app RGB sliders; default softer mint green)
uint8_t doneR = 20, doneG = 255, doneB = 20;

// Urgent deadline warning color
uint8_t urgencyR = 255, urgencyG = 65, urgencyB = 0;

unsigned long lastPollMs = 0;
const unsigned long pollIntervalMs = 5000;

// ======================== HELPER FUNCTIONS =============================
uint8_t lerpU8(uint8_t a, uint8_t b, float t) {
  if (t <= 0.0f) return a;
  if (t >= 1.0f) return b;
  return (uint8_t)(a + (b - a) * t);
}

int mapInverted180Pixel(int logicalStep) {
  int reversed = (LEDS_PER_RING - 1) - logicalStep;
  return (reversed + TOP_RING_OFFSET) % LEDS_PER_RING;
}

float extractJsonFloat(const String &json, const char* key, float fallback) {
  String pattern = String("\"") + key + "\":";
  int idx = json.indexOf(pattern);
  if (idx < 0) return fallback;
  idx += pattern.length();
  while (idx < (int)json.length() && (json[idx] == ' ' || json[idx] == '"')) idx++;
  int end = idx;
  while (end < (int)json.length() && (isDigit(json[end]) || json[end] == '.' || json[end] == '-')) end++;
  if (end == idx) return fallback;
  return json.substring(idx, end).toFloat();
}

void fetchStateFromApp() {
  if (!ENABLE_WIFI || WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  String url = String(API_BASE) + "/api/device/state?lamp=" + DEVICE_ID;
  http.begin(url);
  http.setTimeout(2500);
  int code = http.GET();
  if (code == 200) {
    String body = http.getString();
    ringsSynced = (extractJsonFloat(body, "sync", 0) > 0.5f);

    // Custom "Done" RGB color from app sliders
    doneR = (uint8_t)extractJsonFloat(body, "dr", doneR);
    doneG = (uint8_t)extractJsonFloat(body, "dg", doneG);
    doneB = (uint8_t)extractJsonFloat(body, "db", doneB);

    // Configurable urgency warning color from the app
    urgencyR = (uint8_t)extractJsonFloat(body, "wr", urgencyR);
    urgencyG = (uint8_t)extractJsonFloat(body, "wg", urgencyG);
    urgencyB = (uint8_t)extractJsonFloat(body, "wb", urgencyB);

    // Custom Normal Lamp cycle presets (1 to 5 options)
    int count = (int)extractJsonFloat(body, "nlc", numNormalPresets);
    numNormalPresets = constrain(count, 1, MAX_NORMAL_PRESETS);
    if (normalPresetIdx >= numNormalPresets) {
      normalPresetIdx = numNormalPresets - 1;
    }

    for (int i = 0; i < numNormalPresets; i++) {
      char keyR[8], keyG[8], keyB[8];
      snprintf(keyR, sizeof(keyR), "nl%dr", i);
      snprintf(keyG, sizeof(keyG), "nl%dg", i);
      snprintf(keyB, sizeof(keyB), "nl%db", i);
      normalPresets[i].r = (uint8_t)extractJsonFloat(body, keyR, normalPresets[i].r);
      normalPresets[i].g = (uint8_t)extractJsonFloat(body, keyG, normalPresets[i].g);
      normalPresets[i].b = (uint8_t)extractJsonFloat(body, keyB, normalPresets[i].b);
    }

    ring1.active  = (extractJsonFloat(body, "a1", 1) > 0.5f);
    ring1.r       = (uint8_t)extractJsonFloat(body, "r1", ring1.r);
    ring1.g       = (uint8_t)extractJsonFloat(body, "g1", ring1.g);
    ring1.b       = (uint8_t)extractJsonFloat(body, "b1", ring1.b);
    ring1.urgency = extractJsonFloat(body, "u1", ring1.urgency);
    ring1.done    = (extractJsonFloat(body, "d1", 0) > 0.5f);

    ring2.active  = (extractJsonFloat(body, "a2", 1) > 0.5f);
    ring2.r       = (uint8_t)extractJsonFloat(body, "r2", ring2.r);
    ring2.g       = (uint8_t)extractJsonFloat(body, "g2", ring2.g);
    ring2.b       = (uint8_t)extractJsonFloat(body, "b2", ring2.b);
    ring2.urgency = extractJsonFloat(body, "u2", ring2.urgency);
    ring2.done    = (extractJsonFloat(body, "d2", 0) > 0.5f);

    // Remote demo spin triggers from the web app
    int spin1 = (int)extractJsonFloat(body, "spin1", 0);
    int spin2 = (int)extractJsonFloat(body, "spin2", 0);
    if (spin1 == 1 && lastAppSpin1 == 0) {
      normalPresetIdx = -1;
      ring1.done = false;
      wipeProgress1 = 0.05f;
      appSpinning1 = true;
    }
    if (spin2 == 1 && lastAppSpin2 == 0) {
      normalPresetIdx = -1;
      ring2.done = false;
      wipeProgress2 = 0.05f;
      appSpinning2 = true;
    }
    lastAppSpin1 = spin1;
    lastAppSpin2 = spin2;
  }
  http.end();
}

void postCompletionToApp(int ringNumber) {
  if (!ENABLE_WIFI || WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  http.begin(String(API_BASE) + "/api/device/complete?lamp=" + DEVICE_ID);
  http.addHeader("Content-Type", "application/json");
  http.setTimeout(2500);
  String payload = String("{\"ring\":") + ringNumber +
                   ",\"synced\":" + (ringsSynced ? "true" : "false") + "}";
  http.POST(payload);
  http.end();
}

// ======================== RENDERING ENGINE =============================
void renderSingleRing(int startIndex, bool isTopRing, const RingState &st, float wipeProg, float cancelFade, float breathFactor) {
  uint8_t maxBright = isTopRing ? TOP_RING_BRIGHTNESS : BOTTOM_RING_BRIGHTNESS;
  float scale = (maxBright / 255.0f) * currentBrightnessScale * masterPowerFade;

  // 1. Compute Reminder Mode color
  uint8_t remR = lerpU8(st.r, urgencyR, st.urgency);
  uint8_t remG = lerpU8(st.g, urgencyG, st.urgency);
  uint8_t remB = lerpU8(st.b, urgencyB, st.urgency);

  if (!st.active) {
    remR = remG = remB = 0;
  } else if (st.done) {
    float doneBreath = 0.82f + 0.18f * breathFactor;
    remR = (uint8_t)(doneR * doneBreath);
    remG = (uint8_t)(doneG * doneBreath);
    remB = (uint8_t)(doneB * doneBreath);
  } else {
    float activeBreath = 0.45f + 0.55f * breathFactor;
    remR = (uint8_t)(remR * activeBreath);
    remG = (uint8_t)(remG * activeBreath);
    remB = (uint8_t)(remB * activeBreath);
  }

  // 2. Crossfade smoothly with current Normal Lamp preset color
  uint8_t baseR = lerpU8(remR, (uint8_t)currLampR, normalModeBlend);
  uint8_t baseG = lerpU8(remG, (uint8_t)currLampG, normalModeBlend);
  uint8_t baseB = lerpU8(remB, (uint8_t)currLampB, normalModeBlend);

  for (int step = 0; step < LEDS_PER_RING; step++) {
    uint8_t outR = baseR;
    uint8_t outG = baseG;
    uint8_t outB = baseB;

    // 3. Overlay clockwise green completion wipe (or cancel fade-back)
    if (!st.done && (wipeProg > 0.0f || cancelFade > 0.0f)) {
      float coverage = (wipeProg > 0.0f) ? constrain(wipeProg - (float)step, 0.0f, 1.0f) : cancelFade;
      outR = lerpU8(outR, doneR, coverage);
      outG = lerpU8(outG, doneG, coverage);
      outB = lerpU8(outB, doneB, coverage);
    }

    int physIdx = isTopRing ? mapInverted180Pixel(step) : step;
    strip.setPixelColor(
      startIndex + physIdx,
      strip.Color((uint8_t)(outR * scale), (uint8_t)(outG * scale), (uint8_t)(outB * scale))
    );
  }
}

void updateAnimationAndTouch() {
  unsigned long now = millis();
  float dt = (lastFrameMs == 0) ? 0.01f : (now - lastFrameMs) / 1000.0f;
  lastFrameMs = now;

  uint16_t rawL = 0, rawR = 0;
  touch_pad_read(TOUCH_LEFT, &rawL);
  touch_pad_read(TOUCH_RIGHT, &rawR);

  if (!isTouchedL && rawL > 0 && rawL < triggerLevel && (now - lastReleaseL > debounceMs)) {
    isTouchedL = true;
    holdingL = false;
    touchStartL = now;
  }
  if (!isTouchedR && rawR > 0 && rawR < triggerLevel && (now - lastReleaseR > debounceMs)) {
    isTouchedR = true;
    holdingR = false;
    touchStartR = now;
  }

  // --- DOUBLE HOLD CHECK (BOTH PADS HELD TOGETHER -> LIGHTS OFF/ON) ---
  if (isTouchedL && isTouchedR) {
    if (!bothTouched) {
      bothTouched = true;
      bothTouchStart = now;
      doubleHoldTriggered = false;
      holdingL = holdingR = false;
      wipeProgress1 = wipeProgress2 = 0.0f;
    }

    if (!doubleHoldTriggered && (now - bothTouchStart >= doubleHoldMs)) {
      doubleHoldTriggered = true;
      lampSleepMode = !lampSleepMode;
      lastReleaseL = lastReleaseR = now + 350;
    }

    if (rawL > releaseLevel) isTouchedL = false;
    if (rawR > releaseLevel) isTouchedR = false;
  } 
  else {
    if (bothTouched) {
      if (rawL > releaseLevel) isTouchedL = false;
      if (rawR > releaseLevel) isTouchedR = false;
      if (!isTouchedL && !isTouchedR) {
        bothTouched = false;
        doubleHoldTriggered = false;
        lastReleaseL = lastReleaseR = now;
      }
    } 
    else {
      bool inNormalLamp = (normalPresetIdx >= 0);

      // --- LEFT PAD (D33 - Top Ring / Ring 2) ---
      if (isTouchedL) {
        if (lampSleepMode) {
          if (rawL > releaseLevel) {
            isTouchedL = false;
            lastReleaseL = now;
            lampSleepMode = false;
          }
        } else {
          unsigned long heldFor = now - touchStartL;
          if (!inNormalLamp && heldFor >= holdStartDelayMs) {
            holdingL = true;
            wipeProgress2 += (dt * 1000.0f) / (float)rotateStepMs;
            if (ringsSynced) wipeProgress1 = wipeProgress2;

            if (wipeProgress2 >= (float)LEDS_PER_RING) {
              ring2.done = true;
              wipeProgress2 = 0.0f;
              if (ringsSynced) { ring1.done = true; wipeProgress1 = 0.0f; }
              isTouchedL = false;
              holdingL = false;
              lastReleaseL = now + 300;
              postCompletionToApp(2);
            }
          }

          if (isTouchedL && rawL > releaseLevel) {
            isTouchedL = false;
            lastReleaseL = now;
            if (holdingL) {
              cancelGreen2 = constrain(wipeProgress2 / (float)LEDS_PER_RING, 0.0f, 1.0f);
              wipeProgress2 = 0.0f;
              if (ringsSynced) { cancelGreen1 = cancelGreen2; wipeProgress1 = 0.0f; }
              holdingL = false;
            } else {
              brightnessIdx = (brightnessIdx + 1) % 3;
            }
          }
        }
      }

      // --- RIGHT PAD (D32 - Bottom Ring / Ring 1) ---
      if (isTouchedR) {
        if (lampSleepMode) {
          if (rawR > releaseLevel) {
            isTouchedR = false;
            lastReleaseR = now;
            lampSleepMode = false;
          }
        } else {
          unsigned long heldFor = now - touchStartR;
          if (!inNormalLamp && heldFor >= holdStartDelayMs) {
            holdingR = true;
            wipeProgress1 += (dt * 1000.0f) / (float)rotateStepMs;
            if (ringsSynced) wipeProgress2 = wipeProgress1;

            if (wipeProgress1 >= (float)LEDS_PER_RING) {
              ring1.done = true;
              wipeProgress1 = 0.0f;
              if (ringsSynced) { ring2.done = true; wipeProgress2 = 0.0f; }
              isTouchedR = false;
              holdingR = false;
              lastReleaseR = now + 300;
              postCompletionToApp(1);
            }
          }

          if (isTouchedR && rawR > releaseLevel) {
            isTouchedR = false;
            lastReleaseR = now;
            if (holdingR) {
              cancelGreen1 = constrain(wipeProgress1 / (float)LEDS_PER_RING, 0.0f, 1.0f);
              wipeProgress1 = 0.0f;
              if (ringsSynced) { cancelGreen2 = cancelGreen1; wipeProgress2 = 0.0f; }
              holdingR = false;
            } else {
              normalPresetIdx++;
              if (normalPresetIdx >= numNormalPresets) {
                normalPresetIdx = -1;
              }
            }
          }
        }
      }
    }
  }

  if (appSpinning1) {
    wipeProgress1 += (dt * 1000.0f) / (float)rotateStepMs;
    if (wipeProgress1 >= (float)LEDS_PER_RING) {
      wipeProgress1 = 0.0f;
      ring1.done = true;
      appSpinning1 = false;
    }
  }
  if (appSpinning2) {
    wipeProgress2 += (dt * 1000.0f) / (float)rotateStepMs;
    if (wipeProgress2 >= (float)LEDS_PER_RING) {
      wipeProgress2 = 0.0f;
      ring2.done = true;
      appSpinning2 = false;
    }
  }

  int activePreset = constrain(normalPresetIdx, 0, numNormalPresets - 1);
  float blendRate = min(1.0f, dt * 6.0f);
  currLampR += (normalPresets[activePreset].r - currLampR) * blendRate;
  currLampG += (normalPresets[activePreset].g - currLampG) * blendRate;
  currLampB += (normalPresets[activePreset].b - currLampB) * blendRate;

  float targetBright = brightnessPresets[brightnessIdx];
  currentBrightnessScale += (targetBright - currentBrightnessScale) * min(1.0f, dt * 8.0f);

  float targetNormal = (normalPresetIdx >= 0) ? 1.0f : 0.0f;
  if (normalModeBlend < targetNormal) normalModeBlend = min(1.0f, normalModeBlend + dt * 2.5f);
  if (normalModeBlend > targetNormal) normalModeBlend = max(0.0f, normalModeBlend - dt * 2.5f);

  float targetPower = lampSleepMode ? 0.0f : 1.0f;
  if (masterPowerFade < targetPower) masterPowerFade = min(1.0f, masterPowerFade + dt * 2.5f);
  if (masterPowerFade > targetPower) masterPowerFade = max(0.0f, masterPowerFade - dt * 2.5f);

  if (cancelGreen1 > 0.0f) cancelGreen1 = max(0.0f, cancelGreen1 - dt * 2.2f);
  if (cancelGreen2 > 0.0f) cancelGreen2 = max(0.0f, cancelGreen2 - dt * 2.2f);

  float breathFactor = 0.5f + 0.5f * sinf((now / 3600.0f) * 2.0f * PI);

  renderSingleRing(0,             RING1_IS_TOP,  ring1, wipeProgress1, cancelGreen1, breathFactor);
  renderSingleRing(LEDS_PER_RING, !RING1_IS_TOP, ring2, wipeProgress2, cancelGreen2, breathFactor);
  strip.show();
}

void setup() {
  Serial.begin(115200);

  touch_pad_init();
  touch_pad_set_voltage(TOUCH_HVOLT_2V7, TOUCH_LVOLT_0V5, TOUCH_HVOLT_ATTEN_1V);
  touch_pad_config(TOUCH_LEFT, 0);
  touch_pad_config(TOUCH_RIGHT, 0);

  strip.begin();
  strip.setBrightness(255);
  strip.show();

  if (ENABLE_WIFI) {
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    unsigned long startAttempt = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - startAttempt < 8000) {
      delay(200);
    }
    fetchStateFromApp();
  }
}

void loop() {
  updateAnimationAndTouch();

  if (ENABLE_WIFI && (millis() - lastPollMs >= pollIntervalMs)) {
    lastPollMs = millis();
    fetchStateFromApp();
  }

  delay(8);
}