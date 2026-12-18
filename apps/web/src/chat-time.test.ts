import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { dayDivider, dayDividers } from "./chat-time.js";
import { MessageBubble, toChatItems } from "./components/AgentSession.js";

const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

test("a divider names the day as a person would", () => {
  const now = at(18, 15);
  assert.match(dayDivider(at(18, 11, 32), now), /^Today at 11:32/);
  assert.match(dayDivider(at(17, 21, 5), now), /^Yesterday at 9:05/);
  assert.match(dayDivider(at(14, 9), now), /^Monday at 9:00/);
  assert.match(dayDivider(at(2, 9), now), /^December 2 at 9:00/);
  assert.match(dayDivider(new Date(2025, 1, 3, 9).getTime(), now), /^February 3, 2025 at 9:00/);
});

test("only a conversation over several days gets dividers, one per day", () => {
  const now = at(18, 15);
  const sameDay = [{ key: "a", at: at(18, 9) }, { key: "b", at: at(18, 10) }];
  assert.equal(dayDividers(sameDay, now).size, 0);
  const days = dayDividers([
    { key: "a", at: at(17, 9) },
    { key: "b", at: at(17, 10) },
    { key: "c" },
    { key: "d", at: at(18, 11, 32) },
    { key: "e", at: at(18, 12) },
  ], now);
  assert.deepEqual([...days.keys()], ["a", "d"]);
  assert.match(days.get("d")!, /^Today at 11:32/);
});

test("messages carry when they were recorded", () => {
  const recordedAt = new Date(at(18, 11, 32)).toISOString();
  const [item] = toChatItems([{ type: "message", role: "user", text: "hi", recordedAt } as never], "Agent", "r");
  assert.equal(item?.kind === "message" ? item.at : undefined, at(18, 11, 32));
});

test("a said message offers its time and a copy; a pending one does not", () => {
  const said = renderToStaticMarkup(createElement(MessageBubble, { role: "user", speaker: "you", text: "Ship it", at: at(18, 11, 32) }));
  assert.match(said, /chat-actions/);
  assert.match(said, /<time[^>]*>11:32/);
  assert.match(said, /aria-label="Copy message"/);
  const pending = renderToStaticMarkup(createElement(MessageBubble, { role: "user", speaker: "you", text: "Ship it", state: "pending" }));
  assert.doesNotMatch(pending, /chat-actions/);
});
