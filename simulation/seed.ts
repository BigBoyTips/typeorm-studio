import type { DataSource } from "typeorm";
import {
  Address, Country, Customer, Event, EventLevel, Oddity, Order, OrderItem, OrderStatus, Product, Tier,
} from "./entities";

// `tsx simulation/seed.ts [sqlite|postgres|mysql]`: an argument, not an env var, so it works in every shell
const TARGETS: Record<string, () => DataSource> = {
  sqlite: () => require("./data-source").SimulationDataSource,
  postgres: () => require("./postgres").SimulationPostgres,
  mysql: () => require("./mysql").SimulationMysql,
};
const target = process.argv[2] ?? "sqlite";
if (!TARGETS[target]) {
  console.error(`Unknown database "${target}". Use one of: ${Object.keys(TARGETS).join(", ")}`);
  process.exit(1);
}
const ds = TARGETS[target]();

/** Seeded PRNG (mulberry32), so every run produces the same data. */
let seed = 42;
function rand() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
const pick = <T>(items: readonly T[]) => items[Math.floor(rand() * items.length)];
const chance = (p: number) => rand() < p;
const START = Date.UTC(2026, 0, 1);
const dateIn = (days: number) => new Date(START + Math.floor(rand() * days * 86_400_000));

const FIRST = ["Ada", "Alan", "Grace", "Edsger", "Barbara", "Donald", "Linus", "Margaret", "Ken", "Dennis", "Frances", "John", "Radia", "Tim", "Sophie", "Guido"];
const LAST = ["Lovelace", "Turing", "Hopper", "Dijkstra", "Liskov", "Knuth", "Torvalds", "Hamilton", "Thompson", "Ritchie", "Allen", "Backus", "Perlman", "Berners-Lee", "Wilson", "van Rossum"];
const CITIES = ["Phnom Penh", "Paris", "Tokyo", "Berlin", "São Paulo", "Toronto", "Nairobi", "Sydney"];
const EVENT_TYPES = ["user.login", "user.logout", "order.created", "order.paid", "order.shipped", "payment.failed", "cache.miss", "job.retry"];

