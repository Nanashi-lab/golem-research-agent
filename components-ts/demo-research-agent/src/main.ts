import {
  BaseAgent,
  Result,
  agent,
  prompt,
  description,
} from '@golemcloud/golem-ts-sdk';
import * as llm from 'golem:llm/llm@1.0.0';
import process from 'node:process';

type SearchResult = {
  title: string;
  description: string;
  url: string;
};

type ScrapeResult = {
  url: string;
  title: string;
  description: string;
  markdown: string;
};

type AnalysisSummary = {
  url: string;
  title: string;
  summary: string;
};

type ResearchResult = {
  answer: string;
  sources: string[];
};

type ReflectiveResearchResult = {
  answer: string;
  sources: string[];
  iterations: number;
};

const FIRECRAWL_BASE = "https://api.firecrawl.dev/v2";

function getFirecrawlApiKey(): string {
  const key = process.env.FIRECRAWL_API_KEY;
  if (!key) throw new Error("FIRECRAWL_API_KEY not set");
  return key;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function extractTextFromResponse(response: llm.Response): string {
  return response.content
    .filter(part => part.tag === "text")
    .map(part => part.val)
    .join("\n");
}

// ---------------------------------------------------------------------------
// SlowWorker — durable, sleeps for 2s then returns a message
// ---------------------------------------------------------------------------

@agent()
class SlowWorker extends BaseAgent {
  private readonly name: string;

  constructor(name: string) {
    super();
    this.name = name;
  }

  @description("Sleep for 2 seconds then return a greeting")
  async work(id: number): Promise<string> {
    console.log(`[SlowWorker:${this.name}] work called — id=${id}, sleeping 2s...`);
    await sleep(2000);
    console.log(`[SlowWorker:${this.name}] work done — id=${id}`);
    return `Worker ${this.name} task ${id} done`;
  }
}

// ---------------------------------------------------------------------------
// ParallelTestAgent — ephemeral, calls 3 SlowWorkers in parallel
// ---------------------------------------------------------------------------

@agent({ mode: "ephemeral" })
class ParallelTestAgent extends BaseAgent {
  @description("Test parallel agent-to-agent RPC by calling 3 SlowWorkers concurrently")
  async run(): Promise<string[]> {
    console.log(`[ParallelTestAgent] run called — launching 3 SlowWorkers in parallel...`);
    const start = Date.now();
    const promises = [1, 2, 3].map(id => {
      const worker = SlowWorker.get(`worker-${id}`);
      return worker.work(id);
    });
    const results = await Promise.all(promises);
    const elapsed = Date.now() - start;
    console.log(`[ParallelTestAgent] all done in ${elapsed}ms — results: ${JSON.stringify(results)}`);
    return results;
  }
}

// ---------------------------------------------------------------------------
// FirecrawlAgent — ephemeral web search & scrape utility
// ---------------------------------------------------------------------------

@agent({ mode: "ephemeral" })
class FirecrawlAgent extends BaseAgent {
  @description("Search the web using Firecrawl")
  async search(query: string, limit: number | undefined): Promise<SearchResult[]> {
    console.log(`[FirecrawlAgent] search called — query="${query}", limit=${limit ?? 5}`);
    const resp = await fetch(`${FIRECRAWL_BASE}/search`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${getFirecrawlApiKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, limit: limit ?? 5 }),
    });
    const json: any = await resp.json();
    if (!json.success) throw new Error(`Search failed: ${JSON.stringify(json)}`);
    const results: any[] = json.data?.web ?? json.data ?? [];
    console.log(`[FirecrawlAgent] search returned ${results.length} results`);
    return results.map((r: any) => ({
      title: r.title ?? "",
      description: r.description ?? "",
      url: r.url ?? "",
    }));
  }

  @description("Scrape a web page and return its content as markdown")
  async scrape(url: string): Promise<ScrapeResult> {
    console.log(`[FirecrawlAgent] scrape called — url="${url}"`);
    const resp = await fetch(`${FIRECRAWL_BASE}/scrape`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${getFirecrawlApiKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url, formats: ["markdown"] }),
    });
    const json: any = await resp.json();
    if (!json.success) throw new Error(`Scrape failed: ${JSON.stringify(json)}`);
    const result = {
      url: json.data?.metadata?.url ?? url,
      title: json.data?.metadata?.title ?? "",
      description: json.data?.metadata?.description ?? "",
      markdown: json.data?.markdown ?? "",
    };
    console.log(`[FirecrawlAgent] scrape done — title="${result.title}", markdown length=${result.markdown.length}`);
    return result;
  }
}

