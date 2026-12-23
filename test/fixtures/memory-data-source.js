// A tiny in-memory data source for tests that start the CLI (test/cli.test.js).
// Exported as the module itself (`module.exports = …`) on purpose: the CLI must find it there too.
const { DataSource, EntitySchema } = require("typeorm");

const Thing = new EntitySchema({ name: "Thing", columns: { id: { type: Number, primary: true, generated: true } } });

module.exports = new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [Thing], synchronize: true });
