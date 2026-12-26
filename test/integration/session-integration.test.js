const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const until = async (check, label) => {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};

describe("ide-sofistik IDE sessions", () => {
  let service, root, editors, previousPaths;

  beforeEach(
    async () => {
      previousPaths = lumine.project.getPaths();
      root = fs.mkdtempSync(path.join(os.tmpdir(), "ide-sofistik-sessions-"));
      editors = [];
      for (const name of ["language-sofistik", "ide"]) await lumine.packages.activatePackage(name);
      await lumine.packages.activatePackage("ide-sofistik");
      service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
    },
    { timeout: 30000 },
  );

  afterEach(
    async () => {
      for (const editor of editors) editor.destroy();
      await lumine.packages.deactivatePackage("symbol");
      await lumine.packages.deactivatePackage("ide-sofistik");
      await lumine.packages.deactivatePackage("ide");
      await lumine.packages.deactivatePackage("busy-signal");
      await lumine.packages.deactivatePackage("language-sofistik");
      lumine.project.setPaths(previousPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(root, { recursive: true, force: true });
    },
    { timeout: 30000 },
  );

  const open = async (project, version, filename = "main.dat") => {
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "sofistik.def"), `SOF_VERSION = ${version}\n`);
    const filePath = path.join(project, filename);
    fs.writeFileSync(filePath, "+PROG ASE\nGRP NO 1 VAL FULL\nEND\n");
    const editor = await lumine.workspace.open(filePath);
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.sofistik"));
    editors.push(editor);
    return editor;
  };

  const sessionFor = (editor) =>
    until(async () => {
      const sessions = await service.activeSessionsForEditor(editor);
      return sessions.find(({ adapter }) => adapter.id === "ide-sofistik");
    }, "SOFiSTiK session");

  const symbolTreeFor = (registry, editor, names) =>
    until(async () => {
      const tree = await registry.getFileSymbolTree(editor);
      return tree && JSON.stringify(tree.map(({ name }) => name)) === JSON.stringify(names)
        ? tree
        : null;
    }, "SOFiSTiK symbol tree");

  it(
    "shares hierarchical program and command symbols through the hub after unsaved edits",
    { timeout: 30000 },
    async () => {
      lumine.project.setPaths([root]);
      const editor = await open(root, "2026");
      const source =
        "+PROG SOFIMSHA\nHEAD Example\nNODE 1 X 0 Y 0\n     2 X 1 Y 0\nNODE 3 X 2 Y 0\nEND\n+PROG ASE\nGRP NO 1 VAL FULL\nEND\n";
      editor.setText(source);
      await sessionFor(editor);
      const main = (await lumine.packages.activatePackage("symbol")).mainModule;
      const registry = main.provideSymbolRegistry();
      const tree = await symbolTreeFor(registry, editor, ["SOFIMSHA", "ASE"]);
      assert.equal(tree[0].tag, "module");
      assert.deepEqual(tree[0].range.serialize(), [
        [0, 0],
        [6, 0],
      ]);
      assert.deepEqual(
        tree[0].children.map(({ name }) => name),
        ["HEAD", "NODE", "NODE"],
      );
      assert.equal(tree[0].children[1].tag, "method");
      assert.deepEqual(tree[0].children[1].range.serialize(), [
        [2, 0],
        [4, 0],
      ]);
      assert.deepEqual(tree[0].children[2].position.toArray(), [4, 0]);
      assert.deepEqual(
        tree[1].children.map(({ name }) => name),
        ["GRP"],
      );
      assert.equal(
        tree.every(({ providerName }) => providerName === "SOFiSTiK Language Server"),
        true,
      );
      const flat = await registry.getFileSymbols(editor);
      assert.deepEqual(
        flat.filter(({ name }) => name === "NODE").map(({ context }) => context),
        ["SOFIMSHA", "SOFIMSHA"],
      );
      assert.equal(registry.peekFileSymbolTree(editor), tree);

      editor.setText("+PROG AQUA\nHEAD Changed\nCONC NO 1 C 30\nEND\n");
      const changed = await symbolTreeFor(registry, editor, ["AQUA"]);
      assert.deepEqual(
        changed[0].children.map(({ name }) => name),
        ["HEAD", "CONC"],
      );
      assert.deepEqual(changed[0].range.serialize(), [
        [0, 0],
        [4, 0],
      ]);
      assert.equal(
        fs.readFileSync(editor.getPath(), "utf8"),
        "+PROG ASE\nGRP NO 1 VAL FULL\nEND\n",
      );
      assert.equal(
        (await registry.getFileSymbols(editor)).some(({ name }) => name === "NODE"),
        false,
      );
    },
  );

  it("provides hierarchical symbols for a new untitled buffer", { timeout: 30000 }, async () => {
    lumine.project.setPaths([root]);
    const editor = await lumine.workspace.open();
    editors.push(editor);
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.sofistik"));
    editor.setText("+PROG AQUA\nHEAD Untitled\nCONC NO 1 C 30\nEND\n");
    await sessionFor(editor);
    const main = (await lumine.packages.activatePackage("symbol")).mainModule;
    const tree = await symbolTreeFor(main.provideSymbolRegistry(), editor, ["AQUA"]);
    assert.equal(editor.getPath(), undefined);
    assert.deepEqual(
      tree[0].children.map(({ name }) => name),
      ["HEAD", "CONC"],
    );
    assert.deepEqual(tree[0].children[1].position.toArray(), [2, 0]);
    assert.equal(tree[0].providerName, "SOFiSTiK Language Server");
  });

  it(
    "opens parsed code from unsaved source and include edits using the source definition",
    { timeout: 30000 },
    async () => {
      lumine.project.setPaths([root]);
      const editor = await open(root, "2026");
      const original = fs.readFileSync(editor.getPath(), "utf8");
      fs.writeFileSync(path.join(root, "sofistik.def"), "SOF_VERSION = 2026\nHUMIDITY = 65\n");
      const includedPath = path.join(root, "humidity.inc");
      fs.writeFileSync(includedPath, "EIGE RH 110\n");
      const included = await lumine.workspace.open(includedPath);
      editors.push(included);
      included.setGrammar(editor.getGrammar());
      included.setText("EIGE RH $(humidity) + 1\n");
      await sessionFor(included);
      const source = '+PROG AQB\n#INCLUDE "humidity.inc"\nEND\n';
      editor.setText(source);
      await sessionFor(editor);
      const main = lumine.packages.getActivePackage("ide-sofistik").mainModule;
      const parsed = await main.openParsedCode({ target: editor.getElement() });
      assert.notEqual(parsed, null);
      if (parsed) editors.push(parsed);
      assert.equal(parsed.getPath(), undefined);
      assert.ok(parsed.getText().includes("EIGE RH 65 + 1\n"));
      assert.ok(!parsed.getText().includes("#INCLUDE"));
      assert.equal(parsed.getGrammar(), editor.getGrammar());
      assert.equal(editor.getText(), source);
      assert.equal(fs.readFileSync(editor.getPath(), "utf8"), original);
      assert.equal(fs.readFileSync(includedPath, "utf8"), "EIGE RH 110\n");
    },
  );

  it(
    "opens parsed code for an untitled CADINP editor through the hub URI",
    { timeout: 30000 },
    async () => {
      lumine.project.setPaths([root]);
      const editor = await lumine.workspace.open();
      editors.push(editor);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.sofistik"));
      const source = "#DEFINE humidity=65\n+PROG AQB\nEIGE RH $(humidity)\nEND\n";
      editor.setText(source);
      await sessionFor(editor);
      const main = lumine.packages.getActivePackage("ide-sofistik").mainModule;
      const parsed = await main.openParsedCode({ target: editor.getElement() });
      assert.notEqual(parsed, null);
      if (parsed) editors.push(parsed);
      assert.equal(parsed.getPath(), undefined);
      assert.ok(parsed.getText().includes("EIGE RH 65\n"));
      assert.ok(!parsed.getText().includes("#DEFINE"));
      assert.equal(parsed.getGrammar(), editor.getGrammar());
      assert.equal(editor.getText(), source);
    },
  );

  it(
    "expands and watches an explicit include outside the source directory",
    { timeout: 30000 },
    async () => {
      lumine.project.setPaths([root]);
      const sourceDirectory = path.join(root, "sources");
      const editor = await open(sourceDirectory, "2026");
      const includeDirectory = path.join(root, "[includes]");
      fs.mkdirSync(includeDirectory);
      const includePath = path.join(includeDirectory, "humidity.inc");
      fs.writeFileSync(includePath, "EIGE RH 65\n");
      editor.setText('+PROG AQB\n#INCLUDE "../[includes]/humidity.inc"\nEND\n');
      const session = await sessionFor(editor);
      assert.equal(session.rootPath, sourceDirectory);
      const expand = () =>
        session.request("workspace/executeCommand", {
          command: "sofistik.expandPreprocessor",
          arguments: [{ uri: pathToFileURL(editor.getPath()).href }],
        });
      const result = await expand();
      assert.equal(result.complete, true);
      assert.ok(result.text.includes("EIGE RH 65\n"));

      await until(() => {
        const { manager } = session;
        const registrations = manager.dynamicCapabilities.get(session);
        return [...(registrations?.values() || [])].some(
          ({ method, registerOptions }) =>
            method === "workspace/didChangeWatchedFiles" &&
            registerOptions.watchers.some(({ globPattern }) =>
              manager.globMatches(globPattern, includePath),
            ),
        );
      }, "external include watch");
      await lumine.project.getWatcherPromise(root);
      fs.writeFileSync(includePath, "EIGE RH 70\n");
      const updated = await until(async () => {
        const expansion = await expand();
        return expansion.text.includes("EIGE RH 70\n") ? expansion : null;
      }, "updated external include expansion");
      assert.equal(updated.complete, true);
    },
  );

  it(
    "scrolls a long parsed expansion inside the unsaved editor's viewport",
    { timeout: 30000 },
    async () => {
      lumine.project.setPaths([root]);
      const workspaceElement = lumine.views.getView(lumine.workspace);
      const originalStyle = workspaceElement.style.cssText;
      workspaceElement.style.width = "800px";
      workspaceElement.style.height = "360px";
      globalThis.attachToDOM(workspaceElement);
      const waitForLayout = (editor) =>
        until(() => {
          // Flush the pane mount and editor measurements even when the test
          // window is occluded and animation frames are paused.
          lumine.views.performDocumentUpdate();
          const element = editor.getElement();
          const component = element.component;
          const client = component.refs.clientContainer;
          return (
            element.isConnected &&
            component.hasInitialMeasurements &&
            client.offsetHeight > 0 &&
            component.getClientContainerHeight() === client.offsetHeight
          );
        }, "parsed editor layout");

      try {
        const editor = await lumine.workspace.open();
        editors.push(editor);
        editor.setGrammar(lumine.grammars.grammarForScopeName("source.sofistik"));
        const source =
          "#DEFINE humidity=65\n+PROG AQB\n" + "EIGE RH $(humidity)\n".repeat(250) + "END\n";
        editor.setText(source);
        await sessionFor(editor);
        await waitForLayout(editor);
        const sourceViewportHeight = editor.getElement().getBoundingClientRect().height;

        const main = lumine.packages.getActivePackage("ide-sofistik").mainModule;
        const parsed = await main.openParsedCode({ target: editor.getElement() });
        assert.notEqual(parsed, null);
        if (!parsed) return;
        editors.push(parsed);
        parsed.update({ smoothScrolling: false });
        await waitForLayout(parsed);
        const element = parsed.getElement();
        const component = element.component;
        assert.equal(parsed.getPath(), undefined);
        assert.ok(parsed.getText().includes("EIGE RH 65\n".repeat(250)));
        assert.ok(
          Math.abs(element.getBoundingClientRect().height - sourceViewportHeight) < 0.5 * 10 ** -0,
        );
        assert.ok(component.getScrollContainerClientHeight() < component.getContentHeight());
        assert.ok(component.getMaxScrollTop() > 0);

        const initialScrollTop = element.getScrollTop();
        element.dispatchEvent(
          new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }),
        );
        assert.ok(element.getScrollTop() > initialScrollTop);
        assert.ok(component.renderedScrollTop > initialScrollTop);
        assert.equal(editor.getText(), source);
      } finally {
        workspaceElement.style.cssText = originalStyle;
      }
    },
  );

  it(
    "shows server indexing through the shared busy service and clears it on completion",
    { timeout: 30000 },
    async () => {
      const busyMain = (await lumine.packages.activatePackage("busy-signal")).mainModule;
      const ideMain = lumine.packages.getActivePackage("ide").mainModule;
      const registry = busyMain.instance.registry;
      const titles = [];
      const changes = registry.onDidUpdate(() => {
        titles.push(...registry.getTilesActive().map(({ title }) => title));
      });
      const registration = ideMain.consumeBusySignal(busyMain.provideBusySignal());
      try {
        lumine.project.setPaths([root]);
        const editor = await open(root, "2026");
        const session = await sessionFor(editor);
        await session.request("workspace/symbol", { query: "" });
        const prefix = "SOFiSTiK Language Server: Indexing CADINP project";
        await until(() => titles.includes(`${prefix} (Indexed 1 file)`), "indexed file count");
        assert.ok(titles.includes(`${prefix} (Discovering files)`));
        assert.equal(session.progressTitles.size, 0);
        assert.equal(
          registry.getTilesActive().some(({ title }) => title.startsWith(prefix)),
          false,
        );
        assert.equal(session.state, "running");
        await lumine.packages.deactivatePackage("ide-sofistik");
        await until(() => session.state === "stopped", "server teardown");
        assert.deepEqual(registry.getTilesActive(), []);
        assert.equal(registry.providers.size, 0);
      } finally {
        registration.dispose();
        changes.dispose();
      }
    },
  );

  it(
    "shares the same server session between files in one directory",
    { timeout: 30000 },
    async () => {
      lumine.project.setPaths([root]);
      const directory = path.join(root, "sources");
      const first = await open(directory, "2026");
      const second = await open(directory, "2026", "secondary.dat");
      const firstSession = await sessionFor(first);
      const secondSession = await sessionFor(second);
      assert.equal(firstSession, secondSession);
      assert.equal(firstSession.rootPath, directory);
    },
  );

  it(
    "starts separate sessions for source directories within one Lumine project",
    { timeout: 30000 },
    async () => {
      lumine.project.setPaths([root]);
      fs.writeFileSync(path.join(root, "sofistik.def"), "SOF_VERSION = 1998\n");
      const firstDirectory = path.join(root, "[a] first");
      const secondDirectory = path.join(root, "[b] second");
      const first = await open(firstDirectory, "2026");
      const second = await open(secondDirectory, "1999");
      const firstSession = await sessionFor(first);
      const secondSession = await sessionFor(second);
      assert.notEqual(firstSession, secondSession);
      assert.equal(firstSession.rootPath, firstDirectory);
      assert.equal(secondSession.rootPath, secondDirectory);
      const firstUri = pathToFileURL(first.getPath()).href;
      const secondUri = pathToFileURL(second.getPath()).href;
      const firstTokens = await firstSession.request("textDocument/semanticTokens/full", {
        textDocument: { uri: firstUri },
      });
      const secondTokens = await secondSession.request("textDocument/semanticTokens/full", {
        textDocument: { uri: secondUri },
      });
      assert.deepEqual(firstTokens.data, [1, 13, 4, 0, 0]);
      assert.deepEqual(secondTokens.data, []);
      const report = await secondSession.request("textDocument/diagnostic", {
        textDocument: { uri: secondUri },
      });
      assert.equal(
        report.items.some(({ code, message }) => code === "G302" && message.includes("1999")),
        true,
      );
    },
  );

  it(
    "stops owned sessions when unloaded and reacquires a new package generation",
    { timeout: 30000 },
    async () => {
      lumine.project.setPaths([root]);
      const editor = await open(root, "2026");
      const previous = await sessionFor(editor);
      const previousPackage = lumine.packages.getActivePackage("ide-sofistik");
      const previousMain = previousPackage.mainModule;
      const packagePath = previousPackage.path;
      await lumine.packages.deactivatePackage("ide-sofistik");
      await until(() => previous.state === "stopped", "server teardown");
      assert.equal(
        service.adaptersForEditor(editor).some(({ id }) => id === "ide-sofistik"),
        false,
      );
      await lumine.packages.unloadPackage("ide-sofistik");
      const current = await lumine.packages.activatePackage(packagePath);
      const currentMain = current.mainModule;
      assert.notEqual(currentMain, previousMain);
      const replacement = await sessionFor(editor);
      assert.notEqual(replacement, previous);
      assert.equal(replacement.state, "running");
    },
  );
});
