/**
 * On-device inference: Blud Lite runs on the phone's own GPU/CPU.
 *
 * The weights are Qwen3-1.7B Q6_K (Apache-2.0), ~1.4 GB, downloaded once
 * from Hugging Face into the app's private documents directory — only
 * after the user consents to the size — then run by llama.rn.
 *
 * Integrity: the URL is pinned to an immutable Hugging Face revision
 * (not `main`), the downloaded file must match the exact expected byte
 * size and carry GGUF magic, and when `sha256` is set below it is
 * verified with the native streaming file digest. The expected SHA-256
 * was not obtainable from Hugging Face's public pages when this was
 * pinned, so it is intentionally left unset rather than guessed; fill it
 * from the repo's LFS oid and verification turns on automatically.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { fitTurnsToContext, type LocalTurn } from "@blud/sdk";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Directory, DownloadTask, File, Paths } from "expo-file-system";
import { initLlama, type LlamaContext, type TokenData } from "llama.rn";
import { Platform } from "react-native";

export interface LocalModelSpec {
  name: string;
  fileName: string;
  revision: string;
  url: string;
  expectedBytes: number;
  sha256?: string;
  contextSize: number;
}

const MODEL_REVISION = "d7f544eead698dbd1f15126ef60b45a1e1933222";

export const LOCAL_MODEL: LocalModelSpec = {
  name: "Blud Lite (Qwen3 1.7B)",
  fileName: "qwen3-1.7b-q6_k.gguf",
  revision: MODEL_REVISION,
  url:
    "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/" +
    MODEL_REVISION +
    "/Qwen3-1.7B-Q6_K.gguf",
  expectedBytes: 1417755200,
  contextSize: 4096
};

export interface LocalDownloadProgress {
  bytesWritten: number;
  totalBytes: number;
}

export type LocalPhase =
  | { phase: "idle" }
  | { phase: "needs-consent" }
  | { phase: "downloading"; progress: LocalDownloadProgress }
  | { phase: "verifying" }
  | { phase: "loading" }
  | { phase: "ready" }
  | { phase: "error"; message: string };

export type { LocalTurn };

const SYSTEM_PROMPT = "You are Blud, a friendly, helpful AI assistant. Answer clearly and concisely.";
const CONSENT_KEY = "blud.model.consent";
const N_PREDICT = 1024;

let currentPhase: LocalPhase = { phase: "idle" };
const phaseListeners = new Set<(phase: LocalPhase) => void>();

function setPhase(next: LocalPhase): void {
  currentPhase = next;
  for (const listener of phaseListeners) listener(next);
}

export function onLocalPhase(listener: (phase: LocalPhase) => void): () => void {
  phaseListeners.add(listener);
  listener(currentPhase);
  return () => {
    phaseListeners.delete(listener);
  };
}

let contextPromise: Promise<LlamaContext> | null = null;
let activeContext: LlamaContext | null = null;
let activeContextSize = LOCAL_MODEL.contextSize;
let cancelRequested = false;
let activeDownload: DownloadTask | null = null;

function modelDirectory(): Directory {
  return new Directory(Paths.document, "models");
}

function modelFile(): File {
  return new File(modelDirectory(), LOCAL_MODEL.fileName);
}

export function modelDownloaded(): boolean {
  const file = modelFile();
  return file.exists && file.size === LOCAL_MODEL.expectedBytes;
}

export async function modelConsentGiven(): Promise<boolean> {
  if (modelDownloaded()) return true;
  const stored = await AsyncStorage.getItem(CONSENT_KEY).catch(() => null);
  return stored === LOCAL_MODEL.revision;
}

export async function giveModelConsent(): Promise<void> {
  await AsyncStorage.setItem(CONSENT_KEY, LOCAL_MODEL.revision).catch(() => undefined);
}

export function deviceProblem(): string | null {
  if (Platform.OS !== "ios" && Platform.OS !== "android") {
    return "On-device replies need the iOS or Android app.";
  }
  if (Platform.OS === "android") {
    const api = typeof Platform.Version === "number" ? Platform.Version : Number(Platform.Version);
    if (Number.isFinite(api) && api < 24) {
      return "This Android version is too old for on-device replies (needs Android 7 or newer).";
    }
  }
  if (Platform.OS === "ios") {
    const major = Number.parseInt(String(Platform.Version), 10);
    if (Number.isFinite(major) && major < 15) {
      return "This iOS version is too old for on-device replies (needs iOS 15 or newer).";
    }
  }
  return null;
}

function storageProblem(): string | null {
  try {
    const free = Paths.availableDiskSpace;
    if (free > 0 && free < LOCAL_MODEL.expectedBytes + 256 * 1024 * 1024) {
      return (
        "Not enough free storage for the on-device model: it needs about " +
        String(Math.round((LOCAL_MODEL.expectedBytes / 1e9) * 10) / 10) +
        " GB plus working room. Free up space, then try again."
      );
    }
  } catch {
    // Unknown on this platform; the download itself will fail clearly.
  }
  return null;
}

function abortError(): Error {
  const error = new Error("stopped");
  error.name = "AbortError";
  return error;
}

async function verifyModelFile(file: File): Promise<void> {
  setPhase({ phase: "verifying" });
  if (file.size !== LOCAL_MODEL.expectedBytes) {
    throw new Error(
      "Model download is incomplete (" + String(file.size ?? 0) + " of " + String(LOCAL_MODEL.expectedBytes) + " bytes)."
    );
  }
  const handle = file.open();
  try {
    const head = await handle.readBytes(4);
    if (String.fromCharCode(...head) !== "GGUF") {
      throw new Error("Downloaded model file is not a GGUF file. Delete it in Settings and download again.");
    }
  } finally {
    handle.close();
  }
  if (LOCAL_MODEL.sha256) {
    const digest = await file.digest("SHA-256");
    if (digest.toLowerCase() !== LOCAL_MODEL.sha256.toLowerCase()) {
      file.delete();
      throw new Error("Model download failed its SHA-256 check and was deleted. Download it again on a trusted connection.");
    }
  }
}

async function ensureModelFile(): Promise<File> {
  const dir = modelDirectory();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const file = modelFile();
  if (file.exists) {
    if (file.size === LOCAL_MODEL.expectedBytes) return file;
    file.delete();
  }
  const problem = storageProblem();
  if (problem) throw new Error(problem);
  setPhase({ phase: "downloading", progress: { bytesWritten: 0, totalBytes: LOCAL_MODEL.expectedBytes } });
  const task = File.createDownloadTask(LOCAL_MODEL.url, file, {
    onProgress: (progress) => {
      setPhase({ phase: "downloading", progress });
    }
  });
  activeDownload = task;
  try {
    const downloaded = await task.downloadAsync();
    if (cancelRequested) throw abortError();
    if (!downloaded) throw new Error("Model download was paused before it finished. Tap download to restart it.");
    await verifyModelFile(downloaded);
    return downloaded;
  } catch (caught) {
    try {
      const partial = modelFile();
      if (partial.exists && partial.size !== LOCAL_MODEL.expectedBytes) partial.delete();
    } catch {
      // Best effort.
    }
    throw caught;
  } finally {
    activeDownload = null;
    task.release();
  }
}

export function ensureLocalContext(): Promise<LlamaContext> {
  if (!contextPromise) {
    contextPromise = (async () => {
      try {
        const problem = deviceProblem();
        if (problem) throw new Error(problem);
        cancelRequested = false;
        if (!modelDownloaded() && !(await modelConsentGiven())) {
          setPhase({ phase: "needs-consent" });
          const error = new Error("The on-device model has not been downloaded yet.");
          error.name = "NeedsConsent";
          throw error;
        }
        const file = await ensureModelFile();
        if (cancelRequested) throw abortError();
        setPhase({ phase: "loading" });
        let context: LlamaContext;
        try {
          context = await initLlama({
            model: file.uri,
            n_ctx: LOCAL_MODEL.contextSize,
            n_batch: 512,
            n_gpu_layers: 99,
            flash_attn_type: "auto",
            cache_type_k: "q8_0",
            cache_type_v: "q8_0"
          });
          activeContextSize = LOCAL_MODEL.contextSize;
        } catch {
          context = await initLlama({
            model: file.uri,
            n_ctx: 2048,
            n_batch: 256,
            n_gpu_layers: 0,
            cache_type_k: "q8_0",
            cache_type_v: "q8_0"
          });
          activeContextSize = 2048;
        }
        if (cancelRequested) {
          await context.release().catch(() => undefined);
          throw abortError();
        }
        activeContext = context;
        setPhase({ phase: "ready" });
        return context;
      } catch (caught) {
        contextPromise = null;
        if (!(caught instanceof Error && caught.name === "NeedsConsent")) {
          setPhase({ phase: "error", message: caught instanceof Error ? caught.message : String(caught) });
        }
        throw caught;
      }
    })();
  }
  return contextPromise;
}

/** Stop whatever is happening: download, load, or generation. */
export function cancelLocalReply(): void {
  cancelRequested = true;
  try {
    activeDownload?.cancel();
  } catch {
    // Already finished.
  }
  const context = activeContext as unknown as { stopCompletion?: () => void } | null;
  try {
    context?.stopCompletion?.();
  } catch {
    // Nothing is running.
  }
}

export async function deleteLocalModel(): Promise<void> {
  cancelLocalReply();
  if (activeContext) {
    await activeContext.release().catch(() => undefined);
    activeContext = null;
  }
  contextPromise = null;
  try {
    const file = modelFile();
    if (file.exists) file.delete();
  } catch {
    // Already gone.
  }
  await AsyncStorage.removeItem(CONSENT_KEY).catch(() => undefined);
  setPhase({ phase: "idle" });
}

export async function streamLocalReply(
  turns: LocalTurn[],
  onUpdate: (textSoFar: string) => void
): Promise<string> {
  const context = await ensureLocalContext();
  cancelRequested = false;
  const fitted = fitTurnsToContext(SYSTEM_PROMPT, turns, {
    contextSize: activeContextSize,
    nPredict: N_PREDICT
  });
  let text = "";
  const result = await context.completion(
    {
      messages: fitted.messages,
      n_predict: N_PREDICT,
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
