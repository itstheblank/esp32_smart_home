#include "rfid_reader.h"
#include "config.h"
#include "core/log_service.h"
#include <SPI.h>
#include <string.h>

void RfidReader::init(uint8_t deviceId, uint8_t chipSelectPin, uint8_t resetPin)
{
  id = deviceId;
  ssPin = chipSelectPin;
  rstPin = resetPin;
  SPI.begin(RFID_SCK_PIN, RFID_MISO_PIN, RFID_MOSI_PIN, ssPin);
  // Force a clean hardware reset pulse so clones/warm boots wake up reliably.
  pinMode(rstPin, OUTPUT);
  digitalWrite(rstPin, LOW);
  delay(10);
  digitalWrite(rstPin, HIGH);
  delay(50);

  reader.PCD_Init(ssPin, rstPin);
  reader.PCD_SetAntennaGain(MFRC522::RxGain_avg);
  reader.PCD_AntennaOn();

  byte version = reader.PCD_ReadRegister(MFRC522::VersionReg);
  byte txCtrl = reader.PCD_ReadRegister(MFRC522::TxControlReg);
  byte rxGain = reader.PCD_GetAntennaGain();
  Serial.printf("=> RC522 initialized (id=%u, SS=%u, RST=%u)\n", id, ssPin, rstPin);
  Serial.printf("=> RC522 version register: 0x%02X (0x91/0x92/0x82/0x88 = OK, 0x00/0xFF = wiring/power fault)\n", version);
  Serial.printf("=> RC522 TxControl=0x%02X, RxGain=0x%02X\n", txCtrl, rxGain);
}

RfidReaderEventData RfidReader::loop()
{
  RfidReaderEventData event;
  event.event = RfidReaderEvent::NONE;
  event.tagLen = 0;
  event.authorized = false;

  static unsigned long lastPollMs = 0;
  unsigned long now = millis();
  if (now - lastPollMs < 50)
    return event;
  lastPollMs = now;

  if (!reader.PICC_IsNewCardPresent())
    return event;

  MFRC522::StatusCode selStatus = reader.PICC_Select(&reader.uid);
  if (selStatus != MFRC522::STATUS_OK)
  {
    byte errReg = reader.PCD_ReadRegister(MFRC522::ErrorReg);
    Serial.printf("=> RC522 saw card (REQA) but PICC_Select failed (ErrorReg=0x%02X): ", errReg);
    Serial.println(MFRC522::GetStatusCodeName(selStatus));
    return event;
  }

  // Reject empty or oversized (>8-byte) UIDs instead of silently truncating.
  if (reader.uid.size == 0 || reader.uid.size > sizeof(event.tagId))
  {
    Serial.printf("=> RC522 rejected invalid UID length (%u bytes); ignoring tag\n", reader.uid.size);
    reader.PICC_HaltA();
    reader.PCD_StopCrypto1();
    return event; // NONE
  }

  event.event = RfidReaderEvent::RFID_TAG_DETECTED;
  event.tagLen = reader.uid.size;
  memcpy(event.tagId, reader.uid.uidByte, event.tagLen);
  event.authorized = rfid_is_uid_allowed(event.tagId, event.tagLen, RFID_ALLOWED_UIDS, RFID_ALLOWED_UID_COUNT);

  // Phase 5H (Task H3): replay window. An identical UID re-presented within
  // RFID_RETRY_DENY_MS of the last accepted read is logged as DENIED with
  // reason REPLAY_WINDOW and produces no event (no door, no rule dispatch).
  char uidHex[21];
  if (!rfid_format_uid_hex(event.tagId, event.tagLen, uidHex, sizeof(uidHex)))
  {
    // Defensive: with the empty-UID guard above, tagLen is 1..8 and this
    // cannot fail — but never fall into the REPLAY_WINDOW path with an empty
    // uidHex (would log tagId:""); skip the tag cleanly instead.
    Serial.println("=> RC522 UID formatting failed; ignoring tag");
    reader.PICC_HaltA();
    reader.PCD_StopCrypto1();
    event.event = RfidReaderEvent::NONE;
    event.tagLen = 0;
    return event;
  }
  if (!rfid_should_accept(uidHex, lastUidHex, lastAcceptedMs, now, RFID_RETRY_DENY_MS))
  {
    // Omit raw UID hex from Serial logs to avoid leaking card UIDs over UART.
    Serial.printf("=> RFID replay denied (%u bytes within %lu ms window)\n", event.tagLen, RFID_RETRY_DENY_MS);
    LogService::instance().logRfid(id, event.tagId, event.tagLen, false, "REPLAY_WINDOW");

    reader.PICC_HaltA();
    reader.PCD_StopCrypto1();
    RfidReaderEventData denied;
    denied.event = RfidReaderEvent::NONE;
    denied.tagLen = 0;
    denied.authorized = false;
    return denied;
  }

  // Only authorized reads update the replay window slot so unauthorized card
  // taps cannot evict an active authorized card's 10s replay window.
  if (event.authorized)
  {
    strncpy(lastUidHex, uidHex, sizeof(lastUidHex) - 1);
    lastUidHex[sizeof(lastUidHex) - 1] = '\0';
    lastAcceptedMs = now;
  }

  Serial.printf("=> RFID tag read (%u bytes, %s)\n", event.tagLen, event.authorized ? "GRANTED" : "DENIED");

  // Directly log the RFID event to smarthome/logs
  LogService::instance().logRfid(id, event.tagId, event.tagLen, event.authorized);

  // Always release the card so it is not re-read.
  reader.PICC_HaltA();
  reader.PCD_StopCrypto1();
  return event;
}
