# RFID Access — Limitations, Mitigations & Roadmap (Phase 5H, Task H3)

Status: shipped in Phase 5H · Firmware: `src/devices/sensors/rfid_reader_events.h`, `src/devices/sensors/rfid_reader.cpp` · Hardware: MFRC522 + MIFARE Classic 13.56 MHz

## Honest threat statement: UID-only auth is cloneable

The device authorizes cards by **UID only** (`rfid_is_uid_allowed`): when a card
is detected, its 4- or 7-byte UID is compared against `RFID_ALLOWED_UIDS`.
MIFARE Classic cards do **not** need to prove possession of any secret for this:

1. **UID is readable by anyone.** The UID is transmitted in the clear during
   anti-collision; any reader can capture it.
2. **Magic/gen1a cards can spoof any UID.** Cheap "magic" cards accept a
   command that rewrites their UID, so an attacker who reads a legitimate card
   (brush against a pocket) can clone it for a few cents.
3. **No replay protection exists at the card level.** The card answers with the
   same UID on every read.

Consequence: **UID-only auth must be treated as a convenience/convenience-plus
logging feature, not cryptographic access control.** The mitigations below
raise the effort bar and make abuse visible; they do not make it impossible.

## Mitigations shipped (Phase 5H)

| Control | Where | Behavior |
| --- | --- | --- |
| **Replay window (device)** | `rfid_should_accept` + `RfidReader` state | The same UID re-presented within `RFID_RETRY_DENY_MS` (10 s, default) of the last accepted read produces **no door action and no rule dispatch** — only a `DENIED` log. Wraparound-safe (`uint32_t` delta). |
| **DENIED log with reason** | `LogService::logRfid(..., "REPLAY_WINDOW")` | `smarthome/logs` carries `"result":"DENIED","reason":"REPLAY_WINDOW"` so the app surfaces replay attempts. |
| **Server-side whitelist** | `server/` `/api/rfid` allowlist (`server/data/rfid_cards.json`) | The ESP32 allowlist can be re-provisioned centrally; a cloned UID can be revoked without re-flashing. |
| **GRANTED/DENIED logging + mobile notifications** | MQTT contract `smarthome/logs` | Every tag read is logged and pushed to the app, so cloning attacks leave a trail. |

Bench verification: double-tap an authorized card within 10 s → exactly one
door open + one `DENIED`/`REPLAY_WINDOW` log; a different card is unaffected;
after the window expires the same card works again.

## Residual risk (accepted for Phase 5)

- A cloned UID presented **more than 10 s** after the last legitimate read is
  still accepted (UID-only auth fundamental limit).
- **Alternating two cards bypasses the single-slot replay window.** The gate
  stores only the last accepted UID (`lastUidHex`), so tapping a second card —
  e.g. a clone held alongside the legitimate card — re-arms the slot
  immediately: alternating taps A → B → A are each accepted even inside the
  10 s window. This is the same residual-risk class as waiting out the >10 s
  window (both need repeated physical presentation and both leave a
  GRANTED/DENIED trail in `smarthome/logs`).
- The `REPLAY_WINDOW` log itself can be suppressed if the attacker controls
  the broker (see Phase 5B/5C: broker TLS + credentials shrink this window).

## Future options (Phase 6+ candidates)

1. **MIFARE Classic sector authentication.** Store a random per-card secret in
   a protected sector; the reader issues a challenge-response before opening.
   Raises the bar substantially but MIFARE Classic's Crypto-1 is broken
   (sector keys are recoverable with the `nested attack`), so treat as
   mitigation, not a guarantee.
2. **DESFire EV2/EV3 cards.** AES-based mutual authentication with per-read
   random challenges — the proper fix. Requires replacing the card stock and
   reads slower on the RC522 (needs the DESFire APNEA/PICC commands).
3. **Server-side challenge flow.** Device forwards UID + reader nonce to the
   server, which decides and keeps the allowlist offline of the firmware.
4. **PIN + card two-factor** on the door path (mobile app already has the PIN
   infrastructure from Phase 5G).
