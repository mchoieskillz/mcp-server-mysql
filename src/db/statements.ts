import type { ParsedStatement } from "./utils.js";
import { isWriteAllowed, type WritePermission } from "./permissions.js";

type Table = { db?: string | null; table?: string; as?: string | null };
type Assignment = { table?: string | null; db?: string | null };
type WritableStatement = {
  type: string;
  table?: Table[];
  from?: Table[];
  name?: Table[];
  set?: Assignment[];
  on_duplicate_update?: unknown;
  keyword?: string;
  view?: { db?: string | null; view?: string };
  expr?: Array<{ action?: string; resource?: string }>;
  with?: unknown;
};

const alterTableActions = new Set(["add", "drop", "modify", "change", "alter", "rename"]);

function resolveTable(reference: Assignment & { table?: string | null }, tables: Table[]): Table {
  const matches = tables.filter((target) => {
    if (reference.db && target.db !== reference.db) return false;
    return !reference.table || (target.as || target.table) === reference.table;
  });
  if (matches.length !== 1) {
    throw new Error("Could not resolve an unambiguous write target");
  }
  return matches[0];
}

function writeTargets(statement: WritableStatement): Table[] {
  switch (statement.type) {
    case "insert":
      return statement.table ?? [];
    case "update":
      return (statement.set ?? []).map((assignment) => resolveTable(assignment, statement.table ?? []));
    case "delete":
      return (statement.table ?? []).map((target) => resolveTable(target, statement.from ?? []));
    case "create":
      if (statement.keyword === "table") return statement.table ?? [];
      if (statement.keyword === "view" && statement.view?.view) {
        return [{ db: statement.view.db, table: statement.view.view }];
      }
      break;
    case "drop":
      if (statement.keyword === "table" || statement.keyword === "view") return statement.name ?? [];
      break;
    case "truncate":
      if (statement.keyword === "table") return statement.name ?? [];
      break;
    case "alter":
      if (statement.table?.length && statement.expr?.length && statement.expr.every(
        ({ action, resource }) => action && alterTableActions.has(action) &&
          (action !== "rename" || resource === "column" || resource === "index"),
      )) return statement.table;
      break;
  }
  throw new Error("This write statement is not supported");
}

export type AuthorizedWrite = {
  type: string;
  permission: WritePermission;
  schemas: string[];
};

export function authorizeWrite(ast: ParsedStatement, defaultSchema?: string): AuthorizedWrite | null {
  const statement = ast as unknown as WritableStatement;
  const { type } = statement;
  let permission: WritePermission;
  switch (type) {
    case "insert":
    case "update":
    case "delete":
      permission = type;
      break;
    case "alter":
    case "create":
    case "drop":
    case "truncate":
      permission = "ddl";
      break;
    default:
      return null;
  }

  const targets = writeTargets(statement);
  if (!targets.length) throw new Error("Could not resolve a write target");
  const schemas = new Set<string>();
  for (const target of targets) {
    const schema = target.db || defaultSchema;
    if (!target.table || !schema || (!target.db && statement.with)) {
      throw new Error("Could not resolve the schema of a write target");
    }
    schemas.add(schema);
  }

  const permissions: WritePermission[] = [permission];
  if (type === "insert" && statement.on_duplicate_update) permissions.push("update");
  for (const required of permissions) {
    for (const schema of schemas) {
      if (!isWriteAllowed(required, schema)) {
        const operation = required.toUpperCase();
        throw new Error(operation + " operations are not allowed for schema '" + schema + "'. Check SCHEMA_" + operation + "_PERMISSIONS.");
      }
    }
  }
  return { type, permission, schemas: [...schemas] };
}

function hasDisallowedReadClause(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const node = value as Record<string, unknown>;
  if (node.type === "select" && (node.locking_read || (node.into as { position?: string })?.position)) {
    return true;
  }
  return Object.values(node).some(hasDisallowedReadClause);
}

export function assertReadStatement(ast: ParsedStatement): void {
  const statement = ast as unknown as { type: string; expr?: ParsedStatement };
  switch (statement.type) {
    case "show":
    case "desc":
    case "describe":
      return;
    case "explain":
      if (statement.expr?.type !== "select") break;
      // EXPLAIN ANALYZE runs its underlying SELECT.
    case "select":
      if (hasDisallowedReadClause(statement)) {
        throw new Error("SELECT with a destination or locking clause is not supported");
      }
      return;
  }
  throw new Error("This SQL statement is not supported");
}
