import type { DataSource, EntityMetadata } from "typeorm";
import { StudioError } from "./adapter";

/**
 * How Studio names an entity in links and requests: by its name. Two classes can share one, such as
 * `User` in two schemas; each of those is named with its table, `User (auth.user)`.
 */
export class EntityIds {
  private readonly ids = new Map<EntityMetadata, string>();
  private readonly byId = new Map<string, EntityMetadata>();
  /** The ids of the entities that share a name. */
  private readonly shared = new Map<string, string[]>();

  constructor(dataSource: DataSource) {
    const groups = new Map<string, EntityMetadata[]>();
    for (const m of dataSource.entityMetadatas) groups.set(m.name, [...(groups.get(m.name) ?? []), m]);
    for (const [name, metas] of groups) if (metas.length === 1) this.add(name, metas[0]);
    for (const [name, metas] of groups) {
      if (metas.length === 1) continue;
      this.shared.set(name, metas.map((m) => {
        let id = `${name} (${m.tablePath})`;
        for (let n = 2; this.byId.has(id); n++) id = `${name} (${m.tablePath}, ${n})`;
        this.add(id, m);
        return id;
      }));
    }
  }

  private add(id: string, m: EntityMetadata) {
    this.ids.set(m, id);
    this.byId.set(id, m);
  }

  of(m: EntityMetadata): string {
    return this.ids.get(m) ?? m.name;
  }

  find(id: string): EntityMetadata {
    const m = this.byId.get(id);
    if (m) return m;
    const shared = this.shared.get(id);
    throw new StudioError(shared ? `${shared.length} entities are named "${id}". Use ${shared.map((x) => `"${x}"`).join(" or ")}` : `Unknown entity "${id}"`);
  }
}
