#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { log } from "./src/utils/index.js";
import type { TableRow, ColumnRow } from "./src/types/index.js";
import {
  isMultiDbMode,
  mcpConfig as config,
  MCP_VERSION as version,
  IS_REMOTE_MCP,
  REMOTE_SECRET_KEY,
  PORT,
  REMOTE_HOST,
  REMOTE_ALLOWED_HOSTS,
  REMOTE_ALLOWED_ORIGINS,
  MYSQL_MAX_RESULT_ROWS,
  MYSQL_MAX_RESULT_BYTES,
  ENABLE_PII_REDACTION,
  PII_EXTRA_COLUMNS,
  PII_EXTRA_COLUMN_PATTERNS,
} from "./src/config/index.js";
import { isPIIColumn, DEFAULT_PII_COLUMNS } from "./src/security/redact.js";
import {
  safeExit,
  getPool,
  executeQuery,
  executeReadOnlyQuery,
  poolPromise,
} from "./src/db/index.js";

import express, { Request, Response } from "express";
import { fileURLToPath } from 'url';
import { readFileSync, realpathSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttpsServer } from "node:https";
import { hasWritePermissions, writePermissions, type WritePermission } from "./src/db/permissions.js";


log("info", `Starting MySQL MCP server v${version}...`);

const operations = (Object.keys(writePermissions) as WritePermission[])
  .filter(hasWritePermissions)
  .map((operation) => operation.toUpperCase());
const isReadOnly = operations.length === 0;
const toolDescription = [
  "[MySQL MCP Server v" + version + "] Run SQL queries against MySQL",
  isMultiDbMode ? "(Multi-DB mode)" : "",
  isReadOnly ? "(READ-ONLY)" : "(READ and permitted " + operations.join(", ") + " operations)",
].filter(Boolean).join(" ");

const tablesUri = "mysql://tables";
const metadataSchemas = "('information_schema', 'mysql', 'performance_schema', 'sys')";
const tableListSql = "SELECT TABLE_NAME AS name, TABLE_SCHEMA AS `database`, TABLE_COMMENT AS description " +
  "FROM information_schema.tables WHERE TABLE_SCHEMA NOT IN " + metadataSchemas +
  " ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT " + (MYSQL_MAX_RESULT_ROWS + 1);
const columnListSql = "SELECT COLUMN_NAME AS column_name, DATA_TYPE AS data_type " +
  "FROM information_schema.columns WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? " +
  "AND TABLE_SCHEMA NOT IN " + metadataSchemas + " ORDER BY ORDINAL_POSITION LIMIT " + (MYSQL_MAX_RESULT_ROWS + 1);
const listTables = () => executeQuery<TableRow[]>(tableListSql);
const tableUri = (schema: string, table: string) =>
  tablesUri + "/" + encodeURIComponent(schema) + "/" + encodeURIComponent(table);

function serializeResource(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(text) > MYSQL_MAX_RESULT_BYTES) {
    throw new Error("Resource exceeds MYSQL_MAX_RESULT_BYTES");
  }
  return text;
}

// @INFO: Add debug logging for configuration
log(
  "info",
  "MySQL Configuration:",
  JSON.stringify(
    {
      ...(process.env.MYSQL_SOCKET_PATH
        ? {
            socketPath: process.env.MYSQL_SOCKET_PATH,
            connectionType: "Unix Socket",
          }
        : {
            host: process.env.MYSQL_HOST || "127.0.0.1",
            port: process.env.MYSQL_PORT || "3306",
            connectionType: "TCP/IP",
          }),
      user: config.mysql.user,
      password: config.mysql.password ? "******" : "not set",
      database: config.mysql.database || "MULTI_DB_MODE",
      ssl: process.env.MYSQL_SSL === "true" ? "enabled" : "disabled",
      sslCA: process.env.MYSQL_SSL_CA || "not set",
      sslCert: process.env.MYSQL_SSL_CERT || "not set",
      sslKey: process.env.MYSQL_SSL_KEY || "not set",
      multiDbMode: isMultiDbMode ? "enabled" : "disabled",
    },
    null,
    2,
  ),
);

// Define configuration schema
export const configSchema = z.object({
  debug: z.boolean().default(false).describe("Enable debug logging"),
});

