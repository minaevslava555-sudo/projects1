/**
 * Manus audit copy gates: marketing massage rates + booking CTA wording.
 * Does not touch pricing calculators.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { bookingReviewScheduleNoteKey } from "@/components/booking-wizard";

const root = process.cwd();

function loadMessages(locale: "en" | "pt-PT") {
  const raw = readFileSync(path.join(root, "messages", `${locale}.json`), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

function nesting(
  obj: Record<string, unknown>,
  keys: string[],
): unknown {
  let cur: unknown = obj;
  for (const key of keys) {
    assert.ok(cur && typeof cur === "object", `missing path near ${key}`);
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function bw(
  locale: Record<string, unknown>,
  key: string,
): string {
  return String(nesting(locale, ["BookingWizard", key]));
}

test("EN/PT massage marketing uses From/Desde €70 / 60 min, not €45 hourly", () => {
  const en = loadMessages("en");
  const pt = loadMessages("pt-PT");

  assert.equal(
    nesting(en, ["Services", "massage", "cardPrice"]),
    "From €70 / 60 min",
  );
  assert.equal(
    nesting(en, ["Services", "massage", "rateLabel"]),
    "From €70 / 60 min",
  );
  assert.equal(
    nesting(en, ["BookingWizard", "services", "massage", "rateLabel"]),
    "From €70 / 60 min",
  );

  assert.equal(
    nesting(pt, ["Services", "massage", "cardPrice"]),
    "Desde €70 / 60 min",
  );
  assert.equal(
    nesting(pt, ["Services", "massage", "rateLabel"]),
    "Desde €70 / 60 min",
  );
  assert.equal(
    nesting(pt, ["BookingWizard", "services", "massage", "rateLabel"]),
    "Desde €70 / 60 min",
  );

  const stale = [/€45/, /45€/, /67\.50/, /\/\s*hour\b/i, /\/\s*hora\b/i];
  for (const locale of [en, pt] as const) {
    const card = String(nesting(locale, ["Services", "massage", "cardPrice"]));
    const rate = String(nesting(locale, ["Services", "massage", "rateLabel"]));
    for (const re of stale) {
      assert.equal(re.test(card), false, `stale ${re} in cardPrice`);
      assert.equal(re.test(rate), false, `stale ${re} in rateLabel`);
    }
  }
});

test("EN/PT MassageCatalog durations list exact approved tariffs", () => {
  const en = loadMessages("en");
  const pt = loadMessages("pt-PT");
  const enDur = nesting(en, ["MassageCatalog", "durations"]) as Record<
    string,
    string
  >;
  const ptDur = nesting(pt, ["MassageCatalog", "durations"]) as Record<
    string,
    string
  >;

  assert.deepEqual(Object.keys(enDur).sort(), [
    "premium120",
    "relaxing60",
    "sports60",
    "targeted30",
    "targeted60",
  ]);
  assert.deepEqual(Object.keys(ptDur).sort(), Object.keys(enDur).sort());

  assert.equal(enDur.relaxing60, "Relaxing — 60 min — €70");
  assert.equal(enDur.sports60, "Sports — 60 min — €80");
  assert.equal(enDur.targeted30, "Targeted — 30 min — €55");
  assert.equal(enDur.targeted60, "Targeted — 60 min — €85");
  assert.equal(enDur.premium120, "Premium Wellness — 120 min — €120");

  assert.equal(ptDur.relaxing60, "Relaxante — 60 min — €70");
  assert.equal(ptDur.sports60, "Desportiva — 60 min — €80");
  assert.equal(ptDur.targeted30, "Focalizada — 30 min — €55");
  assert.equal(ptDur.targeted60, "Focalizada — 60 min — €85");
  assert.equal(ptDur.premium120, "Premium Wellness — 120 min — €120");

  assert.equal("m60" in enDur, false);
  assert.equal("m90" in enDur, false);
  assert.equal("m120" in enDur, false);
});

test("bookingReviewScheduleNoteKey selects normal vs DEMO copy (behavior)", () => {
  const en = loadMessages("en");
  const pt = loadMessages("pt-PT");

  assert.equal(
    bookingReviewScheduleNoteKey(false),
    "preferredScheduleConfirmNote",
  );
  assert.equal(
    bookingReviewScheduleNoteKey(true),
    "demoPreferredScheduleConfirmNote",
  );

  const enNormal = bw(en, bookingReviewScheduleNoteKey(false));
  const ptNormal = bw(pt, bookingReviewScheduleNoteKey(false));
  const enDemo = bw(en, bookingReviewScheduleNoteKey(true));
  const ptDemo = bw(pt, bookingReviewScheduleNoteKey(true));

  assert.equal(
    enNormal,
    "We will contact you to confirm your preferred date and time.",
  );
  assert.equal(
    ptNormal,
    "Entraremos em contacto para confirmar a data e a hora pretendidas.",
  );
  assert.equal(
    enDemo,
    "This is a demonstration. No real booking request will be sent.",
  );
  assert.equal(
    ptDemo,
    "Este é um modo de demonstração. Não será enviado nenhum pedido de reserva real.",
  );

  // DEMO must not promise follow-up / contact / confirmation callback.
  const falsePromise =
    /contact you|Entraremos em contacto|confirm your preferred|hora pretendidas|we will contact|confirmaremos/i;
  assert.equal(falsePromise.test(enDemo), false);
  assert.equal(falsePromise.test(ptDemo), false);
  assert.match(enDemo, /demonstration|No real booking request/i);
  assert.match(ptDemo, /demonstração|pedido de reserva real/i);
});

test("EN/PT booking CTA keeps price placeholder; requestQuote unchanged", () => {
  const en = loadMessages("en");
  const pt = loadMessages("pt-PT");

  assert.equal(bw(en, "confirmPrice"), "Request booking — {price}");
  assert.equal(bw(pt, "confirmPrice"), "Solicitar reserva — {price}");
  assert.match(bw(en, "confirmPrice"), /\{price\}/);
  assert.match(bw(pt, "confirmPrice"), /\{price\}/);

  assert.equal(bw(en, "requestQuote"), "Request quote");
  assert.equal(bw(pt, "requestQuote"), "Pedir orçamento");

  const enSuccess = bw(en, "successBody");
  const ptSuccess = bw(pt, "successBody");
  assert.match(enSuccess, /contact you to confirm/i);
  assert.match(ptSuccess, /contacto para confirmar/i);
  assert.equal(/already confirmed|já confirmad/i.test(enSuccess), false);
  assert.equal(/already confirmed|já confirmad/i.test(ptSuccess), false);

  assert.match(bw(en, "demoSuccessBody"), /demonstration only|No real booking/i);
  assert.match(
    bw(pt, "demoSuccessBody"),
    /demonstração|Nenhuma reserva real/i,
  );
});

test("wizard wires DEMO flag into schedule note key selection", () => {
  const src = readFileSync(
    path.join(root, "components", "booking-wizard.tsx"),
    "utf8",
  );
  assert.match(
    src,
    /t\(\s*bookingReviewScheduleNoteKey\(\s*IS_PUBLIC_DEMO\s*\)\s*\)/,
  );
  assert.match(src, /export function bookingReviewScheduleNoteKey/);
});

test("massage-catalog-view uses approved RATE_KEYS, not legacy m60/m90/m120", () => {
  const src = readFileSync(
    path.join(root, "components", "massage-catalog-view.tsx"),
    "utf8",
  );
  assert.match(src, /RATE_KEYS/);
  assert.match(src, /"relaxing60"/);
  assert.match(src, /"premium120"/);
  assert.equal(/"m60"|"m90"|"m120"/.test(src), false);
  assert.equal(/45€|67\.50€|90€/.test(src), false);
});
