import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/nodstep_test',
      MODEL_PROVIDER: 'mock',
      APP_URL: 'http://localhost:3000',
      MAIL_FROM: 'Nodstep <ai@acme.test>',
      COMPANY_EMAIL_DOMAINS: 'acme.test',
      TRUSTED_AUTHSERV_ID: 'mx.acme.test',
      CONNECTOR_SECRET_KEY: 'test-only-connector-secret-key',
      // Most tests set a company up without the setup code; the setup tests turn it on.
      SETUP_CODE: 'off',
      // Most tests follow email to customers; the outside-email tests turn it off.
      OUTSIDE_EMAIL: 'on',
      // Setup codes made during tests go to a scratch directory, not the project.
      DATA_DIR: join(tmpdir(), 'nodstep-test-data'),
    },
  },
});
