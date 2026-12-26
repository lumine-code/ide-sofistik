const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { LiveLspClient, fileUri } = require("../../spec/helpers/live-lsp-client");

describe("ide-sofistik bundled CADINP linter", () => {
  let edge, client, directory, uri;

  beforeEach(
    async () => {
      const main = (await lumine.packages.activatePackage("ide-sofistik")).mainModule;
      directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-sofistik-linter-"));
      fs.writeFileSync(path.join(directory, "sofistik.def"), "SOF_VERSION = 2026\n");
      uri = fileUri(path.join(directory, "main.dat"));
      let adapter;
      edge = main.consumeIde({
        registerAdapter(value) {
          adapter = value;
          return { dispose() {} };
        },
        reportMissingServer() {},
      });
      client = new LiveLspClient(adapter, directory);
      await client.start();
    },
    { timeout: 20000 },
  );

  afterEach(
    async () => {
      await client.stop();
      edge.dispose();
      await lumine.packages.deactivatePackage("ide-sofistik");
      assert.equal(path.dirname(directory), os.tmpdir());
      fs.rmSync(directory, { recursive: true, force: true });
    },
    { timeout: 20000 },
  );

  it(
    "expands generated commands and reports stable Ruff-style rules at the offending command",
    { timeout: 20000 },
    async () => {
      client.open(uri, "#DEFINE suffix=mb\n+PROG MAXIMA\nLC 1\nco$(suffix) 1\nEND\n");
      const result = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      const findings = result.items.filter((item) => item.source === "sofistik-linter");
      assert.equal(findings.length, 1);
      assert.equal(findings[0].code, "MX001");
      assert.deepEqual(findings[0].range, {
        start: { line: 2, character: 0 },
        end: { line: 2, character: 2 },
      });
      assert.equal(findings[0].data.programAnchor.range.start.line, 1);
      assert.equal(findings[0].data.recordOrigin.range.start.line, 2);
      client.change(uri, "#DEFINE suffix=mb\n+PROG MAXIMA\nco$(suffix) 1\nLC 1\nEND\n", 2);
      const corrected = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.deepEqual(
        corrected.items.filter((item) => item.source === "sofistik-linter"),
        [],
      );
      assert.equal(client.stderr, "");
    },
  );

  it(
    "applies noqa to the original offending line instead of hiding every use",
    { timeout: 20000 },
    async () => {
      client.open(uri, "+PROG ASE\nGRP NO #missing ! noqa: G101\nGRP NO #missing\nEND\n");
      const result = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      const findings = result.items.filter((item) => item.source === "sofistik-linter");
      assert.equal(findings.length, 1);
      assert.equal(findings[0].code, "G101");
      assert.deepEqual(findings[0].range, {
        start: { line: 2, character: 7 },
        end: { line: 2, character: 15 },
      });
      assert.equal(findings[0].data.recordOrigin.range.start.line, 2);
      assert.equal(client.stderr, "");
    },
  );

  it(
    "selects release-specific ERR rules through the editor runtime",
    { timeout: 20000 },
    async () => {
      const definition = path.join(directory, "sofistik.def");
      fs.writeFileSync(definition, "SOF_VERSION = 2018\n");
      client.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: fileUri(definition), type: 2 }],
      });
      client.open(uri, "+PROG DBMERG\nLC NO -1\nEND\n");
      const legacy = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        legacy.items.some(({ code }) => code === "DM001"),
        false,
      );
      fs.writeFileSync(definition, "SOF_VERSION = 2025\n");
      client.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: fileUri(definition), type: 2 }],
      });
      const current = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        current.items.some(({ code }) => code === "DM001"),
        true,
      );
      fs.writeFileSync(definition, "SOF_VERSION = 2025\nNOQA = DM\n");
      client.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: fileUri(definition), type: 2 }],
      });
      const ignored = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        ignored.items.some(({ code }) => code === "DM001"),
        false,
      );
      assert.equal(client.stderr, "");
    },
  );

  it(
    "checks literal parameters while keeping expressions unresolved",
    { timeout: 20000 },
    async () => {
      client.open(uri, "+PROG BDK\nCTRL SFAC 0.5\nEND\n");
      const initial = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        initial.items.some(({ code }) => code === "BD001"),
        true,
      );
      client.change(uri, "+PROG BDK\nCTRL SFAC 0.5*2\nEND\n", 2);
      const expression = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        expression.items.some(({ code }) => code === "BD001"),
        false,
      );
      assert.equal(client.stderr, "");
    },
  );

  it(
    "selects a scalar use site and exposes its definition through related locations",
    { timeout: 20000 },
    async () => {
      client.open(uri, "#DEFINE humidity = 110\n+PROG AQB\nEIGE RH $(humidity)\nEND\n");
      const result = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      const issue = result.items.find(({ data }) => data?.rule === "aqb-creep-humidity-range");
      assert.deepEqual(issue.range, {
        start: { line: 2, character: 8 },
        end: { line: 2, character: 19 },
      });
      assert.equal(
        issue.relatedInformation.some(({ location }) => location.range.start.line === 0),
        true,
      );
      assert.equal(client.stderr, "");
    },
  );

  it(
    "receives included-file findings and their retraction through related document reports",
    { timeout: 20000 },
    async () => {
      const included = fileUri(path.join(directory, "values.inc"));
      fs.writeFileSync(path.join(directory, "values.inc"), "LET#a #missing\n");
      client.open(uri, '+PROG TEMPLATE\n#INCLUDE "values.inc"\nEND\n');
      const result = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      const findings = result.relatedDocuments[included].items.filter(
        ({ code }) => code === "G101",
      );
      assert.equal(findings.length, 1);
      assert.deepEqual(findings[0].range, {
        start: { line: 0, character: 6 },
        end: { line: 0, character: 14 },
      });
      client.change(uri, "+PROG TEMPLATE\nEND\n", 2);
      const corrected = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.deepEqual(corrected.relatedDocuments[included].items, []);
      assert.equal(client.stderr, "");
    },
  );

  it(
    "checks new CSA coefficient bounds only in their verified release",
    { timeout: 20000 },
    async () => {
      const definition = path.join(directory, "sofistik.def");
      fs.writeFileSync(definition, "SOF_VERSION = 2025\n");
      client.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: fileUri(definition), type: 2 }],
      });
      client.open(uri, "+PROG CSA\nTASK TYPE PHNG\nEXPO OPT SMAT MTYP MTAK TAY 1.2\nEND\n");
      const old = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        old.items.some(({ code }) => code === "CS005"),
        false,
      );
      fs.writeFileSync(definition, "SOF_VERSION = 2026\n");
      client.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: fileUri(definition), type: 2 }],
      });
      const current = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      const issue = current.items.find(({ code }) => code === "CS005");
      assert.deepEqual(issue.range, {
        start: { line: 2, character: 28 },
        end: { line: 2, character: 31 },
      });
      assert.equal(client.stderr, "");
    },
  );

  it(
    "reports an unclosed native IF at its opener and clears it after correction",
    { timeout: 20000 },
    async () => {
      client.open(uri, "+PROG TEMPLATE\nIF 1\nLET#a 1\nEND\n");
      const initial = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      const issue = initial.items.find(({ code }) => code === "G309");
      assert.deepEqual(issue.range, {
        start: { line: 1, character: 0 },
        end: { line: 1, character: 2 },
      });
      client.change(uri, "+PROG TEMPLATE\nIF 1\nLET#a 1\nENDIF\nEND\n", 2);
      const corrected = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        corrected.items.some(({ code }) => code === "G309"),
        false,
      );
      assert.equal(client.stderr, "");
    },
  );

  it(
    "reports malformed numbers precisely and clears them after correction",
    { timeout: 20000 },
    async () => {
      client.open(uri, "+PROG SOFIMSHC\nSPT NO 1 X 1.00.0 Y 2\nEND\n");
      const initial = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      const issue = initial.items.find(({ code }) => code === "G310");
      assert.deepEqual(issue.range, {
        start: { line: 1, character: 11 },
        end: { line: 1, character: 17 },
      });
      assert.equal(issue.relatedInformation, undefined);
      assert.equal(issue.data.programAnchor.range.start.line, 0);
      client.change(uri, "+PROG SOFIMSHC\nSPT NO 1 X 1.0 Y 2\nEND\n", 2);
      const corrected = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        corrected.items.some(({ code }) => code === "G310"),
        false,
      );
      assert.equal(client.stderr, "");
    },
  );

  it(
    "checks inline generator increments and closing parentheses through the bundled server",
    { timeout: 20000 },
    async () => {
      client.open(
        uri,
        "+PROG SOFILOAD\nLC (1 11 1) TITL (101 111 1)\nLC (1 11) TITL (101 111\nLC (1 11)\nEND\n",
      );
      const initial = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      const findings = initial.items.filter((item) => item.source === "sofistik-linter");
      assert.equal(
        findings.some(({ code, range }) => code === "G311" && range.start.line === 1),
        true,
      );
      assert.equal(
        findings.some(({ code, range }) => code === "G312" && range.start.line === 2),
        true,
      );
      assert.equal(
        findings.some(({ code, range }) => code === "G311" && range.start.line === 3),
        true,
      );
      client.change(
        uri,
        "+PROG SOFILOAD\nLC (1 11 1) TITL (101 111)\nLC (1 11) TITL (101 111 1)\nLC (1 11 1)\nEND\n",
        2,
      );
      const corrected = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.deepEqual(
        corrected.items.filter((item) => item.source === "sofistik-linter"),
        [],
      );
      assert.equal(client.stderr, "");
    },
  );

  it(
    "uses bundled native prefixes to distinguish numeric factors from textual names",
    { timeout: 20000 },
    async () => {
      client.open(uri, "+PROG SOFIMSHC\nGAX ID axis TYPE AXIS\nGAXV NAME 1.00.0 VAL 1\nEND\n");
      const named = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        named.items.some(({ code }) => code === "G310"),
        false,
      );
      client.change(uri, "+PROG SOFILOAD\nLC NO 1 FACT 1.00.0\nEND\n", 2);
      const numeric = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        numeric.items.some(({ code }) => code === "G310"),
        true,
      );
      assert.equal(client.stderr, "");
    },
  );
});
