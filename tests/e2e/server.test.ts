import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createConnection, type Connection } from "mysql2/promise";
import dotenv from "dotenv";

dotenv.config({ path: ".env.test" });

const granted = "mcp_review_granted";
const restricted = "mcp_review_restricted";
const connection = {
  host: process.env.MYSQL_HOST ?? "127.0.0.1",
  port: Number(process.env.MYSQL_PORT ?? "3306"),
  user: process.env.MYSQL_USER ?? "root",
  password: process.env.MYSQL_PASS ?? "root",
};

describe("built MySQL MCP server over stdio", () => {
  let db: Connection;
  const client = new Client({ name: "mysql-e2e", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../../dist/index.js", import.meta.url))],
    stderr: "ignore",
    env: {
      MYSQL_HOST: connection.host,
      MYSQL_PORT: String(connection.port),
      MYSQL_USER: connection.user,
      MYSQL_PASS: connection.password,
      MYSQL_DB: "",
      MYSQL_SSL: "false",
      ENABLE_LOGGING: "true",
      ENABLE_PII_REDACTION: "true",
      MULTI_DB_WRITE_MODE: "false",
      ALLOW_INSERT_OPERATION: "true",
      SCHEMA_INSERT_PERMISSIONS: granted + ":true",
      IS_REMOTE_MCP: "false",
      MYSQL_MAX_RESULT_ROWS: "1000",
    },
  });

  beforeAll(async () => {
    db = await createConnection(connection);
    for (const schema of [granted, restricted]) {
      await db.query("CREATE DATABASE IF NOT EXISTS " + schema);
      await db.query("CREATE TABLE IF NOT EXISTS " + schema + ".items (id INT, email VARCHAR(128))");
    }
    await client.connect(transport);
  }, 15000);

  afterAll(async () => {
    await client.close();
    await transport.close();
    if (db) {
      try {
        for (const schema of [granted, restricted]) {
          await db.query("DROP DATABASE IF EXISTS " + schema);
        }
      } finally {
        await db.end();
      }
    }
  });

  it("lists distinct resources for tables with the same name and filters their columns", async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((resource) => resource.uri);
    const grantedUri = "mysql://tables/" + granted + "/items";
    const restrictedUri = "mysql://tables/" + restricted + "/items";
    expect(uris).toEqual(expect.arrayContaining(["mysql://tables", grantedUri, restrictedUri]));

    const { contents: collection } = await client.readResource({ uri: "mysql://tables" });
    expect(JSON.parse(collection[0].text as string)).toEqual(expect.arrayContaining([
      { database: granted, name: "items", uri: grantedUri },
      { database: restricted, name: "items", uri: restrictedUri },
    ]));
    const { contents } = await client.readResource({ uri: grantedUri });
    expect(JSON.parse(contents[0].text as string)).toEqual([{ column_name: "id", data_type: "int" }]);
  });

  it("runs a read with diagnostics enabled and enforces per-schema write permissions", async () => {
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain("mysql_query");
    const query = (sql: string) => client.callTool({ name: "mysql_query", arguments: { sql } });
    const result = await query("SELECT 5 AS total");
    expect(result).toMatchObject({ isError: false });
    expect(result.content).toEqual(expect.arrayContaining([
      { type: "text", text: JSON.stringify([{ total: 5 }], null, 2) },
    ]));
    expect(await query("INSERT INTO " + granted + ".items (id) VALUES (1)")).toMatchObject({ isError: false });
    expect(await query("INSERT INTO " + restricted + ".items (id) VALUES (1)")).toMatchObject({ isError: true });
    expect(await query("   ")).toMatchObject({ isError: true });
  });
});
