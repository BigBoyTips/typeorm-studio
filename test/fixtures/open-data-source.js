// A tiny in-memory data source for test/cli-open.test.js.
const { DataSource, EntitySchema } = require("typeorm");

const Thing = new EntitySchema({ name: "Thing", columns: { id: { type: Number, primary: true, generated: true } } });

exports.dataSource = new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [Thing], synchronize: true });
