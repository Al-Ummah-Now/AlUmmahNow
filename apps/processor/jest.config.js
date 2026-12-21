module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    '!src/**/__tests__/**',
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html'],
  moduleNameMapper: {
    '^@al-ummah/shared-types$': '<rootDir>/../../packages/shared-types/src/index.ts',
    '^@al-ummah/shared-types/analytics-lake$': '<rootDir>/../../packages/shared-types/src/analytics-lake.ts',
    '^@al-ummah/shared-types/error-trail$': '<rootDir>/../../packages/shared-types/src/error-reporting/trail.ts',
    '^@al-ummah/tenancy$': '<rootDir>/../../packages/tenancy/src/index.ts',
    '^@al-ummah/tenancy/worker$': '<rootDir>/../../packages/tenancy/src/worker/index.ts',
    '^@al-ummah/logger$': '<rootDir>/../../packages/logger/src/index.ts',
    '^@al-ummah/tenancy$': '<rootDir>/../../packages/tenancy/src/index.ts',
    // the logger's sources import siblings as './x.js' (ESM output); jest loads the .ts
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transformIgnorePatterns: [
    'node_modules/(?!(@al-ummah)/)',
  ],
};