// Lint for two things only. The logging policy (docs/operations/logging.md): production code
// logs through the logger (src/lib/logger.ts), never console.log/info/debug. And no import() of our
// own code: it only slows the start of an instance (docs/operations/page-speed.md).
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['node_modules/**', 'dist/**', '.wrangler/**', 'worker-configuration.d.ts', 'test/**', 'scripts/**', '**/*.spec.ts', '**/*.test.ts', '**/__tests__/**'],
  },
  {
    files: ['src/**/*.ts'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: {
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'no-restricted-syntax': ['error', {
        selector: 'ImportExpression:not([source.value=/\\.txt$/])',
        message: 'Import it at the top of the file. The Worker is one file, so import() delays nothing and makes the start of every instance slower. Data goes into a .txt file, which may be loaded this way.',
      }],
    },
  },
);
