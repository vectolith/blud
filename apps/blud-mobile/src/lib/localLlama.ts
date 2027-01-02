/**
 * On-device inference: blud on-device runs on the phone's own GPU/CPU.
 *
 * The weights (~1.4 GB) download once into the app's private documents
 * directory — only after the user consents to the size, with a metered
 * -connection warning — then run locally. The download URL is pinned
 * to an immutable revision; the file must match the exact expected
 * byte size, carry GGUF magic, and pass a SHA-256 check with the
 * native streaming file digest before it is ever loaded.
 *
 * Resume: the download is a pausable expo-file-system DownloadTask.
 * Cancelling, backgrounding the app, and periodic checkpoints all
 * pause it and persist resume data plus the byte count, so a later
 * launch continues instead of restarting. A download paused by
 * backgrounding resumes by itself when the app returns to the
 * foreground (consent was already given); a user-cancelled one waits
 * for an explicit resume. Deleting blud on-device clears the partial
 * file and the saved state, and never releases the context while a
 * reply is generating.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import {
  fitTurnsToContext, LOCAL_TOOL_SYSTEM, parseLocalToolCall, shouldCallServerTool,
  stripToolCall, toolResultTurnText, toolUnavailableTurnText, type LocalTurn
} from "@blud/sdk";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Directory, DownloadTask, File, Paths, type DownloadPauseState } from "expo-file-system";
import { initLlama, type LlamaContext, type TokenData } from "llama.rn";
import { AppState, Platform } from "react-native";

export interface LocalModelSpec {
  name: string;
  fileName: string;
  revision: string;
  url: string;
  expectedBytes: number;
  sha256: string;
  contextSize: number;
}

const MODEL_REVISION = "d7f544eead698dbd1f15126ef60b45a1e1933222";

export const LOCAL_MODEL: LocalModelSpec = {
  name: "blud on-device",
  fileName: "qwen3-1.7b-q6_k.gguf",
  revision: MODEL_REVISION,
  url:
    "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/" +
    MODEL_REVISION +
    "/Qwen3-1.7B-Q6_K.gguf",
  expectedBytes: 1417755200,
  // SHA-256 of the pinned weights file (its LFS oid at MODEL_REVISION).
  sha256: "6a9cadec4883df6f3efcf337103479dcc6a3efa9f5f8cc64a904dba57808207a",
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
  | { phase: "paused"; progress: LocalDownloadProgress }
  | { phase: "verifying" }
  | { phase: "loading" }
  | { phase: "ready" }
  | { phase: "error"; message: string };

export type { LocalTurn };

const SYSTEM_PROMPT = "You are Blud, a friendly, helpful AI assistant. Answer clearly and concisely. " + LOCAL_TOOL_SYSTEM;
const CONSENT_KEY = "blud.model.consent";
const DOWNLOAD_STATE_KEY = "blud.model.download.v1";
const CHECKPOINT_BYTES = 256 * 1024 * 1024;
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
// Generation-scoped cancellation: each reply gets a generation; a stop
// tap cancels exactly that generation, never a later reply, and a stop
// pressed while the context is still loading is not forgotten.
let generationSeq = 0;
let activeGeneration = 0;
let activeGenerationPromise: Promise<string> | null = null;
const cancelledGenerations = new Set<number>();
let backgroundPausedDownload = false;
let activeDownload: DownloadTask | null = null;
// Why the active download is being paused: "user" (cancel tap) and
// "background" stop it until the user resumes; "checkpoint" pauses only
// long enough to persist savable state, then resumes immediately.
let pauseReason: "user" | "background" | "checkpoint" | null = null;
// Set by deleteLocalModel: an in-flight download must not persist resume
// state (or keep its partial) once the user asked for deletion.
let discardDownload = false;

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

function storageProblem(remainingBytes: number = LOCAL_MODEL.expectedBytes): string | null {
  try {
    const free = Paths.availableDiskSpace;
    if (free > 0 && free < remainingBytes + 256 * 1024 * 1024) {
      return (
        "Not enough free storage for blud on-device: it needs about " +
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

async function verifyModelFile(file: File, checkHash = true): Promise<void> {
  setPhase({ phase: "verifying" });
  try {
    if (file.size !== LOCAL_MODEL.expectedBytes) {
      throw new Error(
        "Download is incomplete (" + String(file.size ?? 0) + " of " + String(LOCAL_MODEL.expectedBytes) + " bytes)."
      );
    }
    const handle = file.open();
    try {
      const head = await handle.readBytes(4);
      if (String.fromCharCode(...head) !== "GGUF") {
        throw new Error("The downloaded file was corrupted. It was deleted; download it again.");
      }
    } finally {
      handle.close();
    }
    if (checkHash) {
      const digest = await file.digest("SHA-256");
      if (digest.toLowerCase() !== LOCAL_MODEL.sha256.toLowerCase()) {
        throw new Error("The download failed its integrity check and was deleted. Download it again on a trusted connection.");
      }
    }
  } catch (caught) {
    // A file that fails verification is never kept: it cannot be resumed
    // (the transfer already completed) and must not be loaded.
    try {
      if (file.exists) file.delete();
    } catch {
      // Best effort.
    }
    throw caught;
  }
}

interface SavedDownload {
  revision: string;
  bytesWritten: number;
  state: DownloadPauseState;
}

async function readSavedDownload(): Promise<SavedDownload | null> {
  try {
    const raw = await AsyncStorage.getItem(DOWNLOAD_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedDownload>;
    const state = parsed.state;
    if (
      parsed.revision !== LOCAL_MODEL.revision ||
      typeof parsed.bytesWritten !== "number" ||
      !Number.isFinite(parsed.bytesWritten) ||
      parsed.bytesWritten <= 0 ||
      parsed.bytesWritten >= LOCAL_MODEL.expectedBytes ||
      !state ||
      state.url !== LOCAL_MODEL.url ||
      typeof state.resumeData !== "string" ||
      state.resumeData.length === 0
    ) {
      await AsyncStorage.removeItem(DOWNLOAD_STATE_KEY).catch(() => undefined);
      return null;
    }
    return { revision: parsed.revision, bytesWritten: parsed.bytesWritten, state };
  } catch {
    return null;
  }
}

async function persistSavedDownload(task: DownloadTask, bytesWritten: number): Promise<void> {
  if (discardDownload) return;
  try {
    // Clamp into (0, expected): a pause at a reported 100% still needs
    // resume, and readSavedDownload rejects out-of-range byte counts.
    const clamped = Math.min(Math.max(bytesWritten, 1), LOCAL_MODEL.expectedBytes - 1);
    const saved: SavedDownload = { revision: LOCAL_MODEL.revision, bytesWritten: clamped, state: task.savable() };
    await AsyncStorage.setItem(DOWNLOAD_STATE_KEY, JSON.stringify(saved));
  } catch {
    // No resume data (paused before any bytes) or storage refused: the
    // next attempt simply starts from the last checkpoint, or from zero.
  }
}

async function clearSavedDownload(): Promise<void> {
  await AsyncStorage.removeItem(DOWNLOAD_STATE_KEY).catch(() => undefined);
}

/**
 * A resumable partial download, if one is saved: bytes already fetched of
 * the expected total. Consent and Settings UI use it to offer
 * "Resume download (x of 1.4 GB)" instead of a fresh download.
 */
