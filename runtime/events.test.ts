import { describe, it, expect, vi } from "vitest";
import { NativeEventBus, NativeEventOutbox } from "./events";
const event = {
  id: "e",
  type: "message",
  occurredAt: 1,
  payload: { text: "hi" },
};
describe("NativeEventBus", () => {
  it("dispatches and unsubscribes handlers", async () => {
    const bus = new NativeEventBus(),
      handler = vi.fn();
    const remove = bus.subscribe("message", handler);
    await bus.publish(event);
    expect(handler).toHaveBeenCalledOnce();
    remove();
    await bus.publish(event);
    expect(handler).toHaveBeenCalledOnce();
  });
  it("validates events", async () => {
    const bus = new NativeEventBus();
    await expect(bus.publish({ ...event, id: "" })).rejects.toThrow(
      "Malformed"
    );
  });
  it("propagates listener failure for retry semantics", async () => {
    const bus = new NativeEventBus();
    bus.subscribe("message", () => {
      throw new Error("handler failure");
    });
    await expect(bus.publish(event)).rejects.toThrow("handler failure");
  });
});
describe("native event outbox", () => {
  it("acknowledges successful delivery and retries failed handlers", async () => {
    let acked = false,
      retried = false;
    const store = {
      append: async () => {},
      claim: async () => [event, { ...event, id: "e2" }],
      ack: async () => {
        acked = true;
        return true;
      },
      retry: async () => {
        retried = true;
        return true;
      },
    };
    const bus = new NativeEventBus();
    bus.subscribe("message", (e) => {
      if (e.id === "e2") throw new Error("fail");
    });
    const outbox = new NativeEventOutbox(store);
    const r = await outbox.dispatch("worker", bus);
    expect(r).toEqual({ claimed: 2, delivered: 1 });
    expect(acked).toBe(true);
    expect(retried).toBe(true);
  });
});