// ---------------------------------------------------------------------------
// AnalysisAgent — durable, summarizes a single scraped page (called in parallel)
// ---------------------------------------------------------------------------

@agent()
class AnalysisAgent extends BaseAgent {
  private readonly name: string;

  constructor(name: string) {
    super();
    this.name = name;
  }

  @description("Summarize a scraped web page in the context of a research question")
  async summarize(question: string, scrapeResult: ScrapeResult): Promise<AnalysisSummary> {
    console.log(`[AnalysisAgent:${this.name}] summarize called — question="${question}", page="${scrapeResult.title}"`);
    const session = new LlmSession({ model: "gpt-5-mini" });
    session.addMessage({
      role: "system",
      content: [{ tag: "text", val: "You are a research analyst. Given a research question and a scraped web page, extract and summarize only the information relevant to the question. Be concise but thorough. If the page has no relevant information, say so briefly." }],
    });
    session.addMessage({
      role: "user",
      content: [{ tag: "text", val: `Research question: ${question}\n\nPage title: ${scrapeResult.title}\nPage URL: ${scrapeResult.url}\n\nPage content:\n${scrapeResult.markdown.slice(0, 4000)}` }],
    });
    const response = session.send();
    const summary = extractTextFromResponse(response);
    console.log(`[AnalysisAgent:${this.name}] summary complete — length=${summary.length}`);
    return {
      url: scrapeResult.url,
      title: scrapeResult.title,
      summary,
    };
  }
}

// ---------------------------------------------------------------------------
// ChatAgent — durable conversational agent with web tools
// ---------------------------------------------------------------------------

@agent()
class ChatAgent extends BaseAgent {
  private readonly chatName: string;
  private session: LlmSession;

  constructor(chatName: string) {
    super()
    this.chatName = chatName;
    console.log(`[ChatAgent] created — chatName="${chatName}"`);
    this.session = new LlmSession({
      model: "gpt-5-mini",
      tools: [
        {
          name: "web_search",
          description: "Search the web for information. Returns a list of titles, descriptions, and URLs.",
          parametersSchema: JSON.stringify({
            type: "object",
            properties: {
              query: { type: "string", description: "The search query" },
              limit: { type: "number", description: "Max number of results (1-10)" },
            },
            required: ["query", "limit"],
            additionalProperties: false,
          }),
        },
        {
          name: "scrape_page",
          description: "Scrape a web page and return its content as markdown.",
          parametersSchema: JSON.stringify({
            type: "object",
            properties: {
              url: { type: "string", description: "The URL to scrape" },
            },
            required: ["url"],
            additionalProperties: false,
          }),
        },
      ],
    });
    this.session.addMessage({
      role: "system",
      content: [{
        tag: "text",
        val: `You are a research assistant for a chat named ${ chatName }. You can search the web and scrape pages to answer questions accurately. When researching a topic, search first, then scrape relevant pages for details.`,
      }]
    });
  }

  @description("Ask the research agent a question — it can search and scrape the web")
  async ask(question: string): Promise<string> {
    console.log(`[ChatAgent] ask called — question="${question}"`);
    this.session.addMessage({
      role: "user",
      content: [{
        tag: "text",
        val: question,
      }],
    });

    console.log(`[ChatAgent] sending to LLM...`);
    let response = this.session.send();
    let toolRound = 0;

    while (response.toolCalls.length > 0) {
      toolRound++;
      console.log(`[ChatAgent] tool round ${toolRound} — ${response.toolCalls.length} tool call(s)`);
      const toolResults: llm.ToolResult[] = [];

      for (const tc of response.toolCalls) {
        const args = JSON.parse(tc.argumentsJson);
        console.log(`[ChatAgent] dispatching tool="${tc.name}" args=${tc.argumentsJson}`);
        try {
          let result: any;
          if (tc.name === "web_search") {
            const fc = FirecrawlAgent.get();
            result = await fc.search(args.query, args.limit);
            console.log(`[ChatAgent] web_search returned ${result.length} results`);
          } else if (tc.name === "scrape_page") {
            const fc = FirecrawlAgent.get();
            result = await fc.scrape(args.url);
            console.log(`[ChatAgent] scrape_page returned — title="${result.title}"`);
          } else {
            console.log(`[ChatAgent] unknown tool: ${tc.name}`);
            toolResults.push({
              tag: "error",
              val: { id: tc.id, name: tc.name, errorMessage: `Unknown tool: ${tc.name}` },
            });
            continue;
          }
          toolResults.push({
            tag: "success",
            val: { id: tc.id, name: tc.name, resultJson: JSON.stringify(result) },
          });
        } catch (e: any) {
          console.log(`[ChatAgent] tool error: ${e.message ?? String(e)}`);
          toolResults.push({
            tag: "error",
            val: { id: tc.id, name: tc.name, errorMessage: e.message ?? String(e) },
          });
        }
      }

      this.session.addToolResults(toolResults);
      console.log(`[ChatAgent] sending tool results to LLM...`);
      response = this.session.send();
    }

    const answer = extractTextFromResponse(response);
    console.log(`[ChatAgent] final answer length=${answer.length}`);
    return answer;
  }

