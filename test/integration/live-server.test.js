const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { LiveLspClient, fileUri, positionParams } = require("../../spec/helpers/live-lsp-client");

const SOURCE = "+PROG ASE\nHEAD 'Example'\nLET#size 1\nGRP NO #size VAL FULL\n$ #size\nEND\n";
const itemsOf = (result) => (Array.isArray(result) ? result : result.items);
const targetLine = (target) => (target.range ?? target.targetSelectionRange).start.line;

describe("ide-sofistik bundled language server", () => {
  let main, adapter, edge, client, directory, uri;

  beforeEach(
    async () => {
      main = (await lumine.packages.activatePackage("ide-sofistik")).mainModule;
      directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-sofistik-live-"));
      fs.writeFileSync(path.join(directory, "sofistik.def"), "SOF_VERSION = 2026\n");
      fs.writeFileSync(path.join(directory, "main.dat"), SOURCE);
      uri = fileUri(path.join(directory, "main.dat"));
      edge = main.consumeIde({
        registerAdapter(value) {
          adapter = value;
          return { dispose() {} };
        },
        reportMissingServer() {},
      });
      client = new LiveLspClient(adapter, directory);
    },
    { timeout: 20000 },
  );

  afterEach(
    async () => {
      await client.stop();
      edge.dispose();
      await lumine.packages.deactivatePackage("ide-sofistik");
      fs.rmSync(directory, { recursive: true, force: true });
    },
    { timeout: 20000 },
  );

  it(
    "reports completed indexing from the default git-pinned server launch",
    { timeout: 20000 },
    async () => {
      const archive = path.join(directory, "archive");
      fs.mkdirSync(archive);
      fs.writeFileSync(path.join(archive, "archived.dat"), SOURCE);
      await client.start();
      assert.ok(
        client.child.spawnargs.includes(
          require.resolve("@lumine-code/sofistik-language-server/bin/cli.js"),
        ),
      );
      await client.request("workspace/symbol", { query: "size" });
      const progress = await client.waitFor(() => {
        const values = client.notifications
          .filter(({ method }) => method === "$/progress")
          .map(({ params }) => params);
        return values.some(({ value }) => value.kind === "end") ? values : null;
      }, "completed indexing progress");
      assert.equal(client.progressRequests.length, 1);
      assert.equal(
        progress.every(({ token }) => token === client.progressRequests[0].token),
        true,
      );
      assert.deepEqual(progress[0].value, {
        kind: "begin",
        title: "Indexing CADINP project",
        message: "Discovering files",
        cancellable: false,
      });
      assert.deepEqual(progress.at(-2).value, { kind: "report", message: "Indexed 1 file" });
      assert.deepEqual(progress.at(-1).value, { kind: "end" });
      assert.equal(progress.filter(({ value }) => value.kind === "end").length, 1);
    },
  );

  it(
    "serves every advertised intelligence capability without a SOFiSTiK installation",
    { timeout: 20000 },
    async () => {
      const { capabilities } = await client.start();
      for (const name of [
        "completionProvider",
        "hoverProvider",
        "signatureHelpProvider",
        "definitionProvider",
        "referencesProvider",
        "documentSymbolProvider",
        "workspaceSymbolProvider",
        "diagnosticProvider",
      ])
        assert.ok(capabilities[name]);
      assert.deepEqual(capabilities.semanticTokensProvider, {
        legend: { tokenTypes: ["enumMember"], tokenModifiers: [] },
        full: true,
        range: true,
      });
      assert.ok(
        capabilities.executeCommandProvider.commands.includes(
          "sofistik.readCalculationDiagnostics",
        ),
      );
      assert.notEqual(capabilities.workspace?.workspaceFolders?.supported, true);
      assert.equal(capabilities.documentFormattingProvider, undefined);
      assert.equal(capabilities.renameProvider, undefined);
      assert.equal(capabilities.codeActionProvider, undefined);
      client.open(uri, SOURCE);
      await client.waitFor(() => client.diagnostics(uri).length, "initial diagnostics");

      const completion = await client.request("textDocument/completion", positionParams(uri, 3, 4));
      assert.equal(
        itemsOf(completion).some(({ label }) => label.toUpperCase() === "VAL"),
        true,
      );
      assert.deepEqual(
        itemsOf(completion)
          .slice(0, 5)
          .map(({ label }) => label),
        ["NO", "VAL", "FACS", "PLC", "GAM"],
      );
      const completionOrder = itemsOf(completion).map(({ sortText }) => sortText);
      assert.equal(
        completionOrder.every((sortText) => typeof sortText === "string"),
        true,
      );
      assert.deepEqual(completionOrder, [...completionOrder].sort());
      const hover = await client.request("textDocument/hover", positionParams(uri, 3, 10));
      assert.ok(hover?.contents.value.includes("LET#size 1"));
      const parameterHover = await client.request("textDocument/hover", positionParams(uri, 3, 15));
      const enumHover = await client.request("textDocument/hover", positionParams(uri, 3, 19));
      for (const result of [parameterHover, enumHover]) {
        assert.equal(result?.contents.kind, "plaintext");
        assert.ok(result?.contents.value.includes("ASE · GRP · VAL /2"));
        for (const value of ["FULL", "GLIN", "LIN", "LINE", "NO", "OFF", "OLD", "YES"])
          assert.match(result.contents.value, new RegExp(`\\b${value}\\b`));
        assert.ok(!result.contents.value.includes("Slot"));
        assert.ok(!result.contents.value.includes("SOFiSTiK 2026"));
        assert.ok(!result.contents.value.includes("type codes"));
      }
      const numberUri = fileUri(path.join(directory, "numbers.dat"));
      const numberSource = "+PROG ASE\nGRP NO 1 VAL FULL\nEND\n";
      fs.writeFileSync(path.join(directory, "numbers.dat"), numberSource);
      client.open(numberUri, numberSource);
      const numberHover = await client.request(
        "textDocument/hover",
        positionParams(numberUri, 1, 7),
      );
      assert.ok(numberHover?.contents.value.includes("ASE · GRP · NO /1"));
      const recordHover = await client.request("textDocument/hover", positionParams(uri, 3, 1));
      assert.equal(recordHover?.contents.kind, "plaintext");
      assert.match(recordHover?.contents.value, /^ASE · GRP\n\nNO, VAL, FACS, PLC, GAM/);
      for (const [line, character] of [
        [0, 7],
        [3, 12],
        [1, 7],
        [4, 4],
      ])
        assert.equal(
          await client.request("textDocument/hover", positionParams(uri, line, character)),
          null,
        );
      const signature = await client.request(
        "textDocument/signatureHelp",
        positionParams(uri, 3, 19),
      );
      assert.ok(signature.signatures.length > 0);
      const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.ok(symbols.length > 0);
      const workspaceSymbols = await client.request("workspace/symbol", { query: "size" });
      assert.ok(workspaceSymbols.length > 0);
      const definition = await client.request("textDocument/definition", positionParams(uri, 3, 9));
      const targets = Array.isArray(definition) ? definition : [definition];
      assert.equal(
        targets.some((target) => targetLine(target) === 2),
        true,
      );
      const references = await client.request("textDocument/references", {
        ...positionParams(uri, 3, 9),
        context: { includeDeclaration: true },
      });
      assert.ok(references.length >= 2);
      const tokens = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri },
      });
      assert.deepEqual(tokens.data, [3, 17, 4, 0, 0]);
      const rangeTokens = await client.request("textDocument/semanticTokens/range", {
        textDocument: { uri },
        range: { start: { line: 3, character: 0 }, end: { line: 4, character: 0 } },
      });
      assert.deepEqual(rangeTokens.data, tokens.data);
      const report = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(report.kind, "full");
      assert.equal(Array.isArray(report.items), true);
    },
  );

  it("finds the loop counter used inside a formatted RSET label", { timeout: 20000 }, async () => {
    const label = "rset 'C#(#i+1)'";
    await client.start();
    client.open(uri, `+PROG SOFIMSHA\nLOOP#i 4\n${label}\nENDLOOP\nEND\n`);
    const definition = await client.request(
      "textDocument/definition",
      positionParams(uri, 2, label.indexOf("#i") + 1),
    );
    assert.deepEqual(definition, [
      { uri, range: { start: { line: 1, character: 5 }, end: { line: 1, character: 6 } } },
    ]);
  });

  it(
    "reports a previous iteration read only when the first iteration can reach it",
    { timeout: 20000 },
    async () => {
      const source =
        "+PROG TEMPLATE\nLOOP#i 4\nIF #i>0\nLET#x #prev(1)\nENDIF\n" +
        "LOOP#j 2\nLET#prev(#j) #j+1\nENDLOOP\nENDLOOP\nEND\n";
      await client.start();
      client.open(uri, source);
      const warnings = async () => {
        const report = await client.request("textDocument/diagnostic", { textDocument: { uri } });
        return report.items.filter(({ code }) => code === "G101");
      };
      assert.deepEqual(await warnings(), []);
      client.change(uri, source.replace("#i>0", "#i>=0"));
      assert.deepEqual(
        (await warnings()).map(({ range }) => range.start.line),
        [3],
      );
    },
  );

  it(
    "advances positional GRP slots and leaves quoted enum values to string highlighting",
    { timeout: 20000 },
    async () => {
      const records = ["GRP NUMB 57 OFF SPRI", "GRP NUMB 58 OPTI 'OFF' ETYP 'SPRI'"];
      const source = ["+PROG WING", ...records, "END", ""].join("\n");
      fs.writeFileSync(path.join(directory, "main.dat"), source);
      await client.start();
      client.open(uri, source);
      const expected = [1, 12, 3, 0, 0, 0, 4, 4, 0, 0];
      const full = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri },
      });
      assert.deepEqual(full.data, expected);
      const range = await client.request("textDocument/semanticTokens/range", {
        textDocument: { uri },
        range: { start: { line: 1, character: 0 }, end: { line: 3, character: 0 } },
      });
      assert.deepEqual(range.data, expected);
      const quotedRange = await client.request("textDocument/semanticTokens/range", {
        textDocument: { uri },
        range: { start: { line: 2, character: 0 }, end: { line: 3, character: 0 } },
      });
      assert.deepEqual(quotedRange.data, []);
      for (const [index, record] of records.entries()) {
        for (const [value, parameter, position] of [
          [index === 0 ? "57" : "58", "NUMB", 1],
          ["OFF", "OPTI", 2],
          ["SPRI", "ETYP", 3],
        ]) {
          const result = await client.request(
            "textDocument/hover",
            positionParams(uri, index + 1, record.indexOf(value) + 1),
          );
          assert.equal(
            result?.contents.value.split("\n")[0],
            `WING · GRP · ${parameter} /${position}`,
          );
        }
      }
    },
  );

  it(
    "serves comma alternatives as one GRP slot while advancing the next slot once",
    { timeout: 20000 },
    async () => {
      const cases = [
        {
          record: "GRP NUMB 31+#grp YES BEAM,GLN SING",
          tokens: [1, 17, 3, 0, 0, 0, 4, 4, 0, 0, 0, 5, 3, 0, 0, 0, 4, 4, 0, 0],
        },
        {
          record: "GRP NUMB 32+#grp YES, OFF BEAM, GLN SING",
          tokens: [1, 17, 3, 0, 0, 0, 5, 3, 0, 0, 0, 4, 4, 0, 0, 0, 6, 3, 0, 0, 0, 4, 4, 0, 0],
        },
        {
          record: "GRP NUMB 33+#grp YES BEAM,'GLN' SING",
          quoted: "GLN",
          tokens: [1, 17, 3, 0, 0, 0, 4, 4, 0, 0, 0, 11, 4, 0, 0],
        },
      ];
      const source = ["+PROG WING", ...cases.map(({ record }) => record), "END", ""].join("\n");
      fs.writeFileSync(path.join(directory, "main.dat"), source);
      await client.start();
      client.open(uri, source);
      const full = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri },
      });
      assert.deepEqual(
        full.data,
        cases.flatMap(({ tokens }) => tokens),
      );
      for (const [index, { record, tokens, quoted }] of cases.entries()) {
        const line = index + 1;
        const range = await client.request("textDocument/semanticTokens/range", {
          textDocument: { uri },
          range: { start: { line, character: 0 }, end: { line: line + 1, character: 0 } },
        });
        assert.deepEqual(range.data, [line, ...tokens.slice(1)]);
        for (const [value, parameter, activeParameter] of [
          ["YES", "OPTI", 1],
          ["OFF", "OPTI", 1],
          ["BEAM", "ETYP", 2],
          ["GLN", "ETYP", 2],
          ["SING", "GDIV", 3],
        ]) {
          const start = record.indexOf(value);
          if (start < 0) continue;
          const hover = await client.request(
            "textDocument/hover",
            positionParams(uri, line, start + 1),
          );
          assert.equal(
            hover?.contents.value.split("\n")[0],
            `WING · GRP · ${parameter} /${activeParameter + 1}`,
          );
          const signature = await client.request(
            "textDocument/signatureHelp",
            positionParams(uri, line, start + 1),
          );
          assert.equal(signature?.activeParameter, activeParameter);
          const completion = await client.request(
            "textDocument/completion",
            positionParams(uri, line, start + 2),
          );
          const item = itemsOf(completion).find(({ label }) => label === value);
          assert.equal(item?.kind, 20);
          assert.deepEqual(item?.textEdit.range, {
            start: { line, character: start },
            end: { line, character: start + 2 },
          });
          const valueTokens = await client.request("textDocument/semanticTokens/range", {
            textDocument: { uri },
            range: {
              start: { line, character: start },
              end: { line, character: start + value.length },
            },
          });
          assert.deepEqual(
            valueTokens.data,
            value === quoted ? [] : [line, start, value.length, 0, 0],
          );
        }
      }
    },
  );

  it(
    "switches COMPOSITE completions between 2026 and 2027 as sofistik.def changes",
    { timeout: 20000 },
    async () => {
      const definition = path.join(directory, "sofistik.def");
      const commands = async () => {
        const result = await client.request("textDocument/completion", positionParams(uri, 1, 0));
        return itemsOf(result).map(({ label }) => label);
      };
      await client.start();
      client.open(uri, "+PROG COMPOSITE\n\nEND\n");
      const previous = await commands();
      assert.ok(previous.includes("MLAW"));
      assert.ok(!previous.includes("RREF"));

      fs.writeFileSync(definition, "SOF_VERSION = 2027\n");
      client.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: fileUri(definition), type: 2 }],
      });
      const current = await commands();
      assert.ok(current.includes("MLAW"));
      assert.ok(current.includes("RREF"));
    },
  );

  it(
    "shows complete ordered LC and TRAI record keys from each file's release and language",
    { timeout: 20000 },
    async () => {
      const english = path.join(directory, "records-en");
      const german = path.join(directory, "records-de");
      const unsupported = path.join(directory, "records-unsupported");
      for (const child of [english, german, unsupported]) fs.mkdirSync(child);
      fs.writeFileSync(
        path.join(english, "sofistik.def"),
        "SOF_VERSION = 2026\nSOF_LANGUAGE = EN\n",
      );
      fs.writeFileSync(
        path.join(german, "sofistik.def"),
        "SOF_VERSION = 2025\nSOF_LANGUAGE = DE\n",
      );
      fs.writeFileSync(path.join(unsupported, "sofistik.def"), "SOF_VERSION = 1999\n");
      const englishSource = "+PROG SOFILOAD\nLC NO 1\nTRAI\nEND\n";
      const germanSource = "+PROG ASE\nLC\nENDE\n";
      const englishPath = path.join(english, "main.dat");
      const germanPath = path.join(german, "main.dat");
      const unsupportedPath = path.join(unsupported, "main.dat");
      fs.writeFileSync(englishPath, englishSource);
      fs.writeFileSync(germanPath, germanSource);
      fs.writeFileSync(unsupportedPath, englishSource);
      const englishUri = fileUri(englishPath);
      const germanUri = fileUri(germanPath);
      const unsupportedUri = fileUri(unsupportedPath);
      await client.start();
      client.open(englishUri, englishSource);
      client.open(germanUri, germanSource);
      client.open(unsupportedUri, englishSource);
      const lcKeys =
        "NO, TYPE, FACT, FACD, DLX, DLY, DLZ, GAMU, GAMF, PSI0, PSI1, PSI2, PS1S, GAMA, CRIT, CRI1, CRI2, CRI3, TITL";
      const trainKeys =
        "TYPE, P1, P2, P3, P4, P5, P6, P7, P8, P9, PFAC, PFAV, WIDT, PHI, PHIS, V, FUGA, XCON, YEX, DIR, DIRT, FRB, DAB, BOGI, FRBO, DABO, WHEE, FRWH, DAWH";
      for (const [documentUri, line, heading, keys, length] of [
        [englishUri, 1, "SOFILOAD · LC", lcKeys, 2],
        [englishUri, 2, "SOFILOAD · TRAI", trainKeys, 4],
        [germanUri, 1, "ASE · LC", "NR, FAKT, NRG, KVON, KBIS, KDEL, TRAG, PLF", 2],
        [englishUri, 1, "SOFILOAD · LC", lcKeys, 2],
      ]) {
        const result = await client.request(
          "textDocument/hover",
          positionParams(documentUri, line, 1),
        );
        assert.deepEqual(result?.contents, { kind: "plaintext", value: `${heading}\n\n${keys}` });
        assert.deepEqual(result?.range, {
          start: { line, character: 0 },
          end: { line, character: length },
        });
      }
      assert.equal(
        await client.request("textDocument/hover", positionParams(unsupportedUri, 1, 1)),
        null,
      );
    },
  );

  it(
    "imports a validated existing log manually and clears imported findings on edits",
    { timeout: 20000 },
    async () => {
      fs.writeFileSync(
        path.join(directory, "main.error_positions"),
        `${JSON.stringify({ errornumber: 123, isError: true, position: { line: 4, text: "Calculated error" } })}\n`,
      );
      await client.start();
      client.open(uri, SOURCE);
      await client.waitFor(() => client.diagnostics(uri).length, "initial diagnostics");
      assert.equal(
        client
          .diagnostics(uri)
          .at(-1)
          .diagnostics.some(({ source }) => source === "sofistik-calculation"),
        false,
      );
      const result = await client.request("workspace/executeCommand", {
        command: "sofistik.readCalculationDiagnostics",
        arguments: [{ uri }],
      });
      assert.equal(result.count, 1);
      const imported = await client.waitFor(
        () =>
          client
            .diagnostics(uri)
            .at(-1)
            ?.diagnostics.find(({ source }) => source === "sofistik-calculation"),
        "imported diagnostics",
      );
      assert.equal(imported.code, 123);
      assert.equal(imported.range.start.line, 3);
      assert.equal(imported.message, "Calculated error");
      client.change(uri, `${SOURCE}ENDLOOP\n`);
      const changed = await client.waitFor(
        () => client.diagnostics(uri).find(({ version }) => version === 2),
        "diagnostics after edit",
      );
      assert.equal(
        changed.diagnostics.some(({ source }) => source === "sofistik-calculation"),
        false,
      );
      const linted = await client.waitFor(
        () =>
          client
            .diagnostics(uri)
            .find(
              ({ version, diagnostics }) =>
                version === 2 && diagnostics.some(({ code }) => code === "G305"),
            ),
        "expanded control diagnostics after edit",
      );
      assert.equal(
        linted.diagnostics.some(({ source }) => source === "sofistik-linter"),
        true,
      );
      assert.equal(
        linted.diagnostics.some(({ source }) => source === "sofistik-calculation"),
        false,
      );
      const beforeClose = client.diagnostics(uri).length;
      client.closeDocument(uri);
      await client.waitFor(
        () =>
          client
            .diagnostics(uri)
            .slice(beforeClose)
            .some(({ diagnostics }) => diagnostics.length === 0),
        "cleared diagnostics on close",
      );
    },
  );

  it(
    "keeps separate project releases isolated in separate server processes",
    { timeout: 20000 },
    async () => {
      const secondRoot = path.join(directory, "other-project");
      fs.mkdirSync(secondRoot);
      fs.writeFileSync(path.join(secondRoot, "sofistik.def"), "SOF_VERSION = 1999\n");
      const second = new LiveLspClient(adapter, secondRoot);
      try {
        await client.start();
        await second.start();
        assert.notEqual(second.child.pid, client.child.pid);
        const secondUri = fileUri(path.join(secondRoot, "main.dat"));
        client.open(uri, SOURCE);
        second.open(secondUri, SOURCE);
        const firstTokens = await client.request("textDocument/semanticTokens/full", {
          textDocument: { uri },
        });
        const secondTokens = await second.request("textDocument/semanticTokens/full", {
          textDocument: { uri: secondUri },
        });
        assert.ok(firstTokens.data.length > 0);
        assert.deepEqual(secondTokens.data, []);
      } finally {
        await second.stop();
      }
    },
  );

  it(
    "keeps adjacent releases and languages separate inside one server process",
    { timeout: 20000 },
    async () => {
      fs.writeFileSync(path.join(directory, "sofistik.def"), "SOF_VERSION = 1999\n");
      const english = path.join(directory, "english");
      const german = path.join(directory, "german");
      fs.mkdirSync(english);
      fs.mkdirSync(german);
      fs.writeFileSync(
        path.join(english, "sofistik.def"),
        "SOF_VERSION = 2026\nSOF_LANGUAGE = EN\n",
      );
      fs.writeFileSync(
        path.join(german, "sofistik.def"),
        "SOF_VERSION = 2025\nSOF_LANGUAGE = DE\nSOF_EDITION = educational\n",
      );
      const englishUri = fileUri(path.join(english, "main.dat"));
      const germanUri = fileUri(path.join(german, "main.dat"));
      const germanSource = "+PROG ASE\nGRUP NR 1 WERT VOLL\nENDE\n";
      await client.start();
      const pid = client.child.pid;
      client.open(englishUri, SOURCE);
      client.open(germanUri, germanSource);
      for (const [documentUri, line, character, expected, absent] of [
        [englishUri, 3, 4, "NO", "NR"],
        [germanUri, 1, 5, "NR", "NO"],
        [englishUri, 3, 4, "NO", "NR"],
      ]) {
        const completion = await client.request(
          "textDocument/completion",
          positionParams(documentUri, line, character),
        );
        const labels = itemsOf(completion).map(({ label }) => label);
        assert.ok(labels.includes(expected));
        assert.ok(!labels.includes(absent));
        const report = await client.request("textDocument/diagnostic", {
          textDocument: { uri: documentUri },
        });
        assert.equal(
          report.items.some(({ code }) => code === "G302"),
          false,
        );
      }
      const englishTokens = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri: englishUri },
      });
      const germanTokens = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri: germanUri },
      });
      assert.deepEqual(englishTokens.data, [3, 17, 4, 0, 0]);
      assert.deepEqual(germanTokens.data, [1, 15, 4, 0, 0]);
      assert.equal(client.child.pid, pid);
    },
  );

  it(
    "watches adjacent definitions in the session directory without inheriting the parent definition",
    { timeout: 20000 },
    async () => {
      fs.writeFileSync(
        path.join(directory, "sofistik.def"),
        "SOF_VERSION = 1999\nSOF_LANGUAGE = DE\n",
      );
      const first = path.join(directory, "first");
      const second = path.join(directory, "second");
      fs.mkdirSync(first);
      fs.mkdirSync(second);
      const definitionPath = path.join(first, "sofistik.def");
      const definitionUri = fileUri(definitionPath);
      const firstUri = fileUri(path.join(first, "main.dat"));
      const secondUri = fileUri(path.join(second, "main.dat"));
      fs.writeFileSync(definitionPath, "SOF_VERSION = 2026\nSOF_LANGUAGE = EN\n");
      fs.writeFileSync(
        path.join(second, "sofistik.def"),
        "SOF_VERSION = 2026\nSOF_LANGUAGE = EN\n",
      );
      client = new LiveLspClient(adapter, first);
      await client.start();
      await client.waitFor(
        () =>
          client.registrations.some(({ method }) => method === "workspace/didChangeWatchedFiles"),
        "directory watcher registration",
      );
      const registration = client.registrations.find(
        ({ method }) => method === "workspace/didChangeWatchedFiles",
      );
      assert.deepEqual(registration.registerOptions.watchers, [
        {
          globPattern: { baseUri: fileUri(first), pattern: "*.{dat,gra,grb,results,def,inc}" },
          kind: 7,
        },
      ]);
      client.open(firstUri, SOURCE);
      client.open(secondUri, SOURCE);
      await client.request("textDocument/diagnostic", { textDocument: { uri: firstUri } });

      fs.writeFileSync(definitionPath, "SOF_VERSION = 1998\nSOF_LANGUAGE = DE\n");
      client.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: definitionUri, type: 2 }],
      });
      const unsupported = await client.request("textDocument/diagnostic", {
        textDocument: { uri: firstUri },
      });
      assert.equal(
        unsupported.items.some(({ code, message }) => code === "G302" && message.includes("1998")),
        true,
      );
      const firstTokens = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri: firstUri },
      });
      const secondTokens = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri: secondUri },
      });
      assert.deepEqual(firstTokens.data, []);
      assert.deepEqual(secondTokens.data, [3, 17, 4, 0, 0]);

      const publishedBeforeDeletion = client.diagnostics(firstUri).length;
      fs.unlinkSync(definitionPath);
      client.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: definitionUri, type: 3 }],
      });
      await client.waitFor(
        () => client.diagnostics(firstUri).length > publishedBeforeDeletion,
        "diagnostics after adjacent definition deletion",
      );
      const fallback = await client.request("textDocument/diagnostic", {
        textDocument: { uri: firstUri },
      });
      assert.equal(
        fallback.items.some(({ message }) => /1998|1999/.test(message)),
        false,
      );
      const completion = await client.request(
        "textDocument/completion",
        positionParams(firstUri, 3, 4),
      );
      assert.ok(
        itemsOf(completion)
          .map(({ label }) => label)
          .includes("NO"),
      );
    },
  );

  it(
    "ignores source headers when the adjacent definition selects the context",
    { timeout: 20000 },
    async () => {
      await client.start();
      client.open(uri, `@ SOFiSTiK 1999 DE\n${SOURCE}`);
      const tokens = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri },
      });
      assert.deepEqual(tokens.data, [4, 17, 4, 0, 0]);
      const report = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        report.items.some(({ message }) => /1999|release.*conflict/i.test(message)),
        false,
      );
    },
  );
});
