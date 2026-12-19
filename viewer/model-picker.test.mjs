// Unit tests for how a session's model is decided.
//
// THE RULE, and there is only one:
//
//     The model recorded for a session is the exact id PodPrompt sent.
//     That id came from the picker's own list. Compare with ===.
//
// No aliases to resolve, no transcript to read, no suffix to normalise,
// nothing to reconstruct. Most of this file therefore asserts the ABSENCE of
// machinery, because the bug it replaces was entirely machinery.
//
// WHAT WENT WRONG BEFORE. A session's model was derived by taking the last
// assistant message's resolved `message.model` and reverse-mapping it to a
// picker alias. That mapping has no inverse — `default` and `opus[1m]` both
// resolve to `claude-opus-5[1m]` — so the code guessed, with a
// `default`-wins tie-break standing in for an answer. It also compared
// `claude-opus-5` against `claude-opus-5[1m]` with ===, so it failed for
// Opus while working for Sonnet, Haiku and Fable, and handed the unmatched
// string to the picker, which rendered "⚠ claude-opus-5 (unavailable)"
// directly above the same model listed as "Default (recommended)".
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
const oc = readFileSync(new URL("./backends/opencode.mjs", import.meta.url), "utf8");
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

// listModels is an object METHOD (`async listModels(sessionId) {`), not a
// function declaration, so it needs its own opener.
function methodOf(text, name) {
  const i = text.indexOf(`async ${name}(`);
  if (i < 0) throw new Error(`no longer defines ${name}()`);
  const open = text.indexOf("{", text.indexOf(")", i));
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === "{") depth++;
    else if (text[k] === "}" && --depth === 0) return text.slice(i, k + 1);
  }
  throw new Error(`unbalanced braces reading ${name}()`);
}

// ── The machinery is gone, in both backends ──────────────────────────────
// Named one by one rather than with a blanket search, so that re-adding any
// single piece fails loudly and says which.
{
  for (const gone of [
    "aliasForResolvedModel",        // alias <- resolved model
    "pickerAliasForResolvedModel",  // the same, for the picker
    "matchingModelAliases",
    "preferredAlias",               // the `default`-wins tie-break
    "baseModelId",                  // [1m] suffix normalisation
    "derivedCurrentForSession",     // transcript -> picker selection
    "derivedModelCache",
    "lastAssistantModel",
  ]) {
    check(`claude-code no longer defines ${gone}`, !cc.includes(gone), gone);
  }
  check("and nothing reverse-maps a resolvedModel",
    !/resolvedModel\s*===/.test(cc) && !/m\.resolvedModel/.test(cc));
  // opencode never had any of this; the point is that claude-code now
  // matches it rather than the other way round.
  check("opencode still has no reverse mapping", !/resolvedModel/.test(oc));
  check("the picks loader no longer repairs what it reads",
    !driver.includes("cleanModelPicks"));
}

// ── What listModels reports as `current` ─────────────────────────────────
// Only "what this backend uses when nobody has chosen". Never a guess about
// a particular session.
{
  const body = methodOf(cc, "listModels");
  check("claude-code reports its own default as current",
    /knownModels\.some\(\(m\) => m\.value === "default"\)/.test(body), body.slice(-400));
  // The parameter is gone, not merely unused: which model a session is on
  // is no longer a question this backend answers.
  check("it takes no session at all", /async listModels\(\) \{/.test(cc));
  check("and reads no transcript",
    !/getSessionMessages/.test(body.replace(/\/\/.*$/gm, "")), "reads a transcript");
  check("opencode asks the server for its default",
    /\/api\/model\/default/.test(methodOf(oc, "listModels")));
}

// ── The driver overlays the recorded pick, and compares exactly ──────────
{
  const route = driver.slice(driver.indexOf('path === "/models"'),
    driver.indexOf('path === "/models"') + 6000);
  check("the recorded pick becomes `current`",
    /models\.current = pendingModel;/.test(route));
  check("confirmation is an exact membership test",
    /\(models\.available \|\| \[\]\)\.some\(\(m\) => m\.id === pendingModel\)/.test(route));
  check("the pick is read from state or preSeeds, nowhere else",
    /const pendingModel = state\?\.model \|\| preSeeds\.get\(sessionId\)\?\.model \|\| null;/.test(route));
  // No record means not pinned — the backend's default stands.
  check("an unpinned session is left alone",
    /if \(pendingModel\) \{/.test(route));
}

// ── Nothing can write a blank, so nothing has to clean one up ────────────
// Three doors, because any one alone still lets another through. This is
// what makes the stored file correct by construction rather than by repair.
{
  const handler = html.slice(html.indexOf("modelSelect.addEventListener('change'"),
    html.indexOf("modelSelect.addEventListener('change'") + 1800);
  check("the picker sends nothing for an empty selection",
    /if \(!modelSelect\.value\) return;/.test(handler));
  check("and that return precedes the POST",
    handler.indexOf("if (!modelSelect.value) return;") < handler.indexOf("/set-model"));

  const route = driver.slice(driver.indexOf('path === "/set-model"'),
    driver.indexOf('path === "/set-model"') + 2000);
  check("/set-model rejects a blank model",
    /!body\.model\.trim\(\)/.test(route) && /a model is required/.test(route));
  check("before touching state or preSeeds",
    route.indexOf("a model is required") < route.indexOf("state.model = "));

  const persist = bodyOf(driver, "persistModelPick");
  check("persistModelPick refuses a blank", /!model\.trim\(\)/.test(persist));
  check("and returns before writing",
    persist.indexOf("return;") < persist.indexOf("writeFileSync"));

  const loader = bodyOf(driver, "loadPersistedModelPicks");
  check("the loader just parses, with no repair step",
    /JSON\.parse/.test(loader) && !/trim\(\)|delete |dropped/.test(loader), loader);
}

// ── Bubble labels show what actually ran ─────────────────────────────────
// The last place a mapping was hiding. A bubble labelled `claude-opus-5` is
// the truth; one labelled `default` is an alias the user may never have
// chosen.
{
  check("a history bubble is labelled with the raw model",
    /const model = msgModel \|\| null;/.test(cc));
  check("a streamed bubble likewise", /streamingModel = m;/.test(cc));
  check("and the per-uuid map stores it unmapped",
    /modelByUuid\.set\(msg\.uuid, model\)/.test(cc));
}

if (failures.length) {
  console.error("FAILURES:");
  for (const f of failures) console.error(`  ✗ ${f}`);
}
console.log(`model selection: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
