import { describe, it, expect, afterEach, vi } from 'vitest';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { readCACertificate } from '../../src/config/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('readCACertificate', () => {
  const validCaPath = path.resolve(__dirname, '../fixtures/valid-ca.pem');
  const emptyFilePath = path.resolve(__dirname, '../fixtures/empty.pem');
  const nonExistentPath = '/path/to/nonexistent/ca.pem';

  it('should read valid PEM file and return Buffer', () => {
    const result = readCACertificate(validCaPath);

    expect(result).toBeInstanceOf(Buffer);
    expect(result.length).toBeGreaterThan(0);

    // Verify it contains certificate markers
    const content = result.toString('utf8');
    expect(content).toContain('-----BEGIN CERTIFICATE-----');
    expect(content).toContain('-----END CERTIFICATE-----');
  });

  it('should throw clear error for non-existent file', () => {
    expect(() => {
      readCACertificate(nonExistentPath);
    }).toThrow('CA certificate file not found');

    expect(() => {
      readCACertificate(nonExistentPath);
    }).toThrow(nonExistentPath);
  });

  it('should throw error for empty file', () => {
    expect(() => {
      readCACertificate(emptyFilePath);
    }).toThrow('CA certificate file is empty');

    expect(() => {
      readCACertificate(emptyFilePath);
    }).toThrow(emptyFilePath);
  });

  it('should handle relative paths', () => {
    // Get relative path from process.cwd() to the fixture
    const relativePath = path.relative(process.cwd(), validCaPath);

    const result = readCACertificate(relativePath);
    expect(result).toBeInstanceOf(Buffer);
    expect(result.length).toBeGreaterThan(0);
  });
});

describe("TLS defaults", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("verifies the certificate and server identity when TLS is enabled", async () => {
    vi.stubEnv("MYSQL_SSL", "true");
    vi.stubEnv("MYSQL_SSL_REJECT_UNAUTHORIZED", "");
    vi.resetModules();
    const { mcpConfig } = await import("../../src/config/index.js");
    expect(mcpConfig.mysql.ssl).toMatchObject({
      rejectUnauthorized: true,
      verifyIdentity: true,
    });
  });

  it("rejects clear-text authentication when TLS is off", async () => {
    vi.stubEnv("MYSQL_SSL", "false");
    vi.resetModules();
    const { mcpConfig } = await import("../../src/config/index.js");
    await expect(mcpConfig.mysql.authPlugins.mysql_clear_password()())
      .rejects.toThrow("requires verified TLS");
  });
});
