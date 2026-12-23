/** One finding of MongoDB on why a document fails the collection's validation rules, as `errInfo.details` nests them. */
interface Finding {
  specifiedAs?: Record<string, unknown>;
  /** The schema's own words for a field, or for the whole document. */
  description?: string;
  itemIndex?: number;
  details?: Finding | Finding[];
  schemaRulesNotSatisfied?: Finding[];
  propertiesNotSatisfied?: (Finding & { propertyName: string })[];
  clausesNotSatisfied?: Finding[];
  schemasNotSatisfied?: Finding[];
  missingProperties?: string[];
  additionalProperties?: string[];
}

const NAMED = 8;

/**
 * MongoDB says "Document failed validation", and which rules only beside the message: add them to it. Any other error
 * stays as it is.
 */
export function nameFailedRules(e: unknown): void {
  type Failed = { code?: number; message?: string; errInfo?: { details?: Finding }; writeErrors?: { err?: Failed }[] };
  const error = e as Failed | null;
  const details = error?.errInfo?.details ?? error?.writeErrors?.[0]?.err?.errInfo?.details;
  if (error?.code !== 121 || !details || !/validation$/.test(error.message ?? "")) return;
  const rules = [...new Set(failedRules(details))];
  if (rules.length) error.message += `: ${rules.slice(0, NAMED).join("; ")}${rules.length > NAMED ? `; and ${rules.length - NAMED} more` : ""}`;
}

function failedRules(f: Finding, at = ""): string[] {
  const here = f.itemIndex === undefined ? at : `${at}[${f.itemIndex}]`;
  const below = (name: string) => (here ? `${here}.${name}` : name);
  if (f.missingProperties) return f.missingProperties.map((name) => `${below(name)} is missing`);
  if (f.additionalProperties) return f.additionalProperties.map((name) => `${below(name)} isn't one of the fields allowed`);
  if (f.propertiesNotSatisfied) return f.propertiesNotSatisfied.flatMap((p) => failedRules(p, below(p.propertyName)));
  const parts = [f.schemaRulesNotSatisfied, f.clausesNotSatisfied, f.schemasNotSatisfied, f.details].flatMap((x) => x ?? []);
  // unless something inside the field is what fails
  if (f.description && here && parts.every((p) => p.specifiedAs && !p.missingProperties && !p.additionalProperties)) return [`${here}: ${f.description}`];
  if (parts.length) return parts.flatMap((p) => failedRules(p, here));
  if (!f.specifiedAs) return [];
  // a rule of the schema is about the field that it stands under; one written as a query names its field itself
  return [here ? `${here}: ${Object.entries(f.specifiedAs).map(([rule, v]) => `${rule} ${JSON.stringify(v)}`).join(", ")}` : JSON.stringify(f.specifiedAs)];
}