// Export the default function that creates and returns the MCP server
export default function createMcpServer(options: {
  sessionId?: string;
  config: z.infer<typeof configSchema>;
}) {
  if (options.config.debug) log("info", "Creating MCP server", options.sessionId ?? "");

  const server = new Server(
    {
      name: "MySQL MCP Server",
      version,
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    },
  );

  // Register request handlers for resources
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    try {
      log("info", "Handling ListResourcesRequest");
      const tables = await listTables();
      // Create resources for each table
      const resources = tables.map((table) => ({
        uri: tableUri(table.database, table.name),
        name: table.name,
        title: `${table.database}.${table.name}`,
        description:
          table.description ||
          `Table ${table.name} in database ${table.database}`,
        mimeType: "application/json",
      }));

      // Add a resource for the list of tables
      resources.push({
        uri: tablesUri,
        name: "Tables",
        title: "MySQL Tables",
        description: "List of all MySQL tables",
        mimeType: "application/json",
      });

      serializeResource(resources);
      return { resources };
    } catch (error) {
      log("error", "Error in ListResourcesRequest handler:", error);
      throw error;
    }
  });

  // Register request handler for reading resources
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    try {
      log("info", "Handling ReadResourceRequest:", request.params.uri);

      const uri = request.params.uri;
      if (uri === tablesUri || uri === tablesUri + "/") {
        const tables = (await listTables()).map(({ database, name }) => ({
          database, name, uri: tableUri(database, name),
        }));
        return { contents: [{ uri, mimeType: "application/json", text: serializeResource(tables) }] };
      }

      const match = /^mysql:\/\/tables\/([^/?#]+)(?:\/([^/?#]+))?$/.exec(uri);
      if (!match || (!match[2] && !config.mysql.database)) {
        throw new Error("Expected mysql://tables/{schema}/{table}");
      }
      const schema = match[2] ? decodeURIComponent(match[1]) : config.mysql.database;
      const tableName = decodeURIComponent(match[2] ?? match[1]);
      const results = await executeQuery<ColumnRow[]>(columnListSql, [schema, tableName]);

      // When PII redaction is enabled, hide PII column names from the schema
      // response so the LLM never learns they exist and won't generate SQL
      // referencing them. Combined with the SELECT * guard in executeReadOnlyQuery,
      // this gives end-to-end protection: the LLM only ever sees safe columns
      // and is forced to project them explicitly.
      const piiColumnList = [...DEFAULT_PII_COLUMNS, ...PII_EXTRA_COLUMNS];
      const filtered = ENABLE_PII_REDACTION
        ? results.filter(
            (col) =>
              !isPIIColumn(col.column_name, piiColumnList, PII_EXTRA_COLUMN_PATTERNS),
          )
        : results;

      if (ENABLE_PII_REDACTION && filtered.length !== results.length) {
        log(
          "info",
          `[redact] hid ${results.length - filtered.length} PII column(s) from schema for table "${tableName}"`,
        );
      }

      return {
        contents: [
          {
            uri: request.params.uri,
            mimeType: "application/json",
            text: serializeResource(filtered),
          },
        ],
      };
    } catch (error) {
      log("error", "Error in ReadResourceRequest handler:", error);
      throw error;
    }
  });

  // Register handler for tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      log("info", "Handling CallToolRequest:", request.params.name);
      if (request.params.name !== "mysql_query") {
        throw new Error(`Unknown tool: ${request.params.name}`);
      }

      const sqlInput = z.object({ sql: z.string().trim().min(1) }).safeParse(request.params.arguments);
      if (!sqlInput.success) throw new Error("sql must be a non-empty string");
      const { sql } = sqlInput.data;
      return await executeReadOnlyQuery(sql);
    } catch (err) {
      const error = err as Error;
      log("error", "The SQL tool request failed");
      return {
        content: [{
          type: "text",
          text: `Error: ${error.message}`
        }],
        isError: true
      };
    }
  });

  // Register handler for listing tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    log("info", "Handling ListToolsRequest");

    const toolsResponse = {
      tools: [
        {
          name: "mysql_query",
          description: toolDescription,
          inputSchema: {
            type: "object",
            properties: {
              sql: {
                type: "string",
                description: "The SQL query to execute",
              },
            },
            required: ["sql"],
          },
          annotations: {
            readOnlyHint: isReadOnly,
            idempotentHint: isReadOnly,
            destructiveHint: !isReadOnly,
            openWorldHint: false,
            title: "MySQL Query",
          },
        },
      ],
    };

    log(
      "info",
      "ListToolsRequest response:",
      JSON.stringify(toolsResponse, null, 2),
    );
    return toolsResponse;
  });

  return server;
}

