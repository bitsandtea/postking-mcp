/**
 * The lite link (`/mcp/lite`): lists the everyday tools plus four helpers that
 * find and run every other tool. All tools stay registered; this only filters
 * `tools/list` and rewrites `tools/call`, so validation, the input cap, delete
 * confirmation, logging and errors are the ones a direct call gets.
 */
import type { CallToolRequest, CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { CATEGORIES, CATEGORY_NAMES, LITE_EVERYDAY, categoryOf, type Category } from "./categories.js";
import { createSearch } from "./search.js";
import { annotationsFor } from "./toolAnnotations.js";

export const LITE_INSTRUCTIONS = `## This is the lite link
Only everyday tools are listed, and the others can't be called directly. For anything else, including any tool named above that isn't listed, call \`find_tools\` (a tool's name works as the query), then run it with the helper it names (\`run_read\`, \`run_write\` or \`run_delete\`). Search too when a listed tool is only a near match. Never tell the user something isn't possible before searching.`;

const LITE_LISTED: ReadonlySet<string> = new Set([...CATEGORIES.core.tools, ...LITE_EVERYDAY]);

const FULL_MATCHES = 5;
const MORE_MATCHES = 10;

type Kind = "read" | "write" | "delete";
type Runner = `run_${Kind}`;

function kindOf(tool: string): Kind {
  const hints = annotationsFor(tool);
  if (hints.readOnlyHint) return "read";
  return hints.destructiveHint ? "delete" : "write";
}

const runnerFor = (tool: string): Runner => `run_${kindOf(tool)}`;

const howToRun = (tool: string) => (LITE_LISTED.has(tool) ? "call directly" : runnerFor(tool));

function runner(name: Runner, title: string, description: string, hints: [boolean, boolean, boolean]): Tool {
  const [readOnlyHint, destructiveHint, openWorldHint] = hints;
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string", description: "Tool name from find_tools" },
        args: { type: "object", description: "That tool's parameters" },
      },
      required: ["tool"],
    },
    annotations: { title, readOnlyHint, destructiveHint, idempotentHint: readOnlyHint, openWorldHint },
  };
}

export const HELPER_TOOLS: Tool[] = [
  {
    name: "find_tools",
    description:
      "Search the PostKing tools not listed here. Search before telling the user something can't be done. " +
      "With query: best matches with their parameters and which helper runs them. " +
      "With only category: its tools. With neither: the categories.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you need to do, or a tool name" },
        category: { type: "string", enum: CATEGORY_NAMES },
      },
    },
    annotations: {
      title: "Find tools",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  runner("run_read", "Run a read tool", "Run a read-only tool found with find_tools.", [true, false, true]),
  runner("run_write", "Run a write tool", "Run a tool that creates or changes something, found with find_tools.", [
    false,
    false,
    true,
  ]),
  runner("run_delete", "Run a delete tool", "Run a tool that deletes, removes or overwrites something, found with find_tools.", [
    false,
    true,
    true,
  ]),
];

const HELPER_NAMES: ReadonlySet<string> = new Set(HELPER_TOOLS.map((t) => t.name));

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const textResult = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });
const errorResult = (text: string): CallToolResult => ({ ...textResult(text), isError: true });

