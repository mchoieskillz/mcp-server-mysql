import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeQuery, executeReadOnlyQuery, executeWriteQuery } from "../../src/db/index.js";

const { connection } = vi.hoisted(() => {
  vi.stubEnv("MYSQL_DB", "test");
  vi.stubEnv("ALLOW_INSERT_OPERATION", "false");
  vi.stubEnv("ALLOW_UPDATE_OPERATION", "false");
  vi.stubEnv("ALLOW_DELETE_OPERATION", "false");
  vi.stubEnv("SCHEMA_INSERT_PERMISSIONS", "write_fixture:true");
  vi.stubEnv("MYSQL_MAX_RESULT_ROWS", "2");
  return {
    connection: {
      execute: vi.fn(),
      query: vi.fn(),
      connection: { query: vi.fn() },
      release: vi.fn(),
      destroy: vi.fn(),
    },
  };
});
vi.mock("mysql2/promise", () => ({
  createPool: () => ({ getConnection: async () => connection }),
}));

function stream(values: unknown[]) {
  connection.connection.query.mockImplementation(() => {
    const query = new EventEmitter();
    queueMicrotask(() => {
      for (const row of values) query.emit("result", row);
      query.emit("end");
    });
    return query;
  });
}

describe("Query Functions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    connection.query.mockResolvedValue([[], []]);
  });

  it("uses a prepared statement for internal queries", async () => {
    const rows = [{ id: 1 }];
    connection.execute.mockResolvedValue([rows, []]);
    await expect(executeQuery("SELECT id FROM test WHERE id = ?", [1])).resolves.toEqual(rows);
    expect(connection.execute).toHaveBeenCalledWith(
      expect.objectContaining({ sql: "SELECT id FROM test WHERE id = ?" }), [1],
    );
    expect(connection.release).toHaveBeenCalled();
  });

  it("rolls back read-only transactions and releases the connection", async () => {
    stream([{ id: 1 }]);
    await expect(executeReadOnlyQuery("SELECT id FROM test")).resolves.toMatchObject({ isError: false });
    expect(connection.query).toHaveBeenCalledWith(expect.objectContaining({ sql: "START TRANSACTION READ ONLY" }));
    expect(connection.query).toHaveBeenCalledWith(expect.objectContaining({ sql: "ROLLBACK" }));
    expect(connection.release).toHaveBeenCalledOnce();
  });

  it("destroys a connection when rollback fails", async () => {
    stream([]);
    connection.query.mockImplementation(async ({ sql }) => {
      if (sql === "ROLLBACK") throw new Error("Lost connection");
      return [[], []];
    });
    await executeReadOnlyQuery("SELECT id FROM test");
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(connection.release).not.toHaveBeenCalled();
  });

  it("stops collecting rows at the configured limit", async () => {
    stream([{ id: 1 }, { id: 2 }, { id: 3 }]);
    await expect(executeReadOnlyQuery("SELECT id FROM test")).rejects.toThrow("MYSQL_MAX_RESULT_ROWS");
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(connection.release).not.toHaveBeenCalled();
  });

  it.each([
    ["INSERT", "INSERT INTO test (id) VALUES (1)"],
    ["UPDATE", "UPDATE test SET id = 1"],
    ["DELETE", "DELETE FROM test WHERE id = 1"],
  ])("rejects disabled %s operations before using a connection", async (operation, sql) => {
    await expect(executeReadOnlyQuery(sql)).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining(operation + " operations are not allowed") }],
    });
    expect(connection.query).not.toHaveBeenCalled();
  });

  it("commits an authorized write and reports its result", async () => {
    connection.query
      .mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([{ affectedRows: 1, insertId: 2 }, []]);
    await expect(executeWriteQuery("INSERT INTO write_fixture.test (id) VALUES (2)"))
      .resolves.toMatchObject({
        isError: false,
        content: [expect.objectContaining({ text: expect.stringContaining("Insert successful") }), expect.any(Object)],
      });
    expect(connection.query).toHaveBeenCalledWith(expect.objectContaining({ sql: "COMMIT" }));
  });

  it("enforces the policy for direct write calls", async () => {
    await expect(executeWriteQuery("INSERT INTO test (id) VALUES (3)")).resolves.toMatchObject({ isError: true });
    expect(connection.query).not.toHaveBeenCalled();
  });
});
