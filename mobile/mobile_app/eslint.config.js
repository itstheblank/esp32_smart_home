// ESLint Flat Config (v9) — Expo SDK 58 + TypeScript/TSX scanning
// Uses eslint-config-expo's flat preset so **/*.ts and **/*.tsx under src/
// are linted with @typescript-eslint parser + rules.
const expoFlat = require('eslint-config-expo/flat');

module.exports = [
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      '.expo/**',
      'android/**',
      'ios/**',
      'web-build/**',
      'coverage/**',
      '.claude/**',
    ],
  },
  ...expoFlat,
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^[A-Z]', caughtErrorsIgnorePattern: '^_' },
      ],
      // eslint-plugin-react-hooks v7 ships opinionated new rules that flag the
      // idiomatic lazy-ref pattern (useRef(new Animated.Value()).current) and
      // legitimate external-system sync effects used across this RN codebase.
      // Keep the classic recommended hooks rules; disable the v7-only additions.
      'react-hooks/refs': 'off',
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/immutability': 'off',
    },
  },
  // CommonJS files (contract guard script runs in Node)
  {
    files: ['scripts/**/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        __dirname: 'readonly',
        require: 'readonly',
        module: 'readonly',
        process: 'readonly',
      },
    },
  },
  // Architecture guardrail: UI/application layers must not import the MQTT
  // client directly — they go through context/hooks/services instead.
  // The single owner of the broker connection (src/context/MqttContext.tsx)
  // is explicitly allowed below.
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['paho-mqtt', 'paho-mqtt/*'],
              message:
                'LỖI VI PHẠM KIẾN TRÚC: Không được gọi trực tiếp client MQTT (paho-mqtt) — hãy đi qua MqttContext / useMqttCommand.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/context/MqttContext.tsx'],
    rules: {
      // MqttContext is the single owner of the broker connection.
      'no-restricted-imports': 'off',
    },
  },
];