async function main() {
  await ds.initialize();
  await ds.dropDatabase();
  if (target === "postgres") {
    // synchronize creates tables but not the schemas they live in
    for (const s of ["billing", "audit"]) await ds.query(`CREATE SCHEMA IF NOT EXISTS ${s}`);
  }
  await ds.synchronize();

  const countries = await ds.getRepository(Country).save([
    { code: "KH", name: "Cambodia", region: "Asia" },
    { code: "FR", name: "France", region: "Europe" },
    { code: "JP", name: "Japan", region: "Asia" },
    { code: "DE", name: "Germany", region: "Europe" },
    { code: "BR", name: "Brazil", region: "South America" },
    { code: "CA", name: "Canada", region: "North America" },
    { code: "KE", name: "Kenya", region: "Africa" },
    { code: "AU", name: "Australia", region: null },
  ]);

  const addresses = await ds.getRepository(Address).save(
    Array.from({ length: 30 }, (_, i) => ({
      street: `${int(1, 300)} ${pick(["Main", "Oak", "River", "Station", "Market"])} St`,
      city: CITIES[i % CITIES.length],
      postalCode: chance(0.8) ? String(int(10000, 99999)) : null,
      country: countries[i % countries.length],
    })),
  );

  const customers: Customer[] = [];
  for (let i = 0; i < 60; i++) {
    const first = FIRST[i % FIRST.length];
    const last = LAST[(i * 7) % LAST.length];
    customers.push(
      await ds.getRepository(Customer).save({
        name: `${first} ${last}`,
        email: `${first}.${last}.${i}@example.com`.toLowerCase().replace(/\s/g, ""),
        phone: chance(0.7) ? `+855 ${int(10, 99)} ${int(100, 999)} ${int(100, 999)}` : null,
        tier: pick([Tier.Free, Tier.Free, Tier.Pro, Tier.Enterprise]),
        vip: chance(0.15),
        creditLimit: int(0, 500) * 10 + int(0, 99) / 100,
        birthday: chance(0.6) ? `19${int(60, 99)}-${String(int(1, 12)).padStart(2, "0")}-${String(int(1, 28)).padStart(2, "0")}` : null,
        notes: i % 5 === 0 ? `Line one for ${first}.\nLine two.\n\nAfter a blank line.` : i % 7 === 0 ? "x".repeat(400) : null,
        preferences: chance(0.7) ? { theme: pick(["light", "dark"]), newsletter: chance(0.5), tags: ["a", "b"].slice(0, int(0, 2)) } : null,
        address: chance(0.85) ? pick(addresses) : null,
        referredBy: i > 5 && chance(0.4) ? pick(customers) : null,
      }),
    );
  }

  const products = await ds.getRepository(Product).save(
    Array.from({ length: 25 }, (_, i) => ({
      sku: `SKU-${String(i + 1).padStart(4, "0")}`,
      name: `${pick(["Basic", "Premium", "Eco", "Turbo", "Mini"])} ${pick(["Widget", "Gadget", "Cable", "Lamp", "Mug"])} ${i + 1}`,
      price: int(100, 25_000) / 100,
      stock: chance(0.15) ? 0 : int(1, 500),
      weightKg: chance(0.8) ? Math.round(rand() * 5000) / 1000 : null,
      attributes: { color: pick(["red", "green", "blue"]), sizes: ["S", "M", "L"].slice(0, int(1, 3)) },
    })),
  );
  // Soft-deleted rows: hidden from TypeORM's normal finds, still in the table.
  await ds.getRepository(Product).softDelete(products.slice(-3).map((p) => p.id));

  for (let n = 0; n < 200; n++) {
    const placedAt = dateIn(330);
    const status = pick([OrderStatus.Pending, OrderStatus.Paid, OrderStatus.Shipped, OrderStatus.Shipped, OrderStatus.Cancelled]);
    const lines = Array.from(new Set(Array.from({ length: int(1, 4) }, () => pick(products))));
    const items = lines.map((p) => ({ product: p, quantity: int(1, 5), unitPrice: p.price }));
    const order = await ds.getRepository(Order).save({
      number: 100_000 + n,
      status,
      placedAt,
      shippedAt: status === OrderStatus.Shipped ? new Date(placedAt.getTime() + int(1, 10) * 86_400_000) : null,
      total: Math.round(items.reduce((s, it) => s + it.quantity * it.unitPrice, 0) * 100) / 100,
      customer: pick(customers),
    });
    await ds.getRepository(OrderItem).insert(items.map((it) => ({ orderId: order.id, productId: it.product.id, quantity: it.quantity, unitPrice: it.unitPrice })));
  }

  const events = Array.from({ length: 5000 }, () => {
    const type = pick(EVENT_TYPES);
    const level = type === "payment.failed" ? EventLevel.Error : pick([EventLevel.Debug, EventLevel.Info, EventLevel.Info, EventLevel.Warn]);
    return {
      level,
      type,
      message: `${type} handled in ${pick(["api", "worker", "cron"])}`,
      payload: chance(0.6) ? { requestId: Math.floor(rand() * 1e9).toString(16), attempt: int(1, 3) } : null,
      durationMs: int(1, 2500),
      occurredAt: dateIn(330),
    };
  });
  for (let i = 0; i < events.length; i += 500) await ds.getRepository(Event).insert(events.slice(i, i + 500));

  await ds.getRepository(Oddity).save([
    { label: "empty string", text: "" },
    { label: "NULL everywhere", text: null, int: null, float: null, flag: null, json: null },
    { label: "whitespace only", text: "   \t  " },
    { label: "HTML / script (must show as text)", text: `<script>alert("xss")</script><b>bold?</b>` },
    { label: "CSV formula (export should prefix ')", text: "=HYPERLINK(\"http://example.com\",\"click\")" },
    { label: "leading + - @", text: "+1-555 @user -dash" },
    { label: "emoji and accents", text: "Crème brûlée 🍮 naïve café 👩‍💻" },
    { label: "right-to-left", text: "مرحبا بالعالم שלום" },
    { label: "Khmer", text: "សួស្តី ពិភពលោក" },
    { label: "multi-line", text: "first line\nsecond line\r\nthird line" },
    { label: "tab and quotes", text: "a\tb \"double\" 'single' `back`" },
    { label: "very long", text: "Lorem ipsum dolor sit amet. ".repeat(200) },
    { label: "SQL-looking", text: "'; DROP TABLE oddity; --" },
    { label: "integer edges", int: 2_147_483_647, float: -0.000001 },
    { label: "negative and zero", int: -1, float: 0 },
    { label: "big safe integer", int: Number.MAX_SAFE_INTEGER, float: 1e21 },
    { label: "true / false", flag: true },
    { label: "false", flag: false },
    { label: "JSON array", json: [1, "two", { three: 3 }, null] },
    { label: "JSON nested", json: { a: { b: { c: { d: "deep" } } }, list: [] } },
    { label: "JSON string", json: "just a string" },
    { label: "default kept" },
  ]);

  if (target === "postgres") await seedSchemas(customers);
  await seedObjects();

  const count = async (e: Function) => ds.getRepository(e).count({ withDeleted: true } as never);
  console.log(
    `seeded ${target === "sqlite" ? ds.options.database : target}: ${await count(Country)} countries, ${await count(Address)} addresses, ` +
      `${await count(Customer)} customers, ${await count(Product)} products (3 soft-deleted), ` +
      `${await count(Order)} orders, ${await count(OrderItem)} order items, ${await count(Event)} events, ${await count(Oddity)} oddities`,
  );
  await ds.destroy();
}

