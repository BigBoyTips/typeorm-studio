import "reflect-metadata";
// Column types are explicit so this file also loads under tsx, which does not emit decorator metadata.
// They are portable across the simulation's databases (SQLite, PostgreSQL, MySQL): `Date` becomes
// datetime on SQLite and MySQL and timestamp on PostgreSQL.
import {
  Column, CreateDateColumn, DeleteDateColumn, Entity, JoinColumn, ManyToOne, OneToMany,
  PrimaryColumn, PrimaryGeneratedColumn, Relation, UpdateDateColumn, VersionColumn,
} from "typeorm";

export enum Tier { Free = "free", Pro = "pro", Enterprise = "enterprise" }
export enum OrderStatus { Pending = "pending", Paid = "paid", Shipped = "shipped", Cancelled = "cancelled" }
export enum EventLevel { Debug = "debug", Info = "info", Warn = "warn", Error = "error" }

/** Natural string primary key. End of the customer → address → country join chain. */
@Entity()
export class Country {
  @PrimaryColumn({ type: "varchar", length: 2 }) code!: string;
  @Column({ type: "varchar" }) name!: string;
  @Column({ type: "varchar", nullable: true }) region!: string | null;
}

@Entity()
export class Address {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar" }) street!: string;
  @Column({ type: "varchar" }) city!: string;
  @Column({ type: "varchar", nullable: true }) postalCode!: string | null;
  @ManyToOne(() => Country, { nullable: false }) country!: Relation<Country>;
}

/** Many column types, a uuid key, a self-reference and a 3-deep join chain. */
@Entity()
export class Customer {
  @PrimaryGeneratedColumn("uuid") id!: string;
  @Column({ type: "varchar" }) name!: string;
  @Column({ type: "varchar", unique: true }) email!: string;
  @Column({ type: "varchar", nullable: true }) phone!: string | null;
  @Column({ type: "simple-enum", enum: Tier, default: Tier.Free }) tier!: Tier;
  @Column({ type: "boolean", default: false }) vip!: boolean;
  @Column({ type: "decimal", precision: 10, scale: 2, default: 0 }) creditLimit!: number;
  @Column({ type: "date", nullable: true }) birthday!: string | null;
  @Column({ type: "text", nullable: true }) notes!: string | null;
  @Column({ type: "simple-json", nullable: true }) preferences!: Record<string, unknown> | null;
  @ManyToOne(() => Address, { nullable: true }) address!: Relation<Address> | null;
  @ManyToOne(() => Customer, (c) => c.referrals, { nullable: true }) referredBy!: Relation<Customer> | null;
  @OneToMany(() => Customer, (c) => c.referredBy) referrals!: Relation<Customer[]>;
  @OneToMany(() => Order, (o) => o.customer) orders!: Relation<Order[]>;
  @CreateDateColumn() createdAt!: Date;
  @UpdateDateColumn() updatedAt!: Date;
}

/** Soft-deletable, with a column transformer (cents in the database, units in the entity). */
@Entity()
export class Product {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", unique: true }) sku!: string;
  @Column({ type: "varchar" }) name!: string;
  @Column({
    type: "integer",
    transformer: { to: (v: number) => Math.round(v * 100), from: (v: number) => v / 100 },
  }) price!: number;
  @Column({ type: "integer", default: 0 }) stock!: number;
  @Column({ type: "real", nullable: true }) weightKg!: number | null;
  @Column({ type: "simple-json", nullable: true }) attributes!: Record<string, unknown> | null;
  @DeleteDateColumn() deletedAt!: Date | null;
}

/** `order` is an SQL keyword, so every query has to quote the table name. */
@Entity()
export class Order {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "integer", unique: true }) number!: number;
  @Column({ type: "simple-enum", enum: OrderStatus, default: OrderStatus.Pending }) status!: OrderStatus;
  @Column({ type: Date }) placedAt!: Date;
  @Column({ type: Date, nullable: true }) shippedAt!: Date | null;
  @Column({ type: "decimal", precision: 10, scale: 2, default: 0 }) total!: number;
  @ManyToOne(() => Customer, (c) => c.orders, { onDelete: "CASCADE" }) customer!: Relation<Customer>;
  @OneToMany(() => OrderItem, (i) => i.order) items!: Relation<OrderItem[]>;
  @VersionColumn() version!: number;
}

/** Composite primary key made of two foreign keys. */
@Entity()
export class OrderItem {
  @PrimaryColumn({ type: "integer" }) orderId!: number;
  @PrimaryColumn({ type: "integer" }) productId!: number;
  @ManyToOne(() => Order, (o) => o.items, { onDelete: "CASCADE" }) @JoinColumn({ name: "orderId" }) order!: Relation<Order>;
  @ManyToOne(() => Product) @JoinColumn({ name: "productId" }) product!: Relation<Product>;
  @Column({ type: "integer", default: 1 }) quantity!: number;
  @Column({ type: "decimal", precision: 10, scale: 2 }) unitPrice!: number;
}

/** 5,000 rows: paging, infinite scroll, sorting, search and export. */
@Entity()
export class Event {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "simple-enum", enum: EventLevel }) level!: EventLevel;
  @Column({ type: "varchar" }) type!: string;
  @Column({ type: "varchar" }) message!: string;
  @Column({ type: "simple-json", nullable: true }) payload!: Record<string, unknown> | null;
  @Column({ type: "integer" }) durationMs!: number;
  @Column({ type: Date }) occurredAt!: Date;
}

/** Values that tend to break grids, editors, exports and escaping. */
@Entity()
export class Oddity {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar" }) label!: string;
  @Column({ type: "text", nullable: true }) text!: string | null;
  // bigint: one row holds Number.MAX_SAFE_INTEGER, past a 32-bit integer. PostgreSQL and MySQL return it as a string.
  @Column({ type: "bigint", nullable: true }) int!: number | string | null;
  @Column({ type: "real", nullable: true }) float!: number | null;
  @Column({ type: "boolean", nullable: true }) flag!: boolean | null;
  @Column({ type: "simple-json", nullable: true }) json!: unknown;
  @Column({ type: "varchar", default: "default value" }) withDefault!: string;
}

export const ENTITIES = [Country, Address, Customer, Product, Order, OrderItem, Event, Oddity];
