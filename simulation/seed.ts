import {
  Address, Country, Customer, Event, EventLevel, Oddity, Order, OrderItem, OrderStatus, Product,
  SimulationDataSource as ds, Tier,
} from "./data-source";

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
  await ds.synchronize(true);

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

  const count = async (e: Function) => ds.getRepository(e).count({ withDeleted: true } as never);
  console.log(
    `seeded ${ds.options.database}: ${await count(Country)} countries, ${await count(Address)} addresses, ` +
      `${await count(Customer)} customers, ${await count(Product)} products (3 soft-deleted), ` +
      `${await count(Order)} orders, ${await count(OrderItem)} order items, ${await count(Event)} events, ${await count(Oddity)} oddities`,
  );
  await ds.destroy();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
