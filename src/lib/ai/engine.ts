import type { Pool } from "pg";
import { loadDecisionFacts, type DecisionFact } from "@/lib/facts/engine";
import { scopeFactsForRole } from "@/lib/assistant/visibility";
import type { AppRole } from "@/lib/authz/matrix";
import { istanbulDateISO } from "@/lib/reports/rules";
import { audit } from "@/lib/audit";
import {
  buildDeterministicAnswer,
  buildModelPrompt,
  mutationIntent,
  sanitizeQuestion,
  selectFactsForQuestion,
  type AiResponseMode,
} from "./rules";
import { executePlannedTools, type ToolEvidenceRecord } from "./tools";

function extractOutputText(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const obj = json as { output_text?: unknown; output?: unknown };
  if (typeof obj.output_text === "string" && obj.output_text.trim()) return obj.output_text.trim();
  if (!Array.isArray(obj.output)) return null;
  const parts: string[] = [];
  for (const item of obj.output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (!c || typeof c !== "object") continue;
      const text = (c as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("").trim() || null;
}

/**
 * Read env lazily — the Faz 25 fix, applied to the same trap in a second place.
 *
 * `import { env }` at module scope made this file (and therefore facts/engine, and therefore any
 * gate that touches the assistant) unimportable without a DATABASE_URL, because env.ts validates
 * at module load. phase38:verify hit exactly that and could not run under its own documented
 * command. Startup validation still happens — @/lib/db imports env statically and every server
 * path goes through the pool.
 *
 * BEHAVIOUR IS UNCHANGED: the same two values are read, in the same place, before any request.
 * The kill switch below is evaluated exactly as before.
 */
async function readEnv() {
  const { env } = await import("@/lib/env");
  return env;
}

const OPENAI_TIMEOUT_MS = 15_000;
const STRICT_AI_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AiProviderTestOverrides {
  fetchImpl?: typeof fetch;
  envOverride?: {
    openaiApiKey?: string;
    openaiModel?: string;
    aiForceDeterministic?: boolean;
  };
}

async function callOpenAI(
  question: string,
  facts: DecisionFact[],
  overrides?: AiProviderTestOverrides,
): Promise<{ text: string; model: string } | null> {
  const baseEnv = await readEnv();
  const env = overrides?.envOverride
    ? {
        openaiApiKey: overrides.envOverride.openaiApiKey,
        openaiModel: overrides.envOverride.openaiModel ?? baseEnv.openaiModel,
        aiForceDeterministic:
          overrides.envOverride.aiForceDeterministic ?? baseEnv.aiForceDeterministic,
      }
    : baseEnv;
  const apiKey = env.openaiApiKey;
  if (!apiKey || env.aiForceDeterministic) return null;
  const model = env.openaiModel;
  const prompt = buildModelPrompt(question, facts);
  const fetchFn = overrides?.fetchImpl ?? fetch;
  const res = await fetchFn("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      instructions: "Yaniti yalniz verilen facts'e dayandir. Finansal kayit mutasyonu onerme veya yaptigini soyleme.",
      input: prompt,
    }),
    signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`OpenAI HTTP ${res.status}: ${res.statusText}`);
  }
  const rawBody = await res.text();
  if (!rawBody || !rawBody.trim()) {
    throw new Error("OpenAI bos yanit govdesi dondurdu");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    throw new Error("OpenAI gecersiz JSON yaniti dondurdu");
  }
  const text = extractOutputText(parsedJson);
  if (!text) {
    throw new Error("OpenAI yanit metni bos dondu");
  }
  return { text, model };
}

export interface AskAnswerResult {
  id: string;
  question: string;
  answerMd: string;
  responseMode: AiResponseMode;
  model: string | null;
  sourceFactKeys: string[];
  sourceHrefs: string[];
  safetyNotes: string[];
  mutationRefused?: boolean;
  toolEvidence?: ToolEvidenceRecord[];
  selectedFacts?: DecisionFact[];
}

export interface AnswerQuestionInput {
  question: string;
  reportId?: string | null;
  forceDeterministic?: boolean;
  /** Faz 40 (A2 / B2-07): pre-scoped visible facts so withheld facts never enter deterministic text or LLM prompts. */
  preScopedFacts?: readonly DecisionFact[];
  /** Faz 40 (A2 / B2-07): optional caller role used to filter `loadDecisionFacts` when `preScopedFacts` is omitted. */
  role?: AppRole;
  /** F6.3: optional provider overrides for deterministic mock testing of external AI & fallback. */
  providerOverrides?: AiProviderTestOverrides;
}

