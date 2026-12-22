module.exports = {
  testEnvironment: 'node',
  // Match Node's synchronous ESM resolution for file-type and its dependencies.
  testEnvironmentOptions: { customExportConditions: ['node', 'node-addons', 'module-sync'] },
  transformIgnorePatterns: [
    '/node_modules/(?!(file-type|strtok3|token-types|@tokenizer/inflate|@borewit/text-codec|uint8array-extras)/)',
  ],
  setupFiles: ['<rootDir>/tests/setupEnv.js'],
  coveragePathIgnorePatterns: ['/node_modules/', '/dist/', '/prisma/'],
  testMatch: ['**/tests/**/*.test.{js,ts}'],
  testTimeout: 30000,
  verbose: true,
  collectCoverage: false,
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html', 'json-summary'],
  transform: {
    '^.+\\.js$': ['ts-jest', { tsconfig: { allowJs: true, module: 'CommonJS', target: 'ES2022', isolatedModules: true } }],
    '^.+\\.(ts|tsx)$': ['ts-jest', { tsconfig: 'tsconfig.jest.json' }],
  },
  moduleFileExtensions: ['ts', 'tsx', 'js', 'json'],
  // Collect coverage from source files
  collectCoverageFrom: [
    'src/**/*.{js,ts}',
    '!src/**/*.d.ts',
    '!src/**/*.test.{js,ts}',
    '!src/**/*.original.ts',
    '!src/**/*.rewrite.ts',
  ],
  // Coverage thresholds - enforces quality gate
  // Note: Integration tests may have lower coverage than unit tests
  // Adjust thresholds based on your testing strategy
  // CI-measured baseline; raise towards 70/60/65/70 as tests are added.
  coverageThreshold: {
    global: {
      branches: 41,
      functions: 55,
      lines: 65,
      statements: 65,
    },
  },
};
