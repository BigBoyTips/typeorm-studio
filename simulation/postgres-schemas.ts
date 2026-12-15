// Tables outside `public`, for the PostgreSQL simulation only (SQLite has no schemas; on MySQL a
// schema is a separate database). They exercise the Schema switch:
// - `billing` links back to `public.customer`, so relations and joins cross schemas;
// - `audit.event` has the same table name as `public.event`, in a different schema.
import {
  Column, Entity, JoinColumn, ManyToOne, OneToMany, PrimaryGeneratedColumn, Relation,
} from "typeorm";
import { Customer } from "./entities";

export enum InvoiceStatus { Draft = "draft", Open = "open", Paid = "paid", Void = "void" }
export enum AuditAction { Insert = "insert", Update = "update", Delete = "delete" }

@Entity({ schema: "billing" })
export class Invoice {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", unique: true }) number!: string;
  @ManyToOne(() => Customer, { nullable: false, onDelete: "CASCADE" }) customer!: Relation<Customer>;
  @Column({ type: "enum", enum: InvoiceStatus, default: InvoiceStatus.Draft }) status!: InvoiceStatus;
  @Column({ type: "numeric", precision: 12, scale: 2 }) amount!: string;
  @Column({ type: "char", length: 3, default: "USD" }) currency!: string;
  @Column({ type: "timestamptz" }) issuedAt!: Date;
  @Column({ type: "date", nullable: true }) dueOn!: string | null;
  @OneToMany(() => Payment, (p) => p.invoice) payments!: Relation<Payment[]>;
}

@Entity({ schema: "billing" })
export class Payment {
  @PrimaryGeneratedColumn("uuid") id!: string;
  @ManyToOne(() => Invoice, (i) => i.payments, { nullable: false, onDelete: "CASCADE" }) @JoinColumn({ name: "invoiceId" }) invoice!: Relation<Invoice>;
  @Column({ type: "varchar" }) method!: string;
  @Column({ type: "numeric", precision: 12, scale: 2 }) amount!: string;
  @Column({ type: "timestamptz" }) paidAt!: Date;
}

/** Native PostgreSQL types the shared tables avoid: jsonb, inet, text[], timestamptz. */
@Entity({ schema: "audit", name: "event" })
export class AuditEvent {
  @PrimaryGeneratedColumn({ type: "bigint" }) id!: string;
  @Column({ type: "enum", enum: AuditAction }) action!: AuditAction;
  @Column({ type: "varchar" }) tableName!: string;
  @Column({ type: "varchar" }) rowId!: string;
  @Column({ type: "varchar" }) actor!: string;
  @Column({ type: "inet", nullable: true }) ip!: string | null;
  @Column({ type: "text", array: true, default: () => "'{}'" }) tags!: string[];
  @Column({ type: "jsonb", nullable: true }) changes!: Record<string, unknown> | null;
  @Column({ type: "timestamptz" }) at!: Date;
}

@Entity({ schema: "audit" })
export class Session {
  @PrimaryGeneratedColumn("uuid") id!: string;
  @Column({ type: "varchar" }) actor!: string;
  @Column({ type: "varchar", nullable: true }) userAgent!: string | null;
  @Column({ type: "timestamptz" }) startedAt!: Date;
  @Column({ type: "timestamptz", nullable: true }) endedAt!: Date | null;
}

export const SCHEMA_ENTITIES = [Invoice, Payment, AuditEvent, Session];