  @description("Show full chat history")
  async history(): Promise<llm.Event[]> {
    console.log(`[ChatAgent] history called — ${this.session.events.length} events`);
    return this.session.events
  }
}

// ---------------------------------------------------------------------------
// ResearchAgent — ephemeral single-pass: search → sequential scrape → parallel analyze → synthesize
// ---------------------------------------------------------------------------

@agent({ mode: "ephemeral" })
class ResearchAgent extends BaseAgent {
  @description("Research a question: search the web, scrape top results, analyze them in parallel, and synthesize an answer")
  async research(question: string): Promise<ResearchResult> {
    console.log(`[ResearchAgent] research called — question="${question}"`);

    // Step 1: Search
    console.log(`[ResearchAgent] Step 1: searching the web...`);
    const fc = FirecrawlAgent.get();
    const searchResults = await fc.search(question, 3);
    console.log(`[ResearchAgent] search returned ${searchResults.length} results`);

    if (searchResults.length === 0) {
      console.log(`[ResearchAgent] no search results, asking LLM directly`);
      const session = new LlmSession({ model: "gpt-5-mini" });
      session.addMessage({
        role: "user",
        content: [{ tag: "text", val: `Answer this question to the best of your knowledge: ${question}` }],
      });
      const response = session.send();
      return { answer: extractTextFromResponse(response), sources: [] };
    }

    // Step 2: Sequential scrape (Free firecrawl limits are 2 concurrent, so we do this sequentially.)
    const urls = searchResults.map(r => r.url).filter(u => u.length > 0);
    console.log(`[ResearchAgent] Step 2: scraping ${urls.length} URLs sequentially...`);
    const scrapeResults: ScrapeResult[] = [];
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i]!;
      if (i > 0) await sleep(1500);
      console.log(`[ResearchAgent] scraping: ${url}`);
      try {
        const agent = FirecrawlAgent.get();
        const result = await agent.scrape(url);
        scrapeResults.push(result);
        console.log(`[ResearchAgent] scrape success — title="${result.title}"`);
      } catch (e: any) {
        console.log(`[ResearchAgent] scrape failed for ${url}: ${e.message ?? String(e)}`);
      }
    }
    console.log(`[ResearchAgent] scraped ${scrapeResults.length}/${urls.length} pages`);

    // Step 3: Parallel analysis via AnalysisAgent
    console.log(`[ResearchAgent] Step 3: analyzing ${scrapeResults.length} pages in parallel via AnalysisAgent...`);
    const analysisPromises = scrapeResults.map((sr, i) => {
      const analyst = AnalysisAgent.get(`analyst-${i}`);
      return analyst.summarize(question, sr).catch(e => {
        console.log(`[ResearchAgent] analysis failed for ${sr.url}: ${e.message ?? String(e)}`);
        return null;
      });
    });
    const summaries = (await Promise.all(analysisPromises)).filter(s => s !== null) as AnalysisSummary[];
    console.log(`[ResearchAgent] received ${summaries.length} summaries`);

    // Step 4: Synthesize from summaries
    console.log(`[ResearchAgent] Step 4: synthesizing final answer...`);
    const context = summaries.map((s, i) =>
      `--- Source ${i + 1}: ${s.title} (${s.url}) ---\n${s.summary}`
    ).join("\n\n");

    const session = new LlmSession({ model: "gpt-5-mini" });
    session.addMessage({
      role: "system",
      content: [{ tag: "text", val: "You are a research assistant. Synthesize the provided source summaries into a clear, accurate answer. Cite sources where relevant." }],
    });
    session.addMessage({
      role: "user",
      content: [{ tag: "text", val: `Question: ${question}\n\nSource summaries:\n${context}` }],
    });
    const response = session.send();
    const answer = extractTextFromResponse(response);
    console.log(`[ResearchAgent] synthesis complete — answer length=${answer.length}`);

    return {
      answer,
      sources: summaries.map(s => s.url),
    };
  }
}

