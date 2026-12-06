import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { env, envPresence } from "@/lib/env";

export type AssistantEffectiveAiMode =
  | "deterministic_forced"
  | "deterministic_no_key"
  | "external_ai_enabled";

export interface DotEnvAiFilePosture {
  scannedFiles: string[];
  openAiApiKeyDefinedInDotEnv: boolean;
  aiForceDeterministicDefinedInDotEnv: boolean;
  aiForceDeterministicInDotEnv: boolean;
  dotEnvEffectiveMode: AssistantEffectiveAiMode | null;
}

export interface AssistantDataGovernancePosture {
  aiForceDeterministicDefined: boolean;
  aiForceDeterministic: boolean;
  openAiApiKeyConfigured: boolean;
  configuredModel: string;
  effectiveMode: AssistantEffectiveAiMode;
  externalAiPermitted: boolean;
  dataMinimizationScope: "role_scoped_facts_only";
  financialMutationCapability: "none_read_only_sql";
  dotEnvFilesPresent: string[];
  hostDotEnvPosture: DotEnvAiFilePosture;
  badgeLabel: string;
  badgeTone: "green" | "amber" | "blue";
  summaryTr: string;
}

const DOTENV_CANDIDATES = [".env", ".env.local", ".env.production", ".env.development"] as const;

function parseForceDeterministicFlag(raw: string | undefined): {
  defined: boolean;
  effective: boolean;
} {
  if (raw === undefined) return { defined: false, effective: true };
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (trimmed === "") return { defined: false, effective: true };
  if (trimmed === "0" || trimmed.toLowerCase() === "false") {
    return { defined: true, effective: false };
  }
  return { defined: true, effective: true };
}

function resolveEffectiveMode(
  aiForceDeterministic: boolean,
  openAiApiKeyConfigured: boolean,
): AssistantEffectiveAiMode {
  if (aiForceDeterministic) return "deterministic_forced";
  if (!openAiApiKeyConfigured) return "deterministic_no_key";
  return "external_ai_enabled";
}

function inspectDotEnvDirectories(dirs: readonly string[]): {
  presentFiles: string[];
  posture: DotEnvAiFilePosture;
} {
  const presentFiles: string[] = [];
  const scannedFiles: string[] = [];
  let keyDefined = false;
  let forceDefined = false;
  let forceEffective = true;

  for (const dir of dirs) {
    if (!dir) continue;
    for (const filename of DOTENV_CANDIDATES) {
      const full = path.join(dir, filename);
      if (!existsSync(full)) continue;
      if (!presentFiles.includes(filename)) {
        presentFiles.push(filename);
      }
      scannedFiles.push(filename);
      try {
        const lines = readFileSync(full, "utf8").split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith("#")) continue;
          if (/^OPENAI_API_KEY\s*=\s*\S+/.test(line)) {
            const rhs = line.replace(/^OPENAI_API_KEY\s*=\s*/, "").trim().replace(/^["']|["']$/g, "");
            if (rhs.length > 0) keyDefined = true;
          }
          if (/^AI_FORCE_DETERMINISTIC\s*=/.test(line)) {
            const rhs = line.replace(/^AI_FORCE_DETERMINISTIC\s*=\s*/, "");
            const parsed = parseForceDeterministicFlag(rhs);
            if (parsed.defined) {
              forceDefined = true;
              forceEffective = parsed.effective;
            }
          }
        }
      } catch {
        // Dosya okuma izni yoksa yalnızca varlığı raporlanır; gizli değer asla okunmaz/loglanmaz.
      }
    }
  }

  return {
    presentFiles,
    posture: {
      scannedFiles: [...new Set(scannedFiles)],
      openAiApiKeyDefinedInDotEnv: keyDefined,
      aiForceDeterministicDefinedInDotEnv: forceDefined,
      aiForceDeterministicInDotEnv: forceEffective,
      dotEnvEffectiveMode:
        scannedFiles.length > 0 ? resolveEffectiveMode(forceEffective, keyDefined) : null,
    },
  };
}

