/**
 * MQTT Contract Validator for Mobile App
 * Verifies that docs/contracts/mqtt-contract.json (v2.0.0) satisfies all wire
 * invariants and that mobile_app/src contains zero regressions to deprecated v1 topics.
 */
const fs = require('fs');
const path = require('path');

const contractPath = path.resolve(__dirname, '../../../docs/contracts/mqtt-contract.json');
const srcRoot = path.resolve(__dirname, '../src');

console.log('🔍 [Contract Guard] Checking MQTT Contract v2.0.0 consistency...');

if (!fs.existsSync(contractPath)) {
  console.error(`❌ [Contract Guard] Contract file not found at: ${contractPath}`);
  process.exit(1);
}

function walkSourceFiles(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, files);
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

try {
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  if (contract.version !== '2.0.0') {
    console.error(`❌ [Contract Guard] Expected contract version 2.0.0, found ${contract.version}`);
    process.exit(1);
  }
  console.log(`✅ [Contract Guard] Loaded contract version ${contract.version}`);

  const topics = contract.topics || [];
  const cmdTopic = topics.find((t) => t.topic === 'smarthome/cmd');
  const logsTopic = topics.find((t) => t.topic === 'smarthome/logs');

  if (!cmdTopic || !logsTopic || topics.length !== 2) {
    console.error('❌ [Contract Guard] Contract must define exactly smarthome/cmd and smarthome/logs.');
    process.exit(1);
  }
  if (cmdTopic.retain !== false || logsTopic.retain !== false) {
    console.error('❌ [Contract Guard] Both smarthome/cmd and smarthome/logs must have retain=false.');
    process.exit(1);
  }
  if (cmdTopic.maxPayloadBytes !== 160 || logsTopic.maxPayloadBytes !== 192) {
    console.error('❌ [Contract Guard] Expected maxPayloadBytes 160 (cmd) and 192 (logs).');
    process.exit(1);
  }
  if (!logsTopic.rfid || logsTopic.rfid.tagLenUnit !== 'bytes') {
    console.error('❌ [Contract Guard] RFID contract must specify tagLenUnit="bytes".');
    process.exit(1);
  }
  console.log('✅ [Contract Guard] Contract v2.0.0 topics, retain flags, byte bounds, and RFID schema verified.');

  // Guard against regressions to deprecated v1 per-device topics anywhere in mobile_app/src
  const legacyTopics = [
    'smarthome/cmd/light',
    'smarthome/cmd/door',
    'smarthome/state/',
    'smarthome/event/access',
  ];

  const sourceFiles = walkSourceFiles(srcRoot);
  for (const file of sourceFiles) {
    const source = fs.readFileSync(file, 'utf8');
    const hit = legacyTopics.find((t) => source.includes(`'${t}`) || source.includes(`"${t}`));
    if (hit) {
      const rel = path.relative(srcRoot, file);
      console.error(
        `❌ [Contract Guard] ${rel} references deprecated v1 topic '${hit}'. Use smarthome/cmd + smarthome/logs.`
      );
      process.exit(1);
    }
  }

  console.log(`✅ [Contract Guard] Scanned ${sourceFiles.length} source files — 0 deprecated v1 topic references.`);
  console.log('🎉 [Contract Guard] Contract validation passed successfully!');
  process.exit(0);
} catch (err) {
  console.error(`❌ [Contract Guard] Failed to validate contract: ${err.message}`);
  process.exit(1);
}
