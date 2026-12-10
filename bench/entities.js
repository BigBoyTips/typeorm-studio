// Benchmark schema: org ← account ← post (1k orgs, 100k accounts, 1M posts by default).
const { EntitySchema } = require("typeorm");

const Org = new EntitySchema({
  name: "Org",
  columns: { id: { type: Number, primary: true, generated: true }, name: { type: String } },
});
const Account = new EntitySchema({
  name: "Account",
  columns: {
    id: { type: Number, primary: true, generated: true },
    name: { type: String },
    email: { type: String, unique: true },
    role: { type: String, default: "reader" },
  },
  relations: { org: { type: "many-to-one", target: "Org", nullable: true } },
});
const Post = new EntitySchema({
  name: "Post",
  columns: {
    id: { type: Number, primary: true, generated: true },
    title: { type: String },
    body: { type: "text", nullable: true },
    views: { type: "integer", default: 0 },
    published: { type: Boolean, default: false },
    createdAt: { type: process.env.BENCH_DB === "sqlite" ? "datetime" : "timestamp", createDate: true },
  },
  relations: { author: { type: "many-to-one", target: "Account", nullable: true } },
});

const CONNECTIONS = {
  postgres: { type: "postgres", url: process.env.PG_URL || "postgres://postgres@127.0.0.1:5433/bench" },
  sqlite: { type: "better-sqlite3", database: process.env.SQLITE_FILE || require("path").join(__dirname, "bench.sqlite") },
};
module.exports = { entities: [Org, Account, Post], options: (db) => ({ ...CONNECTIONS[db], entities: [Org, Account, Post] }) };
