/**
 * MQTT Contract Validator for Mobile App
 * Verifies that topics, action enums and adapter exports used in mobile_app
 * match docs/contracts/mqtt-contract.json (v2.0.0) and the SSOT in
 * mobile/packages/contracts/src/mqtt.topics.ts.
 */
const fs = require('fs');
const path = require('path');

const contractPath = path.resolve(__dirname, '../../../docs/contracts/mqtt-contract.json');
const topicsSsotPath = path.resolve(__dirname, '../../packages/contracts/src/mqtt.topics.ts');
const logAdapterPath = path.resolve(__dirname, '../src/services/mqttLogAdapter.ts');

console.log('🔍 [Contract Guard] Checking MQTT Contract consistency...');

if (!fs.existsSync(contractPath)) {
  console.error(`❌ [Contract Guard] Contract file not found at: ${contractPath}`);
  process.exit(1);
}

/** Extract a `export const NAME = [...] as const;` array from the SSOT TS source. */
function extractSsotArray(source, name) {
  const match = source.match(
    new RegExp(`export const ${name}\\s*=\\s*\\[([^\\]]*)\\]\\s*as const`)
  );
  if (!match) return null;
  return match[1]
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter((s) => s.length > 0);
}

try {
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  console.log(`✅ [Contract Guard] Loaded contract version ${contract.version || '1.0.0'}`);

  if (contract.version !== '2.0.0') {
    console.error(`❌ [Contract Guard] Expected contract v2.0.0 but found '${contract.version}'.`);
    process.exit(1);
  }

  const expectedTopics = ['smarthome/cmd', 'smarthome/logs'];

  const contractTopics = (contract.topics || []).map((t) => t.topic);
  const missingInContract = expectedTopics.filter((t) => !contractTopics.includes(t));

  if (missingInContract.length > 0) {
    console.error(
      `❌ [Contract Guard] Missing expected topics in contract: ${missingInContract.join(', ')}`
    );
    process.exit(1);
  }
  console.log(
    `✅ [Contract Guard] All ${expectedTopics.length} core topics exist in shared contract.`
  );

  const cmdTopic = contract.topics.find((t) => t.topic === 'smarthome/cmd');
  const logsTopic = contract.topics.find((t) => t.topic === 'smarthome/logs');

  // --- Cross-check contract action enums against the SSOT (mqtt.topics.ts) ---
  const ssotSource = fs.readFileSync(topicsSsotPath, 'utf8');
  const ssot = {
    LIGHT_COMMANDS: extractSsotArray(ssotSource, 'LIGHT_COMMANDS'),
    DOOR_COMMANDS: extractSsotArray(ssotSource, 'DOOR_COMMANDS'),
    MOTION_LOG_ACTIONS: extractSsotArray(ssotSource, 'MOTION_LOG_ACTIONS'),
    RFID_LOG_ACTIONS: extractSsotArray(ssotSource, 'RFID_LOG_ACTIONS'),
    SYSTEM_LOG_ACTIONS: extractSsotArray(ssotSource, 'SYSTEM_LOG_ACTIONS'),
  };

  const enumChecks = [
    ['cmd.commands.LIGHT', cmdTopic.commands && cmdTopic.commands.LIGHT, ssot.LIGHT_COMMANDS],
    ['cmd.commands.DOOR', cmdTopic.commands && cmdTopic.commands.DOOR, ssot.DOOR_COMMANDS],
    ['logs.actions.LIGHT', logsTopic.actions && logsTopic.actions.LIGHT, ssot.LIGHT_COMMANDS],
    ['logs.actions.DOOR', logsTopic.actions && logsTopic.actions.DOOR, ssot.DOOR_COMMANDS],
    [
      'logs.actions.MOTION_SENSOR',
      logsTopic.actions && logsTopic.actions.MOTION_SENSOR,
      ssot.MOTION_LOG_ACTIONS,
    ],
    [
      'logs.actions.RFID_READER',
      logsTopic.actions && logsTopic.actions.RFID_READER,
      ssot.RFID_LOG_ACTIONS,
    ],
    ['logs.actions.SYSTEM', logsTopic.actions && logsTopic.actions.SYSTEM, ssot.SYSTEM_LOG_ACTIONS],
  ];

  const enumMismatches = enumChecks.filter(
    ([name, contractValue, ssotValue]) =>
      !contractValue ||
      !ssotValue ||
      JSON.stringify([...contractValue].sort()) !== JSON.stringify([...ssotValue].sort())
  );
  if (enumMismatches.length > 0) {
    console.error(
      `❌ [Contract Guard] Action enum mismatch between docs/contracts/mqtt-contract.json and packages/contracts/src/mqtt.topics.ts: ${enumMismatches
        .map(([name]) => name)
        .join(', ')}`
    );
    process.exit(1);
  }
  console.log(
    `✅ [Contract Guard] All ${enumChecks.length} action/command enums match mqtt.topics.ts SSOT.`
  );

  // rfidDataSchema: tagLen must stay capped at 8 bytes (max UID length)
  const rfidNote = JSON.stringify(logsTopic.rfidDataSchema || {});
  if (!/max 8/.test(rfidNote)) {
    console.error(
      '❌ [Contract Guard] logs.rfidDataSchema must document tagLen max 8 (per contract v2.0.0).'
    );
    process.exit(1);
  }
  console.log('✅ [Contract Guard] rfidDataSchema.tagLen max 8 documented in contract.');

  // --- Guard: mqttLogAdapter.ts keeps its required exports ---
  const adapterSource = fs.readFileSync(logAdapterPath, 'utf8');
  const requiredExports = ['buildCommandPayload', 'parseLogPayload', 'mapLogToActions'];
  const missingExports = requiredExports.filter(
    (name) => !new RegExp(`export (function|const) ${name}\\b`).test(adapterSource)
  );
  if (missingExports.length > 0) {
    console.error(
      `❌ [Contract Guard] src/services/mqttLogAdapter.ts is missing required export(s): ${missingExports.join(', ')}`
    );
    process.exit(1);
  }
  console.log(
    `✅ [Contract Guard] mqttLogAdapter.ts exports verified: ${requiredExports.join(', ')}.`
  );

  // Guard against regressions to the deprecated v1 per-device topics
  const legacyTopics = [
    'smarthome/cmd/light',
    'smarthome/cmd/door',
    'smarthome/state/',
    'smarthome/event/access',
  ];
  const srcFiles = [
    path.resolve(__dirname, '../src/hooks/useMqttCommand.ts'),
    path.resolve(__dirname, '../src/context/MqttContext.tsx'),
    path.resolve(__dirname, '../src/context/DeviceContext.tsx'),
    logAdapterPath,
  ];
  for (const file of srcFiles) {
    if (!fs.existsSync(file)) continue;
    const source = fs.readFileSync(file, 'utf8');
    const hit = legacyTopics.find((t) => source.includes(`'${t}`));
    if (hit) {
      console.error(
        `❌ [Contract Guard] ${path.basename(file)} still uses deprecated v1 topic '${hit}'. Use smarthome/cmd + smarthome/logs.`
      );
      process.exit(1);
    }
  }

  console.log('🎉 [Contract Guard] Contract validation passed successfully!');
  process.exit(0);
} catch (err) {
  console.error(`❌ [Contract Guard] Failed to validate contract: ${err.message}`);
  process.exit(1);
}
