# Research Agent — Golem Agentic Design Patterns Demo

A multi-agent research system built on [Golem](https://golem.cloud), demonstrating key agentic design patterns using WebAssembly components and the Golem TypeScript SDK.

## Agents

### FirecrawlAgent (ephemeral)
Utility agent that wraps the [Firecrawl API](https://firecrawl.dev) for web search and scraping.

- `search(query, limit)` — searches the web, returns titles, descriptions, and URLs
- `scrape(url)` — fetches a page and returns its content as markdown

Stateless — each call is independent with no persistent state.

### ChatAgent (durable)
Conversational research assistant with persistent chat history. Uses an LLM (GPT-5-mini) with tool-use to search and scrape the web via FirecrawlAgent.

- `ask(question)` — sends a question to the LLM, which can call `web_search` and `scrape_page` tools
- `history()` — returns the full conversation history

Because it's durable, follow-up questions retain prior context across invocations.

### AnalysisAgent (durable)
Summarizes a single scraped web page in the context of a research question. Called in parallel by ResearchAgent and ReflectiveResearchAgent to process multiple pages concurrently.

- `summarize(question, scrapeResult)` — extracts and summarizes relevant information from a page

Each parallel call creates a separate named instance (e.g., `analyst-0`, `analyst-1`), enabling true concurrent execution.

### ResearchAgent (ephemeral)
Single-pass research agent. Demonstrates **parallel agent-to-agent RPC**.

Flow:
1. **Search** — calls FirecrawlAgent to search the web (3 results)
2. **Sequential scrape** — scrapes each URL one at a time (with delays to respect Firecrawl rate limits)
3. **Parallel analysis** — fans out to multiple AnalysisAgent instances via `Promise.all()` to summarize pages concurrently
4. **Synthesize** — LLM combines all summaries into a final answer

### ReflectiveResearchAgent (ephemeral)
Multi-pass research agent with a **reflection loop**. Iteratively gathers and evaluates research until confident.

Flow (per iteration, max 3):
1. **Search** — sequential searches for current queries
2. **Sequential scrape** — scrapes new URLs with rate-limit delays
3. **Parallel analysis** — fans out to AnalysisAgent instances
4. **Reflect** — LLM evaluates: "Do I have enough information?"
   - If yes → responds with `DONE`, exits loop
   - If no → responds with `NEEDS_MORE_RESEARCH` and `QUERY: <refined search term>` lines
5. **Synthesize** — final LLM call combines all accumulated summaries

### SlowWorker + ParallelTestAgent (test agents)
Minimal agents for verifying parallel RPC works correctly.

- **SlowWorker** (durable) — sleeps 2 seconds, returns a message
- **ParallelTestAgent** (ephemeral) — calls 3 SlowWorker instances in parallel via `Promise.all()`

If parallel RPC is working, ParallelTestAgent completes in ~2s instead of ~6s.

## Design Patterns Demonstrated

| Pattern | Where |
|---|---|
| **Durable vs Ephemeral** | ChatAgent/AnalysisAgent (durable, persistent state) vs FirecrawlAgent/ResearchAgent (ephemeral, stateless) |
| **Agent-to-Agent RPC** | ChatAgent → FirecrawlAgent, ResearchAgent → FirecrawlAgent |
| **Parallel RPC (fan-out)** | ResearchAgent/ReflectiveResearchAgent → multiple AnalysisAgent instances via `Promise.all()` |
| **Reflection Loop** | ReflectiveResearchAgent's iterative gather → reflect → refine cycle |
| **LLM Tool Use** | ChatAgent's LLM autonomously picks search/scrape tools |

## Why Firecrawl?

[Firecrawl](https://firecrawl.dev) converts web pages to clean markdown, which is ideal for LLM consumption. Raw HTML is noisy and wastes tokens — Firecrawl strips navigation, ads, and boilerplate, returning just the content.

### Firecrawl Limitations

- **Rate limits on free tier**: The free plan allows only 2 concurrent requests. This is why scraping is done sequentially with 1.5s delays between calls, while the parallel fan-out pattern is demonstrated on AnalysisAgent (LLM calls) instead.
- **Some sites block scraping**: Sites like Facebook, Reddit, and other social media platforms often block or heavily restrict automated scraping. Firecrawl may return errors or empty content for these URLs. The agents handle this gracefully — failed scrapes are logged and skipped, and the research continues with whatever pages were successfully scraped.
- **YouTube pages**: Scraping YouTube returns minimal content (just the page metadata, not video transcripts). These tend to be low-value sources for research.

## Setup

1. Create a `.env` file with your API keys:

```
OPENAI_API_KEY=your-openai-key
FIRECRAWL_API_KEY=your-firecrawl-key
```

2. Export the environment variables and build:

```bash
set -a && source .env && set +a
golem build
golem deploy --reset
```

## Usage

```bash
# Chat agent (durable, conversational)
let chat = chat-agent("my-research")
chat.ask("What is WebAssembly?")
chat.ask("How does it compare to Docker?")  # remembers context

# Research agent (single-pass)
let ragent = research-agent()
ragent.research("What are the latest developments in quantum computing?")

# Reflective research agent (multi-pass with reflection)
let deep = reflective-research-agent()
deep.research("How does India's UPI compare to China's Alipay and WeChat Pay in architecture, adoption, and regulation?")

# Test parallel RPC
let test = parallel-test-agent()
test.run()
```
