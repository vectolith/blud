/**
 * On-device inference: Blud Lite runs on the phone's own GPU.
 *
 * The weights are Qwen3-1.7B Q6_K (Apache-2.0), ~1.4 GB, downloaded once from
 * Hugging Face into the app's private documents directory, then run by llama.rn
 * (llama.cpp bound into React Native: Metal on iOS, OpenCL/GPU on Android).
 * Cost per user: zero. No keys, no server, unlimited users.
 *
 * Q6_K is the pick for quality, matching the Q6 preference for Ash Prime; the
 * weights are the Qwen3-1.7B base model, not an Ash Prime quant (Ash Prime is
 * 8B, so its smallest GGUF is 5 GB, too large for a phone).
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Directory, DownloadTask, File, Paths } from "expo-file-system";
import { initLlama, type LlamaContext, type TokenData } from "llama.rn";

export interface LocalModelSpec {
  name: string;
  fileName: string;
  url: string;
  /** Exact byte size of the GGUF; a file of any other size is a partial download. */
  expectedBytes: number;
  contextSize: number;
}

/** The one model the phone runs. Swap the URL, size and name together to change it. */
export const LOCAL_MODEL: LocalModelSpec = {
  name: "Blud Lite (Qwen3 1.7B)",
  fileName: "qwen3-1.7b-q6_k.gguf",
  url: "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q6_K.gguf",
  expectedBytes: 1417755200,
  contextSize: 4096
};

export interface LocalDownloadProgress {
  bytesWritten: number;
  /** -1 when the server did not send a Content-Length header. */
  totalBytes: number;
}

export type LocalPhase =
  | { phase: "idle" }
  | { phase: "downloading"; progress: LocalDownloadProgress }
  | { phase: "loading" }
  | { phase: "ready" }
  | { phase: "error"; message: string };

export interface LocalTurn {
  role: "user" | "assistant";
  text: string;
}

export interface StoredTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
}

const SYSTEM_PROMPT = "You are Blud, a friendly, helpful AI assistant. Answer clearly and concisely.";

let currentPhase: LocalPhase = { phase: "idle" };
const phaseListeners = new Set<(phase: LocalPhase) => void>();

function setPhase(next: LocalPhase): void {
  currentPhase = next;
  for (const listener of phaseListeners) listener(next);
}

/** Follow the model's lifecycle (download, load, ready). Returns an unsubscribe. */
export function onLocalPhase(listener: (phase: LocalPhase) => void): () => void {
  phaseListeners.add(listener);
  listener(currentPhase);
  return () => {
    phaseListeners.delete(listener);
  };
}

let contextPromise: Promise<LlamaContext> | null = null;
let activeContext: LlamaContext | null = null;
let cancelRequested = false;

function modelDirectory(): Directory {
  return new Directory(Paths.document, "models");
}

function modelFile(): File {
  return new File(modelDirectory(), LOCAL_MODEL.fileName);
}

/** Download the GGUF into app-private storage on first use; reuse it afterwards. */
async function ensureModelFile(): Promise<File> {
  const dir = modelDirectory();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const file = modelFile();
  // Only an exact-size file is the complete model. Anything else (a download cut
  // short by a closed app or a dropped connection) is removed and fetched again.
  if (file.exists) {
    if (file.size === LOCAL_MODEL.expectedBytes) return file;
    file.delete();
  }
  setPhase({ phase: "downloading", progress: { bytesWritten: 0, totalBytes: LOCAL_MODEL.expectedBytes } });
  const task = File.createDownloadTask(LOCAL_MODEL.url, file, {
    onProgress: (progress) => {
      setPhase({ phase: "downloading", progress });
    }
  });
  try {
    const downloaded = await task.downloadAsync();
    if (!downloaded) throw new Error("Model download was paused before it finished.");
    if (downloaded.size !== LOCAL_MODEL.expectedBytes) {
      throw new Error("Model download is incomplete (" + (downloaded.size ?? 0) + " of " + LOCAL_MODEL.expectedBytes + " bytes).");
    }
    return downloaded;
  } finally {
    task.release();
  }
}

/** Download (first time) and load the model; resolves to the llama.rn context. */
export function ensureLocalContext(): Promise<LlamaContext> {
  if (!contextPromise) {
    contextPromise = (async () => {
      try {
        const file = await ensureModelFile();
        setPhase({ phase: "loading" });
        const context = await initLlama({
          model: file.uri,
          n_ctx: LOCAL_MODEL.contextSize,
          n_batch: 512,
          n_gpu_layers: 99,
          flash_attn_type: "auto",
          cache_type_k: "q8_0",
          cache_type_v: "q8_0"
        });
        activeContext = context;
        setPhase({ phase: "ready" });
        return context;
      } catch (caught) {
        contextPromise = null;
        setPhase({ phase: "error", message: caught instanceof Error ? caught.message : String(caught) });
        throw caught;
      }
    })();
  }
  return contextPromise;
}

/** Stop the reply that is streaming right now. */
export function cancelLocalReply(): void {
  cancelRequested = true;
  const context = activeContext as unknown as { stopCompletion?: () => void } | null;
  try {
    context?.stopCompletion?.();
  } catch {
    // Nothing is running.
  }
}

function abortError(): Error {
  const error = new Error("stopped");
  error.name = "AbortError";
  return error;
}

/**
 * Stream one reply on the phone. onUpdate gets the whole answer so far after
 * every token (the same shape the runtime stream sends). Resolves to the final
 * text; throws an AbortError-named error when cancelLocalReply() stopped it.
 */
export async function streamLocalReply(
  turns: LocalTurn[],
  onUpdate: (textSoFar: string) => void
): Promise<string> {
  const context = await ensureLocalContext();
  cancelRequested = false;

  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...turns.map((turn) => ({ role: turn.role, content: turn.text }))
  ];

  let text = "";
  const result = await context.completion(
    {
      messages,
      n_predict: 1024,
      temperature: 0.7,
      top_p: 0.9
    },
    (data: TokenData) => {
      if (cancelRequested) return;
      text += data.token ?? "";
      onUpdate(text);
    }
  );

  const finalText = (result as { text?: string }).text;
  if (typeof finalText === "string" && finalText.length >= text.length) text = finalText;
  if (cancelRequested) {
    if (text.length > 0) onUpdate(text);
    throw abortError();
  }
  return text;
}

const TURNS_PREFIX = "blud.local.turns.";

/** The conversation transcript is app-private and lives on the phone. */
export async function loadLocalTurns(sessionId: string): Promise<StoredTurn[]> {
  const raw = await AsyncStorage.getItem(TURNS_PREFIX + sessionId);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StoredTurn[]) : [];
  } catch {
    return [];
  }
}

export async function saveLocalTurns(sessionId: string, turns: StoredTurn[]): Promise<void> {
  await AsyncStorage.setItem(TURNS_PREFIX + sessionId, JSON.stringify(turns));
}
