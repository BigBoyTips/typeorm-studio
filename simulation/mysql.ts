import { DataSource } from "typeorm";
import { ENTITIES } from "./entities";

/**
 * The simulation on MySQL. `npm run db:up` starts a server that has this database;
 * set SIMULATION_MYSQL_URL to use another one (a MariaDB server works too).
 */
export const SimulationMysql = new DataSource({
  type: "mysql",
  url: process.env.SIMULATION_MYSQL_URL ?? "mysql://studio:studio@127.0.0.1:3307/simulation",
  // utf8mb4: the oddity table has emoji
  charset: "utf8mb4",
  entities: ENTITIES,
  synchronize: true,
});
