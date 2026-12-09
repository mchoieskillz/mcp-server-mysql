import { describe, expect, it } from "vitest";
import { parseMySQLConnectionString } from "../../src/utils/index.js";

describe("MySQL CLI connection arguments", () => {
  it("leaves the positional database after switches and a bare password option", () => {
    expect(parseMySQLConnectionString("mysql --ssl -A -p app")).toEqual({ database: "app" });
  });

  it("parses quoted arguments, escaped quotes, and a leading dash in an attached password", () => {
    expect(parseMySQLConnectionString('mysql -h localhost -u "my user" --password="-a\\"b" app'))
      .toEqual({ host: "localhost", user: "my user", password: '-a"b', database: "app" });
  });
});