/** Views, routines, triggers… for the Objects view. Dropped first: `dropDatabase` leaves routines behind. */
async function seedObjects() {
  const q = (name: string) => ds.driver.escape(name);
  const statements: Record<string, string[]> = {
    sqlite: [
      `CREATE TRIGGER order_number_fixed BEFORE UPDATE OF number ON "order" WHEN NEW.number <> OLD.number BEGIN SELECT RAISE(ABORT, 'order numbers are fixed'); END`,
    ],
    postgres: [
      "DROP PROCEDURE IF EXISTS cancel_order",
      "DROP FUNCTION IF EXISTS customer_orders",
      "DROP FUNCTION IF EXISTS order_number_fixed CASCADE",
      "DROP TYPE IF EXISTS billing.money_range",
      `CREATE FUNCTION customer_orders(customer_id uuid, since timestamp DEFAULT '2026-01-01') RETURNS TABLE(number integer, total numeric) LANGUAGE sql STABLE AS $$
  SELECT o.number, o.total FROM "order" o WHERE o."customerId" = customer_id AND o."placedAt" >= since ORDER BY o."placedAt"
$$`,
      `CREATE PROCEDURE cancel_order(order_id integer, INOUT done boolean DEFAULT false) LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "order" SET status = 'cancelled' WHERE id = order_id AND status = 'pending';
  done := FOUND;
END;
$$`,
      `CREATE FUNCTION order_number_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.number <> OLD.number THEN RAISE EXCEPTION 'order numbers are fixed'; END IF;
  RETURN NEW;
END;
$$`,
      `CREATE TRIGGER order_number_fixed BEFORE UPDATE ON "order" FOR EACH ROW EXECUTE FUNCTION order_number_fixed()`,
      "CREATE MATERIALIZED VIEW billing.revenue AS SELECT currency, sum(amount) AS total FROM billing.invoice WHERE status = 'paid' GROUP BY currency",
      "CREATE TYPE billing.money_range AS (low numeric, high numeric)",
    ],
    mysql: [
      "DROP PROCEDURE IF EXISTS cancel_order",
      "DROP FUNCTION IF EXISTS order_count",
      "DROP EVENT IF EXISTS purge_events",
      "CREATE FUNCTION order_count(customer VARCHAR(36)) RETURNS INT READS SQL DATA RETURN (SELECT COUNT(*) FROM `order` WHERE customerId = customer)",
      `CREATE PROCEDURE cancel_order(IN order_id INT, OUT done INT)
BEGIN
  UPDATE \`order\` SET status = 'cancelled' WHERE id = order_id AND status = 'pending';
  SET done = ROW_COUNT();
END`,
      `CREATE TRIGGER order_number_fixed BEFORE UPDATE ON \`order\` FOR EACH ROW
BEGIN
  IF NEW.number <> OLD.number THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'order numbers are fixed'; END IF;
END`,
      "CREATE EVENT purge_events ON SCHEDULE EVERY 1 DAY DISABLE DO DELETE FROM event WHERE at < NOW() - INTERVAL 1 YEAR",
    ],
  };
  await ds.query(`CREATE VIEW order_summary AS SELECT o.id, o.number, o.status, o.total, c.name AS customer FROM ${q("order")} o JOIN customer c ON c.id = o.${q("customerId")}`);
  for (const sql of statements[target]) await ds.query(sql);
}

