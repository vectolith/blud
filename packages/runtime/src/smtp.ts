/**
 * Minimal SMTP client for sending account verification mail.
 * Supports implicit TLS (port 465) and STARTTLS (port 587).
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { randomBytes } from "node:crypto";
import { connect, isIP, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  /** From header, e.g. "blud <you@example.com>". */
  from: string;
  timeoutMs?: number;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

type MailSocket = Socket | TLSSocket;

const EHLO_NAME = "blud.local";

/** Pull the address out of "Name <a@b.c>" or "a@b.c". */
function addressOf(from: string): string {
  const match = /<([^<>]+)>/.exec(from);
  return (match?.[1] ?? from).trim();
}

const MAX_REPLY_BYTES = 64 * 1024;
const MAX_REPLY_LINES = 100;

/** Strip CR/LF (header/command injection) from a header value. */
function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim().slice(0, 998);
}
function sanitizeAddress(value: string): string {
  const clean = sanitizeHeader(value).replace(/[<>"\s]/g, "");
  if (!/^[^@\s]+@[^@\s]+$/.test(clean)) throw new Error("invalid email address");
  return clean;
}

class SmtpSession {
  private socket: MailSocket;
  private buffer = "";
  private lines: string[] = [];
  private wake: (() => void) | null = null;
  private failure: Error | null = null;
  private readonly deadline: number;

  constructor(
    socket: MailSocket,
    private readonly timeoutMs: number,
    deadline: number = Date.now() + timeoutMs
  ) {
    this.deadline = deadline;
    this.socket = socket;
    this.listen(socket);
  }

  private timeoutError(): Error {
    return new Error("SMTP timed out after " + this.timeoutMs + " ms");
  }

  private listen(socket: MailSocket): void {
    socket.setEncoding("utf8");
    // No socket inactivity timer: read() enforces the total deadline
    // (which is always sooner than any inactivity window armed here,
    // since the deadline starts before connect), and startTls bounds
    // the handshake the same way.
    socket.on("data", (chunk: Buffer | string) => {
      this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (this.buffer.length > MAX_REPLY_BYTES) {
        this.failure = new Error("SMTP reply exceeded " + MAX_REPLY_BYTES + " bytes");
        socket.destroy(this.failure);
      }
      this.wake?.();
    });
    socket.on("error", (error: Error) => {
      this.failure = error;
      this.wake?.();
    });
    socket.on("close", () => {
      this.failure ??= new Error("the mail server closed the connection");
      this.wake?.();
    });
  }

  /** Drop listeners on a plain socket that is about to be wrapped in TLS. */
  private detach(socket: MailSocket): void {
    socket.removeAllListeners("data");
    socket.removeAllListeners("error");
    socket.removeAllListeners("close");
  }

  /** Read one SMTP reply (multi-line replies end with "NNN "). */
  async read(): Promise<{ code: number; text: string }> {
    for (;;) {
      for (;;) {
        const index = this.buffer.indexOf("\n");
        if (index < 0) break;
        const line = this.buffer.slice(0, index).replace(/\r$/, "");
        this.buffer = this.buffer.slice(index + 1);
        this.lines.push(line);
        if (this.lines.length > MAX_REPLY_LINES) throw new Error("SMTP reply has too many lines");
        if (/^\d{3} /.test(line)) {
          const code = Number.parseInt(line.slice(0, 3), 10);
          const text = this.lines.join("\n");
          this.lines = [];
          return { code, text };
        }
      }
      if (this.failure) throw this.failure;
      const remaining = this.deadline - Date.now();
      if (remaining <= 0) throw this.timeoutError();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(this.timeoutError()), remaining);
        timer.unref?.();
        this.wake = () => { clearTimeout(timer); resolve(); };
      });
      this.wake = null;
    }
  }

  async command(line: string, expect: number, label: string): Promise<string> {
    this.socket.write(line + "\r\n");
    const reply = await this.read();
    if (reply.code !== expect) throw new Error("SMTP " + label + " failed: " + reply.text);
    return reply.text;
  }

  /** Upgrade the plain connection to TLS (STARTTLS). */
  async startTls(host: string): Promise<void> {
    const plain = this.socket as Socket;
    this.detach(plain);
    const secure = tlsConnect({ socket: plain, ...(isIP(host) ? {} : { servername: host }) });
    this.socket = secure;
    this.buffer = "";
    this.lines = [];
    // Await handshake (bounded by total deadline) before credentials.
    await new Promise<void>((resolve, reject) => {
      const remaining = Math.max(1, this.deadline - Date.now());
      const timer = setTimeout(() => reject(new Error("SMTP STARTTLS handshake timed out")), remaining);
      timer.unref?.();
      secure.once("secureConnect", () => { clearTimeout(timer); resolve(); });
      secure.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    this.listen(secure);
  }

  close(): void {
    this.socket.end();
    this.socket.destroy();
  }
}

function openSocket(
  host: string,
  port: number,
  connectTimeoutMs: number,
  timeoutMs: number
): Promise<MailSocket> {
  return new Promise((resolve, reject) => {
    const socket: MailSocket =
      port === 465
        ? tlsConnect({ host, port, ...(isIP(host) ? {} : { servername: host }) })
        : connect({ host, port });
    const ready = port === 465 ? "secureConnect" : "connect";
    const onError = (error: Error) => reject(error);
    socket.once("error", onError);
    socket.setTimeout(Math.max(1, connectTimeoutMs), () => {
      socket.destroy(new Error("SMTP timed out after " + timeoutMs + " ms"));
    });
    socket.once(ready, () => {
      socket.removeListener("error", onError);
      // The session enforces the total deadline from here; leaving the
      // connect timer armed would fire it mid-conversation.
      socket.setTimeout(0);
      resolve(socket);
    });
  });
}

function renderMessage(from: string, message: MailMessage): string {
  const encoded = Buffer.from(message.text, "utf8").toString("base64");
  const bodyLines: string[] = [];
  for (let i = 0; i < encoded.length; i += 76) bodyLines.push(encoded.slice(i, i + 76));
  const headers = [
    "From: " + sanitizeHeader(from),
    "To: <" + sanitizeAddress(message.to) + ">",
    "Subject: " + sanitizeHeader(message.subject),
    "Date: " + new Date().toUTCString(),
    "Message-ID: <" + randomBytes(12).toString("hex") + "@blud.local>",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64"
  ];
  const rendered = headers.join("\r\n") + "\r\n\r\n" + bodyLines.join("\r\n");
  // Dot-stuffing: a line starting with "." gets a second ".".
  return rendered
    .split("\r\n")
    .map((line) => (line.startsWith(".") ? "." + line : line))
    .join("\r\n");
}

/**
 * Send one plain-text message. Throws when the server refuses a step, so the
 * caller can tell the user their code could not be delivered.
 */
export async function sendMail(config: SmtpConfig, message: MailMessage): Promise<void> {
  // Honour an explicitly configured timeout (a 200 ms test/operator
  // budget must fire at ~200 ms, not be floored to 1 s); only guard
  // against nonsense values and an unbounded hang.
  const requested = config.timeoutMs;
  const timeoutMs =
    requested !== undefined && Number.isFinite(requested) && requested > 0
      ? Math.min(Math.max(requested, 10), 60000)
      : 15000;
  // One total deadline for connect + conversation, not per-step.
  const deadline = Date.now() + timeoutMs;
  const session = new SmtpSession(
    await openSocket(config.host, config.port, deadline - Date.now(), timeoutMs),
    timeoutMs,
    deadline
  );
  try {
    const greeting = await session.read();
    if (greeting.code !== 220) throw new Error("SMTP greeting failed: " + greeting.text);

    let extended = await session.command("EHLO " + EHLO_NAME, 250, "EHLO");
    if (config.port !== 465) {
      if (!/STARTTLS/i.test(extended)) {
        throw new Error("SMTP server does not offer STARTTLS on port " + config.port);
      }
      await session.command("STARTTLS", 220, "STARTTLS");
      await session.startTls(config.host);
      extended = await session.command("EHLO " + EHLO_NAME, 250, "EHLO");
    }

    await session.command("AUTH LOGIN", 334, "AUTH");
    await session.command(Buffer.from(config.user, "utf8").toString("base64"), 334, "AUTH");
    await session.command(Buffer.from(config.pass, "utf8").toString("base64"), 235, "AUTH");

    await session.command("MAIL FROM:<" + sanitizeAddress(addressOf(config.from)) + ">", 250, "MAIL FROM");
    await session.command("RCPT TO:<" + sanitizeAddress(message.to) + ">", 250, "RCPT TO");
    await session.command("DATA", 354, "DATA");
    await session.command(renderMessage(config.from, message) + "\r\n.", 250, "DATA");
    try {
      await session.command("QUIT", 221, "QUIT");
    } catch {
      // The message was accepted already; a failed QUIT is not a send failure.
    }
  } finally {
    session.close();
  }
}
