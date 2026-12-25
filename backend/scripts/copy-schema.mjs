import fs from "node:fs";

// Resolve from this script so every build entry copies the same authoritative SQL.
fs.copyFileSync(
  new URL("../src/db/baseline.sql", import.meta.url),
  new URL("../dist/db/baseline.sql", import.meta.url),
);
