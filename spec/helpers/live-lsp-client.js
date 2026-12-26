const { serverContext } = require("./server-context");
const path = require("path");
const { pathToFileURL } = require("url");

const { LspTestClient } = require(
  path.join(lumine.packages.resolvePackagePath("ide"), "spec", "helpers", "live-lsp-client"),
);

class LiveLspClient extends LspTestClient {
  constructor(adapter, rootPath) {
    super(adapter, rootPath, { shutdownTimeout: 2000, exitTimeout: 2000, killTimeout: 2000 });
    this.registrations = [];
    this.progressRequests = [];
  }

  async start() {
    const launch = await this.adapter.resolveServer(serverContext({ rootPath: this.rootPath }));

    if (!launch) throw new Error("SOFiSTiK server entry is unavailable");
    this.connect(launch, { cwd: launch.cwd });

    this.connection.onNotification("$/progress", (params) =>
      this.notifications.push({ method: "$/progress", params }),
    );

    this.connection.onRequest("client/registerCapability", ({ registrations }) => {
      this.registrations.push(...registrations);
      return null;
    });
    this.connection.onRequest("workspace/semanticTokens/refresh", () => null);
    this.connection.onRequest("workspace/diagnostic/refresh", () => null);
    this.connection.onRequest("window/workDoneProgress/create", (params) => {
      this.progressRequests.push(params);
      return null;
    });
    this.connection.onRequest("workspace/workspaceFolders", () => this.folders);
    this.connection.listen();
    const rootUri = pathToFileURL(this.rootPath).href;
    this.folders = [{ uri: rootUri, name: path.basename(this.rootPath) }];
    const initialized = await this.request("initialize", {
      processId: process.pid,
      rootUri,
      workspaceFolders: this.folders,
      capabilities: {
        window: { workDoneProgress: true },
        workspace: {
          configuration: true,
          workspaceFolders: true,
          didChangeWatchedFiles: { dynamicRegistration: true, relativePatternSupport: true },
        },
        textDocument: {
          completion: { completionItem: { snippetSupport: true } },
          hover: { contentFormat: ["markdown", "plaintext"] },
          signatureHelp: {},
          definition: { linkSupport: true },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          diagnostic: { dynamicRegistration: false },
          semanticTokens: {
            requests: { full: { delta: true }, range: true },
            tokenTypes: ["enumMember"],
            tokenModifiers: [],
            formats: ["relative"],
            augmentsSyntaxTokens: true,
            overlappingTokenSupport: false,
            multilineTokenSupport: false,
          },
        },
        general: { positionEncodings: ["utf-16"] },
      },
    });
    this.notify("initialized", {});
    this.notify("workspace/didChangeConfiguration", {
      settings: await this.adapter.getSettings(this.configurationContext()),
    });
    return initialized;
  }

  open(uri, text, version = 1) {
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "sofistik", version, text },
    });
  }

  diagnostics(uri) {
    return this.notifications
      .filter(
        ({ method, params }) => method === "textDocument/publishDiagnostics" && params.uri === uri,
      )
      .map(({ params }) => params);
  }

  waitFor(check, label, timeout = 10000) {
    return globalThis.conditionPromise(
      check,
      () => label + "; stderr: " + this.stderr,
      timeout,
      20,
    );
  }
}

exports.LiveLspClient = LiveLspClient;
exports.fileUri = (filePath) => pathToFileURL(filePath).href;
exports.positionParams = (uri, line, character) => ({
  textDocument: { uri },
  position: { line, character },
});