/** PostgreSQL only: the `billing` and `audit` schemas (see postgres-schemas.ts). */
async function seedSchemas(customers: Customer[]) {
  const { AuditAction, AuditEvent, Invoice, InvoiceStatus, Payment, Session } = require("./postgres-schemas") as typeof import("./postgres-schemas");
  const money = (n: number) => n.toFixed(2);

  const invoices = await ds.getRepository(Invoice).save(
    Array.from({ length: 120 }, (_, i) => {
      const issuedAt = dateIn(330);
      return {
        number: `INV-2026-${String(i + 1).padStart(4, "0")}`,
        customer: pick(customers),
        status: pick([InvoiceStatus.Draft, InvoiceStatus.Open, InvoiceStatus.Paid, InvoiceStatus.Paid, InvoiceStatus.Void]),
        amount: money(int(500, 500_000) / 100),
        currency: pick(["USD", "USD", "EUR", "KHR"]),
        issuedAt,
        dueOn: chance(0.8) ? new Date(issuedAt.getTime() + 30 * 86_400_000).toISOString().slice(0, 10) : null,
      };
    }),
  );
  const payments = invoices.filter((inv) => inv.status === InvoiceStatus.Paid).flatMap((inv) => {
    const parts = chance(0.25) ? 2 : 1;
    return Array.from({ length: parts }, (_, k) => ({
      invoice: inv,
      method: pick(["card", "bank transfer", "ABA Pay", "cash"]),
      amount: money(Number(inv.amount) / parts),
      paidAt: new Date(inv.issuedAt.getTime() + (k + 1) * int(1, 20) * 86_400_000),
    }));
  });
  await ds.getRepository(Payment).save(payments);

  const actors = ["ada@studio.dev", "alan@studio.dev", "grace@studio.dev", "system"];
  const audit = Array.from({ length: 300 }, () => {
    const action = pick([AuditAction.Insert, AuditAction.Update, AuditAction.Update, AuditAction.Delete]);
    const actor = pick(actors);
    return {
      action,
      tableName: pick(["customer", "order", "billing.invoice", "product"]),
      rowId: String(int(1, 200)),
      actor,
      ip: actor === "system" ? null : `10.0.${int(0, 9)}.${int(1, 254)}`,
      tags: ["api", "admin", "bulk", "retry"].filter(() => chance(0.3)),
      changes: action === AuditAction.Update ? { field: pick(["status", "email", "total"]), from: int(1, 9), to: int(10, 99) } : null,
      at: dateIn(330),
    };
  });
  await ds.getRepository(AuditEvent).insert(audit);

  await ds.getRepository(Session).save(
    Array.from({ length: 40 }, () => {
      const startedAt = dateIn(330);
      return {
        actor: pick(actors),
        userAgent: chance(0.85) ? pick(["Mozilla/5.0 (Windows NT 10.0)", "Mozilla/5.0 (Macintosh)", "curl/8.6"]) : null,
        startedAt,
        endedAt: chance(0.7) ? new Date(startedAt.getTime() + int(1, 240) * 60_000) : null,
      };
    }),
  );
  console.log(`schemas: billing (${invoices.length} invoices, ${payments.length} payments), audit (${audit.length} events, 40 sessions)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
