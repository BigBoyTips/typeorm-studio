import { DataSource } from "typeorm";
import { ENTITIES } from "./entities";

export * from "./entities";

/** The simulation on a local SQLite file: nothing to install or start. */
export const SimulationDataSource = new DataSource({
  type: "better-sqlite3",
  database: process.env.SIMULATION_DB ?? __dirname + "/simulation.sqlite",
  entities: ENTITIES,
  synchronize: true,
});
