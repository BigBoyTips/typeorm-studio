import { DataSource } from "typeorm";
import { ENTITIES } from "./entities";
import { SCHEMA_ENTITIES } from "./postgres-schemas";

/**
 * The simulation on PostgreSQL: the shared tables in `public`, plus `billing` and `audit`
 * schemas. `npm run db:up` starts a server that has this database; set SIMULATION_PG_URL
 * to use another one.
 */
export const SimulationPostgres = new DataSource({
  type: "postgres",
  url: process.env.SIMULATION_PG_URL ?? "postgres://postgres@127.0.0.1:5433/simulation",
  entities: [...ENTITIES, ...SCHEMA_ENTITIES],
  // Not on connect: TypeORM would not create the `billing` and `audit` schemas first. The seed
  // script creates them, then synchronizes.
  synchronize: false,
});
