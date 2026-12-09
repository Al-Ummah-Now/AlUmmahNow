/**
 * E2E Tests for Log Service
 *
 * Tests the HTTP API endpoints for receiving and storing logs
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { rm, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

const BASE_URL = 'http://localhost:3089';
const TEST_LOG_DIR = join(process.cwd(), 'logs-test');

describe('Log Service E2E Tests', () => {
  beforeAll(async () => {
    // Clean up test log directory
    if (existsSync(TEST_LOG_DIR)) {
      await rm(TEST_LOG_DIR, { recursive: true, force: true });
    }
    await mkdir(TEST_LOG_DIR, { recursive: true });
  });

  afterAll(async () => {
    // Clean up test log directory
    if (existsSync(TEST_LOG_DIR)) {
      await rm(TEST_LOG_DIR, { recursive: true, force: true });
    }
  });

  describe('GET /', () => {
    it('should serve OpenAPI docs and expose service information at /openapi.json', async () => {
      const docsResponse = await fetch(BASE_URL);
      expect(docsResponse.ok).toBe(true);
      expect(docsResponse.headers.get('content-type')).toContain('text/html');

      const specResponse = await fetch(`${BASE_URL}/openapi.json`);
      expect(specResponse.ok).toBe(true);

      const spec = await specResponse.json();
      expect(spec.info).toMatchObject({
        title: 'Al Ummah Now - Log Service API',
        version: '1.0.0',
      });
      expect(spec.paths).toHaveProperty('/health');
      expect(spec.paths).toHaveProperty('/log');
      expect(spec.paths).toHaveProperty('/log/batch');
      expect(spec.paths).toHaveProperty('/logs');
    });
  });

  describe('GET /health', () => {
    it('should return healthy status', async () => {
      const response = await fetch(`${BASE_URL}/health`);
      expect(response.ok).toBe(true);

      const data = await response.json();
      expect(data).toHaveProperty('status', 'healthy');
      expect(data).toHaveProperty('service', 'log-service');
      expect(data).toHaveProperty('logDirectory');
    });
  });

  describe('GET /logs', () => {
    it('should return list of log files', async () => {
      const response = await fetch(`${BASE_URL}/logs`);
      expect(response.ok).toBe(true);

      const data = await response.json();
      expect(data).toHaveProperty('logDirectory');
      expect(data).toHaveProperty('files');
      expect(Array.isArray(data.files)).toBe(true);
    });
  });

  it('rejects unsupported log names and levels in both ingestion routes', async () => {
    const log = { app: 'Audit Logs', level: 'info', message: 'Test' };
    for (const entry of [log, { ...log, app: 'audit-logs', level: 'notice' }]) {
      for (const [path, body] of [['/log', entry], ['/log/batch', { logs: [entry] }]] as const) {
        const response = await fetch(BASE_URL + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(400);
      }
    }
  });

  it('validates filters on file, snapshot and streaming reads', async () => {
    for (const path of [
      '/logs/log-record-test?lines=0',
      '/logs/stream?tail=maybe',
      '/logs/stream/realtime?level=notice',
    ]) {
      const response = await fetch(BASE_URL + path);
      expect(response.status).toBe(400);
    }
  });

  it('preserves a multiline message in one log record', async () => {
    const app = 'log-record-test';
    const response = await fetch(BASE_URL + '/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app, level: 'info', message: 'first line\nsecond line' }),
    });
    expect(response.status).toBe(200);
    const read = await fetch(BASE_URL + '/logs/' + app + '?lines=1&tail=true');
    const { lines } = await read.json();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/\[INFO\] first line\\nsecond line$/);
  });

  describe('POST /log', () => {
    it('should accept and save a log message', async () => {
      const logEntry = {
        app: 'test-e2e-app',
        level: 'info',
        message: 'Test log message',
        data: { test: 'data', timestamp: Date.now() },
      };

      const response = await fetch(`${BASE_URL}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(logEntry),
      });

      expect(response.ok).toBe(true);

      const result = await response.json();
      expect(result).toHaveProperty('success', true);

      // Wait a bit for file write
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify log file was created
      const logsResponse = await fetch(`${BASE_URL}/logs`);
      const logsData = await logsResponse.json();
      expect(logsData.files).toContain('test-e2e-app.log');
    });

    it('should handle debug level logs', async () => {
      const logEntry = {
        app: 'test-debug-app',
        level: 'debug',
        message: 'Debug message',
      };

      const response = await fetch(`${BASE_URL}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(logEntry),
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result).toHaveProperty('success', true);
    });

    it('should handle warn level logs', async () => {
      const logEntry = {
        app: 'test-warn-app',
        level: 'warn',
        message: 'Warning message',
        data: { warningCode: 'W001' },
      };

      const response = await fetch(`${BASE_URL}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(logEntry),
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result).toHaveProperty('success', true);
    });

    it('should handle error level logs', async () => {
      const logEntry = {
        app: 'test-error-app',
        level: 'error',
        message: 'Error occurred',
        data: {
          error: 'Something went wrong',
          stack: 'Error stack trace',
        },
      };

      const response = await fetch(`${BASE_URL}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(logEntry),
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result).toHaveProperty('success', true);
    });

    it('should reject log without required fields', async () => {
      const invalidLog = {
        app: 'test-app',
        // missing level and message
      };

      const response = await fetch(`${BASE_URL}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(invalidLog),
      });

      expect(response.status).toBe(400);

      const result = await response.json();
      expect(result).toHaveProperty('success', false);
      expect(Array.isArray(result.errors)).toBe(true);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('should handle log without data field', async () => {
      const logEntry = {
        app: 'test-no-data-app',
        level: 'info',
        message: 'Message without data',
      };

      const response = await fetch(`${BASE_URL}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(logEntry),
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result).toHaveProperty('success', true);
    });

    it('should handle complex nested data objects', async () => {
      const logEntry = {
        app: 'test-complex-app',
        level: 'info',
        message: 'Complex data test',
        data: {
          user: { id: 123, name: 'Test User' },
          metadata: { timestamp: Date.now(), version: '1.0.0' },
          nested: { deeply: { nested: { value: 'test' } } },
        },
      };

      const response = await fetch(`${BASE_URL}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(logEntry),
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result).toHaveProperty('success', true);
    });
  });

  describe('POST /log/batch', () => {
    it('should accept and save multiple log messages', async () => {
      const batchLogs = {
        logs: [
          {
            app: 'batch-test-app',
            level: 'info',
            message: 'First log',
            data: { index: 1 },
          },
          {
            app: 'batch-test-app',
            level: 'debug',
            message: 'Second log',
            data: { index: 2 },
          },
          {
            app: 'batch-test-app',
            level: 'error',
            message: 'Third log',
            data: { index: 3 },
          },
        ],
      };

      const response = await fetch(`${BASE_URL}/log/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batchLogs),
      });

      expect(response.ok).toBe(true);

      const result = await response.json();
      expect(result).toHaveProperty('success', true);
      expect(result).toHaveProperty('logsWritten', 3);
    });

    it('should handle multiple apps in batch', async () => {
      const batchLogs = {
        logs: [
          {
            app: 'app-one',
            level: 'info',
            message: 'Log from app one',
          },
          {
            app: 'app-two',
            level: 'info',
            message: 'Log from app two',
          },
          {
            app: 'app-one',
            level: 'warn',
            message: 'Another log from app one',
          },
        ],
      };

      const response = await fetch(`${BASE_URL}/log/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batchLogs),
      });

      expect(response.ok).toBe(true);

      const result = await response.json();
      expect(result).toHaveProperty('success', true);
      expect(result).toHaveProperty('logsWritten', 3);
    });

    it('should reject batch without logs array', async () => {
      const invalidBatch = {
        notLogs: [],
      };

      const response = await fetch(`${BASE_URL}/log/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(invalidBatch),
      });

      expect(response.status).toBe(400);

      const result = await response.json();
      expect(result).toHaveProperty('success', false);
      expect(Array.isArray(result.errors)).toBe(true);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('should reject batch containing invalid log entries', async () => {
      const batchLogs = {
        logs: [
          {
            app: 'valid-app',
            level: 'info',
            message: 'Valid log',
          },
          {
            // Missing required fields
            app: 'invalid-app',
          },
          {
            app: 'another-valid-app',
            level: 'info',
            message: 'Another valid log',
          },
        ],
      };

      const response = await fetch(`${BASE_URL}/log/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batchLogs),
      });

      expect(response.status).toBe(400);

      const result = await response.json();
      expect(result).toHaveProperty('success', false);
      expect(Array.isArray(result.errors)).toBe(true);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('should reject empty batch', async () => {
      const batchLogs = {
        logs: [],
      };

      const response = await fetch(`${BASE_URL}/log/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batchLogs),
      });

      expect(response.status).toBe(400);

      const result = await response.json();
      expect(result).toHaveProperty('success', false);
      expect(Array.isArray(result.errors)).toBe(true);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  describe('CORS Headers', () => {
    it('should include CORS headers in responses', async () => {
      const response = await fetch(`${BASE_URL}/health`);

      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(response.headers.get('Access-Control-Allow-Methods')).toContain('GET');
      expect(response.headers.get('Access-Control-Allow-Methods')).toContain('POST');
    });

    it('should handle OPTIONS preflight requests', async () => {
      const response = await fetch(`${BASE_URL}/log`, {
        method: 'OPTIONS',
      });

      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(response.headers.get('Access-Control-Allow-Headers')).toContain('Content-Type');
    });
  });

  describe('Concurrent Logging', () => {
    it('should handle concurrent log requests', async () => {
      const promises = Array.from({ length: 10 }, (_, i) =>
        fetch(`${BASE_URL}/log`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            app: 'concurrent-test',
            level: 'info',
            message: `Concurrent log ${i}`,
            data: { index: i },
          }),
        })
      );

      const responses = await Promise.all(promises);

      // All requests should succeed
      responses.forEach((response) => {
        expect(response.ok).toBe(true);
      });

      const results = await Promise.all(responses.map((r) => r.json()));
      results.forEach((result) => {
        expect(result).toHaveProperty('success', true);
      });
    });
  });
});
