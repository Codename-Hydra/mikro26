#include <Arduino.h>
#include <EEPROM.h>
#include <stdlib.h>
#include <string.h>

// Watchdog output triggers a 1000 ms (1 s) HIGH pulse on D9 when no ALIVE heartbeat
// has been received over 115200 baud serial within the past 20 seconds, then
// waits 1 minute (or until the first ALIVE arrives) before checking again.
// Wall-clock time is synced periodically from the Raspberry Pi (TIME:<epoch>),
// and every watchdog trigger is persisted to internal EEPROM so recent events
// survive resets and are broadcast to the Pi for deduplicated logging.
static constexpr uint8_t WATCHDOG_PIN = 9;
static constexpr uint8_t STATUS_LED_PIN = LED_BUILTIN;
static constexpr uint32_t SERIAL_BAUD = 115200UL;
static constexpr uint32_t ALIVE_TIMEOUT_MS = 20000UL;
static constexpr uint32_t PULSE_DURATION_MS = 1000UL;
static constexpr uint32_t PULSE_LED_BLINK_MS = 100UL;
static constexpr uint32_t COOLDOWN_DURATION_MS = 60000UL;
static constexpr uint32_t EVENT_BROADCAST_INTERVAL_MS = 15000UL;
static constexpr uint32_t MIN_VALID_EPOCH = 1700000000UL;
static constexpr size_t LINE_BUF_SIZE = 48;

static constexpr uint32_t EEPROM_MAGIC = 0x57444F47UL; // "WDOG"
static constexpr uint8_t EEPROM_VERSION = 1;
static constexpr uint8_t MAX_EEPROM_EVENTS = 16;

enum WatchdogState : uint8_t {
  STATE_MONITORING = 0,
  STATE_PULSE_HIGH,
  STATE_COOLDOWN,
};

struct EepromEventRecord {
  uint32_t eventId;
  uint32_t triggerEpoch;
  uint32_t uptimeSec;
  uint8_t timeValid;
  uint8_t pin;
  uint16_t pulseMs;
};

struct EepromStore {
  uint32_t magic;
  uint8_t version;
  uint8_t writeIndex;
  uint8_t count;
  uint8_t reserved;
  uint32_t nextEventId;
  EepromEventRecord events[MAX_EEPROM_EVENTS];
  uint32_t checksum;
};

static WatchdogState state = STATE_MONITORING;
static uint32_t lastAliveMs = 0;
static uint32_t stateStartMs = 0;
static uint32_t ledBlinkStartMs = 0;
static uint32_t lastBroadcastMs = 0;
static bool aliveFresh = true;
static bool aliveDuringPulse = false;

static bool hasTimeSync = false;
static uint32_t baseUnixEpoch = 0;
static uint32_t baseEpochMillis = 0;

static EepromStore store;

static char lineBuf[LINE_BUF_SIZE];
static size_t lineLen = 0;
static bool lineOverflow = false;

static uint32_t computeStoreChecksum(const EepromStore &s) {
  const uint8_t *raw = reinterpret_cast<const uint8_t *>(&s);
  const size_t len = sizeof(EepromStore) - sizeof(s.checksum);
  uint32_t hash = 2166136261UL;
  for (size_t i = 0; i < len; ++i) {
    hash ^= raw[i];
    hash *= 16777619UL;
  }
  return hash;
}

static void saveEepromStore() {
  store.checksum = computeStoreChecksum(store);
  EEPROM.put(0, store);
}

static void loadOrInitEepromStore() {
  EEPROM.get(0, store);
  bool valid = (store.magic == EEPROM_MAGIC &&
                store.version == EEPROM_VERSION &&
                store.writeIndex < MAX_EEPROM_EVENTS &&
                store.count <= MAX_EEPROM_EVENTS &&
                store.nextEventId >= 1 &&
                store.checksum == computeStoreChecksum(store));
  if (!valid) {
    memset(&store, 0, sizeof(store));
    store.magic = EEPROM_MAGIC;
    store.version = EEPROM_VERSION;
    store.nextEventId = 1;
    saveEepromStore();
  }
}

