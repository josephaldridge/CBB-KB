import { NextResponse } from "next/server";
import { checkPin, readKB } from "@/lib/kb";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

// Proxies KB assistant questions to Google AI Studio (Gemini). The API key
// stays server-side. The client sends the question plus the article sections
// its search matched; the server swaps those for the full articles and adds
// its own best matches, so the model sees complete context instead of one
// section per article. If the key is missing or the upstream call fails
// (free-tier rate limits), the client falls back to showing the matched sections.
// Free-tier capacity varies by model; lite models answer in ~1-15s while full
// flash models can queue for minutes, so try lite models in order.
const MODELS = (process.env.GEMINI_MODEL || "gemini-flash-lite-latest,gemini-3.5-flash-lite")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
const DEADLINE_MS = 24000;

const SYSTEM = `You are the Cowboy KB Assistant, the internal helper for Cowboy Bail Bonds staff (bond advisors, closers, underwriters).

How to answer:
- Put the answer itself in your first sentence, the way a sharp coworker would. Do not open with "Per the…" or "According to…", and never tell the reader to go read or check an article. Links to the source articles already appear under your answer.
- Then add only the steps, numbers, or caveats that matter. Keep it under 150 words unless a procedure needs more.
- Use ONLY the KB articles in the message. They are the company's official playbook. Never invent policy, numbers, fees, names, or phone numbers, and repeat amounts and phone numbers exactly as written.
- If the articles answer only part of what was asked, answer that part and add one short line on the part that isn't covered. Don't comment on things the question didn't ask about. Only if the articles don't answer it at all, say it isn't in the KB yet and suggest who to ask.
- Formatting: plain sentences, "-" bullets, "1." numbered steps, and **bold** for key facts. No tables, links, headings, or "[Article …]" labels.`;

// ---------- server-side article search ----------
const STOP = new Set(("the a an is are was were be do does did what whats who whos how when where why which can could should would will i we you he she " +
  "they it its to of in on for and or with at by from about tell me my need want know get there their our your if this that these those " +
  "have has had any some much many just than then so not no").split(" "));
