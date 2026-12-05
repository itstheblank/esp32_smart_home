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

  event.event = RfidReaderEvent::RFID_TAG_DETECTED;
  event.tagLen = reader.uid.size < sizeof(event.tagId) ? reader.uid.size : sizeof(event.tagId);
  memcpy(event.tagId, reader.uid.uidByte, event.tagLen);
  event.authorized = rfid_is_uid_allowed(event.tagId, event.tagLen, RFID_ALLOWED_UIDS, RFID_ALLOWED_UID_COUNT);
  Serial.printf("=> RFID tag read (%u bytes, %s)\n", event.tagLen, event.authorized ? "GRANTED" : "DENIED");

  // Directly log the RFID event to smarthome/logs
  LogService::instance().logRfid(id, event.tagId, event.tagLen, event.authorized);

  // Always release the card so it is not re-read.
  reader.PICC_HaltA();
  reader.PCD_StopCrypto1();
  return event;
}
