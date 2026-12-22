/**
 * Lexical tool search for the lite link: BM25 over a tool's name, description,
 * param names and category, with light stemming and a small synonym list.
 * No dependencies, no network.
 */

export interface SearchDoc {
  name: string;
  description: string;
  params: string[];
  /** Category name and what it covers. */
  category: string;
}

type Field = keyof SearchDoc;

/** Weight and length normalisation per field. */
const FIELDS: Record<Field, { weight: number; b: number }> = {
  name: { weight: 4, b: 0.3 },
  description: { weight: 1, b: 0.5 },
  params: { weight: 1.2, b: 0.5 },
  category: { weight: 0.6, b: 0.3 },
};
const K1 = 2;
/** How much covering a tool's whole name is worth: "get post" means get_post, not get_post_review. */
const NAME_COVERAGE = 0.5;
/** A synonym counts for less than the word the caller used. */
const SYNONYM_WEIGHT = 0.3;

const STOPWORDS = new Set(
  (
    "a about after again all also am an and any are as at be been before being but by can could did do does " +
    "for from get got had has have he her here him his how i if in into is it its just let like me more my " +
    "need no not now of off on one only or our out please same she should so some such than that the their " +
    "them then there these they thing this those to too up us use very want was we were what when where which " +
    "while who why will with without would you your"
  ).split(" ")
);

/** Words people use for the same thing. Each group is expanded both ways. */
const SYNONYMS = [
  ["remove", "delete", "erase", "wipe", "drop"],
  ["picture", "image", "photo", "visual"],
  ["change", "edit", "update", "modify", "fix", "replace", "rename"],
  ["create", "make", "generate", "write", "draft", "new", "add"],
  ["show", "view", "see", "list", "get"],
  ["stat", "statistic", "metric", "performance", "analytics"],
  ["cta", "call-to-action", "button"],
  ["offline", "unpublish"],
  ["live", "publish"],
  ["buy", "purchase", "topup"],
  ["plan", "subscribe", "subscription", "tier"],
  ["rival", "competitor"],
  ["fact", "truth"],
  ["queue", "schedule"],
  ["sync", "export"],
  ["job", "operation"],
  ["done", "finished", "ready", "progress", "status", "wait"],
  ["remember", "save", "knowledge"],
];

function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith("ies")) w = w.slice(0, -3) + "y";
  else if (w.length > 3 && w.endsWith("s") && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  // "scheduling" -> "schedul", so "schedule" has to lose its e too; "planned" -> "plan".
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  if (w.length > 3 && /([bdgmnprt])\1$/.test(w)) w = w.slice(0, -1);
  return w;
}

function words(text: string): string[] {
  return text
    .replace(/call[- ]to[- ]actions?/gi, "cta")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

const terms = (text: string) => words(text).map(stem);

const RELATED = new Map<string, Set<string>>();
for (const group of SYNONYMS) {
  const stems = group.flatMap(terms);
  for (const term of stems) {
    const set = RELATED.get(term) ?? new Set<string>();
    for (const other of stems) if (other !== term) set.add(other);
    RELATED.set(term, set);
  }
}

/**
 * Query terms with their weights. URLs, ids and quoted text are the caller's
 * own content, so they say nothing about which tool is needed.
 */
function queryTerms(query: string): Map<string, number> {
  const intent = query
    .replace(/https?:\/\/\S+/g, " url ")
    .replace(/(^|[\s([{:])(['"‘“])[\s\S]*?['"’”](?=$|[\s.,;:!?)\]}])/g, "$1 ")
    .replace(/\S*\d\S*/g, " ");
  const own = terms(intent);
  // A query that was all quotes or ids still has to match something.
  const used = own.length ? own : terms(query);
  const weights = new Map<string, number>();
  for (const term of used) weights.set(term, 1);
  for (const term of used) {
    for (const other of RELATED.get(term) ?? []) {
      if (!weights.has(other)) weights.set(other, SYNONYM_WEIGHT);
    }
  }
  return weights;
}

/** Build the index once; the returned function gives matching tool names, best first. */
export function createSearch(docs: SearchDoc[]): (query: string) => string[] {
  const fields = Object.keys(FIELDS) as Field[];
  const indexed = docs.map((doc) => {
    const counts = {} as Record<Field, Map<string, number>>;
    const lengths = {} as Record<Field, number>;
    for (const field of fields) {
      const value = doc[field];
      const list = terms(Array.isArray(value) ? value.join(" ") : value);
      const count = new Map<string, number>();
      for (const term of list) count.set(term, (count.get(term) ?? 0) + 1);
      counts[field] = count;
      lengths[field] = list.length;
    }
    return { name: doc.name, counts, lengths };
  });

  const average = {} as Record<Field, number>;
  for (const field of fields) {
    average[field] = indexed.reduce((sum, d) => sum + d.lengths[field], 0) / (indexed.length || 1) || 1;
  }
  const documentFrequency = new Map<string, number>();
  for (const d of indexed) {
    for (const term of new Set(fields.flatMap((field) => [...d.counts[field].keys()]))) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }

  return (query) => {
    const wanted = queryTerms(query);
    const scored: { name: string; score: number }[] = [];
    for (const d of indexed) {
      let score = 0;
      for (const [term, weight] of wanted) {
        let frequency = 0;
        for (const field of fields) {
          const count = d.counts[field].get(term);
          if (!count) continue;
          const { b, weight: fieldWeight } = FIELDS[field];
          frequency += (fieldWeight * count) / (1 - b + (b * d.lengths[field]) / average[field]);
        }
        if (!frequency) continue;
        const df = documentFrequency.get(term) ?? 0;
        const idf = Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5));
        score += (weight * idf * frequency) / (K1 + frequency);
      }
      if (score === 0) continue;
      const nameTerms = [...d.counts.name.keys()];
      const covered = nameTerms.filter((term) => wanted.has(term)).length / (nameTerms.length || 1);
      scored.push({ name: d.name, score: score * (1 + NAME_COVERAGE * covered) });
    }
    return scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).map((s) => s.name);
  };
}