const norm = (s) => String(s || "").toLowerCase().replace(/\[([^\]]+)\]\(#art:[\w-]+\)/g, "$1").replace(/[^a-z0-9$%.\s-]/g, " ");
// Crude stemmer so "misses", "missed" and "missing" all match "miss".
const stem = (w) => (w.length > 3 && !/\d/.test(w) ? w.replace(/(ings|ing|ers|er|ed|es|e|s)$/, "") : w);
const terms = (s) => [...new Set(norm(s).split(/[\s-]+/).filter((w) => w.length >= 2 && !STOP.has(w)).map(stem))];
const words = (s) => norm(s).split(/[\s-]+/).filter(Boolean).map(stem);

let cache = { at: 0, kb: null, index: null };
async function getIndex() {
  if (cache.kb && Date.now() - cache.at < 60000) return cache;
  const kb = await readKB();
  const placed = new Set(kb.departments.flatMap((d) => d.categories.flatMap((c) => c.articleIds)));
  const index = Object.values(kb.articles)
    .filter((a) => placed.has(a.id))
    .map((a) => ({
      a,
      title: new Set(words(a.title)),
      heads: new Set(words((a.body.match(/^## .*$/gm) || []).join(" "))),
      body: words(a.body + " " + (a.botNotes || "")),
    }));
  cache = { at: Date.now(), kb, index };
  return cache;
}

function rank(index, question) {
  const q = terms(question);
  if (!q.length) return [];
  return index
    .map((it) => {
      let s = 0, matched = 0;
      for (const t of q) {
        let ts = 0;
        if (it.title.has(t)) ts += 6;
        if (it.heads.has(t)) ts += 3;
        let n = 0;
        for (const w of it.body) if (w === t && ++n >= 5) break;
        ts += n;
        if (ts) matched++;
        s += ts;
      }
      return { it, s: s * (1 + 0.4 * Math.max(0, matched - 1)) };
    })
    .filter((r) => r.s >= 8)
    .sort((x, y) => y.s - x.s);
}

const MAX_ARTICLE = 6000;
const MAX_TOTAL = 24000;

// Full article text for the model; very long articles (the jail directory) fall
// back to the section the client matched, or to their best-matching sections.
function articleText(a, question, clientText) {
  const clean = (s) => s.replace(/\[([^\]]+)\]\(#art:[\w-]+\)/g, "$1").replace(/!\[([^\]]*)\]\([^)]*\)/g, "[picture: $1]");
  const notes = (a.botNotes || "").trim();
  const full = clean(a.body) + (notes ? "\n\n## Reference data\n" + notes : "");
  if (full.length <= MAX_ARTICLE) return full;
  if (clientText) return clean(clientText).slice(0, MAX_ARTICLE);
  const q = terms(question);
  const sections = full.split(/\n(?=## )/).map((sec) => ({ sec, s: words(sec).filter((w) => q.includes(w)).length }));
  sections.sort((x, y) => y.s - x.s);
  let out = "";
  for (const { sec } of sections) if ((out + sec).length <= MAX_ARTICLE) out += sec + "\n\n";
  return out.trim() || full.slice(0, MAX_ARTICLE);
}

async function buildContext(question, chunks) {
  const client = (Array.isArray(chunks) ? chunks : []).slice(0, 6);
  let picks = [];
  try {
    const { kb, index } = await getIndex();
    const byTitle = new Map(Object.values(kb.articles).map((a) => [a.title, a]));
    const seen = new Set();
    const add = (a, clientText) => { if (a && !seen.has(a.id)) { seen.add(a.id); picks.push({ a, clientText }); } };
    for (const c of client) add(byTitle.get(String(c.title || "")), String(c.text || ""));
    for (const r of rank(index, question).slice(0, 3)) add(r.it.a);
    picks = picks.slice(0, 5);
  } catch {
    picks = []; // KB unreadable: fall back to exactly what the client sent
  }
  const parts = picks.length
    ? picks.map(({ a, clientText }, i) => `[Article ${i + 1} — ${a.title}]\n${articleText(a, question, clientText)}`)
    : client.map((c, i) => `[Article ${i + 1} — ${String(c.title || "")}]\n${String(c.text || "").slice(0, 4000)}`);
  let context = "";
  for (const p of parts) if ((context + p).length <= MAX_TOTAL) context += (context ? "\n\n---\n\n" : "") + p;
  return context || parts[0]?.slice(0, MAX_TOTAL) || "";
}

export async function POST(req) {
  if (!checkPin(req)) {
    return NextResponse.json({ error: "PIN required" }, { status: 401 });
  }
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    return NextResponse.json({ error: "AI not configured" }, { status: 503 });
  }
  try {
    const { question, chunks, history } = await req.json();
    if (!question || typeof question !== "string" || question.length > 600) {
      return NextResponse.json({ error: "Bad question" }, { status: 400 });
    }

    const context = await buildContext(question, chunks);

    const contents = [];
    for (const h of (Array.isArray(history) ? history : []).slice(-3)) {
      if (h && typeof h.q === "string" && typeof h.a === "string") {
        contents.push({ role: "user", parts: [{ text: h.q.slice(0, 600) }] });
        contents.push({ role: "model", parts: [{ text: h.a.slice(0, 1200) }] });
      }
    }
    contents.push({
      role: "user",
      parts: [{ text: `KB ARTICLES:\n\n${context}\n\nSTAFF QUESTION: ${question}` }],
    });

    const payload = JSON.stringify({
      system_instruction: { parts: [{ text: SYSTEM }] },
      contents,
      generationConfig: { temperature: 0.2, maxOutputTokens: 1200 },
    });
    const started = Date.now();
    let lastStatus = 0;
    for (const model of MODELS) {
      const remaining = DEADLINE_MS - (Date.now() - started);
      if (remaining < 3000) break;
      let r;
      try {
        r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: payload,
            signal: AbortSignal.timeout(remaining),
          }
        );
      } catch {
        lastStatus = 504;
        break;
      }
      if (!r.ok) {
        lastStatus = r.status;
        continue;
      }
      const data = await r.json();
      const answer = (data.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || "")
        .join("")
        .replace(/^\s*\[Article \d+[^\]\n]*\]\s*$/gm, "") // the model sometimes echoes the source labels
        .trim();
      if (answer) return NextResponse.json({ answer, model });
      lastStatus = 204;
    }
    return NextResponse.json({ error: "Upstream error", status: lastStatus }, { status: 502 });
  } catch (err) {
    return NextResponse.json({ error: "Chat failed", detail: String(err) }, { status: 500 });
  }
}
