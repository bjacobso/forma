import assert from "node:assert/strict";
import test from "node:test";
import { openLanguage } from "./index.mjs";

test("checks forms and runs only granted capabilities", async () => {
  const calls = [];
  const lang = await openLanguage(value => calls.push(value));
  try {
    assert.equal((await lang.check('(notify "Hello")')).ok, true);
    assert.deepEqual(calls, []);
    const result = await lang.run('(notify "Hello")');
    assert.equal(result.ok, true);
    assert.equal(result.value, "Hello");
    assert.deepEqual(calls, ["Hello"]);
    assert.equal((await lang.run('(ungranted "Hello")')).ok, false);
    assert.equal((await lang.run('(notify "Blocked") (+ 1 true)')).ok, false);
    assert.equal((await lang.emit('(greeting welcome "Hello")')).ok, true);
    const invalid = await lang.emit('(greeting welcome "")');
    assert.equal(invalid.ok, false);
    assert(invalid.diagnostics.some(d => d.code === "greeting/empty"));
    assert.deepEqual(calls, ["Hello"]);
    assert.equal(lang.describe().forms[0].name, "greeting");
  } finally { await lang.close(); }
});

test("detached IR checks output contracts and identifies source-only validation", async () => {
  const lang = await openLanguage(() => assert.fail("checkIR must not invoke capabilities"));
  try {
    const check = message => lang.checkIR({
      declarations: [{ formName: "greeting", payload: { kind: "Greeting", name: "welcome", message } }],
    });
    assert.equal(check("Hello").ok, true);
    assert.equal(check(42).ok, false);
    // The empty-message restriction lives in :check, not the String contract.
    assert.equal(check("").ok, true);
    assert.deepEqual(check("").sourceHooks, [{ index: 0, formName: "greeting", hooks: [":check"] }]);
  } finally { await lang.close(); }
});
