import { client, MODEL, NO_REASONING } from "../model.ts";
import { schema, type Tool } from "./tool.ts";

export const fetch_content: Tool = {
  description: "Download a web page and return it as plain text, cut to maxLength characters.",
  parameters: schema({
    url: { type: "string", description: "An http or https URL." },
    maxLength: { type: "number", description: "Maximum number of characters to return. Default 20000." },
  }, ["url"]),
  run: async ({ url, maxLength = 20000 }, signal) => {
    if (!/^https?:\/\//i.test(url)) return `error: only http and https URLs are supported: ${url}`;
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), headers: { "User-Agent": "coding-harness/0.1" } });
    if (!response.ok) return `error: ${url} returned HTTP ${response.status} ${response.statusText}`;
    const body = await response.text();
    const isHtml = (response.headers.get("content-type") ?? "").includes("html") || /^\s*<(!doctype|html)/i.test(body);
    const text = isHtml ? htmlToText(body) : body;
    const cut = text.length > maxLength ? `${text.slice(0, maxLength)}\n… (cut at ${maxLength} of ${text.length} characters)` : text;
    return `URL: ${response.url}\n\n${cut}`;
  },
};

export const web_search: Tool = {
  description: "Search the web. Returns a numbered list of results with a title, a URL and a short text. Use fetch_content to read a result in full. When you answer from a result, name its URL.",
  parameters: schema({
    query: { type: "string", description: "The search query." },
    maxResults: { type: "number", description: "Number of results, 1 to 10. Default 5." },
  }, ["query"]),
  run: async ({ query, maxResults = 5 }, signal) => webSearch(query, Math.min(Math.max(1, maxResults), 10), signal),
};

interface UrlCitation {
  type: "url_citation";
  url_citation: { url: string; title?: string; content?: string };
}

// OpenRouter runs the search (Exa) with the same API key. The harness asks for a short completion with the
// web plugin and keeps only the search results from the annotations, not the answer of that model.
async function webSearch(query: string, maxResults: number, signal: AbortSignal): Promise<string> {
  const completion = await client.chat.completions.create({
    model: MODEL,
    max_tokens: 50,
    ...NO_REASONING,
    ...{ plugins: [{ id: "web", engine: "exa", max_results: maxResults }] },
    messages: [{ role: "user", content: query }],
  }, { signal });
  const annotations = ((completion.choices[0]?.message as { annotations?: UrlCitation[] } | undefined)?.annotations ?? [])
    .filter((annotation) => annotation.type === "url_citation");
  if (annotations.length === 0) return `no results for "${query}"`;
  return annotations
    .map(({ url_citation: { url, title, content } }, index) => {
      const snippet = (content ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
      return `${index + 1}. ${title ?? url}\n   ${url}\n   ${snippet}`;
    })
    .join("\n\n");
}

function htmlToText(html: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
  return html
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/header|\/footer)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (match, code: string) => {
      if (code[0] === "#") {
        const point = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(point) ? String.fromCodePoint(point) : match;
      }
      return entities[code.toLowerCase()] ?? match;
    })
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n\s*\n\s*/g, "\n\n")
    .trim();
}
