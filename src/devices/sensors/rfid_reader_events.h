#ifndef RFID_READER_EVENTS_H
#define RFID_READER_EVENTS_H

#include <stddef.h>
#include <stdint.h>

// Pure logic — no Arduino.h, host-testable
enum class RfidReaderEvent : uint8_t
{
  NONE,
  RFID_TAG_DETECTED,
};

struct RfidReaderEventData
{
  RfidReaderEvent event;
  uint8_t tagId[8];
  uint8_t tagLen;
  bool authorized;
};

namespace rfid_detail
{
inline char ascii_to_upper(char ch)
{
  if (ch >= 'a' && ch <= 'z')
    return static_cast<char>(ch - ('a' - 'A'));
  return ch;
}

inline bool non_empty_cstr(const char *s)
{
  return s != nullptr && s[0] != '\0';
}

inline bool equals_ignore_case(const char *a, const char *b)
{
  if (a == nullptr || b == nullptr)
    return false;
  while (*a != '\0' && *b != '\0')
  {
    if (ascii_to_upper(*a) != ascii_to_upper(*b))
      return false;
    ++a;
    ++b;
  }
  return *a == '\0' && *b == '\0';
}
} // namespace rfid_detail

// Formats tagId[0..tagLen-1] as uppercase hexadecimal without separators.
// Returns true on success; writes an empty string when outHex is valid but input/capacity fails.
inline bool rfid_format_uid_hex(const uint8_t *tagId, uint8_t tagLen, char *outHex, size_t outCap)
{
  if (outHex == nullptr || outCap == 0)
    return false;
  outHex[0] = '\0';

  if (tagId == nullptr || tagLen == 0)
    return false;

  const size_t required = static_cast<size_t>(tagLen) * 2 + 1;
  if (outCap < required)
    return false;

  static const char HEX_DIGITS[] = "0123456789ABCDEF";
  for (uint8_t i = 0; i < tagLen; i++)
  {
    outHex[i * 2] = HEX_DIGITS[(tagId[i] >> 4) & 0x0F];
    outHex[i * 2 + 1] = HEX_DIGITS[tagId[i] & 0x0F];
  }
  outHex[static_cast<size_t>(tagLen) * 2] = '\0';
  return true;
}

// Returns true if the formatted UID matches any entry in allowedUids (case-insensitive hex).
inline bool rfid_is_uid_allowed(const uint8_t *tagId,
                                uint8_t tagLen,
                                const char *const *allowedUids,
                                size_t allowedCount)
{
  if (tagId == nullptr || tagLen == 0 || tagLen > 10 || allowedUids == nullptr || allowedCount == 0)
    return false;

  char hex[21];
  if (!rfid_format_uid_hex(tagId, tagLen, hex, sizeof(hex)))
    return false;

  for (size_t i = 0; i < allowedCount; i++)
  {
    if (allowedUids[i] != nullptr && rfid_detail::equals_ignore_case(hex, allowedUids[i]))
      return true;
  }
  return false;
}

// Replay window (Phase 5H, Task H3): an identical UID re-presented within
// this interval after the last accepted read is denied (default 10 s, longer
// than the 5 s RFID door auto-close) so a cloned card cannot re-open the door.
#define RFID_RETRY_DENY_MS 10000UL

// Pure, wraparound-safe replay gate. Accepts when:
//   - uid is non-empty (fail closed otherwise), and
//   - there is no last UID, or the UID differs (case-insensitive hex), or
//   - at least minIntervalMs of time elapsed since the last read.
// Callers keep the last accepted UID + millis() timestamp as state and only
// overwrite it after an accepted read (denials leave the window running).
// The elapsed-time delta is computed in uint32_t to match the 32-bit millis()
// of the ESP32 even when the test host has a 64-bit unsigned long.
inline bool rfid_should_accept(const char *uid, const char *lastUid,
                               unsigned long lastMs, unsigned long now,
                               unsigned long minIntervalMs)
{
  if (!rfid_detail::non_empty_cstr(uid))
    return false;
  if (!rfid_detail::non_empty_cstr(lastUid))
    return true;
  if (!rfid_detail::equals_ignore_case(uid, lastUid))
    return true;
  const uint32_t elapsed = static_cast<uint32_t>(now) - static_cast<uint32_t>(lastMs);
  return elapsed >= static_cast<uint32_t>(minIntervalMs);
}

#endif // RFID_READER_EVENTS_H
