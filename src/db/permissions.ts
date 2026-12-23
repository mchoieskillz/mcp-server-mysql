import {
  ALLOW_DELETE_OPERATION,
  ALLOW_DDL_OPERATION,
  ALLOW_INSERT_OPERATION,
  ALLOW_UPDATE_OPERATION,
  SCHEMA_DELETE_PERMISSIONS,
  SCHEMA_DDL_PERMISSIONS,
  SCHEMA_INSERT_PERMISSIONS,
  SCHEMA_UPDATE_PERMISSIONS,
  isMultiDbMode,
} from "../config/index.js";

const allowGlobalWrites = !isMultiDbMode || process.env.MULTI_DB_WRITE_MODE === "true";

export const writePermissions = {
  insert: [SCHEMA_INSERT_PERMISSIONS, ALLOW_INSERT_OPERATION],
  update: [SCHEMA_UPDATE_PERMISSIONS, ALLOW_UPDATE_OPERATION],
  delete: [SCHEMA_DELETE_PERMISSIONS, ALLOW_DELETE_OPERATION],
  ddl: [SCHEMA_DDL_PERMISSIONS, ALLOW_DDL_OPERATION],
} as const;

export type WritePermission = keyof typeof writePermissions;

export function isWriteAllowed(permission: WritePermission, schema: string): boolean {
  const [overrides, globallyAllowed] = writePermissions[permission];
  // A deny also applies when server settings make schema names case-insensitive.
  if (Object.entries(overrides).some(([name, allowed]) =>
    !allowed && name.toLowerCase() === schema.toLowerCase(),
  )) return false;
  return Object.hasOwn(overrides, schema) ? overrides[schema] : allowGlobalWrites && globallyAllowed;
}

export function hasWritePermissions(permission: WritePermission): boolean {
  const [overrides, globallyAllowed] = writePermissions[permission];
  return Object.values(overrides).some(Boolean) || (allowGlobalWrites && globallyAllowed);
}