export async function partialModelDownload(): Promise<LocalDownloadProgress | null> {
  if (modelDownloaded()) return null;
  let saved = await readSavedDownload();
  if (!saved) return null;
  return { bytesWritten: saved.bytesWritten, totalBytes: LOCAL_MODEL.expectedBytes };
}

async function ensureModelFile(): Promise<File> {
  const dir = modelDirectory();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const file = modelFile();
  let saved = await readSavedDownload();
  if (file.exists && file.size === LOCAL_MODEL.expectedBytes) {
    // Exact size on disk. If resume state was still saved, the transfer
    // finished while the app was gone and was never verified: run the
    // full check (size, magic, SHA-256). With no saved state it was
    // verified when it downloaded, so size + magic is enough per launch.
    try {
      await verifyModelFile(file, saved !== null);
      await clearSavedDownload();
      return file;
    } catch {
      // verifyModelFile deleted the bad file; fall through and refetch
      // from zero — the saved state belonged to that completed transfer.
      saved = null;
      await clearSavedDownload();
    }
  } else if (file.exists && !saved) {
    // A partial with no resume data (e.g. from before resumable
    // downloads, or a hard failure) cannot be continued.
    file.delete();
  } else if (file.exists && (file.size ?? 0) > LOCAL_MODEL.expectedBytes) {
    file.delete();
    saved = null;
    await clearSavedDownload();
  }
  const resumeFrom = saved && !discardDownload ? saved : null;
  const problem = storageProblem(LOCAL_MODEL.expectedBytes - (resumeFrom?.bytesWritten ?? 0));
  if (problem) throw new Error(problem);

  let bytesWritten = resumeFrom?.bytesWritten ?? 0;
  let nextCheckpoint = bytesWritten + CHECKPOINT_BYTES;
  const onProgress = (progress: LocalDownloadProgress) => {
    // Progress may restart from the segment on some platforms; the
    // persisted byte count only ever moves forward.
    bytesWritten = Math.max(bytesWritten, Math.min(progress.bytesWritten, LOCAL_MODEL.expectedBytes));
    setPhase({
      phase: "downloading",
      progress: { bytesWritten, totalBytes: LOCAL_MODEL.expectedBytes }
    });
    if (!pauseReason && bytesWritten >= nextCheckpoint && bytesWritten < LOCAL_MODEL.expectedBytes) {
      nextCheckpoint = bytesWritten + CHECKPOINT_BYTES;
      pauseReason = "checkpoint";
      try {
        activeDownload?.pause();
      } catch {
        pauseReason = null;
      }
    }
  };
  setPhase({ phase: "downloading", progress: { bytesWritten, totalBytes: LOCAL_MODEL.expectedBytes } });
  // fileUri is rewritten to the current container path: an iOS app
  // container UUID can change across reinstalls/updates, and the native
  // resume takes the destination separately from the opaque resume data.
  const task = resumeFrom
    ? DownloadTask.fromSavable(
        { ...resumeFrom.state, fileUri: file.uri, isDirectory: false },
        { onProgress }
      )
    : File.createDownloadTask(LOCAL_MODEL.url, file, { onProgress });
  activeDownload = task;
  pauseReason = null;
  let verificationFailed = false;
  try {
    let downloaded: File | null = null;
    let first = true;
    for (;;) {
      downloaded = first && !resumeFrom ? await task.downloadAsync() : await task.resumeAsync();
      first = false;
      if (downloaded) break;
      // Paused: persist savable state before deciding what happens next,
      // so even a kill right here keeps the partial.
      await persistSavedDownload(task, bytesWritten);
      if (discardDownload) throw abortError();
      if (pauseReason === "checkpoint" && !cancelRequested) {
        pauseReason = null;
        continue;
      }
      setPhase({
        phase: "paused",
        progress: { bytesWritten, totalBytes: LOCAL_MODEL.expectedBytes }
      });
      throw abortError();
    }
    if (cancelRequested || discardDownload) throw abortError();
    try {
      await verifyModelFile(downloaded);
    } catch (caught) {
      verificationFailed = true;
      throw caught;
    }
    await clearSavedDownload();
    return downloaded;
  } catch (caught) {
    if (discardDownload) {
      await clearSavedDownload();
      try {
        const partial = modelFile();
        if (partial.exists) partial.delete();
      } catch {
        // Best effort.
      }
    }
    // Otherwise the partial and its saved state stay for resume; only a
    // verification failure (which deletes the file itself) is terminal,
    // and its stale resume state is cleared with it.
    if (verificationFailed) await clearSavedDownload();
    throw caught;
  } finally {
    activeDownload = null;
    pauseReason = null;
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
        discardDownload = false;
        if (!modelDownloaded() && !(await modelConsentGiven())) {
          setPhase({ phase: "needs-consent" });
          const error = new Error("blud on-device has not been downloaded yet.");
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
        if (
          !(caught instanceof Error && (caught.name === "NeedsConsent" || caught.name === "AbortError"))
        ) {
          setPhase({ phase: "error", message: caught instanceof Error ? caught.message : String(caught) });
        }
        throw caught;
      }
    })();
  }
  return contextPromise;
}

