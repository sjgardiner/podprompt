// Unit tests for the model picker's "which model is this session on?" chain.
//
// THE FAILURE THESE GUARD, found on a live session rather than by reading
// code. The picker showed
//
//     ⚠ claude-opus-5 (unavailable)
//
// directly above "Default (recommended) — Opus 5 with 1M context", which is
// the same model, and blocked the textarea until the user picked something.
// Three independent defects had to line up for that:
//
//   1. An empty model pick was recorded for the session, destroying the real
//      one. Seven sessions were found corrupted this way on disk.
//   2. With no pick, the model is derived from the transcript — and the
//      derivation compared `claude-opus-5` against `claude-opus-5[1m]` with
//      `===`, so it matched Sonnet, Haiku and Fable but never Opus.
//   3. The unmatched id was handed to the picker anyway, which turned a
//      string nobody could identify into a confident claim about
//      availability.
//
// Run: node viewer/model-picker.test.mjs

import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(`${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}

const cc = readFileSync(new URL("./backends/claude-code.mjs", import.meta.url), "utf8");
const driver = readFileSync(new URL("./driver.mjs", import.meta.url), "utf8");
const html = readFileSync(new URL("./viewer.html", import.meta.url), "utf8");

function bodyOf(text, name) {
  let i = text.indexOf(`function ${name}(`);
  if (i < 0) throw new Error(`no longer defines ${name}()`);
  if (text.slice(i - 6, i) === "async ") i -= 6;
  let parens = 0, open = -1;
  for (let k = text.indexOf("(", i); k < text.length; k++) {
    if (text[k] === "(") parens++;
    else if (text[k] === ")" && --parens === 0) { open = text.indexOf("{", k); break; }
  }
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === "{") depth++;
    else if (text[k] === "}" && --depth === 0) return text.slice(i, k + 1);
  }
  throw new Error(`unbalanced braces reading ${name}()`);
}

// THE REAL LINEUP, copied verbatim from what the SDK reported on the machine
// where this bug was found. The inconsistency is the point: the `[1m]`
// suffix sits on `resolvedModel` for Opus and on `value` for Fable, so
// neither side of the comparison can be trusted to carry it.
const LINEUP = [
  { value: "default", resolvedModel: "claude-opus-5[1m]" },
  { value: "opus[1m]", resolvedModel: "claude-opus-5[1m]" },
  { value: "claude-fable-5-1[1m]", resolvedModel: "claude-fable-5-1" },
  { value: "sonnet", resolvedModel: "claude-sonnet-5" },
  { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001" },
];

function resolvers(knownModels = LINEUP) {
  const src = ["baseModelId", "matchingModelAliases", "preferredAlias",
    "aliasForResolvedModel", "pickerAliasForResolvedModel"]
    .map((n) => bodyOf(cc, n)).join("\n");
  return new Function("knownModels",
    `${src}; return { baseModelId, aliasForResolvedModel, pickerAliasForResolvedModel };`,
  )(knownModels);
}

// ── Suffix normalisation ─────────────────────────────────────────────────
{
  const { baseModelId } = resolvers();
  check("a context-window suffix is stripped",
    baseModelId("claude-opus-5[1m]") === "claude-opus-5");
  check("an id without one is unchanged",
    baseModelId("claude-sonnet-5") === "claude-sonnet-5");
  // Only a TRAILING bracket group, so a model id that merely contains
  // brackets is not mangled.
  check("only a trailing suffix is stripped",
    baseModelId("weird[x]-model") === "weird[x]-model");
  check("non-strings pass through", baseModelId(null) === null);
}

// ── THE BUG: Opus must resolve ───────────────────────────────────────────
{
  const { pickerAliasForResolvedModel: pick } = resolvers();
  check("claude-opus-5 resolves despite the [1m] on the other side",
    pick("claude-opus-5") === "default", pick("claude-opus-5"));
  // Symmetric: a transcript that DOES carry the suffix must work too.
  check("claude-opus-5[1m] resolves as well",
    pick("claude-opus-5[1m]") === "default", pick("claude-opus-5[1m]"));

  // The three that always worked must keep working — they are why the bug
  // looked intermittent rather than total.
  check("sonnet still resolves", pick("claude-sonnet-5") === "sonnet");
  check("haiku still resolves", pick("claude-haiku-4-5-20251001") === "haiku");
  check("fable still resolves, with its suffix on the other side",
    pick("claude-fable-5-1") === "claude-fable-5-1[1m]", pick("claude-fable-5-1"));
}

// ── Exact matches outrank normalised ones ────────────────────────────────
// If the lineup ever offers a model both with and without a context window
// as separate entries, the exact one must win. Normalising first would make
// the two indistinguishable and pick whichever came first.
{
  const { pickerAliasForResolvedModel: pick } = resolvers([
    { value: "big[1m]", resolvedModel: "claude-big-1[1m]" },
    { value: "big", resolvedModel: "claude-big-1" },
  ]);
  check("an exact match wins over a suffix-insensitive one",
    pick("claude-big-1") === "big", pick("claude-big-1"));
  check("and the suffixed id finds the suffixed entry",
    pick("claude-big-1[1m]") === "big[1m]", pick("claude-big-1[1m]"));
}

// ── Display and picker have different contracts ──────────────────────────
// This split is the fix for defect 3, and it has to go BOTH ways: the
// picker must not invent a verdict, and a bubble must not lose its label.
{
  const { aliasForResolvedModel: show, pickerAliasForResolvedModel: pick } = resolvers();
  check("an unknown model is NOT offered to the picker",
    pick("claude-something-new-9") === null, pick("claude-something-new-9"));
  check("but it still labels a bubble",
    show("claude-something-new-9") === "claude-something-new-9");
  check("a known model labels a bubble with its alias",
    show("claude-opus-5") === "default");
  for (const empty of [null, undefined, "", 42]) {
    check(`${JSON.stringify(empty)} yields null from both`,
      show(empty) === null && pick(empty) === null);
  }
}

// `default` wins ties — two aliases resolve to Opus, and the choice must be
// stable rather than depending on lineup order.
{
  const { pickerAliasForResolvedModel: pick } = resolvers([
    { value: "opus[1m]", resolvedModel: "claude-opus-5[1m]" },
    { value: "default", resolvedModel: "claude-opus-5[1m]" },
  ]);
  check("default wins a tie regardless of order", pick("claude-opus-5") === "default");
}
{
  const { pickerAliasForResolvedModel: pick } = resolvers([
    { value: "opus[1m]", resolvedModel: "claude-opus-5[1m]" },
  ]);
  check("without a default, the first match is used", pick("claude-opus-5") === "opus[1m]");
}

// ── Empty picks: the corruption, and the repair ──────────────────────────
{
  const cleanModelPicks = new Function(
    `${bodyOf(driver, "cleanModelPicks")}; return cleanModelPicks;`)();

  const raw = {
    good: "opus[1m]",
    blank: "",
    spaces: "   ",
    nullish: null,
    numeric: 7,
    alsoGood: "alcf-minerva/mistral-large-4-nvfp4",
  };
  const clean = cleanModelPicks(raw);
  check("real picks survive",
    clean.good === "opus[1m]" && clean.alsoGood === "alcf-minerva/mistral-large-4-nvfp4");
  check("an empty pick is dropped", !("blank" in clean));
  check("a whitespace-only pick is dropped", !("spaces" in clean));
  check("a null pick is dropped", !("nullish" in clean));
  check("a non-string pick is dropped", !("numeric" in clean));
  check("exactly the good ones remain",
    Object.keys(clean).sort().join(",") === "alsoGood,good", Object.keys(clean));

  check("a corrupt file yields an empty map",
    JSON.stringify(cleanModelPicks(null)) === "{}"
    && JSON.stringify(cleanModelPicks("nonsense")) === "{}"
    && JSON.stringify(cleanModelPicks([1, 2])) === "{}");
  // Nothing to drop must not mean nothing survives.
  check("a clean file is passed through unchanged",
    JSON.stringify(cleanModelPicks({ a: "sonnet" })) === '{"a":"sonnet"}');
}

// ── Every door an empty model could come through ─────────────────────────
// Three independent places, because any one of them alone still lets a
// blank reach disk or in-memory state.
{
  const handler = html.slice(html.indexOf("modelSelect.addEventListener('change'"),
    html.indexOf("modelSelect.addEventListener('change'") + 1600);
  check("the picker returns early on an empty selection",
    /if \(!modelSelect\.value\) return;/.test(handler), handler.slice(0, 300));
  // The whole bug was that the guard sat on the wrong statement: the POST
  // ran even when the value was empty.
  check("and the early return precedes the POST",
    handler.indexOf("if (!modelSelect.value) return;") < handler.indexOf("/set-model"));
  check("the guard no longer merely wraps the unblock",
    !/if \(modelSelect\.value\) setModelBlockReason/.test(handler));

  const route = driver.slice(driver.indexOf('path === "/set-model"'),
    driver.indexOf('path === "/set-model"') + 2000);
  check("/set-model rejects a blank model",
    /!body\.model\.trim\(\)/.test(route) && /a model is required/.test(route));
  check("and rejects it before touching state or preSeeds",
    route.indexOf("a model is required") < route.indexOf("state.model = "));

  const persist = bodyOf(driver, "persistModelPick");
  check("persistModelPick refuses a blank", /!model\.trim\(\)/.test(persist));
  check("and returns without writing",
    persist.indexOf("return;") < persist.indexOf("writeFileSync"));
}

// ── The picker's own verdict ─────────────────────────────────────────────
{
  check("the backend derives `current` with the picker resolver",
    /const current = pickerAliasForResolvedModel\(derivedResolved\)/.test(cc));
  // Display sites must NOT have been switched to the strict one, or every
  // bubble from an unrecognised model loses its label.
  const display = cc.match(/aliasForResolvedModel\(/g) || [];
  check("display sites still use the forgiving resolver",
    display.length >= 4, display.length);
  check("loading picks prunes the file so it heals itself",
    /dropped > 0/.test(bodyOf(driver, "loadPersistedModelPicks")));
}

if (failures.length) {
  console.error("FAILURES:");
  for (const f of failures) console.error(`  ✗ ${f}`);
}
console.log(`model picker: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
