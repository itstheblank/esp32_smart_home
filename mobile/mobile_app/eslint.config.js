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
  // Architecture guardrail: UI/application layers must not talk to the secure
  // secret store directly — they go through secureStorage.ts / ServerApiContext.
  // secureStorage.ts is the single owner; __tests__ may import the bridge to mock it.
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['expo-secure-store'],
              message:
                'LỖI VI PHẠM KIẾN TRÚC: Không được gọi trực tiếp expo-secure-store — hãy đi qua secureStorage.ts / ServerApiContext.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/services/secureStorage.ts', 'src/**/__tests__/**'],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
];