/**
 * Stop whatever is happening: download, load, or generation. A download
 * is paused, not cancelled, so its partial is kept and can resume.
 */
export function cancelLocalReply(): void {
  cancelRequested = true;
  backgroundPausedDownload = false;
  if (activeGeneration) cancelledGenerations.add(activeGeneration);
  pauseActiveDownload("user");
  const context = activeContext as unknown as { stopCompletion?: () => void } | null;
  try {
    context?.stopCompletion?.();
  } catch {
    // Nothing is running.
  }
}

function pauseActiveDownload(reason: "user" | "background"): void {
  if (!activeDownload || activeDownload.state !== "active") return;
  pauseReason = reason;
  try {
    activeDownload.pause();
  } catch {
    pauseReason = null;
  }
}

// Backgrounding pauses the download so its resume state is persisted
// before the OS can kill the app; without this a kill mid-transfer would
// lose everything since the last checkpoint. The user resumes from the
// consent card or Settings when they come back.
AppState.addEventListener("change", (state) => {
  if (state === "background" || state === "inactive") {
    if (activeDownload && activeDownload.state === "active") backgroundPausedDownload = true;
    pauseActiveDownload("background");
  } else if (state === "active" && backgroundPausedDownload) {
    // Consent was already given for this download; pick it back up
    // instead of leaving a paused partial until the user finds Resume.
    backgroundPausedDownload = false;
    void modelConsentGiven().then((consented) => {
      if (consented && !modelDownloaded()) void ensureLocalContext().catch(() => undefined);
    });
  }
});

