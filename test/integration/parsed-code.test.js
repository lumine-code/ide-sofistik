const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

describe("ide-sofistik parsed code", () => {
  let main, edge, editor, grammar, document, service, parsed, source, response, result;
  beforeEach(async (t) => {
    main = (await lumine.packages.activatePackage("ide-sofistik")).mainModule;
    grammar = { scopeName: "source.sofistik" };
    source = "#DEFINE humidity=65\n+PROG AQB\nEIGE RH $(humidity)\nEND\n";
    editor = {
      getBuffer: () => null,
      getGrammar: () => grammar,
      getPath: () => path.join(specDirectory, "model.dat"),
      getText: () => source,
      getFileState: () => "modified",
      isDestroyed: () => false,
    };
    document = { uri: pathToFileURL(editor.getPath()).href, version: 3, text: source };
    result = {
      uri: document.uri,
      version: 3,
      text: "+PROG AQB\nEIGE RH 65\nEND\n",
      complete: true,
    };
    response = {
      document,
      result,
      isCurrent: () => source === document.text && document.version === 3,
    };
    service = {
      registerAdapter: () => ({ dispose() {} }),
      requestForDocument: mock.fn(async () => response),
    };
    edge = main.consumeIde(service);
    parsed = {
      setText: mock.fn(),
      setGrammar: mock.fn(),
      destroy: mock.fn(),
    };
    t.mock.method(lumine.workspace, "getActiveTextEditor", () => editor);
    t.mock.method(lumine.workspace, "buildTextEditor", () => parsed);
    t.mock.method(lumine.workspace, "open", async () => parsed);
    t.mock.method(lumine.notifications, "addWarning", () => {});
  });
  afterEach(async () => {
    edge.dispose();
    await lumine.packages.deactivatePackage("ide-sofistik");
  });

  it("requests the synchronized adapter document and opens an unsaved expansion", async () => {
    assert.equal(await main.openParsedCode(), parsed);
    const [target, options] = service.requestForDocument.mock.calls.at(-1).arguments;
    assert.equal(target, editor);
    assert.equal(options.adapterId, "ide-sofistik");
    assert.equal(options.method, "workspace/executeCommand");
    assert.deepEqual(options.params(document), {
      command: "sofistik.expandPreprocessor",
      arguments: [{ uri: document.uri }],
    });
    assert.equal(options.signal.aborted, false);
    assert.ok(
      parsed.setText.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [result.text])),
    );
    assert.ok(
      parsed.setGrammar.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [grammar])),
    );
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });
  it("uses the hub's untitled URI without requiring a saved source", async () => {
    editor.getPath = () => undefined;
    document.uri = result.uri = "untitled:lumine-source.dat";
    assert.equal(await main.openParsedCode(), parsed);
    const options = service.requestForDocument.mock.calls.at(-1).arguments[1];
    assert.deepEqual(options.params(document).arguments, [{ uri: document.uri }]);
  });
  it("uses the editor that dispatched the command", async () => {
    lumine.workspace.getActiveTextEditor.mock.mockImplementation(() => null);
    const result = { getModel: () => editor };
    const closest = mock.fn(() => result);
    assert.equal(await main.openParsedCode({ target: { closest } }), parsed);
    assert.ok(
      closest.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["lumine-text-editor:not([mini])"]),
      ),
    );
    assert.equal(service.requestForDocument.mock.calls.at(-1).arguments[0], editor);
  });
  it("returns quietly without a surface and explains a wrong grammar", async () => {
    lumine.workspace.getActiveTextEditor.mock.mockImplementation(() => null);
    assert.equal(await main.openParsedCode(), null);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
    lumine.workspace.getActiveTextEditor.mock.mockImplementation(() => editor);
    grammar = { scopeName: "source.python" };
    assert.equal(await main.openParsedCode(), null);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 1);
    assert.equal(service.requestForDocument.mock.callCount(), 0);
  });
  it("explains a missing IDE service or server", async () => {
    service.requestForDocument.mock.mockImplementation(async () => null);
    assert.equal(await main.openParsedCode(), null);
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["The SOFiSTiK language server is unavailable."]),
      ),
    );
    edge.dispose();
    assert.equal(await main.openParsedCode(), null);
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["Enable ide to open SOFiSTiK parsed code."]),
      ),
    );
  });
  for (const invalid of [{ uri: "untitled:another.dat" }, { version: 2 }]) {
    it(`refuses a response for the wrong ${invalid.uri ? "document" : "version"}`, async () => {
      Object.assign(result, invalid);
      assert.equal(await main.openParsedCode(), null);
      assert.equal(lumine.workspace.buildTextEditor.mock.callCount(), 0);
    });
  }
  it("refuses a response that the hub marks stale", async () => {
    response.isCurrent = () => false;
    assert.equal(await main.openParsedCode(), null);
    assert.equal(lumine.workspace.buildTextEditor.mock.callCount(), 0);
  });
  it("cancels requests when their consumed service edge disappears", async () => {
    service.requestForDocument.mock.mockImplementation(async (_, options) => {
      edge.dispose();
      assert.equal(options.signal.aborted, true);
      return response;
    });
    assert.equal(await main.openParsedCode(), null);
    assert.equal(lumine.workspace.buildTextEditor.mock.callCount(), 0);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });
  it("opens an incomplete expansion when uncertainty metadata is unavailable", async () => {
    result.complete = false;
    assert.equal(await main.openParsedCode(), parsed);
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "The SOFiSTiK preprocessor expansion is incomplete.",
          {
            detail:
              "Some input could not be resolved, a directive is unsupported, or an expansion limit was reached.",
            dismissable: true,
          },
        ]),
      ),
    );
  });
  it("preserves runtime APPLY input without an incomplete preprocessor warning", async () => {
    result.complete = false;
    result.text = '+PROG CSM\nEND\n+apply "[c] main_csm.dat"\n';
    result.uncertainties = [
      { kind: "apply", start: result.text.indexOf("+apply"), end: result.text.length },
    ];
    assert.equal(await main.openParsedCode(), parsed);
    assert.ok(
      parsed.setText.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [result.text])),
    );
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });
  it("warns about incomplete preprocessing alongside runtime APPLY input", async () => {
    result.complete = false;
    result.text = '+apply "generated.dat"\n';
    result.uncertainties = [
      { kind: "include", start: 0, end: 0 },
      { kind: "apply", start: 0, end: result.text.length },
    ];
    assert.equal(await main.openParsedCode(), parsed);
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "The SOFiSTiK preprocessor expansion is incomplete.",
          {
            detail:
              "Some input could not be resolved, a directive is unsupported, or an expansion limit was reached.",
            dismissable: true,
          },
        ]),
      ),
    );
  });
  it("reports a stale source rejected by the hub", async () => {
    const failure = Object.assign(new Error("changed"), { code: "IDE_DOCUMENT_CHANGED" });
    service.requestForDocument.mock.mockImplementation(async () => {
      throw failure;
    });
    assert.equal(await main.openParsedCode(), null);
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "The SOFiSTiK source changed while its parsed code was being prepared.",
        ]),
      ),
    );
  });
  it("reports a server error without opening an editor", async () => {
    const failure = new Error("Expansion failed.");
    service.requestForDocument.mock.mockImplementation(async () => {
      throw failure;
    });
    assert.equal(await main.openParsedCode(), null);
    assert.equal(lumine.workspace.buildTextEditor.mock.callCount(), 0);
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "Unable to open SOFiSTiK parsed code",
          { detail: "Expansion failed.", dismissable: true },
        ]),
      ),
    );
  });
  it("destroys the new editor if its source changes while it opens", async () => {
    lumine.workspace.open.mock.mockImplementation(async () => {
      source = "changed";
      return parsed;
    });
    assert.equal(await main.openParsedCode(), null);
    assert.equal(parsed.destroy.mock.callCount(), 1);
  });
});
