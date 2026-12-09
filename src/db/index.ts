import { performance } from "node:perf_hooks";
import type { Connection as StreamingConnection } from "mysql2";
import * as mysql2 from "mysql2/promise";
import { log } from "../utils/index.js";
import {
  mcpConfig as config,
  MYSQL_DISABLE_READ_ONLY_TRANSACTIONS,
  MYSQL_QUERY_TIMEOUT_MS,
  MYSQL_MAX_RESULT_ROWS,
  MYSQL_MAX_RESULT_BYTES,
  ENABLE_PII_REDACTION,
  PII_EXTRA_COLUMNS,
  PII_EXTRA_COLUMN_PATTERNS,
  PII_REDACT_JSON_STRINGS,
  PII_ALLOW_SELECT_STAR,
  PII_ALLOW_REFERENCES,
  PII_ALLOW_INTROSPECTION,
  PII_BLOCK_INTROSPECTION,
} from "../config/index.js";
import {
  redactPII,
  isPIIColumn,
  DEFAULT_PII_COLUMNS,
  filterIntrospectionRows,
  type FilterableIntrospectionKind,
} from "../security/redact.js";
import { parseSql, containsSelectStar, findPIIColumnReferences, isIntrospectionQuery } from "./utils.js";
import { authorizeWrite, assertReadStatement, type AuthorizedWrite } from "./statements.js";

const isTestEnvironment = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

function safeExit(code: number): void {
  if (!isTestEnvironment) process.exit(code);
}

let poolPromise: Promise<mysql2.Pool>;

function getPool(): Promise<mysql2.Pool> {
  poolPromise ??= Promise.resolve(mysql2.createPool(config.mysql));
  return poolPromise;
}

function failure(text: string) {
  return { content: [{ type: "text", text: "Error: " + text }], isError: true };
}

function success(text: string, duration: number) {
  return {
    content: [
      { type: "text", text },
      { type: "text", text: "Query execution time: " + duration.toFixed(2) + " ms" },
    ],
    isError: false,
  };
}

class QueryLimitError extends Error {}

function serializeResult(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(text) > MYSQL_MAX_RESULT_BYTES) {
    throw new QueryLimitError("Result exceeds MYSQL_MAX_RESULT_BYTES. Select fewer or smaller values.");
  }
  return text;
}

function statementTimeout(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "PROTOCOL_SEQUENCE_TIMEOUT";
}

// Parameterized reads used by the fixed metadata queries.
async function executeQuery<T>(sql: string, params: unknown[] = []): Promise<T> {
  const connection = await (await getPool()).getConnection();
  let reusable = true;
  try {
    const [rows] = await connection.execute({ sql, timeout: MYSQL_QUERY_TIMEOUT_MS }, params);
    if (Array.isArray(rows) && rows.length > MYSQL_MAX_RESULT_ROWS) {
      throw new QueryLimitError("Metadata result exceeds MYSQL_MAX_RESULT_ROWS");
    }
    return rows as T;
  } catch (error) {
    if (statementTimeout(error)) {
      reusable = false;
      connection.destroy();
    }
    throw error;
  } finally {
    if (reusable) connection.release();
  }
}

async function executeAuthorizedWrite<T>(sql: string, write: AuthorizedWrite): Promise<T> {
  const connection = await (await getPool()).getConnection();
  let reusable = true;
  try {
    await connection.query({ sql: "START TRANSACTION", timeout: MYSQL_QUERY_TIMEOUT_MS });
    const start = performance.now();
    const [result] = await connection.query<mysql2.ResultSetHeader>({
      sql, timeout: MYSQL_QUERY_TIMEOUT_MS,
    });
    const duration = performance.now() - start;
    const schema = "'" + write.schemas.join("', '") + "'";
    let text: string;
    switch (write.type) {
      case "insert":
        text = "Insert successful on schema " + schema + ". Affected rows: " + result.affectedRows + ", Last insert ID: " + result.insertId;
        break;
      case "update":
        text = "Update successful on schema " + schema + ". Affected rows: " + result.affectedRows + ", Changed rows: " + (result.changedRows || 0);
        break;
      case "delete":
        text = "Delete successful on schema " + schema + ". Affected rows: " + result.affectedRows;
        break;
      default:
        text = "DDL operation successful on schema " + schema + ".";
    }

    await connection.query({ sql: "COMMIT", timeout: MYSQL_QUERY_TIMEOUT_MS });
    return success(text, duration) as T;
  } catch (error) {
    try {
      if (statementTimeout(error)) throw error;
      await connection.query({ sql: "ROLLBACK", timeout: MYSQL_QUERY_TIMEOUT_MS });
    } catch {
      reusable = false;
      connection.destroy();
    }
    return failure("executing write operation: " + (error instanceof Error ? error.message : String(error))) as T;
  } finally {
    if (reusable) connection.release();
  }
}

async function executeWriteQuery<T>(sql: string): Promise<T> {
  try {
    const write = authorizeWrite(parseSingleStatement(sql), config.mysql.database);
    if (!write) throw new Error("Expected a supported write statement");
    return await executeAuthorizedWrite<T>(sql, write);
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error)) as T;
  }
}

function parseSingleStatement(sql: string) {
  const statements = parseSql(sql);
  if (statements.length !== 1 || !statements[0]?.type) {
    throw new Error("Exactly one SQL statement is required");
  }
  return statements[0];
}

