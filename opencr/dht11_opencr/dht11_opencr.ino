/*
 * DHT11, LDR, Edge-Polled PIR & Mini Servo Controller for ROBOTIS OpenCR 1.0 (NDJSON Serial)
 *
 * Self-contained implementation (uses built-in OpenCR drv_pwm; no external libraries required).
 * Compatible with OpenCR 1.0 Arduino core (STM32F746ZGT6 @ 216 MHz).
 *
 * Wiring (OpenCR 1.0 -> DHT11):
 *   3.3V (or 5V) -> VCC
 *   GND          -> GND
 *   Digital 4    -> DATA (with 4.7k - 10k ohm pull-up resistor to VCC recommended)
 *
 * Wiring (OpenCR 1.0 -> 3-Pin LDR Module):
 *   3.3V         -> VCC   (IMPORTANT: use 3.3V, OpenCR analog pins are 3.3V max)
 *   GND          -> GND
 *   A0           -> AO / SIG
 *
 * Wiring (OpenCR 1.0 -> PIR Motion Sensor, e.g., HC-SR501 / AM312):
 *   5V (or 3.3V) -> VCC   (standard HC-SR501 requires 5V on VCC; OUT is 3.3V logic)
 *   GND          -> GND
 *   Digital 10   -> OUT / SIG
 *
 * Wiring (OpenCR 1.0 -> 3-Pin Mini Servo, e.g., SG90 / MG90S):
 *   5V (or external 5V PSU) -> VCC (Red)
 *   GND (common ground)      -> GND (Brown / Black)
 *   Digital 9 (TIM9_CH2)     -> DATA / SIG (Orange / Yellow)
 *
 * Serial Protocol (115200 baud, 8N1, newline-delimited over the single USB CDC port):
 *   Outbound (OpenCR -> Jetson): {"type":"boot"| "env" | "pir" | "servo", ...}
 *   Inbound  (Jetson -> OpenCR): SERVO:SET:<0..180> | SERVO:OFF | SERVO:STATUS
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "drv_pwm.h"

constexpr uint8_t DHT11_PIN = 4;                  // OpenCR Arduino header digital pin
constexpr uint8_t LDR_PIN = A0;                   // OpenCR analog pin A0 (pin 16)
constexpr uint8_t PIR_PIN = 10;                   // OpenCR Arduino header digital pin 10
constexpr uint8_t SERVO_PIN = 9;                  // OpenCR Arduino header digital pin 9 (TIM9_CH2)
constexpr unsigned long READ_INTERVAL_MS = 2000;  // DHT11 minimum interval: 1-2 s

// 50 Hz standard RC mini servo pulse parameters (500-2500 us -> 0-180 deg)
constexpr uint32_t SERVO_PWM_FREQ_HZ = 50;
constexpr uint16_t SERVO_PERIOD_US = 20000;
constexpr uint16_t SERVO_MIN_PULSE_US = 500;
constexpr uint16_t SERVO_MAX_PULSE_US = 2500;
constexpr uint8_t SERVO_DEFAULT_ANGLE = 90;

// OpenCR STM32F746 ADC configuration (3.3V reference, 12-bit native resolution)
constexpr uint8_t ADC_RESOLUTION_BITS = 12;
constexpr uint16_t ADC_MAX_VALUE = (1U << ADC_RESOLUTION_BITS) - 1; // 4095
constexpr float ADC_VREF_V = 3.3f;
constexpr uint8_t LDR_SAMPLE_COUNT = 16;
constexpr bool LDR_ACTIVE_LOW = true;  // Set true if your LDR module's voltage drops in bright light
constexpr bool PIR_ACTIVE_HIGH = true; // Set false if your PIR module outputs LOW on motion

enum class DhtStatus : uint8_t {
  OK = 0,
  TIMEOUT_START_ACK_HIGH,
  TIMEOUT_RESPONSE_START,
  TIMEOUT_RESPONSE_LOW_END,
  TIMEOUT_RESPONSE_HIGH_END,
  TIMEOUT_BIT_LOW,
  TIMEOUT_BIT_HIGH,
  CHECKSUM_ERROR,
  EMPTY_DATA
};

struct Dht11Reading {
  float temperatureC;
  float humidityPct;
  DhtStatus status;
};

struct LdrReading {
  uint16_t raw;
  float voltage;
  float lightPct;
  bool valid;
};

static bool isPirMotionActive(uint8_t rawState) {
  return PIR_ACTIVE_HIGH ? (rawState == HIGH) : (rawState == LOW);
}

static bool waitForLevel(uint8_t pin, uint8_t targetLevel, uint32_t timeoutUs, uint32_t *elapsedUs = nullptr) {
  uint32_t start = micros();
  while (digitalRead(pin) != targetLevel) {
    if ((uint32_t)(micros() - start) > timeoutUs) {
      if (elapsedUs != nullptr) {
        *elapsedUs = (uint32_t)(micros() - start);
      }
      return false;
    }
  }
  if (elapsedUs != nullptr) {
    *elapsedUs = (uint32_t)(micros() - start);
  }
  return true;
}

Dht11Reading readDht11(uint8_t pin) {
  Dht11Reading result{0.0f, 0.0f, DhtStatus::OK};
  uint8_t data[5] = {0, 0, 0, 0, 0};

  // 1. Send start signal: pull LOW for >= 18 ms, then release to pull-up
  pinMode(pin, OUTPUT);
  digitalWrite(pin, LOW);
  delay(20);
  pinMode(pin, INPUT_PULLUP);

  // Wait for host pull-up to settle HIGH, then DHT11 to pull LOW (20-40 us)
  if (!waitForLevel(pin, HIGH, 50)) {
    result.status = DhtStatus::TIMEOUT_START_ACK_HIGH;
    return result;
  }
  if (!waitForLevel(pin, LOW, 100)) {
    result.status = DhtStatus::TIMEOUT_RESPONSE_START;
    return result;
  }

  // 2. DHT11 response pulse: ~80 us LOW followed by ~80 us HIGH
  if (!waitForLevel(pin, HIGH, 120)) {
    result.status = DhtStatus::TIMEOUT_RESPONSE_LOW_END;
    return result;
  }
  if (!waitForLevel(pin, LOW, 120)) {
    result.status = DhtStatus::TIMEOUT_RESPONSE_HIGH_END;
    return result;
  }

  // 3. Read 40 bits (5 bytes, MSB first)
  for (uint8_t i = 0; i < 40; i++) {
    // Each bit begins with ~50 us LOW
    if (!waitForLevel(pin, HIGH, 100)) {
      result.status = DhtStatus::TIMEOUT_BIT_LOW;
      return result;
    }

    // Measure HIGH pulse width: ~26-28 us = '0', ~70 us = '1'
    uint32_t highUs = 0;
    if (!waitForLevel(pin, LOW, 120, &highUs)) {
      result.status = DhtStatus::TIMEOUT_BIT_HIGH;
      return result;
    }

    data[i / 8] <<= 1;
    if (highUs > 45) {
      data[i / 8] |= 1;
    }
  }

  // 4. Verify checksum and guard against all-zero reads
  uint8_t checksum = (uint8_t)(data[0] + data[1] + data[2] + data[3]);
  if (data[4] != checksum) {
    result.status = DhtStatus::CHECKSUM_ERROR;
    return result;
  }
  if (data[0] == 0 && data[1] == 0 && data[2] == 0 && data[3] == 0) {
    result.status = DhtStatus::EMPTY_DATA;
    return result;
  }

  // DHT11 stores integer and fractional (tenths) parts in bytes 0..3
  result.humidityPct = data[0] + (data[1] * 0.1f);
  int8_t tempFrac = (data[3] & 0x7F);
  float temp = data[2] + (tempFrac * 0.1f);
  if (data[3] & 0x80) {
    temp = -temp;
  }
  result.temperatureC = temp;

  return result;
}

LdrReading readLdr(uint8_t pin, uint8_t samples = LDR_SAMPLE_COUNT) {
  LdrReading result{0, 0.0f, 0.0f, false};
  constexpr uint32_t INVALID_ADC = static_cast<uint32_t>(-1);

  if (samples == 0) {
    samples = 1;
  }

  // Dummy read to let the STM32 ADC sample-and-hold capacitor settle
  if (analogRead(pin) == INVALID_ADC) {
    return result;
  }

  uint32_t sum = 0;
  for (uint8_t i = 0; i < samples; i++) {
    uint32_t sample = analogRead(pin);
    if (sample == INVALID_ADC) {
      return result;
    }
    sum += sample;
    delayMicroseconds(50);
  }

  float avgRaw = static_cast<float>(sum) / samples;
  result.raw = static_cast<uint16_t>(avgRaw + 0.5f);
  result.voltage = avgRaw * (ADC_VREF_V / ADC_MAX_VALUE);

  float pct = (avgRaw / ADC_MAX_VALUE) * 100.0f;
  result.lightPct = LDR_ACTIVE_LOW ? (100.0f - pct) : pct;
  result.valid = true;

  return result;
}

const char *statusToString(DhtStatus status) {
  switch (status) {
    case DhtStatus::OK:                        return "OK";
    case DhtStatus::TIMEOUT_START_ACK_HIGH:    return "TIMEOUT_START_ACK_HIGH";
    case DhtStatus::TIMEOUT_RESPONSE_START:    return "TIMEOUT_RESPONSE_START";
    case DhtStatus::TIMEOUT_RESPONSE_LOW_END:  return "TIMEOUT_RESPONSE_LOW_END";
    case DhtStatus::TIMEOUT_RESPONSE_HIGH_END: return "TIMEOUT_RESPONSE_HIGH_END";
    case DhtStatus::TIMEOUT_BIT_LOW:           return "TIMEOUT_BIT_LOW";
    case DhtStatus::TIMEOUT_BIT_HIGH:          return "TIMEOUT_BIT_HIGH";
    case DhtStatus::CHECKSUM_ERROR:            return "CHECKSUM_ERROR";
    case DhtStatus::EMPTY_DATA:                return "EMPTY_DATA";
    default:                                   return "UNKNOWN";
  }
}

static void printPirJson(unsigned long tsMs, uint8_t rawState) {
  Serial.print("{\"type\":\"pir\",\"ts_ms\":");
  Serial.print(tsMs);
  Serial.print(",\"motion\":");
  Serial.print(isPirMotionActive(rawState) ? "true" : "false");
  Serial.print(",\"raw\":");
  Serial.print(rawState);
  Serial.println("}");
}

static void printEnvJson(unsigned long tsMs, const Dht11Reading &dht, const LdrReading &ldr) {
  Serial.print("{\"type\":\"env\",\"ts_ms\":");
  Serial.print(tsMs);

  Serial.print(",\"dht\":{\"ok\":");
  if (dht.status == DhtStatus::OK) {
    Serial.print("true,\"temp_c\":");
    Serial.print(dht.temperatureC, 1);
    Serial.print(",\"humidity_pct\":");
    Serial.print(dht.humidityPct, 1);
  } else {
    Serial.print("false,\"temp_c\":null,\"humidity_pct\":null");
  }
  Serial.print(",\"status\":\"");
  Serial.print(statusToString(dht.status));
  Serial.print("\"}");

  Serial.print(",\"ldr\":{\"ok\":");
  if (ldr.valid) {
    Serial.print("true,\"raw\":");
    Serial.print(ldr.raw);
    Serial.print(",\"voltage\":");
    Serial.print(ldr.voltage, 2);
    Serial.print(",\"light_pct\":");
    Serial.print(ldr.lightPct, 1);
  } else {
    Serial.print("false,\"raw\":null,\"voltage\":null,\"light_pct\":null");
  }
  Serial.println("}}");
}

unsigned long lastReadMs = 0;
uint8_t lastPirRawState = LOW;

uint8_t currentServoAngle = SERVO_DEFAULT_ANGLE;
uint16_t currentServoPulseUs = 0;
bool servoPwmEnabled = false;
char serialCmdBuf[64];
uint8_t serialCmdLen = 0;

static uint16_t servoAngleToPulseUs(uint8_t angle) {
  if (angle > 180) {
    angle = 180;
  }
  return static_cast<uint16_t>(
      SERVO_MIN_PULSE_US +
      (static_cast<uint32_t>(angle) * (SERVO_MAX_PULSE_US - SERVO_MIN_PULSE_US)) / 180UL);
}

static void servoWritePulseUs(uint16_t pulseUs) {
  uint32_t duty16 = 0;
  if (pulseUs > 0) {
    duty16 = (static_cast<uint32_t>(pulseUs) * 65535UL) / SERVO_PERIOD_US;
    if (duty16 > 65535UL) {
      duty16 = 65535UL;
    }
  }
  drv_pwm_set_duty(SERVO_PIN, 16, duty16);
}

static void servoSetAngle(uint8_t angle) {
  if (angle > 180) {
    angle = 180;
  }
  currentServoAngle = angle;
  currentServoPulseUs = servoAngleToPulseUs(angle);
  servoPwmEnabled = true;
  servoWritePulseUs(currentServoPulseUs);
}

static void servoRelease() {
  currentServoPulseUs = 0;
  servoPwmEnabled = false;
  servoWritePulseUs(0);
}

static void printServoJson(unsigned long tsMs) {
  Serial.print("{\"type\":\"servo\",\"pin\":");
  Serial.print(SERVO_PIN);
  Serial.print(",\"angle\":");
  Serial.print(currentServoAngle);
  Serial.print(",\"pwm_enabled\":");
  Serial.print(servoPwmEnabled ? "true" : "false");
  Serial.print(",\"pulse_us\":");
  Serial.print(currentServoPulseUs);
  Serial.print(",\"ts_ms\":");
  Serial.print(tsMs);
  Serial.println("}");
}

static void handleSerialCommand(const char *cmd) {
  if (strcmp(cmd, "SERVO:STATUS") == 0) {
    printServoJson(millis());
    return;
  }
  if (strcmp(cmd, "SERVO:OFF") == 0 || strcmp(cmd, "SERVO:RELEASE") == 0) {
    servoRelease();
    printServoJson(millis());
    return;
  }
  if (strncmp(cmd, "SERVO:SET:", 10) == 0) {
    char *endPtr = nullptr;
    long parsed = strtol(cmd + 10, &endPtr, 10);
    if (endPtr != (cmd + 10) && *endPtr == '\0') {
      if (parsed < 0) parsed = 0;
      if (parsed > 180) parsed = 180;
      servoSetAngle(static_cast<uint8_t>(parsed));
      printServoJson(millis());
    }
  }
}

static void pollSerialCommands() {
  while (Serial.available() > 0) {
    int ch = Serial.read();
    if (ch < 0) {
      break;
    }
    if (ch == '\r' || ch == '\n') {
      if (serialCmdLen > 0) {
        serialCmdBuf[serialCmdLen] = '\0';
        handleSerialCommand(serialCmdBuf);
        serialCmdLen = 0;
      }
      continue;
    }
    if (serialCmdLen < sizeof(serialCmdBuf) - 1) {
      serialCmdBuf[serialCmdLen++] = static_cast<char>(ch);
    } else {
      // Drop overlong malformed line cleanly
      serialCmdLen = 0;
    }
  }
}

void setup() {
  Serial.begin(115200);
  // Wait briefly for USB Serial without blocking standalone battery operation
  while (!Serial && millis() < 3000) {
    delay(10);
  }

  analogReadResolution(ADC_RESOLUTION_BITS); // Enable 12-bit ADC (0-4095); keep A0 in analog mode
  pinMode(DHT11_PIN, INPUT_PULLUP);
  pinMode(PIR_PIN, INPUT);

  drv_pwm_set_freq(SERVO_PIN, SERVO_PWM_FREQ_HZ);
  drv_pwm_setup(SERVO_PIN);
  servoSetAngle(SERVO_DEFAULT_ANGLE);
  delay(1000); // Allow DHT11 & servo initial center settle after power-on
  servoRelease();

  lastPirRawState = static_cast<uint8_t>(digitalRead(PIR_PIN));

  Serial.print("{\"type\":\"boot\",\"board\":\"opencr_1_0\",\"servo_pin\":");
  Serial.print(SERVO_PIN);
  Serial.print(",\"ts_ms\":");
  Serial.print(millis());
  Serial.println("}");
}

void loop() {
  unsigned long now = millis();

  // 0. Non-blocking serial command handling for mini servo on the shared USB CDC link
  pollSerialCommands();

  // 1. Fast edge polling for PIR motion sensor on every loop pass
  uint8_t currentPirState = static_cast<uint8_t>(digitalRead(PIR_PIN));
  if (currentPirState != lastPirRawState) {
    lastPirRawState = currentPirState;
    printPirJson(now, currentPirState);
  }

  // 2. Poll DHT11 and LDR on the 2-second interval
  if (now - lastReadMs < READ_INTERVAL_MS) {
    return;
  }
  lastReadMs = now;

  Dht11Reading dht = readDht11(DHT11_PIN);
  LdrReading ldr = readLdr(LDR_PIN);
  printEnvJson(now, dht, ldr);
}
