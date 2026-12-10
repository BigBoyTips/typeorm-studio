// For `typeorm-studio -d bench/data-source.js` against the benchmark database (BENCH_DB=postgres|sqlite).
require("reflect-metadata");
const { DataSource } = require("typeorm");
const { options } = require("./entities");
module.exports = { default: new DataSource(options(process.env.BENCH_DB || "postgres")) };
