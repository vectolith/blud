import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  messages: Array.of<unknown>(),
  interactions: Array.of<unknown>(),
}));

vi.mock("eve/react", () => ({
  useEveAgent: () => ({
    messages: mocks.messages,
    view: {},
    status: "idle",
    error: undefined,
  }),
}));

vi.mock("eve/events", () => ({
  activeTurn: () => undefined,
  openInteractions: () => mocks.interactions,
}));

import { Chat } from "./chat";

beforeEach(() => {
  mocks.messages = [];
  mocks.interactions = [];
});

describe("chat delivery", () => {
  it("renders delivered messages and reactions without exposing internal assistant text", () => {
    mocks.messages = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          { type: "text", text: "DELIVERY_COMPLETE" },
          {
            type: "tool",
            name: "send_message",
            state: "completed",
            callId: "message-1",
            output: { kind: "message", text: "Hello from BLUD" },
          },
          {
            type: "tool",
            name: "react_to_message",
            state: "completed",
            callId: "reaction-1",
            output: { type: "thumbs_up" },
          },
        ],
      },
    ];
    const markup = renderToStaticMarkup(<Chat />);
    expect(markup).toContain("Hello from BLUD");
    expect(markup).toContain("Reaction: thumbs_up");
    expect(markup).not.toContain("DELIVERY_COMPLETE");
  });

  it("shows approvals and freeform answers without linking unsafe sign-ins", () => {
    mocks.interactions = [
      {
        interactionId: "approval",
        request: {
          kind: "approval",
          prompt: "Approve this action?",
          options: [{ id: "approve", label: "Approve" }],
          allowFreeform: true,
        },
      },
      {
        interactionId: "signin",
        request: {
          kind: "sign-in",
          prompt: "Connect",
          signIn: { url: "javascript:alert(1)" },
        },
      },
    ];
    const markup = renderToStaticMarkup(<Chat />);
    expect(markup).toContain("Approve this action?");
    expect(markup).toContain("Your answer");
    expect(markup).toContain("A secure sign-in link is unavailable.");
    expect(markup).not.toContain("javascript:alert");
  });

  it("renders private artifacts without loading external images", () => {
    mocks.messages = [
      {
        id: "assistant-2",
        role: "assistant",
        parts: [
          {
            type: "tool",
            name: "send_message",
            state: "completed",
            callId: "message-2",
            output: {
              kind: "message",
              text: "![Product](/artifacts/0d01e667-d128-4bb7-a248-1ae21db72f4f) ![Remote](https://example.com/image.png)",
            },
          },
        ],
      },
    ];
    const markup = renderToStaticMarkup(<Chat />);
    expect(markup).toContain(
      'src="/artifacts/0d01e667-d128-4bb7-a248-1ae21db72f4f"'
    );
    expect(markup).not.toContain('src="https://example.com/image.png"');
  });
});