export async function answerQuestion(
  pool: Pool,
  input: AnswerQuestionInput,
  actorId: string,
): Promise<AskAnswerResult> {
  const question = sanitizeQuestion(input.question);
  const todayISO = istanbulDateISO();
  const asksMutation = mutationIntent(question);
  let facts: DecisionFact[];
  if (input.preScopedFacts) {
    facts = [...input.preScopedFacts];
  } else {
    const loaded = await loadDecisionFacts(pool, todayISO);
    facts = input.role ? scopeFactsForRole(input.role, loaded).visible : loaded;
  }

  let toolEvidences: ToolEvidenceRecord[] = [];
  if (!mutationIntent(question) && typeof pool?.query === "function") {
    const toolRun = await executePlannedTools(pool, question, todayISO, input.role);
    const scopedToolFacts = input.role ? scopeFactsForRole(input.role, toolRun.facts).visible : toolRun.facts;
    facts = [...scopedToolFacts, ...facts];
    toolEvidences = toolRun.evidences;
  }

  const selectedFacts = selectFactsForQuestion(question, facts);
  const draft = buildDeterministicAnswer(question, facts, toolEvidences);
  const safetyNotes = [...draft.safetyNotes];
  let answerMd = draft.answerMd;
  let responseMode: AiResponseMode = "deterministic";
  let model: string | null = null;

  if (!mutationIntent(question) && !input.forceDeterministic) {
    if (selectedFacts.length > 0 || toolEvidences.length > 0) {
      try {
        const modelAnswer = await callOpenAI(question, selectedFacts, input.providerOverrides);
        if (modelAnswer) {
          const evidenceFooter =
            toolEvidences.length > 0
              ? [
                  "",
                  "---",
                  "SQL Kanıt İzi (Salt-Okunur):",
                  ...toolEvidences.map(
                    (ev) => `- ${ev.tool} · Tablo: ${ev.table} · Kayıt: ${ev.count} · Baz: ${ev.asOf} · ${ev.sourceHref}`,
                  ),
                ].join("\n")
              : "";
          answerMd = `${modelAnswer.text}${evidenceFooter}`;
          responseMode = "openai";
          model = modelAnswer.model;
        }
      } catch (e) {
        responseMode = "fallback";
        safetyNotes.push(`Model cagrisi basarisiz; deterministik cevaba donuldu: ${(e as Error).message}`);
      }
    }
  }

  const sourceFactKeys = selectedFacts.map((f) => f.key);
  const fallbackGuidanceHrefs =
    !asksMutation && selectedFacts.length === 0 && toolEvidences.length === 0
      ? ["/overview", "/data/imports/v2", "/data/assumptions"]
      : [];
  const sourceHrefs = [
    ...new Set([
      ...toolEvidences.map((ev) => ev.sourceHref),
      ...selectedFacts.map((f) => f.sourceHref),
      ...fallbackGuidanceHrefs,
    ]),
  ];
  const client = await pool.connect();
  try {
    await client.query("begin");
    let activeLegalEntityId: string | null = null;
    await client.query("savepoint sp_ai_entity_ctx");
    try {
      const ctxRes = await client.query<{ le_id: string | null }>(
        `select public.current_legal_entity_id()::text as le_id`,
      );
      activeLegalEntityId = ctxRes.rows[0]?.le_id ?? null;
      await client.query("release savepoint sp_ai_entity_ctx");
    } catch {
      await client.query("rollback to savepoint sp_ai_entity_ctx").catch(() => undefined);
      await client.query("release savepoint sp_ai_entity_ctx").catch(() => undefined);
      activeLegalEntityId = null;
    }

    const ins = await client.query<{ id: string }>(
      `insert into public.ai_response_snapshots
         (question, answer_md, response_mode, model, source_fact_keys, source_hrefs, report_id, safety_notes, meta)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
      [
        question,
        answerMd,
        responseMode,
        model,
        sourceFactKeys,
        sourceHrefs,
        input.reportId ?? null,
        safetyNotes,
        JSON.stringify({
          selectedFactCount: selectedFacts.length,
          toolEvidence: toolEvidences,
          actorId,
          legalEntityId: activeLegalEntityId,
          mutationRefused: asksMutation,
        }),
      ],
    );
    const id = ins.rows[0].id;
    await audit(client, {
      actor: actorId, action: "answer_question", entityTable: "ai_response_snapshots", entityId: id,
      after: {
        responseMode,
        model,
        reportId: input.reportId ?? null,
        sourceFactKeys,
        toolCount: toolEvidences.length,
        mutationRefused: asksMutation,
      },
    });
    await client.query("commit");
    return {
      id,
      question,
      answerMd,
      responseMode,
      model,
      sourceFactKeys,
      sourceHrefs,
      safetyNotes,
      mutationRefused: asksMutation,
      toolEvidence: toolEvidences,
      selectedFacts,
    };
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

export async function answerReportQuestion(
  pool: Pool,
  reportId: string,
  actorId: string,
  role?: AppRole,
): Promise<AskAnswerResult> {
  const trimmedReportId = (reportId ?? "").trim();
  if (!STRICT_AI_UUID_RE.test(trimmedReportId)) {
    throw new Error("Geçersiz rapor kimliği");
  }
  const report = await pool.query<{ report_type: string; body_md: string; meta: Record<string, unknown> | null }>(
    `select report_type, body_md, meta from public.reports where id=$1`,
    [trimmedReportId],
  );
  const r = report.rows[0];
  const prompt =
    typeof r?.meta?.commentary_prompt === "string"
      ? r.meta.commentary_prompt
      : "Bu raporu karar verici icin yorumla; yalniz deterministik facts'e dayan.";
  return answerQuestion(pool, {
    question: `Rapor yorumu (${r?.report_type ?? "rapor"}): ${prompt}`,
    reportId: trimmedReportId,
    role,
  }, actorId);
}

const AI_SNAPSHOT_ENTITY_EXPR = `(
  case
    when (s.meta->>'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then (s.meta->>'legalEntityId')::uuid
    else null
  end
)`;

const AI_SNAPSHOT_ISOLATION_SQL = `
  (
    public.current_legal_entity_id() is null
    or ${AI_SNAPSHOT_ENTITY_EXPR} = public.current_legal_entity_id()
    or (
      ${AI_SNAPSHOT_ENTITY_EXPR} is null
      and exists (
        select 1
          from public.legal_entities le
         where le.id = public.current_legal_entity_id()
           and le.is_default = true
      )
    )
  )
  and (
    s.conversation_id is null
    or exists (
      select 1
        from public.assistant_conversations c
       where c.id = s.conversation_id
    )
  )
  and (
    s.report_id is null
    or exists (
      select 1
        from public.reports rp
       where rp.id = s.report_id
    )
  )
`;

export async function loadAiResponse(pool: Pool, id: string) {
  const trimmed = (id ?? "").trim();
  if (!STRICT_AI_UUID_RE.test(trimmed)) {
    return undefined;
  }
  let r;
  try {
    r = await pool.query(
      `select s.id, s.question, s.answer_md, s.response_mode, s.model, s.source_fact_keys, s.source_hrefs,
              s.report_id, s.safety_notes, s.meta,
              to_char(s.created_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as created_at
       from public.ai_response_snapshots s
       where s.id = $1
         and ${AI_SNAPSHOT_ISOLATION_SQL}`,
      [trimmed],
    );
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "42883" || code === "42P01" || code === "42703") {
      r = await pool.query(
        `select id, question, answer_md, response_mode, model, source_fact_keys, source_hrefs,
                report_id, safety_notes, meta,
                to_char(created_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as created_at
         from public.ai_response_snapshots where id=$1`,
        [trimmed],
      );
    } else {
      throw err;
    }
  }
  return r.rows[0] as
    | {
        id: string; question: string; answer_md: string; response_mode: AiResponseMode; model: string | null;
        source_fact_keys: string[]; source_hrefs: string[]; report_id: string | null; safety_notes: string[];
        meta: Record<string, unknown> | null; created_at: string;
      }
    | undefined;
}

export async function listAiResponses(pool: Pool, limit = 20, reportId?: string) {
  if (reportId !== undefined && !STRICT_AI_UUID_RE.test(reportId.trim())) {
    return [];
  }
  const cleanReportId = reportId?.trim();
  let r;
  try {
    r = await pool.query(
      cleanReportId
        ? `select s.id, s.question, s.response_mode, s.model, s.source_fact_keys, s.source_hrefs,
                  to_char(s.created_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as created_at
           from public.ai_response_snapshots s
           where s.report_id = $1
             and ${AI_SNAPSHOT_ISOLATION_SQL}
           order by s.created_at desc limit $2`
        : `select s.id, s.question, s.response_mode, s.model, s.source_fact_keys, s.source_hrefs,
                  to_char(s.created_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as created_at
           from public.ai_response_snapshots s
           where ${AI_SNAPSHOT_ISOLATION_SQL}
           order by s.created_at desc limit $1`,
      cleanReportId ? [cleanReportId, limit] : [limit],
    );
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "42883" || code === "42P01" || code === "42703") {
      r = await pool.query(
        cleanReportId
          ? `select id, question, response_mode, model, source_fact_keys, source_hrefs,
                    to_char(created_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as created_at
             from public.ai_response_snapshots where report_id=$1 order by created_at desc limit $2`
          : `select id, question, response_mode, model, source_fact_keys, source_hrefs,
                    to_char(created_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as created_at
             from public.ai_response_snapshots order by created_at desc limit $1`,
        cleanReportId ? [cleanReportId, limit] : [limit],
      );
    } else {
      throw err;
    }
  }
  return r.rows as Array<{ id: string; question: string; response_mode: AiResponseMode; model: string | null; source_fact_keys: string[]; source_hrefs: string[]; created_at: string }>;
}
