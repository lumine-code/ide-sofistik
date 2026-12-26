const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
describe("SOFiSTiK command availability", () => {
  let main, editor, edge, grammar;
  beforeEach(async (t) => {
    main = (await lumine.packages.activatePackage("ide-sofistik")).mainModule;
    editor = await lumine.workspace.open();
    grammar = { scopeName: "source.sofistik" };
    t.mock.method(editor, "getGrammar", () => grammar);
    editor.getElement().setAttribute("data-grammar", "source sofistik");
    edge = main.consumeIde({ registerAdapter: () => ({ dispose() {} }) });
  });
  afterEach(async () => {
    edge.dispose();
    await lumine.packages.deactivatePackage("ide-sofistik");
  });
  const available = (editor, command) => lumine.commands.canDispatch(editor.getElement(), command);
  it("keeps unsaved expansion available but requires saved unchanged source for diagnostics", (t) => {
    t.mock.method(editor, "getText", () => {
      throw new Error("Availability must not scan source");
    });
    assert.equal(available(editor, "ide-sofistik:open-parsed-code"), true);
    assert.equal(available(editor, "ide-sofistik:read-calculation-diagnostics"), false);
    t.mock.method(editor, "getPath", () => "C:/work/model.dat");
    const state = t.mock.method(editor, "getFileState", () => "modified");
    assert.equal(available(editor, "ide-sofistik:read-calculation-diagnostics"), false);
    state.mock.mockImplementation(() => "unmodified");
    assert.equal(available(editor, "ide-sofistik:read-calculation-diagnostics"), true);
  });
  it("rejects a different grammar or a disconnected hub without initializing a server", () => {
    grammar = { scopeName: "source.js" };
    assert.equal(available(editor, "ide-sofistik:open-parsed-code"), false);
    grammar = { scopeName: "source.sofistik" };
    const changed = mock.fn();
    const lease = lumine.commands.onDidChange(changed);
    edge.dispose();
    assert.equal(available(editor, "ide-sofistik:open-parsed-code"), false);
    assert.notEqual(changed.mock.callCount(), 0);
    lease.dispose();
  });
});
