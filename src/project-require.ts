import { createRequire } from "module";
import * as path from "path";

/**
 * `require` that resolves modules from the user's project (the working directory)
 * instead of from this package, so we use *their* copies of typeorm, ts-node and tsx.
 * Call it with literal module names only.
 */
export const projectRequire = createRequire(path.join(process.cwd(), "package.json"));
