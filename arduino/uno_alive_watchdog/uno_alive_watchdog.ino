#include <Arduino.h>
#include <string.h>

// Watchdog output triggers a 1000 ms (1 s) HIGH pulse on D9 when no ALIVE heartbeat
// has been received over 115200 baud serial within the past 20 seconds, then
// waits 2 minutes (or until the first ALIVE arrives) before checking again.
static constexpr uint8_t WATCHDOG_PIN = 9;
static constexpr uint8_t STATUS_LED_PIN = LED_BUILTIN;
static constexpr uint32_t SERIAL_BAUD = 115200UL;
static constexpr uint32_t ALIVE_TIMEOUT_MS = 20000UL;
static constexpr uint32_t PULSE_DURATION_MS = 1000UL;
static constexpr uint32_t PULSE_LED_BLINK_MS = 100UL;
static constexpr uint32_t COOLDOWN_DURATION_MS = 120000UL;
static constexpr size_t LINE_BUF_SIZE = 32;

enum WatchdogState : uint8_t {
  STATE_MONITORING = 0,
  STATE_PULSE_HIGH,
  STATE_COOLDOWN,
};

static WatchdogState state = STATE_MONITORING;
static uint32_t lastAliveMs = 0;
static uint32_t stateStartMs = 0;
static uint32_t ledBlinkStartMs = 0;
static bool aliveFresh = true;
static bool aliveDuringPulse = false;

static char lineBuf[LINE_BUF_SIZE];
static size_t lineLen = 0;
static bool lineOverflow = false;

static void handleLine(uint32_t now) {
  if (lineLen == 0) {
    lineOverflow = false;
    return;
  }

  if (!lineOverflow) {
    while (lineLen > 0 && (lineBuf[lineLen - 1] == ' ' || lineBuf[lineLen - 1] == '\t')) {
      lineLen--;
    }
    lineBuf[lineLen] = '\0';

    if (strcmp(lineBuf, "ALIVE") == 0) {
      bool wasFresh = aliveFresh;
      lastAliveMs = now;
      aliveFresh = true;

      if (state == STATE_COOLDOWN) {
        state = STATE_MONITORING;
        Serial.println(F("ALIVE_RESUMED_COOLDOWN_RESET"));
      } else if (state == STATE_PULSE_HIGH) {
        aliveDuringPulse = true;
        if (!wasFresh) {
          Serial.println(F("ALIVE_RESUMED"));
        }
      } else if (!wasFresh) {
        Serial.println(F("ALIVE_RESUMED"));
      }

      if (state != STATE_PULSE_HIGH) {
        digitalWrite(STATUS_LED_PIN, !digitalRead(STATUS_LED_PIN));
      }
    }
  }

  lineLen = 0;
  lineOverflow = false;
}

static void processSerial(uint32_t now) {
  while (Serial.available() > 0) {
    int raw = Serial.read();
    if (raw < 0) {
      break;
    }
    char c = static_cast<char>(raw);

    if (c == '\r' || c == '\n') {
      handleLine(now);
      continue;
    }

    if (lineLen == 0 && (c == ' ' || c == '\t')) {
      continue;
    }

    if (lineLen < LINE_BUF_SIZE - 1) {
      lineBuf[lineLen++] = c;
    } else {
      lineOverflow = true;
    }
  }
}

void setup() {
  digitalWrite(WATCHDOG_PIN, LOW);
  pinMode(WATCHDOG_PIN, OUTPUT);
  digitalWrite(WATCHDOG_PIN, LOW);

  pinMode(STATUS_LED_PIN, OUTPUT);
  digitalWrite(STATUS_LED_PIN, LOW);

  Serial.begin(SERIAL_BAUD);
  lastAliveMs = millis();
  aliveFresh = true;
  state = STATE_MONITORING;
  Serial.println(F("WATCHDOG_READY"));
}

void loop() {
  uint32_t now = millis();
  processSerial(now);

  if (aliveFresh && static_cast<uint32_t>(now - lastAliveMs) >= ALIVE_TIMEOUT_MS) {
    aliveFresh = false;
  }

  switch (state) {
    case STATE_MONITORING:
      if (!aliveFresh) {
        digitalWrite(WATCHDOG_PIN, HIGH);
        digitalWrite(STATUS_LED_PIN, HIGH);
        aliveDuringPulse = false;
        stateStartMs = now;
        ledBlinkStartMs = now;
        state = STATE_PULSE_HIGH;
        Serial.println(F("WATCHDOG_TRIGGER:PIN9_HIGH_1000MS"));
      }
      break;

    case STATE_PULSE_HIGH:
      if (static_cast<uint32_t>(now - stateStartMs) >= PULSE_DURATION_MS) {
        digitalWrite(WATCHDOG_PIN, LOW);
        digitalWrite(STATUS_LED_PIN, LOW);
        if (aliveDuringPulse) {
          aliveDuringPulse = false;
          state = STATE_MONITORING;
          Serial.println(F("WATCHDOG_CHECK_RESUMED"));
        } else {
          stateStartMs = now;
          state = STATE_COOLDOWN;
          Serial.println(F("WATCHDOG_COOLDOWN:120S"));
        }
      } else if (static_cast<uint32_t>(now - ledBlinkStartMs) >= PULSE_LED_BLINK_MS) {
        ledBlinkStartMs = now;
        digitalWrite(STATUS_LED_PIN, !digitalRead(STATUS_LED_PIN));
      }
      break;

    case STATE_COOLDOWN:
      if (static_cast<uint32_t>(now - stateStartMs) >= COOLDOWN_DURATION_MS) {
        state = STATE_MONITORING;
        Serial.println(F("WATCHDOG_CHECK_RESUMED"));
      }
      break;
  }
}
