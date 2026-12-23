import type { DataSource } from "typeorm";
import { StudioError } from "./adapter";

/** How long a query waits for its turn before it gives up. */
const WAIT_MS = 15_000;

/** The size of the application's connection pool, as TypeORM hands it to the driver. */
export function poolSize(ds: DataSource): number {
  const o = ds.options as { type: string; poolSize?: number; pool?: { max?: number }; extra?: Record<string, unknown> };
  const { max, connectionLimit, poolMax } = (o.extra ?? {}) as Record<string, number | undefined>;
  const n = Number(max ?? connectionLimit ?? poolMax ?? o.pool?.max ?? o.poolSize ?? (o.type === "oracle" ? 4 : 10));
  return n > 0 ? Math.floor(n) : 10;
}

/**
 * Studio's share of the application's connections. Queries on a locked or very large table can take
 * long, and each click adds more: without a limit they would hold every connection there is, and the
 * application would stand still until they are done. The rest wait here instead.
 */
export class Share {
  private used = 0;
  private readonly waiting: (() => void)[] = [];
  readonly limit: number;

  constructor(private readonly pool: number, private readonly waitMs = WAIT_MS) {
    this.limit = Math.max(1, Math.floor(pool / 2));
  }

  /** Run `work`, which takes one connection and must not ask for another one here. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.used < this.limit) this.used++;
    else await this.turn();
    try {
      return await work();
    } finally {
      // the place goes straight to the next in line, so that nobody can take it in between
      const next = this.waiting.shift();
      if (next) next();
      else this.used--;
    }
  }

  private turn(): Promise<void> {
    return new Promise((resolve, reject) => {
      const go = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(go), 1);
        const busy = `${this.limit} earlier quer${this.limit === 1 ? "y is" : "ies are"}`;
        reject(new StudioError(`${busy} still running, and Studio leaves the rest of the application's ${this.pool} connections alone. A table may be locked, or very large. Try again when they are done.`));
      }, this.waitMs);
      this.waiting.push(go);
    });
  }
}

const shares = new WeakMap<DataSource, Share>();

/** Run a query of Studio's own that takes one connection, within Studio's share of them. */
export function inShare<T>(ds: DataSource, work: () => Promise<T>): Promise<T> {
  let share = shares.get(ds);
  if (!share) shares.set(ds, (share = new Share(poolSize(ds))));
  return share.run(work);
}
