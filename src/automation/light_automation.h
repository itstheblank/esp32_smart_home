#ifndef LIGHT_AUTOMATION_H
#define LIGHT_AUTOMATION_H

#include "devices/actuators/light_actions.h"

// Pure logic — no Arduino.h, host-testable

/**
 * Manages FR3 PIR-to-Light automation with quiet-period auto-OFF and manual override.
 */
class LightAutomation
{
public:
  // Cancels any pending auto-off. Returns true when automation should turn the light ON.
  bool onMotionDetected(unsigned long nowMs, bool isLightCurrentlyOn)
  {
    (void)nowMs;
    autoOffArmed = false;
    return !manualOverrideOff && !isLightCurrentlyOn;
  }

  // Clears manual-OFF suppression when motion ends; arms quiet-period auto-off if light is ON.
  void onMotionClear(unsigned long nowMs, bool isLightCurrentlyOn, unsigned long timeoutMs)
  {
    manualOverrideOff = false;
    if (isLightCurrentlyOn)
    {
      autoOffArmed = true;
      autoOffStartMs = nowMs;
      autoOffTimeoutMs = timeoutMs;
    }
    else
    {
      autoOffArmed = false;
    }
  }

  // Updates override/timer state when an external MQTT LIGHT command executes.
  void onExternalLightCommand(LightAction action, bool isMotionActive)
  {
    if (action == LightAction::LIGHT_OFF)
    {
      manualOverrideOff = isMotionActive;
      autoOffArmed = false;
    }
    else
    {
      manualOverrideOff = false;
      autoOffArmed = false;
    }
  }

  // Returns true once when the quiet-period timer has elapsed while motion is clear and light is ON.
  bool shouldTurnOff(unsigned long nowMs, bool isMotionActive, bool isLightCurrentlyOn)
  {
    if (!autoOffArmed || isMotionActive)
      return false;

    if (!isLightCurrentlyOn)
    {
      autoOffArmed = false;
      return false;
    }

    if (nowMs - autoOffStartMs >= autoOffTimeoutMs)
    {
      autoOffArmed = false;
      return true;
    }
    return false;
  }

  bool isManualOverrideOff() const { return manualOverrideOff; }
  bool isAutoOffArmed() const { return autoOffArmed; }

private:
  bool manualOverrideOff = false;
  bool autoOffArmed = false;
  unsigned long autoOffStartMs = 0;
  unsigned long autoOffTimeoutMs = 0;
};

#endif // LIGHT_AUTOMATION_H