// ---------------------------------------------------------------------------
// ReflectiveResearchAgent — ephemeral multi-pass with reflection loop
// ---------------------------------------------------------------------------

const MAX_REFLECTION_ITERATIONS = 3;

@agent({ mode: "ephemeral" })
class ReflectiveResearchAgent extends BaseAgent {
  @description("Deep research a question using iterative search, scrape, reflect, and refine until confident")
  async research(question: string): Promise<ReflectiveResearchResult> {
    console.log(`[ReflectiveResearchAgent] research called — question="${question}"`);

    const allSummaries: AnalysisSummary[] = [];
    const allSources: string[] = [];
    let currentQueries = [question];
    let iteration = 0;

    while (iteration < MAX_REFLECTION_ITERATIONS) {
      iteration++;
      console.log(`[ReflectiveResearchAgent] === Iteration ${iteration}/${MAX_REFLECTION_ITERATIONS} ===`);

      // Step 1: Search (Free firecrawl limits are 2 concurrent, so we do this sequentially.
      console.log(`[ReflectiveResearchAgent] Step 1: searching with ${currentQueries.length} query/queries`);
      const allSearchResults: SearchResult[] = [];
      for (let i = 0; i < currentQueries.length; i++) {
        const q = currentQueries[i]!;
        if (i > 0) await sleep(1500);
        console.log(`[ReflectiveResearchAgent] searching: "${q}"`);
        try {
          const fc = FirecrawlAgent.get();
          const results = await fc.search(q, 3);
          allSearchResults.push(...results);
          console.log(`[ReflectiveResearchAgent] search returned ${results.length} results for "${q}"`);
        } catch (e: any) {
          console.log(`[ReflectiveResearchAgent] search failed for "${q}": ${e.message ?? String(e)}`);
        }
      }
      console.log(`[ReflectiveResearchAgent] total search results: ${allSearchResults.length}`);

      // Deduplicate URLs already scraped
      const newUrls = allSearchResults
        .map(r => r.url)
        .filter(u => u.length > 0 && !allSources.includes(u));
      console.log(`[ReflectiveResearchAgent] new URLs to scrape: ${newUrls.length}`);

      // Step 2: Sequential scrape new URLs
      const newScrapeResults: ScrapeResult[] = [];
      if (newUrls.length > 0) {
        console.log(`[ReflectiveResearchAgent] Step 2: scraping ${newUrls.length} URLs sequentially...`);
        for (let i = 0; i < newUrls.length; i++) {
          const url = newUrls[i]!;
          if (i > 0) await sleep(1500);
          console.log(`[ReflectiveResearchAgent] scraping: ${url}`);
          try {
            const agent = FirecrawlAgent.get();
            const result = await agent.scrape(url);
            newScrapeResults.push(result);
            allSources.push(result.url);
            console.log(`[ReflectiveResearchAgent] scrape success — title="${result.title}"`);
          } catch (e: any) {
            console.log(`[ReflectiveResearchAgent] scrape failed for ${url}: ${e.message ?? String(e)}`);
          }
        }
        console.log(`[ReflectiveResearchAgent] scraped ${newScrapeResults.length}/${newUrls.length} pages`);
      }

      // Step 3: Parallel analysis of new pages via AnalysisAgent
      if (newScrapeResults.length > 0) {
        console.log(`[ReflectiveResearchAgent] Step 3: analyzing ${newScrapeResults.length} new pages in parallel...`);
        const analysisPromises = newScrapeResults.map((sr, i) => {
          const analyst = AnalysisAgent.get(`reflective-analyst-${iteration}-${i}`);
          return analyst.summarize(question, sr).catch(e => {
            console.log(`[ReflectiveResearchAgent] analysis failed for ${sr.url}: ${e.message ?? String(e)}`);
            return null;
          });
        });
        const newSummaries = (await Promise.all(analysisPromises)).filter(s => s !== null) as AnalysisSummary[];
        allSummaries.push(...newSummaries);
        console.log(`[ReflectiveResearchAgent] received ${newSummaries.length} new summaries (total: ${allSummaries.length})`);
      }

      // Step 4: Reflect — do we have enough information?
      console.log(`[ReflectiveResearchAgent] Step 4: reflecting on gathered research...`);
      const researchSoFar = allSummaries.map((s, i) =>
        `--- Source ${i + 1}: ${s.title} (${s.url}) ---\n${s.summary}`
      ).join("\n\n");

      const reflectionSession = new LlmSession({ model: "gpt-5-mini" });
      reflectionSession.addMessage({
        role: "system",
        content: [{ tag: "text", val: "You are a research quality evaluator. Given a question and research summaries gathered so far, decide if the research is sufficient to provide a comprehensive answer. If the research IS sufficient, start your response with DONE and explain why. If the research is NOT sufficient, start your response with NEEDS_MORE_RESEARCH, explain what gaps remain, and provide 1-3 new search queries to fill those gaps (one per line, prefixed with QUERY:)." }],
      });
      reflectionSession.addMessage({
        role: "user",
        content: [{ tag: "text", val: `Original question: ${question}\n\nResearch summaries gathered (${allSummaries.length} sources):\n${researchSoFar}` }],
      });
      const reflectionResponse = reflectionSession.send();
      const reflectionText = extractTextFromResponse(reflectionResponse);
      console.log(`[ReflectiveResearchAgent] reflection: ${reflectionText.slice(0, 200)}...`);

      if (reflectionText.startsWith("DONE")) {
        console.log(`[ReflectiveResearchAgent] reflection says DONE at iteration ${iteration}`);
        break;
      }

      // Extract new queries from reflection
      const queryLines = reflectionText.split("\n").filter(l => l.startsWith("QUERY:"));
      currentQueries = queryLines.map(l => l.replace("QUERY:", "").trim()).filter(q => q.length > 0);
      if (currentQueries.length === 0) {
        console.log(`[ReflectiveResearchAgent] no new queries extracted, stopping`);
        break;
      }
      console.log(`[ReflectiveResearchAgent] new queries for next iteration: ${JSON.stringify(currentQueries)}`);
    }

    // Final synthesis
    console.log(`[ReflectiveResearchAgent] Final synthesis — ${allSummaries.length} total summaries, ${iteration} iterations`);
    const context = allSummaries.map((s, i) =>
      `--- Source ${i + 1}: ${s.title} (${s.url}) ---\n${s.summary}`
    ).join("\n\n");

    const synthesisSession = new LlmSession({ model: "gpt-5-mini" });
    synthesisSession.addMessage({
      role: "system",
      content: [{ tag: "text", val: "You are a research assistant. Synthesize all the provided source summaries into a comprehensive, well-structured answer. Cite sources where relevant. Be thorough — this research went through multiple rounds of gathering information." }],
    });
    synthesisSession.addMessage({
      role: "user",
      content: [{ tag: "text", val: `Question: ${question}\n\nSource summaries:\n${context}` }],
    });
    const finalResponse = synthesisSession.send();
    const answer = extractTextFromResponse(finalResponse);
    console.log(`[ReflectiveResearchAgent] final answer length=${answer.length}`);

    return {
      answer,
      sources: allSources,
      iterations: iteration,
    };
  }
}

// ---------------------------------------------------------------------------
// LlmSession — helper for managing LLM conversation events
// ---------------------------------------------------------------------------

class LlmSession {
  config: llm.Config;
  events: llm.Event[];

  constructor(config: llm.Config) {
    this.config = config;
    this.events = [];
  }

  addMessage(message: llm.Message) {
    this.events.push({
      tag: "message",
      val: message,
    });
  }

  addToolResult(toolResult: llm.ToolResult) {
    this.events.push({
      tag: "tool-results",
      val: [toolResult]
    })
  }

  addToolResults(toolResults: llm.ToolResult[]) {
    this.events.push({
      tag: "tool-results",
      val: toolResults
    });
  }

  send(): llm.Response {
    console.log(`[LlmSession] sending ${this.events.length} events to LLM (model=${this.config.model ?? "default"})`);
    let response = llm.send(this.events, this.config);
    console.log(`[LlmSession] received response — ${response.content.length} content parts, ${response.toolCalls.length} tool calls`);
    this.events.push({
      tag: "response",
      val: response
    });
    return response;
  }
}
