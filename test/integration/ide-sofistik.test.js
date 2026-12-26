const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { serverContext } = require("../../spec/helpers/server-context");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

describe("ide-sofistik adapter", () => {
  let main, directory, edges, editor, adapter, service, resolveServer;

  beforeEach(async (t) => {
    const pkg = await lumine.packages.activatePackage("ide-sofistik");
    main = pkg.mainModule;
    const resolver = require("../../lib/server").resolveServer;
    resolveServer = (configuredPath) =>
      resolver(serverContext({ rootPath: directory }), configuredPath);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-sofistik-spec-"));
    edges = [];
    editor = {
      getBuffer: () => null,
      getGrammar: () => ({ scopeName: "source.sofistik" }),
      getPath: () => path.join(directory, "source.dat"),
      getFileState: () => "unmodified",
      getText: () => "",
      isDestroyed: () => false,
    };
    service = {
      registerAdapter: mock.fn((value) => {
        adapter = value;
        return { dispose: mock.fn() };
      }),
      reportMissingServer: mock.fn(),
      requestForDocument: mock.fn(async (target, options) => {
        if (!options.validate()) return null;
        return {
          result: { imported: 1 },
          document: { uri: pathToFileURL(target.getPath()).href, version: 1 },
          isCurrent: () => true,
        };
      }),
    };
    t.mock.method(lumine.workspace, "getActiveTextEditor", () => editor);
    t.mock.method(lumine.notifications, "addWarning", () => {});
    edges.push(main.consumeIde(service));
  });

  afterEach(async () => {
    for (const edge of edges) edge.dispose();
    for (const key of ["serverPath", "textCase", "encoding"])
      lumine.config.unset(`ide-sofistik.${key}`);
    await lumine.packages.deactivatePackage("ide-sofistik");
    await lumine.fileWatchClient.settlePendingTeardown();
    const target = path.resolve(directory);
    if (
      !target.startsWith(path.resolve(os.tmpdir()) + path.sep) ||
      !path.basename(target).startsWith("ide-sofistik-spec-")
    )
      throw new Error("Unexpected test cleanup directory");
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("registers the file-directory adapter and disposes only its service edge", () => {
    assert.equal(adapter.id, "ide-sofistik");
    assert.deepEqual(adapter.grammarScopes, ["source.sofistik"]);
    assert.equal(adapter.languageId, "sofistik");
    assert.equal(adapter.sessionScope, "file-directory");
    assert.deepEqual(adapter.restartKeyPaths, ["ide-sofistik.serverPath"]);
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-sofistik"]);
    const registration = service.registerAdapter.mock.calls.at(-1).result;
    edges[0].dispose();
    assert.equal(registration.dispose.mock.callCount(), 1);
    assert.equal(main.ide, null);
  });

  it("keeps a replacement client edge when an older provider disappears", () => {
    const replacement = { ...service, registerAdapter: () => ({ dispose() {} }) };
    edges.push(main.consumeIde(replacement));
    edges[0].dispose();
    assert.equal(main.ide, replacement);
  });

  it("keeps a replacement edge even when the provider reuses its service object", () => {
    edges.push(main.consumeIde(service));
    const current = main.ideAbort;
    edges[0].dispose();
    assert.equal(main.ide, service);
    assert.equal(main.ideAbort, current);
    assert.equal(current.signal.aborted, false);
  });

  it("forwards completion and file-reading settings without installation settings", () => {
    lumine.config.set("ide-sofistik.textCase", "lower");
    assert.deepEqual(adapter.getSettings(), {
      sofistik: { textCase: "lower", encoding: "utf-8" },
    });
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });

  it("uses uppercase completions and UTF-8 by default", () => {
    assert.deepEqual(main.serverSettings(), {
      textCase: "upper",
      encoding: "utf-8",
    });
  });

  it("launches a configured JavaScript entry with the editor's Node runtime", async () => {
    const entry = path.join(directory, "server.js");
    fs.writeFileSync(entry, "");
    lumine.config.set("ide-sofistik.serverPath", entry);
    const launch = await adapter.resolveServer(serverContext({ rootPath: directory }));
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, [entry, "--stdio"]);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(launch.cwd, directory);
    assert.equal(launch.transport, "stdio");
  });

  it("launches a configured executable directly and never falls back from a bad path", async () => {
    const launch = await resolveServer(process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["--stdio"]);
    assert.equal(launch.env, undefined);
    await assert.rejects(resolveServer(path.join(directory, "missing.js")));
    await assert.rejects(resolveServer("relative/server.js"), { message: /absolute path/ });
  });

  it("resolves the git-pinned bundled entry without a separately installed Node", async () => {
    const launch = await resolveServer("");
    assert.equal(launch.command, process.execPath);
    assert.equal(fs.existsSync(launch.args[0]), true);
    assert.ok(launch.args[0].includes("sofistik-language-server"));
    assert.equal(launch.args[1], "--stdio");
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
  });

  it("declares only implemented feature switches, without editor-side LSP providers", () => {
    const pkg = require("../../package.json");
    assert.deepEqual(Object.keys(pkg.configSchema.features.properties), [
      "diagnostics",
      "autocomplete",
      "hover",
      "signature",
      "definition",
      "references",
      "symbols",
      "semanticTokens",
    ]);
    for (const feature of Object.values(pkg.configSchema.features.properties)) {
      assert.equal(feature.default, true);
      assert.equal(feature.scopeResolution, "grammar");
    }
    assert.deepEqual(Object.keys(pkg.providedServices), ["background-tips.provider"]);
    assert.equal(adapter.managedServer, undefined);
    assert.equal(adapter.installServer, undefined);
    assert.equal(main.provideBackgroundTips().packageName, pkg.name);
    assert.ok(main.provideBackgroundTips().tips[0].includes("{% else %}"));
  });

  it("routes import through the synchronized document API and diagnostics switch", async () => {
    assert.deepEqual(await main.readCalculationDiagnostics(), { imported: 1 });
    const [target, options] = service.requestForDocument.mock.calls.at(-1).arguments;
    assert.equal(target, editor);
    assert.equal(options.adapterId, "ide-sofistik");
    assert.equal(options.feature, "diagnostics");
    assert.equal(options.method, "workspace/executeCommand");
    assert.deepEqual(options.params({ uri: "file:///synchronized.dat" }), {
      command: "sofistik.readCalculationDiagnostics",
      arguments: [{ uri: "file:///synchronized.dat" }],
    });
  });

  it("uses the editor that dispatched the import command", async () => {
    const dispatched = { ...editor, getPath: () => path.join(directory, "clicked.dat") };
    const result = { getModel: () => dispatched };
    const closest = mock.fn(() => result);
    await main.readCalculationDiagnostics({ target: { closest } });
    assert.ok(
      closest.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["lumine-text-editor:not([mini])"]),
      ),
    );
    assert.equal(service.requestForDocument.mock.calls.at(-1).arguments[0], dispatched);
  });

  it("returns silently with no editor", async () => {
    lumine.workspace.getActiveTextEditor.mock.mockImplementation(() => null);
    await main.readCalculationDiagnostics();
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
    assert.equal(service.requestForDocument.mock.callCount(), 0);
  });

  for (const [reason, change] of [
    ["wrong grammar", () => (editor.getGrammar = () => ({ scopeName: "source.python" }))],
    ["unsaved", () => (editor.getPath = () => null)],
    ["modified", () => (editor.getFileState = () => "modified")],
  ]) {
    it(`explains why a ${reason} document cannot import calculation diagnostics`, async () => {
      change();
      await main.readCalculationDiagnostics();
      assert.equal(lumine.notifications.addWarning.mock.callCount(), 1);
      assert.equal(service.requestForDocument.mock.callCount(), 0);
    });
  }

  it("explains disabled diagnostics and an unavailable server", async () => {
    const failure = Object.assign(new Error("disabled"), { code: "IDE_FEATURE_DISABLED" });
    service.requestForDocument.mock.mockImplementation(async () => {
      throw failure;
    });
    await main.readCalculationDiagnostics();
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 1);
    service.requestForDocument.mock.mockImplementation(async () => null);
    await main.readCalculationDiagnostics();
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 2);
  });

  it("revalidates saved-source preconditions after synchronization", async () => {
    service.requestForDocument.mock.mockImplementation(async (_, options) => {
      editor.getFileState = () => "modified";
      assert.equal(options.validate(), false);
      return null;
    });
    assert.equal(await main.readCalculationDiagnostics(), null);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 1);
  });

  it("discards results from a disposed service edge", async () => {
    service.requestForDocument.mock.mockImplementation(async (_, options) => {
      edges[0].dispose();
      assert.equal(options.signal.aborted, true);
      return { result: { imported: 1 } };
    });
    assert.equal(await main.readCalculationDiagnostics(), null);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });

  it("reports server-side import errors with their reason", async () => {
    const failure = new Error("No calculation log exists");
    service.requestForDocument.mock.mockImplementation(async () => {
      throw failure;
    });
    await main.readCalculationDiagnostics();
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "Unable to read SOFiSTiK calculation diagnostics",
          { detail: "No calculation log exists", dismissable: true },
        ]),
      ),
    );
  });

  it("guards a real TextEditor before and after saving", async () => {
    await lumine.packages.activatePackage("language-sofistik");
    const filePath = path.join(directory, "actual.dat");
    fs.writeFileSync(filePath, "+PROG ASE\nEND\n");
    const actual = await lumine.workspace.open(filePath);
    try {
      actual.setGrammar(lumine.grammars.grammarForScopeName("source.sofistik"));
      const target = lumine.views.getView(actual);
      assert.deepEqual(await main.readCalculationDiagnostics({ target }), { imported: 1 });
      service.requestForDocument.mock.resetCalls();
      actual.setText("+PROG ASE\nEND\n$ changed\n");
      await main.readCalculationDiagnostics({ target });
      assert.equal(service.requestForDocument.mock.callCount(), 0);
      await actual.save();
      assert.deepEqual(await main.readCalculationDiagnostics({ target }), { imported: 1 });
    } finally {
      actual.destroy();
    }
  });

  it("registers its editor commands synchronously and removes them on deactivation", async () => {
    const editor = lumine.workspace.buildTextEditor();
    const target = editor.element;
    globalThis.attachToDOM(target);
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "ide-sofistik:open-parsed-code"),
      false,
    );
    const names = () => lumine.commands.findCommands({ target }).map(({ name }) => name);
    assert.ok(!names().includes("ide-sofistik:open-parsed-code"));
    target.setAttribute("data-grammar", "source sofistik");
    assert.ok(names().includes("ide-sofistik:open-parsed-code"));
    assert.ok(names().includes("ide-sofistik:read-calculation-diagnostics"));
    await lumine.packages.deactivatePackage("ide-sofistik");
    assert.ok(!names().includes("ide-sofistik:open-parsed-code"));
    assert.ok(!names().includes("ide-sofistik:read-calculation-diagnostics"));
    const current = await lumine.packages.activatePackage("ide-sofistik");
    main = current.mainModule;
    assert.ok(names().includes("ide-sofistik:open-parsed-code"));
    assert.ok(names().includes("ide-sofistik:read-calculation-diagnostics"));
    editor.destroy();
  });
});

describe("ide-sofistik shared server resolution", () => {
  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    const launch = await resolveWithContext(context, process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.version, undefined);
    assert.equal(getManagedServer.mock.callCount(), 0);
  });

  it("preserves an unavailable selection as null", async () => {
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    const resolver = { select: mock.fn(async () => null) };
    assert.equal(await resolveWithContext({ rootPath: specDirectory, resolver }, ""), null);
  });
});