export async function deleteLocalModel(): Promise<void> {
  discardDownload = true;
  cancelRequested = true;
  backgroundPausedDownload = false;
  if (activeGeneration) cancelledGenerations.add(activeGeneration);
  try {
    activeDownload?.cancel();
  } catch {
    // Already finished.
  }
  // Never release the context (or delete its file) mid-generation:
  // stop the reply and wait for it to unwind first.
  if (activeGenerationPromise) {
    const context = activeContext as unknown as { stopCompletion?: () => void } | null;
    try { context?.stopCompletion?.(); } catch { /* nothing running */ }
    await activeGenerationPromise.catch(() => undefined);
  }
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
  await clearSavedDownload();
  await AsyncStorage.removeItem(CONSENT_KEY).catch(() => undefined);
  setPhase({ phase: "idle" });
}

export interface LocalToolOptions {
  /** Server tool caller (SDK callTool, Bearer-authed); absent = fully local. */
  callServerTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Connectivity probe; absent = assume online, failure still falls back. */
  isOnline?: () => boolean | Promise<boolean>;
}

export function streamLocalReply(
  turns: LocalTurn[],
  onUpdate: (textSoFar: string) => void,
  toolOptions: LocalToolOptions = {}
): Promise<string> {
  const generation = ++generationSeq;
  activeGeneration = generation;
  const run = (async (): Promise<string> => {
    const context = await ensureLocalContext();
    if (cancelledGenerations.has(generation)) throw abortError();
    cancelRequested = false;

    const complete = async (input: LocalTurn[], stream: boolean): Promise<string> => {
      const fitted = fitTurnsToContext(SYSTEM_PROMPT, input, {
        contextSize: activeContextSize, nPredict: N_PREDICT
      });
      let text = "";
      const result = await context.completion(
        { messages: fitted.messages, n_predict: N_PREDICT, temperature: 0.7, top_p: 0.9 },
        (data: TokenData) => {
          if (cancelledGenerations.has(generation)) return;
          text += data.token ?? "";
          // Never stream tool markup: hold output that could be a call.
          if (stream && !text.trimStart().startsWith("<tool_call") && !text.trimStart().startsWith("{")) {
            onUpdate(stripToolCall(text));
          }
        }
      );
      const finalText = (result as { text?: string }).text;
      if (typeof finalText === "string" && finalText.length >= text.length) text = finalText;
      if (cancelledGenerations.has(generation) || cancelRequested) {
        const partial = stripToolCall(text);
        if (partial.length > 0) onUpdate(partial);
        throw abortError();
      }
      return text;
    };

    const first = await complete(turns, true);
    const call = parseLocalToolCall(first);
    if (!call) return stripToolCall(first) || first;

    // The fork: online + allowlisted + caller -> server via SDK;
    // otherwise (offline, not allowlisted, no auth) answer locally.
    let online = false;
    try { online = toolOptions.isOnline ? await toolOptions.isOnline() : true; } catch { online = false; }
    let note: string;
    if (shouldCallServerTool(call, online, Boolean(toolOptions.callServerTool))) {
      try {
        const result = await toolOptions.callServerTool!(call.name, call.arguments);
        if (cancelledGenerations.has(generation)) throw abortError();
        note = toolResultTurnText(call.name, result);
      } catch (caught) {
        if (caught instanceof Error && caught.name === "AbortError") throw caught;
        // Mid-turn disconnect / auth expiry: local model finishes.
        note = toolUnavailableTurnText(call.name);
      }
    } else {
      note = toolUnavailableTurnText(call.name);
    }
    // Append tool result to transcript, local model finishes reply.
    const withResult: LocalTurn[] = [
      ...turns,
      { id: "tool-" + generation, role: "user", text: note }
    ];
    const finished = await complete(withResult, true);
    const clean = stripToolCall(finished);
    if (clean) onUpdate(clean);
    return clean || finished;
  })();
  activeGenerationPromise = run;
  return run.finally(() => {
    cancelledGenerations.delete(generation);
    if (activeGeneration === generation) activeGeneration = 0;
    if (activeGenerationPromise === run) activeGenerationPromise = null;
  });
}