static uint32_t advanceClock(uint32_t now) {
  if (!hasTimeSync) {
    return 0;
  }
  uint32_t deltaMs = static_cast<uint32_t>(now - baseEpochMillis);
  if (deltaMs >= 1000UL) {
    uint32_t secs = deltaMs / 1000UL;
    baseUnixEpoch += secs;
    baseEpochMillis += secs * 1000UL;
  }
  return baseUnixEpoch;
}

static void printEventRecord(const EepromEventRecord &rec) {
  Serial.print(F("WD_EVENT:"));
  Serial.print(rec.eventId);
  Serial.print(':');
  Serial.print(rec.triggerEpoch);
  Serial.print(':');
  Serial.print(rec.uptimeSec);
  Serial.print(':');
  Serial.print(rec.timeValid);
  Serial.print(':');
  Serial.print(rec.pin);
  Serial.print(':');
  Serial.println(rec.pulseMs);
}

static void broadcastRecentEvents() {
  if (store.count == 0) {
    return;
  }
  uint8_t startIdx = static_cast<uint8_t>(
      (store.writeIndex + MAX_EEPROM_EVENTS - store.count) % MAX_EEPROM_EVENTS);
  for (uint8_t i = 0; i < store.count; ++i) {
    uint8_t idx = static_cast<uint8_t>((startIdx + i) % MAX_EEPROM_EVENTS);
    printEventRecord(store.events[idx]);
  }
}

static void recordWatchdogEvent(uint32_t now) {
  uint32_t epoch = advanceClock(now);
  EepromEventRecord &rec = store.events[store.writeIndex];
  rec.eventId = store.nextEventId++;
  rec.triggerEpoch = epoch;
  rec.uptimeSec = now / 1000UL;
  rec.timeValid = hasTimeSync ? 1 : 0;
  rec.pin = WATCHDOG_PIN;
  rec.pulseMs = static_cast<uint16_t>(PULSE_DURATION_MS);

  store.writeIndex = static_cast<uint8_t>((store.writeIndex + 1) % MAX_EEPROM_EVENTS);
  if (store.count < MAX_EEPROM_EVENTS) {
    store.count++;
  }
  saveEepromStore();
  printEventRecord(rec);
}

static bool parseUint32Strict(const char *s, uint32_t *out) {
  if (s == nullptr || *s == '\0') {
    return false;
  }
  char *endPtr = nullptr;
  unsigned long val = strtoul(s, &endPtr, 10);
  if (endPtr == s || *endPtr != '\0') {
    return false;
  }
  *out = static_cast<uint32_t>(val);
  return true;
}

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
    } else if (strncmp(lineBuf, "TIME:", 5) == 0) {
      uint32_t parsedEpoch = 0;
      if (parseUint32Strict(lineBuf + 5, &parsedEpoch) && parsedEpoch >= MIN_VALID_EPOCH) {
        bool firstSync = !hasTimeSync;
        baseUnixEpoch = parsedEpoch;
        baseEpochMillis = now;
        hasTimeSync = true;
        if (firstSync) {
          Serial.print(F("TIME_SYNC_OK:"));
          Serial.println(parsedEpoch);
        }
      }
    } else if (strcmp(lineBuf, "GET_EVENTS") == 0) {
      broadcastRecentEvents();
      lastBroadcastMs = now;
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
  loadOrInitEepromStore();

  uint32_t now = millis();
  lastAliveMs = now;
  lastBroadcastMs = now;
  aliveFresh = true;
  state = STATE_MONITORING;

  Serial.println(F("WATCHDOG_READY"));
  broadcastRecentEvents();
}

void loop() {
  uint32_t now = millis();
  processSerial(now);
  advanceClock(now);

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
        recordWatchdogEvent(now);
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
          Serial.println(F("WATCHDOG_COOLDOWN:60S"));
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

  if (store.count > 0 && static_cast<uint32_t>(now - lastBroadcastMs) >= EVENT_BROADCAST_INTERVAL_MS) {
    broadcastRecentEvents();
    lastBroadcastMs = now;
  }
}