async function initializeStandalone(): Promise<void> {
  const pool = await getPool();
  const connection = await pool.getConnection();
  connection.release();
  log("info", "Database connection test successful");

  const shutdown = async () => {
    try {
      if (poolPromise) await (await poolPromise).end();
      safeExit(0);
    } catch (error) {
      console.error("Failed to close MySQL pool:", error);
      safeExit(1);
    }
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("uncaughtException", (error) => {
    console.error("Uncaught exception:", error);
    safeExit(1);
  });
  process.once("unhandledRejection", (reason) => {
    console.error("Unhandled rejection:", reason);
    safeExit(1);
  });
}

function startHttpServer(): void {
  const address = REMOTE_HOST.includes(":") ? "[" + REMOTE_HOST + "]" : REMOTE_HOST;
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(REMOTE_HOST);
  const cert = process.env.REMOTE_TLS_CERT;
  const key = process.env.REMOTE_TLS_KEY;
  if (Boolean(cert) !== Boolean(key) || (!loopback && (!cert || !key))) {
    throw new Error("Remote HTTP requires REMOTE_TLS_CERT and REMOTE_TLS_KEY for non-loopback bindings");
  }

  const hosts = new Set(REMOTE_ALLOWED_HOSTS);
  for (const hostname of loopback ? [address, "localhost"] : [address]) {
    hosts.add(hostname.toLowerCase());
    hosts.add(hostname.toLowerCase() + ":" + PORT);
  }
  const app = express();
  app.disable("x-powered-by");
  const secretDigest = createHash("sha256").update(REMOTE_SECRET_KEY).digest();
  app.use("/mcp", (req, res, next) => {
    const origin = req.get("Origin");
    if (!hosts.has((req.get("Host") ?? "").toLowerCase()) ||
        (origin !== undefined && !REMOTE_ALLOWED_ORIGINS.has(origin))) {
      res.status(403).end();
      return;
    }

    const token = /^Bearer ([^\s,]+)$/i.exec(req.get("Authorization") ?? "")?.[1];
    if (!token || !timingSafeEqual(createHash("sha256").update(token).digest(), secretDigest)) {
      res.set("WWW-Authenticate", "Bearer").status(401).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Missing or invalid Authorization header" },
        id: null,
      });
      return;
    }
    next();
  });

  app.post("/mcp", express.json(), async (req: Request, res: Response) => {
    const server = createMcpServer({ config: { debug: false } });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.once("close", () => {
      void server.close().catch(() => log("error", "Failed to close MCP request"));
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      log("error", "Error handling MCP request");
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Error handling MCP request" },
          id: null,
        });
      }
    }
  });

  app.all("/mcp", (_req, res) => {
    res.set("Allow", "POST").status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    });
  });

  const onListen = () => log("info", "MCP HTTP server listening on " + address + ":" + PORT);
  if (cert && key) {
    createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, app).listen(PORT, REMOTE_HOST, onListen);
  } else {
    const listener = app.listen(PORT, REMOTE_HOST, onListen);
    listener.once("error", (error) => {
      console.error("MCP HTTP listener failed:", error);
      safeExit(1);
    });
  }
}

/**
* Checks if the current module is the main module (the entry point of the application).
* This function works for both ES Modules (ESM) and CommonJS.
* @returns {boolean} - True if the module is the main module, false otherwise.
*/
const isMainModule = () => {
  // 1. Standard check for CommonJS
  // `require.main` refers to the application's entry point module.
  // If it's the same as the current `module`, this file was executed directly.
  if (typeof require !== 'undefined' && require.main === module) {
    return true;
  }
  // 2. Check for ES Modules (ESM)
  // `import.meta.url` provides the file URL of the current module.
  // `process.argv[1]` provides the path of the executed script.
  if (typeof import.meta !== 'undefined' && import.meta.url && process.argv[1]) {
    // Convert the `import.meta.url` (e.g., 'file:///path/to/file.js') to a system-standard absolute path.
    const currentModulePath = fileURLToPath(import.meta.url);
    // Resolve `process.argv[1]` (which can be a relative path) to a standard absolute path.
    const mainScriptPath = realpathSync(process.argv[1]);
    // Compare the two standardized absolute paths.
    return currentModulePath === mainScriptPath;
  }
  // Fallback if neither of the above conditions are met.
  return false;
}

if (isMainModule()) {
  void (async () => {
    try {
      if (IS_REMOTE_MCP && (!REMOTE_SECRET_KEY || /[\s,]/.test(REMOTE_SECRET_KEY))) {
        throw new Error("REMOTE_SECRET_KEY must be a non-empty Bearer token when IS_REMOTE_MCP=true");
      }
      await initializeStandalone();
      if (IS_REMOTE_MCP) {
        startHttpServer();
      } else {
        const server = createMcpServer({ config: { debug: false } });
        await server.connect(new StdioServerTransport());
        log("info", "MCP server listening on stdio");
      }
    } catch (error) {
      console.error("MCP server startup failed:", error);
      safeExit(1);
    }
  })();
}
