import test, { afterEach, describe } from "node:test";
import assert from "node:assert/strict";

import { pingHealthchecks, resolveChatId, sendTelegram } from "./notify.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Call = { url: string; init?: RequestInit };

/** Record every request and reply with the given response. */
function stubFetch(
  response: { ok?: boolean; status?: number; body?: unknown; text?: string } = {},
): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), ...(init ? { init } : {}) });
    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      json: async () => response.body ?? {},
      text: async () => response.text ?? "",
    };
  }) as unknown as typeof fetch;
  return calls;
}

describe("sendTelegram", () => {
  test("posts the message to the configured chat", async () => {
    const calls = stubFetch();
    await sendTelegram(
      { TELEGRAM_BOT_TOKEN: "tok", TELEGRAM_CHAT_ID: "42" },
      "hello",
    );
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.url.includes("/bottok/sendMessage"));
    const body = JSON.parse(String(calls[0]!.init!.body));
    assert.equal(body.chat_id, "42");
    assert.equal(body.text, "hello");
    assert.equal(body.disable_web_page_preview, true);
  });

  test("truncates past Telegram's limit rather than being rejected", async () => {
    // Losing the tail of a log excerpt is recoverable; losing the whole alert is not.
    const calls = stubFetch();
    await sendTelegram({ TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1" }, "x".repeat(9000));
    const body = JSON.parse(String(calls[0]!.init!.body));
    assert.ok(body.text.length <= 4096);
    assert.ok(body.text.endsWith("truncated, see links above"));
  });

  test("throws when Telegram rejects the send", async () => {
    stubFetch({ ok: false, status: 403, text: "forbidden" });
    await assert.rejects(
      sendTelegram({ TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1" }, "hi"),
      /Telegram send failed: 403/,
    );
  });

  test("logs the heading and result of each send, and nothing private", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const send = () => sendTelegram({ TELEGRAM_BOT_TOKEN: "tok", TELEGRAM_CHAT_ID: "42" }, "🔴 stuck\n\nrepo   o/r");
    stubFetch({ body: { ok: true, result: { message_id: 7, chat: { id: 42 }, text: "🔴 stuck\n\nrepo   o/r" } } });
    await send();
    globalThis.fetch = (async () => new Response("not json")) as typeof fetch;
    await send();
    stubFetch({ ok: false, status: 403, text: "forbidden" });
    await assert.rejects(send());
    globalThis.fetch = async () => { throw new Error("https://api.example.test/bottok/sendMessage"); };
    await assert.rejects(send());
    // Exact lines, so a token, chat id or message body in the log fails this.
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
      ['{"event":"telegram","subject":"🔴 stuck","status":200,"messageId":7}'],
      ['{"event":"telegram","subject":"🔴 stuck","status":200}'],
      ['{"event":"telegram","subject":"🔴 stuck","status":403}'],
      ['{"event":"telegram","subject":"🔴 stuck","status":"no response"}'],
    ]);
  });

  test("gives up on a stalled reply after an accepted send", { timeout: 5_000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const log = t.mock.method(console, "log", () => {});
    let reading = (): void => {};
    const started = new Promise<void>((resolve) => { reading = resolve; });
    globalThis.fetch = (async (_url: string, init: RequestInit) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
        reading();
      }),
    })) as unknown as typeof fetch;
    const sent = sendTelegram({ TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1" }, "hi");
    await started;
    t.mock.timers.tick(5_000);
    await sent;
    assert.deepEqual(log.mock.calls[0]!.arguments, ['{"event":"telegram","subject":"hi","status":200}']);
  });
});

describe("resolveChatId", () => {
  test("takes the most recent chat", async () => {
    stubFetch({
      body: {
        ok: true,
        result: [
          { message: { chat: { id: 111 } } },
          { message: { chat: { id: 222 } } },
        ],
      },
    });
    assert.equal(await resolveChatId("tok"), "222");
  });

  test("supports channel posts as well as direct messages", async () => {
    stubFetch({ body: { ok: true, result: [{ channel_post: { chat: { id: -100 } } }] } });
    assert.equal(await resolveChatId("tok"), "-100");
  });

  test("explains the missing first message rather than failing obscurely", async () => {
    // Telegram will not reveal a chat to a bot nobody has spoken to, and that is the single most
    // likely thing a new user gets wrong.
    stubFetch({ body: { ok: true, result: [] } });
    await assert.rejects(resolveChatId("tok"), /Send your bot any message first/);
  });

  test("surfaces an API-level failure", async () => {
    stubFetch({ body: { ok: false, description: "unauthorized" } });
    await assert.rejects(resolveChatId("bad"), /getUpdates failed/);
  });
});

describe("pingHealthchecks", () => {
  test("pings the plain url on success", async () => {
    const calls = stubFetch();
    await pingHealthchecks({ HEALTHCHECKS_PING_URL: "https://hc/x" });
    assert.deepEqual(calls.map((c) => c.url), ["https://hc/x"]);
  });

  test("pings the fail endpoint when the run failed", async () => {
    const calls = stubFetch();
    await pingHealthchecks({ HEALTHCHECKS_PING_URL: "https://hc/x" }, { failed: true });
    assert.deepEqual(calls.map((c) => c.url), ["https://hc/x/fail"]);
  });

  test("does nothing when no url is configured", async () => {
    const calls = stubFetch();
    await pingHealthchecks({});
    assert.equal(calls.length, 0);
  });

  test("swallows a failed ping so it cannot mask the run's own result", async () => {
    // If the ping cannot get out, healthchecks.io notices the silence by itself. Throwing here
    // would replace a real error message with a networking one.
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    await assert.doesNotReject(pingHealthchecks({ HEALTHCHECKS_PING_URL: "https://hc/x" }));
  });
});
