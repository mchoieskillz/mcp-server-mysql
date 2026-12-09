import { SchemaPermissions } from "../types/index.js";
type LogType = "info" | "error";

// @INFO: Enable logging if ENABLE_LOGGING is true
const ENABLE_LOGGING =
  process.env.ENABLE_LOGGING === "true" || process.env.ENABLE_LOGGING === "1";

export function log(type: LogType = "info", ...args: any[]): void {
  if (!ENABLE_LOGGING) return;

  console.error(type === "error" ? "[error]" : "[info]", ...args);
}

// Function to parse schema-specific permissions from environment variables
export function parseSchemaPermissions(
  permissionsString?: string,
): SchemaPermissions {
  const permissions: SchemaPermissions = Object.create(null);

  if (!permissionsString) {
    return permissions;
  }

  // Format: "schema1:true,schema2:false"
  const permissionPairs = permissionsString.split(",");

  for (const pair of permissionPairs) {
    const [schema, value] = pair.split(":");
    if (schema && value) {
      permissions[schema.trim()] = value.trim() === "true";
    }
  }

  return permissions;
}

// MySQL connection configuration type
export interface MySQLConnectionConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  socketPath?: string;
}

// Function to parse MySQL connection string (mysql CLI format)
// Example: mysql --default-auth=mysql_native_password -A -hrdsproxy.staging.luno.com -P3306 -uUSER -pPASS database_name
export function parseMySQLConnectionString(
  connectionString: string,
): MySQLConnectionConfig {
  const config: MySQLConnectionConfig = {};

  const input = connectionString.trim().replace(/^mysql(?:\s+|$)/, "");
  const tokens: string[] = [];
  let token = "";
  let quote: string | undefined;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    const next = input[i + 1];
    if (char === "\\" && next && (next === quote || next === "\\" || (!quote && /[\s'"]/.test(next)))) {
      token += next;
      i++;
    } else if (char === quote) {
      quote = undefined;
    } else if (!quote && (char === '"' || char === "'")) {
      quote = char;
    } else if (!quote && /\s/.test(char)) {
      if (token) tokens.push(token);
      token = "";
    } else {
      token += char;
    }
  }
  if (quote) throw new Error("Unclosed quote in MYSQL_CONNECTION_STRING");
  if (token) tokens.push(token);

  const options = new Map([
    ["h", "host"], ["host", "host"],
    ["P", "port"], ["port", "port"],
    ["u", "user"], ["user", "user"],
    ["S", "socketPath"], ["socket", "socketPath"],
    ["p", "password"], ["password", "password"],
    ["D", "database"], ["database", "database"],
    ["default-auth", null], ["ssl-mode", null],
    ["ssl-ca", null], ["ssl-cert", null], ["ssl-key", null],
  ] as const);
  let positionalOnly = false;
  for (let i = 0; i < tokens.length; i++) {
    const arg = tokens[i];
    if (positionalOnly || !arg.startsWith("-")) {
      config.database = arg;
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    const long = arg.startsWith("--");
    const separator = arg.indexOf("=");
    const option = long ? arg.slice(2, separator < 0 ? undefined : separator) : arg[1];
    const key = options.get(option as Parameters<typeof options.get>[0]);
    if (key === undefined) continue;

    let value = long
      ? (separator < 0 ? undefined : arg.slice(separator + 1))
      : (arg.length > 2 ? arg.slice(2) : undefined);
    // MySQL accepts the optional password only as -pVALUE or --password=VALUE.
    if (value === undefined && key !== "password") {
      value = tokens[++i];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option " + option);
    }
    if (key === null || value === undefined) continue;
    if (key === "port") {
      const port = Number(value);
      if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
        throw new Error("Invalid MySQL port");
      }
      config.port = port;
    } else {
      config[key] = value;
    }
  }
  return config;
}