function streamRows(connection: mysql2.PoolConnection, sql: string): Promise<unknown[]> {
  // mysql2 exposes the underlying callback connection on its promise wrapper.
  // Issuing a callback-free query emits rows instead of buffering the whole result.
  const streamingConnection = connection.connection as unknown as StreamingConnection;
  return new Promise((resolve, reject) => {
    const rows: unknown[] = [];
    let bytes = 0;
    const query = streamingConnection.query({ sql, timeout: MYSQL_QUERY_TIMEOUT_MS });
    query.on("result", (row: unknown) => {
      if (bytes > MYSQL_MAX_RESULT_BYTES) return;
      if (rows.length === MYSQL_MAX_RESULT_ROWS) {
        reject(new QueryLimitError("Result exceeds MYSQL_MAX_RESULT_ROWS. Select fewer rows."));
        return;
      }
      bytes += Buffer.byteLength(JSON.stringify(row, null, 2));
      if (bytes > MYSQL_MAX_RESULT_BYTES) {
        reject(new QueryLimitError("Result exceeds the configured byte or row limit. Select fewer or smaller values."));
        return;
      }
      rows.push(row);
    });
    query.on("error", reject);
    query.on("end", () => resolve(rows));
  });
}

const piiColumns = [...DEFAULT_PII_COLUMNS, ...PII_EXTRA_COLUMNS];
const isProtectedColumn = (column: string) => isPIIColumn(column, piiColumns, PII_EXTRA_COLUMN_PATTERNS);

async function executeReadOnlyQuery<T>(sql: string): Promise<T> {
  const statement = parseSingleStatement(sql);
  let write: AuthorizedWrite | null;
  try {
    write = authorizeWrite(statement, config.mysql.database);
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error)) as T;
  }
  if (write) return executeAuthorizedWrite(sql, write);
  assertReadStatement(statement);

  let filterKind: FilterableIntrospectionKind | undefined;
  if (ENABLE_PII_REDACTION) {
    if (!PII_ALLOW_SELECT_STAR && containsSelectStar([statement])) {
      return failure("SELECT * (and table.*) is not permitted while PII redaction is enabled. Project explicit columns or set PII_ALLOW_SELECT_STAR=true.") as T;
    }

    if (!PII_ALLOW_INTROSPECTION) {
      const { kind } = isIntrospectionQuery(sql, [statement]);
      switch (kind) {
        case "show_columns":
        case "describe":
        case "show_index":
          filterKind = kind;
          break;
      }
      if (kind && (PII_BLOCK_INTROSPECTION || (!filterKind && kind !== "show_passthrough"))) {
        return failure("SQL introspection (" + kind + ") is not permitted while PII redaction is enabled. Use the mysql://tables and mysql://tables/{schema}/{table} MCP resources, or set PII_ALLOW_INTROSPECTION=true to allow raw introspection.") as T;
      }
    }

    if (!PII_ALLOW_REFERENCES) {
      const hits = findPIIColumnReferences([statement], isProtectedColumn);
      if (hits.length) {
        const names = hits.map(({ table, column }) => table ? table + "." + column : column);
        return failure("query references redacted column(s): " + names.join(", ") + ". Choose different columns or set PII_ALLOW_REFERENCES=true.") as T;
      }
    }
  }

  const connection = await (await getPool()).getConnection();
  let reusable = true;
  let inTransaction = false;
  try {
    try {
      await connection.query({
        sql: "SET SESSION max_execution_time = " + MYSQL_QUERY_TIMEOUT_MS,
        timeout: MYSQL_QUERY_TIMEOUT_MS,
      });
    } catch (error) {
      // Some MySQL-compatible servers lack this variable. The driver deadline still applies.
      if ((error as { code?: string }).code !== "ER_UNKNOWN_SYSTEM_VARIABLE") throw error;
    }

    await connection.query({
      sql: MYSQL_DISABLE_READ_ONLY_TRANSACTIONS ? "START TRANSACTION" : "START TRANSACTION READ ONLY",
      timeout: MYSQL_QUERY_TIMEOUT_MS,
    });
    inTransaction = true;
    const start = performance.now();
    const rows = await streamRows(connection, sql);
    const duration = performance.now() - start;

    let payload: unknown = rows;
    if (filterKind) {
      payload = filterIntrospectionRows(rows, filterKind, isProtectedColumn);
      if (payload === null) {
        return failure("could not safely filter introspection result for kind '" + filterKind + "'. Use SHOW COLUMNS, DESCRIBE, or SHOW INDEX against a real table.") as T;
      }
    }

    if (ENABLE_PII_REDACTION) {
      payload = redactPII(payload, {
        extraColumns: PII_EXTRA_COLUMNS,
        columnPatterns: PII_EXTRA_COLUMN_PATTERNS,
        parseJsonStrings: PII_REDACT_JSON_STRINGS,
      });
    }
    return success(serializeResult(payload), duration) as T;
  } catch (error) {
    if (statementTimeout(error) || error instanceof QueryLimitError) {
      reusable = false;
      connection.destroy();
    }
    throw error;
  } finally {
    if (reusable) {
      try {
        if (inTransaction) await connection.query({ sql: "ROLLBACK", timeout: MYSQL_QUERY_TIMEOUT_MS });
        connection.release();
        log("info", "Read connection released");
      } catch {
        connection.destroy();
        log("error", "Discarded a MySQL connection after cleanup failed");
      }
    }
  }
}

export {
  isTestEnvironment,
  safeExit,
  executeQuery,
  getPool,
  executeWriteQuery,
  executeReadOnlyQuery,
  poolPromise,
};
