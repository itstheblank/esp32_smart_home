import { describe, it, expect } from 'vitest';
import { computeSystemAuditViewModel } from '../context/DeviceContext';
import { translations } from '../constants/translations';

const labelsFor = (lang: 'vi' | 'en') => ({
  brokerDisconnected: translations[lang].auditBrokerDisconnected,
  espOffline: translations[lang].auditEspOffline,
  securityAlert: translations[lang].auditSecurityAlert,
  secureStatus: translations[lang].auditStatus,
});

describe('SystemAudit ViewModel Projection (Behavioral)', () => {
  it('[Audit][Offline] reports broker disconnected before ESP32 offline when both are down', () => {
    const vm = computeSystemAuditViewModel(
      { brokerConnected: false, esp32Online: false, isSecurityAlert: false, systemAuditScore: 0 },
      labelsFor('vi')
    );

    expect(vm).toEqual({
      status: 'OFFLINE',
      score: 0,
      title: translations.vi.auditBrokerDisconnected,
      isSecure: false,
    });
  });

  it('[Audit][Offline] reports ESP32 offline when broker is connected but ESP32 LWT fired', () => {
    const vm = computeSystemAuditViewModel(
      { brokerConnected: true, esp32Online: false, isSecurityAlert: false, systemAuditScore: 0 },
      labelsFor('en')
    );

    expect(vm).toEqual({
      status: 'OFFLINE',
      score: 0,
      title: translations.en.auditEspOffline,
      isSecure: false,
    });
  });

  it('[Audit][Alert] reports ALERT with degraded score when RFID denial is active', () => {
    const vm = computeSystemAuditViewModel(
      { brokerConnected: true, esp32Online: true, isSecurityAlert: true, systemAuditScore: 40 },
      labelsFor('vi')
    );

    expect(vm).toEqual({
      status: 'ALERT',
      score: 40,
      title: translations.vi.auditSecurityAlert,
      isSecure: false,
    });
  });

  it('[Audit][Secure] reports SECURE with score 100 when broker and ESP32 are online without alerts', () => {
    const vm = computeSystemAuditViewModel(
      { brokerConnected: true, esp32Online: true, isSecurityAlert: false, systemAuditScore: 100 },
      labelsFor('en')
    );

    expect(vm).toEqual({
      status: 'SECURE',
      score: 100,
      title: translations.en.auditStatus,
      isSecure: true,
    });
  });
});