function firstSentence(text: string): string {
  // A full stop only ends the sentence when a new one starts after it, so "e.g. x" survives.
  return /^[\s\S]*?[.!?](?=\s+[A-Z`(]|$)/.exec(text)?.[0] ?? text;
}

function categoryList() {
  return CATEGORY_NAMES.map((name) => ({
    category: name,
    covers: CATEGORIES[name].covers,
    tools: CATEGORIES[name].tools.length,
  }));
}

interface Index {
  tools: Map<string, Tool>;
  search: (query: string) => string[];
}

function buildIndex(tools: Tool[]): Index {
  return {
    tools: new Map(tools.map((t) => [t.name, t])),
    search: createSearch(
      tools.map((t) => {
        const category = categoryOf(t.name);
        return {
          name: t.name,
          description: t.description ?? "",
          params: Object.keys(t.inputSchema.properties ?? {}),
          category: category ? `${category} ${CATEGORIES[category].covers}` : "",
        };
      })
    ),
  };
}

/** Longest search text: a sentence or two, far more than any tool name. */
const MAX_QUERY_CHARS = 1000;

function findTools(index: Index, input: Record<string, unknown>): CallToolResult {
  const { query, category, ...rest } = input;
  if (Object.keys(rest).length) return errorResult("find_tools takes only `query` and `category`.");
  if (query !== undefined && typeof query !== "string") return errorResult("`query` must be a string.");
  if (query && query.length > MAX_QUERY_CHARS) {
    return errorResult(`\`query\` is limited to ${MAX_QUERY_CHARS} characters. Describe the task in a few words.`);
  }
  if (category !== undefined && !CATEGORY_NAMES.includes(category as Category)) {
    return errorResult(`Unknown category. Use one of: ${CATEGORY_NAMES.join(", ")}.`);
  }
  const wanted = query?.trim();
  const inCategory = (name: string) => category === undefined || categoryOf(name) === category;

  if (!wanted) {
    if (category === undefined) return textResult(JSON.stringify({ categories: categoryList() }));
    const tools = CATEGORIES[category as Category].tools.flatMap((name) => {
      const tool = index.tools.get(name);
      return tool ? [{ name, run: howToRun(name), summary: firstSentence(tool.description ?? "") }] : [];
    });
    return textResult(JSON.stringify({ category, tools }));
  }

  const exact = index.tools.has(wanted) ? [wanted] : [];
  // An exact name is returned even when the category given with it is another one.
  const names = [...exact, ...index.search(wanted).filter((n) => n !== exact[0] && inCategory(n))];
  if (!names.length) {
    return textResult(
      JSON.stringify({
        matches: [],
        note: "Nothing matched. Try other words, or list a category's tools.",
        categories: categoryList(),
      })
    );
  }
  const matches = names.slice(0, FULL_MATCHES).map((name) => {
    const tool = index.tools.get(name) as Tool;
    return {
      name,
      category: categoryOf(name),
      run: howToRun(name),
      description: tool.description,
      inputSchema: tool.inputSchema,
    };
  });
  const more = names.slice(FULL_MATCHES, FULL_MATCHES + MORE_MATCHES);
  return textResult(JSON.stringify(more.length ? { matches, more } : { matches }));
}

/** The tool a `run_*` call asks for and its arguments, or why it can't run. */
function resolveRun(
  index: Index,
  helper: string,
  input: Record<string, unknown>
): { name: string; arguments: Record<string, unknown> } | { error: string } {
  const { tool, args = {}, ...rest } = input;
  if (Object.keys(rest).length) {
    return { error: `${helper} takes only \`tool\` and \`args\`. Put the tool's parameters inside \`args\`.` };
  }
  if (typeof tool !== "string" || !tool) return { error: `${helper} needs \`tool\`: the name of the tool to run.` };
  if (tool.length > MAX_QUERY_CHARS) return { error: "`tool` is not a tool name. Search with find_tools." };
  if (HELPER_NAMES.has(tool)) return { error: `A helper can't run another helper. Call ${tool} directly.` };
  if (!index.tools.has(tool)) {
    const close = index.search(tool).slice(0, FULL_MATCHES);
    const hint = close.length ? ` Closest: ${close.join(", ")}.` : "";
    return { error: `Unknown tool "${tool}".${hint} Search with find_tools.` };
  }
  const right = runnerFor(tool);
  if (right !== helper) return { error: `Not run. ${tool} is a ${kindOf(tool)} tool: use ${right}.` };

  let parsed = args;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      // Left as a string, so the check below reports it.
    }
  }
  if (!isObject(parsed)) return { error: "`args` must be an object holding the tool's parameters." };
  return { name: tool, arguments: parsed };
}

type Handler = (request: any, extra: any) => any;

/** Wraps one server's `tools/list` and `tools/call` handlers. */
export function createLiteHandlers() {
  let listAll: Handler | undefined;
  let cached: Promise<Index> | undefined;

  const index = (extra: unknown) =>
    (cached ??= Promise.resolve(listAll!({ method: "tools/list", params: {} }, extra)).then((r: { tools: Tool[] }) =>
      buildIndex(r.tools)
    ));

  return {
    list(handler: Handler): Handler {
      listAll = handler;
      return async (request, extra) => {
        const result = await handler(request, extra);
        const listed = (result.tools as Tool[]).filter((t) => LITE_LISTED.has(t.name));
        return { ...result, tools: [...listed, ...HELPER_TOOLS] };
      };
    },

    call(handler: Handler): Handler {
      return async (request: CallToolRequest, extra) => {
        const { name } = request.params;
        if (!HELPER_NAMES.has(name)) return handler(request, extra);
        const input = request.params.arguments ?? {};
        if (name === "find_tools") return findTools(await index(extra), input);
        const run = resolveRun(await index(extra), name, input);
        if ("error" in run) return errorResult(run.error);
        return handler({ ...request, params: { ...request.params, ...run } }, extra);
      };
    },
  };
}