/**
 * F6.3 / Release Karar Tablosu §6 Yönetişim:
 * Hedef host ve çalışma zamanı dış AI / veri yönetişimi duruşunu ölçer.
 * KESİNLİKLE hiçbir gizli anahtar değerini, önekini veya özetini döndürmez veya loglamaz;
 * yalnız boolean varlık durumunu ve etkin çalışma modunu (`deterministic_forced` |
 * `deterministic_no_key` | `external_ai_enabled`) raporlar.
 */
export function getAssistantDataGovernancePosture(
  envSource?: Record<string, string | undefined>,
  opts?: { cwd?: string; extraDotEnvDirs?: readonly string[] },
): AssistantDataGovernancePosture {
  let aiForceDeterministicDefined: boolean;
  let aiForceDeterministic: boolean;
  let openAiApiKeyConfigured: boolean;
  let configuredModel: string;

  if (envSource !== undefined) {
    const forceParsed = parseForceDeterministicFlag(envSource.AI_FORCE_DETERMINISTIC);
    const rawKey = envSource.OPENAI_API_KEY;
    const rawModel = envSource.OPENAI_MODEL?.trim();
    aiForceDeterministicDefined = forceParsed.defined;
    aiForceDeterministic = forceParsed.effective;
    openAiApiKeyConfigured = Boolean(rawKey && rawKey.trim().length > 0);
    configuredModel = rawModel && rawModel.length > 0 ? rawModel : "gpt-5.5";
  } else {
    const presence = envPresence();
    aiForceDeterministicDefined = Boolean(
      presence.find((p) => p.name === "AI_FORCE_DETERMINISTIC")?.set,
    );
    aiForceDeterministic = env.aiForceDeterministic;
    openAiApiKeyConfigured = Boolean(
      presence.find((p) => p.name === "OPENAI_API_KEY")?.set || env.openaiApiKey,
    );
    configuredModel = env.openaiModel;
  }

  const effectiveMode = resolveEffectiveMode(aiForceDeterministic, openAiApiKeyConfigured);
  const externalAiPermitted = effectiveMode === "external_ai_enabled";

  const baseDir = opts?.cwd ?? process.cwd();
  const dirs = [baseDir, ...(opts?.extraDotEnvDirs ?? [])];
  const dotEnv = inspectDotEnvDirectories(dirs);

  let badgeLabel: string;
  let badgeTone: "green" | "amber" | "blue";
  let summaryTr: string;

  if (effectiveMode === "deterministic_forced") {
    badgeLabel = "AI Yönetişim: Kapalı Devre Deterministik";
    badgeTone = "green";
    summaryTr =
      "AI_FORCE_DETERMINISTIC etkin; dış ağa hiçbir veri çıkmaz, tüm yanıtlar yerel deterministik motor ve salt-okunur SQL ile üretilir.";
  } else if (effectiveMode === "deterministic_no_key") {
    badgeLabel = "AI Yönetişim: Deterministik (Anahtar Tanımsız)";
    badgeTone = "blue";
    summaryTr =
      "Harici sağlayıcı anahtarı tanımlı değil; dış ağ çağrısı yapılmaz, tüm yanıtlar yerel deterministik motorla üretilir.";
  } else {
    badgeLabel = "AI Yönetişim: Harici AI Etkin (Rol-Kapsamlı Özet)";
    badgeTone = "amber";
    summaryTr =
      "Harici model etkin; yalnız rol-yetkili özet DecisionFacts gönderilir (parola, oturum jetonu, tam IBAN ve yetkisiz rol verisi çıkarılır), hata/zaman aşımında deterministik fallback çalışır.";
  }

  return {
    aiForceDeterministicDefined,
    aiForceDeterministic,
    openAiApiKeyConfigured,
    configuredModel,
    effectiveMode,
    externalAiPermitted,
    dataMinimizationScope: "role_scoped_facts_only",
    financialMutationCapability: "none_read_only_sql",
    dotEnvFilesPresent: dotEnv.presentFiles,
    hostDotEnvPosture: dotEnv.posture,
    badgeLabel,
    badgeTone,
    summaryTr,
  };
}
