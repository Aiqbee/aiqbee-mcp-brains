import * as vscode from 'vscode';
import { ApiRequestError } from '../api/api-client.js';
import type { NeuronService } from '../api/neuron-service.js';
import type { BrainWithAccessDto, NeuronDto } from '../api/types.js';
import type { ServerSession } from '../connection/server-session.js';
import { BrainGraphLoader, MAX_GRAPH_NEURONS, type GraphLoadSink } from './brain-graph-loader.js';

const log = vscode.window.createOutputChannel('Aiqbee Brain Graph');

/** Title for a graph panel; names the server only when more than one is configured. */
export function graphPanelTitle(brainName: string, serverLabel: string, showServerLabel: boolean): string {
  return showServerLabel ? `Brain Graph: ${brainName} — ${serverLabel}` : `Brain Graph: ${brainName}`;
}

/** Panels are keyed by server and brain, so same-named brains on different servers stay separate. */
export function graphPanelKey(serverId: string, brainId: string): string {
  return `${serverId}:${brainId}`;
}

export class BrainGraphPanel {
  public static readonly viewType = 'aiqbee.brainGraph';
  private static panels = new Map<string, BrainGraphPanel>();
  private readonly panel: vscode.WebviewPanel;
  private readonly key: string;
  private readonly neuronService: NeuronService;
  private readonly disposables: vscode.Disposable[] = [];
  private sessionAvailable = true;
  private loader: BrainGraphLoader | undefined;
  /** True once the first view has been sent, so a retry only loads what is missing. */
  private firstViewSent = false;
  /** Set once the server answers `/neurons/{id}`; from then on its 404 means the neuron is gone. */
  private neuronDetailSupported = false;

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly session: ServerSession,
    private readonly brainId: string,
    private readonly brainName: string,
    private readonly canWrite: boolean,
  ) {
    this.panel = panel;
    this.key = graphPanelKey(session.serverId, brainId);
    this.neuronService = session.neuronService;
    this.sessionAvailable = session.hasSession;
    this.panel.webview.html = this.getHtml();

    this.disposables.push(
      this.panel.webview.onDidReceiveMessage(async (message) => {
        switch (message.type) {
          case 'ready':
            this.postSessionState();
            await this.startLoad();
            break;
          case 'retryLoad':
            if (this.firstViewSent && this.loader) {
              await this.loader.loadMore();
            } else {
              await this.startLoad();
            }
            break;
          case 'loadNeuron':
            await this.handleLoadNeuron(message);
            break;
          case 'expandNeuron':
            await this.handleExpandNeuron(message);
            break;
          case 'saveNeuron':
            await this.handleSaveNeuron(message);
            break;
        }
      }),
      // A signed-out or expired server keeps the graph visible but read-only.
      session.onDidChange(() => {
        const available = session.hasSession;
        if (available !== this.sessionAvailable) {
          this.sessionAvailable = available;
          this.postSessionState();
        }
      }),
    );

    this.panel.onDidDispose(() => {
      this.loader?.cancel();
      BrainGraphPanel.panels.delete(this.key);
      this.disposables.forEach((d) => d.dispose());
    });
  }

  static createOrShow(
    extensionUri: vscode.Uri,
    session: ServerSession,
    brain: Pick<BrainWithAccessDto, 'id' | 'name' | 'canWrite'>,
    showServerLabel: boolean,
  ): void {
    const existing = BrainGraphPanel.panels.get(graphPanelKey(session.serverId, brain.id));
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.One);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      BrainGraphPanel.viewType,
      graphPanelTitle(brain.name, session.entry.label, showServerLabel),
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, 'dist', 'media'),
        ],
      },
    );

    const instance = new BrainGraphPanel(panel, extensionUri, session, brain.id, brain.name, brain.canWrite);
    BrainGraphPanel.panels.set(instance.key, instance);
  }

  /** Close every graph panel that belongs to a server (used when the server is removed). */
  static closeForServer(serverId: string): void {
    for (const instance of [...BrainGraphPanel.panels.values()]) {
      if (instance.session.serverId === serverId) {
        instance.panel.dispose();
      }
    }
  }

  private serverLabelChip(): string {
    return `<span class="stat-chip" title="${escapeHtml(this.session.entry.baseUrl)}">${escapeHtml(this.session.entry.label)}</span>`;
  }

  private postSessionState(): void {
    this.panel.webview.postMessage(
      this.sessionAvailable
        ? { type: 'sessionRestored' }
        : { type: 'sessionEnded', message: `Signed out of ${this.session.entry.label}. Sign in again to edit this brain.` },
    );
  }

  /** Loads the brain from the start, cancelling any load already running. */
  private async startLoad(): Promise<void> {
    this.loader?.cancel();
    this.firstViewSent = false;
    const loader: BrainGraphLoader = new BrainGraphLoader(
      this.neuronService,
      (fn) => this.session.call(fn),
      this.brainId,
      this.createSink((): boolean => this.loader === loader),
      { listFallback: this.session.entry.kind === 'hive' },
    );
    this.loader = loader;
    log.appendLine(`[${this.brainName}] Loading graph...`);
    try {
      await loader.load();
    } catch (err) {
      if (this.loader !== loader) return;
      this.logError(err);
      this.panel.webview.postMessage({ type: 'error', message: errorMessage(err) });
    }
  }

  /** Posts the loader's output to the webview while `isCurrent()` holds. */
  private createSink(isCurrent: () => boolean): GraphLoadSink {
    const post = (message: unknown) => {
      if (isCurrent()) this.panel.webview.postMessage(message);
    };
    return {
      meta: ({ totals, types, canExpand }) => {
        log.appendLine(`[${this.brainName}] ${totals.neurons} neurons, ${totals.neuronTypes} types, ${totals.synapses} synapses`);
        post({ type: 'graphMeta', totals, types, canExpand, limit: MAX_GRAPH_NEURONS });
      },
      batch: (nodes, links) => {
        this.firstViewSent = this.firstViewSent || isCurrent();
        log.appendLine(`[${this.brainName}] +${nodes.length} neurons, +${links.length} synapses`);
        post({ type: 'graphBatch', nodes, links });
      },
      progress: (message) => post({ type: 'graphProgress', message }),
      done: ({ loaded, total, changed }) => {
        log.appendLine(`[${this.brainName}] Loaded ${loaded} of ${total} neurons${changed ? ' (brain changed while loading)' : ''}`);
        post({ type: 'graphDone', loaded, total, changed });
      },
      backgroundError: (message) => {
        log.appendLine(`[${this.brainName}] Loading more failed: ${message}`);
        post({ type: 'graphBackgroundError', message });
      },
    };
  }

  /** Content is fetched only when a neuron is opened, so editing always starts from the latest. */
  private async handleLoadNeuron(message: { neuronId: string; requestId: number }): Promise<void> {
    // Content read under one sign-in is never shown under another.
    const userId = this.session.user?.id;
    try {
      const neuron = await this.fetchNeuron(message.neuronId);
      if (this.session.user?.id !== userId) {
        throw new Error('Your sign-in changed while this neuron was loading. Open it again.');
      }
      this.panel.webview.postMessage({
        type: 'neuronDetail',
        requestId: message.requestId,
        neuronId: message.neuronId,
        name: neuron.name,
        content: neuron.content ?? '',
        typeId: neuron.neuronTypeId,
        typeName: neuron.neuronTypeName,
      });
    } catch (err) {
      this.panel.webview.postMessage({
        type: 'neuronDetailError',
        requestId: message.requestId,
        neuronId: message.neuronId,
        message: errorMessage(err),
      });
    }
  }

  /**
   * The latest copy of a neuron. A Hive Server without `/neurons/{id}` falls back to the copy
   * downloaded with the graph, as the graph did before content was fetched on demand. Once the
   * server has answered `/neurons/{id}`, a 404 means the neuron was deleted and is reported.
   */
  private async fetchNeuron(neuronId: string): Promise<NeuronDto> {
    try {
      const neuron = await this.session.call(() => this.neuronService.getNeuron(neuronId));
      this.neuronDetailSupported = true;
      return neuron;
    } catch (err) {
      const cached = this.loader?.cachedNeuron(neuronId);
      const unsupported = err instanceof ApiRequestError && (err.status === 404 || err.status === 405);
      if (cached && unsupported && !this.neuronDetailSupported) return cached;
      throw err;
    }
  }

  private async handleExpandNeuron(message: { neuronId: string }): Promise<void> {
    try {
      const result = (await this.loader?.expand(message.neuronId)) ?? { added: 0, truncated: false };
      this.panel.webview.postMessage({ type: 'expandResult', neuronId: message.neuronId, ...result });
    } catch (err) {
      this.panel.webview.postMessage({ type: 'expandError', neuronId: message.neuronId, message: errorMessage(err) });
    }
  }

  private logError(err: unknown): void {
    log.appendLine(`[${this.brainName}] ERROR: ${errorMessage(err)}`);
    if (err instanceof Error && err.stack) {
      log.appendLine(err.stack);
    }
  }

  private async handleSaveNeuron(message: any): Promise<void> {
    try {
      if (!this.canWrite || !this.sessionAvailable) {
        throw new Error('This brain cannot be edited right now.');
      }
      this.panel.webview.postMessage({ type: 'savingNeuron', neuronId: message.neuronId, saving: true });
      await this.session.call(() => this.neuronService.updateNeuron(message.neuronId, {
        name: message.name,
        content: message.content,
        neuronTypeId: message.neuronTypeId,
      }));
      this.panel.webview.postMessage({
        type: 'neuronSaved',
        neuronId: message.neuronId,
        name: message.name,
        content: message.content,
      });
    } catch (err) {
      this.panel.webview.postMessage({
        type: 'saveError',
        neuronId: message.neuronId,
        message: errorMessage(err),
      });
    }
  }

  private getHtml(): string {
    const webview = this.panel.webview;
    const mediaUri = vscode.Uri.joinPath(this.extensionUri, 'dist', 'media');
    const forceGraphUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, 'force-graph.min.js'));
    const graphModelUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, 'graph-model.js'));
    const nonce = getNonce();
    const canWriteJs = this.canWrite ? 'true' : 'false';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}' 'unsafe-eval'; font-src ${webview.cspSource};">
  <title>Brain Graph: ${escapeHtml(this.brainName)}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      background: var(--vscode-editor-background, #1e1e1e);
      color: var(--vscode-editor-foreground, #d4d4d4);
      font-family: var(--vscode-font-family, 'Segoe UI', sans-serif);
      font-size: 13px;
      overflow: hidden;
      width: 100vw;
      height: 100vh;
    }

    /* Stats bar */
    #stats-bar {
      position: absolute;
      top: 0; left: 0; right: 0;
      display: flex;
      align-items: center;
      gap: 16px;
      padding: 8px 16px;
      background: var(--vscode-editor-background, rgba(30,30,30,0.92));
      border-bottom: 1px solid var(--vscode-widget-border, rgba(255,255,255,0.08));
      z-index: 20;
      font-size: 12px;
    }
    #stats-bar .brain-title {
      font-weight: 700;
      font-size: 14px;
      margin-right: 8px;
      color: var(--vscode-editor-foreground, #e0e0e0);
    }
    .stat-chip {
      display: flex; align-items: center; gap: 4px;
      padding: 2px 8px;
      background: rgba(255,255,255,0.06);
      border-radius: 3px;
      color: #b0b0b0;
    }
    .stat-chip strong { color: #e0e0e0; }

    /* Shown when the brain's server is signed out */
    #session-banner {
      display: none;
      position: absolute;
      top: 40px; left: 0; right: 0;
      z-index: 25;
      padding: 6px 16px;
      font-size: 12px;
      background: var(--vscode-inputValidation-warningBackground, #352a05);
      color: var(--vscode-editor-foreground, #d4d4d4);
      border-bottom: 1px solid var(--vscode-inputValidation-warningBorder, #b89500);
    }
    #session-banner.visible { display: block; }

    /* Graph container */
    #graph-container {
      position: absolute;
      top: 40px; left: 0; right: 0; bottom: 0;
    }

    /* Legend panel */
    #legend-panel {
      position: absolute;
      top: 48px; right: 8px;
      max-width: 200px;
      max-height: calc(100vh - 80px);
      background: rgba(30,30,30,0.94);
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 4px;
      z-index: 15;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    #legend-toggle {
      display: flex; align-items: center; gap: 6px;
      padding: 6px 10px;
      cursor: pointer;
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: #ccc;
      background: transparent;
      border: none;
      width: 100%;
      text-align: left;
    }
    #legend-toggle:hover { background: rgba(255,255,255,0.05); }
    #legend-toggle svg { transition: transform 0.15s; }
    #legend-body {
      overflow-y: auto;
      padding: 0 10px 8px;
    }
    #legend-body.collapsed { display: none; }
    .legend-item {
      display: flex; align-items: center; gap: 6px;
      padding: 3px 0;
      font-size: 11px;
      color: #b0b0b0;
    }
    .legend-swatch {
      width: 10px; height: 10px;
      border-radius: 2px;
      flex-shrink: 0;
    }

    /* Node detail popup */
    #node-popup-overlay {
      display: none;
      position: fixed;
      top: 0; left: 0; right: 0; bottom: 0;
      background: rgba(0,0,0,0.5);
      z-index: 50;
      align-items: center;
      justify-content: center;
    }
    #node-popup-overlay.visible { display: flex; }
    #node-popup {
      background: #252526;
      border: 1px solid rgba(255,255,255,0.12);
      border-radius: 6px;
      width: 90%;
      max-width: 500px;
      max-height: 70vh;
      display: flex;
      flex-direction: column;
      box-shadow: 0 8px 32px rgba(0,0,0,0.4);
    }
    #node-popup-header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 12px 16px;
      border-bottom: 1px solid rgba(255,255,255,0.08);
    }
    #node-popup-header h3 {
      font-size: 15px; font-weight: 600; color: #e0e0e0; margin: 0;
      flex: 1;
    }
    #node-popup-close {
      background: transparent; border: none; color: #999;
      font-size: 18px; cursor: pointer; padding: 2px 6px; border-radius: 3px;
    }
    #node-popup-close:hover { background: rgba(255,255,255,0.08); color: #e0e0e0; }
    #node-popup-meta {
      padding: 8px 16px; font-size: 11px; color: #888;
      border-bottom: 1px solid rgba(255,255,255,0.05);
    }
    #node-popup-meta .type-badge {
      display: inline-block; padding: 1px 6px; border-radius: 2px;
      background: rgba(255,255,255,0.08); color: #ccc; font-weight: 600; margin-left: 4px;
    }
    #node-popup-body {
      padding: 12px 16px;
      overflow-y: auto;
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    /* Read-only content */
    .popup-content-readonly {
      font-size: 13px; line-height: 1.6; color: #d4d4d4;
      white-space: pre-wrap; word-break: break-word;
    }

    /* Editable fields */
    .popup-field { display: flex; flex-direction: column; gap: 3px; }
    .popup-field label { font-size: 11px; font-weight: 600; color: #999; text-transform: uppercase; letter-spacing: 0.3px; }
    .popup-field input, .popup-field textarea {
      background: #1e1e1e; color: #d4d4d4; border: 1px solid rgba(255,255,255,0.12);
      border-radius: 3px; padding: 6px 8px; font-family: inherit; font-size: 13px;
      outline: none; width: 100%;
    }
    .popup-field input:focus, .popup-field textarea:focus { border-color: #4FC3F7; }
    .popup-field textarea { resize: vertical; min-height: 120px; line-height: 1.5; }

    /* Popup footer */
    #node-popup-footer {
      padding: 8px 16px 12px;
      display: flex; gap: 8px; justify-content: flex-end; align-items: center;
      border-top: 1px solid rgba(255,255,255,0.05);
    }
    .popup-btn {
      padding: 5px 14px; border-radius: 3px; font-size: 12px;
      font-weight: 600; cursor: pointer; border: none;
    }
    .popup-btn-primary { background: #0e639c; color: #fff; }
    .popup-btn-primary:hover { background: #1177bb; }
    .popup-btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }
    .popup-btn-secondary { background: rgba(255,255,255,0.08); color: #ccc; }
    .popup-btn-secondary:hover { background: rgba(255,255,255,0.14); }
    .popup-btn-danger { background: transparent; color: #f48771; font-weight: 400; }
    .popup-btn-danger:hover { text-decoration: underline; }

    /* Error banner */
    .popup-error {
      background: rgba(244,135,113,0.12); color: #f48771; padding: 6px 10px;
      border-radius: 3px; font-size: 12px; display: flex; align-items: center;
      gap: 8px; justify-content: space-between;
    }
    .popup-error-msg { flex: 1; }
    .popup-error-actions { display: flex; gap: 6px; flex-shrink: 0; }

    /* Loading */
    #loading-overlay {
      position: absolute;
      top: 0; left: 0; right: 0; bottom: 0;
      display: flex; align-items: center; justify-content: center;
      background: var(--vscode-editor-background, rgba(30,30,30,0.9));
      z-index: 30;
      flex-direction: column; gap: 12px;
    }
    /* Compact status bar shown during progressive loading */
    #loading-status {
      display: none;
      position: absolute;
      bottom: 12px; right: 12px;
      padding: 5px 12px;
      background: var(--vscode-editor-background, #1e1e1e);
      border: 1px solid var(--vscode-widget-border, rgba(255,255,255,0.12));
      border-radius: 4px;
      font-size: 11px;
      color: var(--vscode-editor-foreground, #ccc);
      z-index: 25;
      align-items: center;
      gap: 8px;
    }
    .spinner {
      width: 24px; height: 24px;
      border: 2px solid #555; border-top-color: #ddd;
      border-radius: 50%; animation: spin 0.8s linear infinite;
    }
    .spinner-small {
      width: 14px; height: 14px;
      border: 2px solid #555; border-top-color: #ddd;
      border-radius: 50%; animation: spin 0.8s linear infinite;
      display: inline-block;
    }
    @keyframes spin { to { transform: rotate(360deg); } }

    /* Zoom controls */
    #zoom-controls {
      position: absolute; bottom: 12px; left: 12px;
      display: flex; gap: 4px; z-index: 15;
    }
    #zoom-controls button {
      width: 28px; height: 28px;
      background: rgba(30,30,30,0.9); color: #ccc;
      border: 1px solid rgba(255,255,255,0.1); border-radius: 3px;
      cursor: pointer; font-size: 14px;
      display: flex; align-items: center; justify-content: center;
    }
    #zoom-controls button:hover { background: rgba(60,60,60,0.9); color: #fff; }

    /* Progressive loading */
    #loading-status .status-text { display: flex; flex-direction: column; gap: 4px; max-width: 420px; }
    .progress {
      height: 3px; width: 100%;
      background: rgba(127,127,127,0.25);
      border-radius: 2px; overflow: hidden;
    }
    .progress-fill {
      height: 100%; width: 0;
      background: var(--vscode-progressBar-background, #0e70c0);
      transition: width 0.3s ease-out;
    }
    .status-btn {
      background: transparent; border: none; cursor: pointer;
      color: var(--vscode-textLink-foreground, #3794ff); font-size: 11px; padding: 2px 4px;
    }
    .status-btn:hover { text-decoration: underline; }
    .popup-loading { display: flex; align-items: center; gap: 8px; color: #999; font-size: 12px; }
    .popup-btn-left { margin-right: auto; }
  </style>
</head>
<body>
  <div id="session-banner" role="status"></div>
  <div id="stats-bar">
    <span class="brain-title">${escapeHtml(this.brainName)}</span>
    ${this.serverLabelChip()}
    <span class="stat-chip"><strong id="stat-neurons">-</strong>&nbsp;neurons</span>
    <span class="stat-chip"><strong id="stat-types">-</strong>&nbsp;types</span>
    <span class="stat-chip"><strong id="stat-synapses">-</strong>&nbsp;synapses</span>
  </div>

  <div id="graph-container"></div>

  <div id="legend-panel">
    <button id="legend-toggle">
      <svg id="legend-chevron" width="10" height="10" viewBox="0 0 16 16" fill="currentColor">
        <path d="M6 3l5 5-5 5V3z"/>
      </svg>
      Neuron Types
    </button>
    <div id="legend-body"></div>
  </div>

  <div id="zoom-controls">
    <button id="btn-fit" title="Fit to view">Fit</button>
    <button id="btn-zoom-in" title="Zoom in">+</button>
    <button id="btn-zoom-out" title="Zoom out">&minus;</button>
  </div>

  <div id="node-popup-overlay">
    <div id="node-popup">
      <div id="node-popup-header">
        <h3 id="node-popup-title"></h3>
        <button id="node-popup-close">&times;</button>
      </div>
      <div id="node-popup-meta"></div>
      <div id="node-popup-body"></div>
      <div id="node-popup-footer"></div>
    </div>
  </div>

  <div id="loading-overlay" role="status" aria-live="polite">
    <div class="spinner" id="loading-spinner"></div>
    <span id="loading-text">Loading brain...</span>
    <button class="popup-btn popup-btn-primary" id="loading-retry" hidden>Retry</button>
  </div>

  <div id="loading-status" role="status" aria-live="polite">
    <div class="spinner-small" id="loading-status-spinner"></div>
    <div class="status-text">
      <span id="loading-status-text"></span>
      <div class="progress" id="loading-progress"><div class="progress-fill" id="loading-progress-fill"></div></div>
    </div>
    <button class="status-btn" id="loading-status-retry" hidden>Retry</button>
    <button class="status-btn" id="loading-status-close" title="Hide" hidden>&times;</button>
  </div>

  <script nonce="${nonce}" src="${forceGraphUri}"></script>
  <script nonce="${nonce}" src="${graphModelUri}"></script>
  <script nonce="${nonce}">
  (function() {
    const vscode = acquireVsCodeApi();
    const BRAIN_CAN_WRITE = ${canWriteJs};
    let CAN_WRITE = BRAIN_CAN_WRITE;
    const sessionBanner = document.getElementById('session-banner');
    const { GraphModel, fadeIn, withAlpha, nodeValue, forceLocalCharge, estimateView } = AiqbeeGraph;

    // --- Drawing tunables ---
    const NODE_REL_SIZE = 4;          // force-graph default: radius = sqrt(nodeVal) * this
    const FIRST_STEP = 300;           // neurons in the first draw
    const MIN_STEP = 150;             // neurons added per step after that
    const STEPS_TO_FINISH = 20;       // larger queues take bigger steps, so a load never crawls
    const STEP_INTERVAL_MS = 120;     // pause between steps, so the user sees the brain grow
    const FADE_MS = 500;              // new neurons and synapses fade in over this
    const FIT_DURATION_MS = 800;      // the one automatic fit, when loading ends, glides over this long
    const SETTLE_MS = 2000;           // the simulation runs this long after each step
    const CHARGE_RANGE = 500;         // neurons further apart than this do not repel each other
    const LABEL_PX = 12;              // label size on screen
    const UNPIN_LIMIT = 1000;         // above this, neurons stay pinned after loading
    const HAIRLINE_LINKS = 1500;      // thinner synapses above this many
    const NO_ARROW_LINKS = 3000;      // no arrowheads above this many

    // --- Theme detection ---
    function isDarkTheme() {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg && bg.match(/\\d+/g);
      if (m && m.length >= 3) {
        const lum = (parseInt(m[0]) * 299 + parseInt(m[1]) * 587 + parseInt(m[2]) * 114) / 1000;
        return lum < 128;
      }
      return true;
    }
    const dark = isDarkTheme();

    const theme = {
      bg:              dark ? '#1e1e1e' : '#ffffff',
      link:            dark ? '#a0aab4' : '#505a64',
      linkAlpha:       dark ? 0.45 : 0.35,
      linkAlphaFaint:  dark ? 0.22 : 0.18,
      linkHighlight:   dark ? 'rgba(144,202,249,0.7)' : 'rgba(30,120,220,0.6)',
      linkDimmed:      dark ? 'rgba(100,100,100,0.08)' : 'rgba(160,160,160,0.1)',
      nodeDimmed:      dark ? 'rgba(140,140,140,0.35)' : 'rgba(160,160,160,0.4)',
      nodeHighlight:   dark ? '#ffffff' : '#111111',
      neighborHighlight: dark ? '#90CAF9' : '#1976D2',
      labelDefault:    dark ? 'rgba(220,220,220,0.85)' : 'rgba(30,30,30,0.85)',
      labelHighlight:  dark ? '#ffffff' : '#000000',
    };

    // Built once: link colours are asked for on every frame.
    const linkColorDefault = withAlpha(theme.link, theme.linkAlpha);
    const linkColorFaint = withAlpha(theme.link, theme.linkAlphaFaint);

    const palette = [
      '#4FC3F7', '#AED581', '#FFB74D', '#CE93D8', '#F06292',
      '#4DD0E1', '#FFD54F', '#81C784', '#BA68C8', '#FF8A65',
      '#90CAF9', '#A5D6A7', '#FFCC80', '#B39DDB', '#EF9A9A',
      '#80DEEA', '#FFF176', '#C5E1A5', '#9FA8DA', '#FFAB91',
    ];
    const typeColorMap = {};
    let colorIdx = 0;
    function getTypeColor(typeId) {
      if (!typeColorMap[typeId]) {
        typeColorMap[typeId] = palette[colorIdx % palette.length];
        colorIdx++;
      }
      return typeColorMap[typeId];
    }

    // --- State ---
    const model = new GraphModel();
    let graphInstance = null;
    let typeMap = {};
    let totals = null;
    let neuronLimit = Infinity;
    let canExpand = false;
    let loadFinished = false;       // the extension has sent everything it will send
    let finalSummary = null;        // { loaded, total } from graphDone
    let pumpTimer = null;
    let userMoved = false;          // once the user pans or zooms, stop fitting automatically
    let finalFitDone = false;
    let highlightedNode = null;
    let highlightedNeighbors = new Set();
    let viewBounds = null;          // graph-space rectangle on screen, for culling labels
    let linkWidth = 1.5;
    let currentPopupNode = null;
    let detailRequestId = 0;        // only the latest neuron opened is shown
    let shownDetail = null;         // { neuronId, name, content, typeId } in the open popup
    let backgroundError = null;     // a failed background load, kept until Retry
    let brainChanged = false;       // the brain changed while loading; reopening refreshes it
    let pendingSave = null;

    // --- Elements ---
    const container = document.getElementById('graph-container');
    const loadingOverlay = document.getElementById('loading-overlay');
    const loadingSpinner = document.getElementById('loading-spinner');
    const loadingText = document.getElementById('loading-text');
    const loadingRetry = document.getElementById('loading-retry');
    const legendBody = document.getElementById('legend-body');
    const legendToggle = document.getElementById('legend-toggle');
    const legendChevron = document.getElementById('legend-chevron');
    const popupOverlay = document.getElementById('node-popup-overlay');
    const popupTitle = document.getElementById('node-popup-title');
    const popupMeta = document.getElementById('node-popup-meta');
    const popupBody = document.getElementById('node-popup-body');
    const popupFooter = document.getElementById('node-popup-footer');
    const popupClose = document.getElementById('node-popup-close');
    const loadingStatus = document.getElementById('loading-status');
    const loadingStatusSpinner = document.getElementById('loading-status-spinner');
    const loadingStatusText = document.getElementById('loading-status-text');
    const loadingProgress = document.getElementById('loading-progress');
    const loadingProgressFill = document.getElementById('loading-progress-fill');
    const loadingStatusRetry = document.getElementById('loading-status-retry');
    const loadingStatusClose = document.getElementById('loading-status-close');

    new ResizeObserver(() => {
      if (graphInstance && container) {
        graphInstance.width(container.clientWidth);
        graphInstance.height(container.clientHeight);
      }
    }).observe(container);

    // A wheel or a drag on the canvas means the user has chosen a view; stop fitting it.
    container.addEventListener('wheel', () => { userMoved = true; }, { passive: true });
    container.addEventListener('pointermove', (e) => { if (e.buttons) userMoved = true; });

    // --- Legend ---
    let legendOpen = true;
    legendToggle.addEventListener('click', () => {
      legendOpen = !legendOpen;
      legendBody.classList.toggle('collapsed', !legendOpen);
      legendChevron.style.transform = legendOpen ? 'rotate(90deg)' : 'rotate(0deg)';
    });
    legendChevron.style.transform = 'rotate(90deg)';

    // --- Popup ---
    function closePopup() {
      popupOverlay.classList.remove('visible');
      currentPopupNode = null;
      shownDetail = null;
      pendingSave = null;
    }
    popupClose.addEventListener('click', closePopup);
    popupOverlay.addEventListener('click', (e) => {
      if (e.target === popupOverlay) closePopup();
    });

    // --- Zoom controls ---
    document.getElementById('btn-fit').addEventListener('click', () => {
      if (graphInstance) graphInstance.zoomToFit(400, 40);
    });
    document.getElementById('btn-zoom-in').addEventListener('click', () => {
      userMoved = true;
      if (graphInstance) graphInstance.zoom(graphInstance.zoom() * 1.4, 300);
    });
    document.getElementById('btn-zoom-out').addEventListener('click', () => {
      userMoved = true;
      if (graphInstance) graphInstance.zoom(graphInstance.zoom() / 1.4, 300);
    });

    // --- Retry ---
    loadingRetry.addEventListener('click', () => {
      loadingRetry.hidden = true;
      backgroundError = null;
      loadingSpinner.style.display = '';
      loadingText.textContent = 'Loading brain...';
      vscode.postMessage({ type: 'retryLoad' });
    });
    loadingStatusRetry.addEventListener('click', () => {
      loadFinished = false;
      backgroundError = null;
      updateStatus();
      vscode.postMessage({ type: 'retryLoad' });
    });
    loadingStatusClose.addEventListener('click', () => {
      loadingStatus.style.display = 'none';
    });

    function escHtml(s) {
      const d = document.createElement('div');
      d.textContent = s || '';
      return d.innerHTML;
    }

    function formatCount(n) {
      return Number(n).toLocaleString();
    }

    // --- Popup content ---
    function showNodePopup(node) {
      currentPopupNode = node;
      shownDetail = null;
      pendingSave = null;
      popupTitle.textContent = node.name;
      renderPopupMeta(node);
      popupBody.innerHTML = '<div class="popup-loading"><span class="spinner-small"></span> Loading content...</div>';
      renderPopupFooter(node, false);
      popupOverlay.classList.add('visible');
      detailRequestId++;
      vscode.postMessage({ type: 'loadNeuron', neuronId: node.id, requestId: detailRequestId });
    }

    function renderPopupMeta(node) {
      const shown = model.drawnDegree(node.id);
      const connections = shown < node.degree
        ? formatCount(node.degree) + ' (' + formatCount(shown) + ' shown)'
        : formatCount(node.degree);
      popupMeta.innerHTML = 'Type: <span class="type-badge">' + escHtml(typeMap[node.typeId]?.name || 'Unknown') + '</span>' +
        ' &nbsp;|&nbsp; Connections: ' + connections;
    }

    /** Whether the neuron has connections that are not drawn and the server can send them. */
    function canShowMore(node) {
      return canExpand && model.drawnDegree(node.id) < node.degree;
    }

    function renderPopupFooter(node, editable) {
      let html = '';
      if (canShowMore(node)) {
        html += '<button class="popup-btn popup-btn-secondary popup-btn-left" id="popup-btn-expand">Show connected neurons</button>';
      }
      if (editable) {
        html += '<button class="popup-btn popup-btn-secondary" id="popup-btn-cancel">Cancel</button>' +
          '<button class="popup-btn popup-btn-primary" id="popup-btn-save">Save</button>';
      } else {
        html += '<button class="popup-btn popup-btn-secondary" id="popup-btn-close">Close</button>';
      }
      popupFooter.innerHTML = html;
      const expandBtn = document.getElementById('popup-btn-expand');
      if (expandBtn) {
        expandBtn.addEventListener('click', () => {
          expandBtn.disabled = true;
          expandBtn.innerHTML = '<span class="spinner-small"></span> Loading...';
          vscode.postMessage({ type: 'expandNeuron', neuronId: node.id });
        });
      }
      if (editable) {
        document.getElementById('popup-btn-cancel').addEventListener('click', closePopup);
        document.getElementById('popup-btn-save').addEventListener('click', () => saveNeuron(node));
      } else {
        document.getElementById('popup-btn-close').addEventListener('click', closePopup);
      }
    }

    function showNodeDetail(node, name, content) {
      shownDetail = { neuronId: node.id, name: name, content: content, typeId: node.typeId };
      popupTitle.textContent = name;
      if (CAN_WRITE) {
        popupBody.innerHTML =
          '<div class="popup-field">' +
            '<label for="edit-name">Name</label>' +
            '<input type="text" id="edit-name" value="' + escHtml(name) + '" />' +
          '</div>' +
          '<div class="popup-field">' +
            '<label for="edit-content">Content</label>' +
            '<textarea id="edit-content">' + escHtml(content) + '</textarea>' +
          '</div>';
      } else {
        popupBody.innerHTML = '<div class="popup-content-readonly">' + escHtml(content || '(No content)') + '</div>';
      }
      renderPopupFooter(node, CAN_WRITE);
    }

    function showDetailError(node, message) {
      popupBody.innerHTML = '<div class="popup-error"><span class="popup-error-msg">' + escHtml(message) + '</span>' +
        '<span class="popup-error-actions"><button class="popup-btn popup-btn-primary" id="popup-btn-reload">Retry</button></span></div>';
      document.getElementById('popup-btn-reload').addEventListener('click', () => showNodePopup(node));
    }

    function saveNeuron(node) {
      const nameInput = document.getElementById('edit-name');
      const contentInput = document.getElementById('edit-content');
      const name = nameInput.value.trim();
      if (!name) {
        nameInput.style.borderColor = '#f48771';
        nameInput.focus();
        return;
      }
      // The type comes from the copy just fetched, so a save never undoes another client's change.
      const typeId = shownDetail && shownDetail.neuronId === node.id ? shownDetail.typeId : node.typeId;
      pendingSave = { neuronId: node.id, name: name, content: contentInput.value, neuronTypeId: typeId };
      vscode.postMessage(Object.assign({ type: 'saveNeuron' }, pendingSave));
    }

    /** An error in the popup that needs no retry. */
    function showPopupNotice(message) {
      const existing = popupBody.querySelector('.popup-error');
      if (existing) existing.remove();
      const errDiv = document.createElement('div');
      errDiv.className = 'popup-error';
      errDiv.innerHTML = '<span class="popup-error-msg">' + escHtml(message) + '</span>';
      popupBody.appendChild(errDiv);
    }

    function showSavingState() {
      const saveBtn = document.getElementById('popup-btn-save');
      const cancelBtn = document.getElementById('popup-btn-cancel');
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<span class="spinner-small"></span> Saving...';
      }
      if (cancelBtn) cancelBtn.disabled = true;
      const existing = popupBody.querySelector('.popup-error');
      if (existing) existing.remove();
    }

    function showSaveError(message) {
      const saveBtn = document.getElementById('popup-btn-save');
      const cancelBtn = document.getElementById('popup-btn-cancel');
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save';
      }
      if (cancelBtn) cancelBtn.disabled = false;

      const existing = popupBody.querySelector('.popup-error');
      if (existing) existing.remove();

      const errDiv = document.createElement('div');
      errDiv.className = 'popup-error';
      errDiv.innerHTML =
        '<span class="popup-error-msg">' + escHtml(message) + '</span>' +
        '<span class="popup-error-actions">' +
          '<button class="popup-btn popup-btn-primary" id="popup-btn-retry">Retry</button>' +
          '<button class="popup-btn popup-btn-secondary" id="popup-btn-dismiss">Dismiss</button>' +
        '</span>';
      popupBody.appendChild(errDiv);

      document.getElementById('popup-btn-retry').addEventListener('click', () => {
        if (pendingSave) vscode.postMessage(Object.assign({ type: 'saveNeuron' }, pendingSave));
      });
      document.getElementById('popup-btn-dismiss').addEventListener('click', () => errDiv.remove());
    }

    // --- Graph ---
    function createGraph() {
      const g = ForceGraph()(container)
        .width(container.clientWidth)
        .height(container.clientHeight)
        .nodeId('id')
        .nodeRelSize(NODE_REL_SIZE)
        .nodeVal(node => nodeValue(node.degree))
        // force-graph shows this as HTML, so it must be escaped.
        .nodeLabel(node => escHtml(node.name))
        .linkLabel(() => '')
        .nodeColor(node => {
          if (highlightedNode) {
            if (node === highlightedNode) return theme.nodeHighlight;
            if (highlightedNeighbors.has(node.id)) return theme.neighborHighlight;
            return theme.nodeDimmed;
          }
          return withAlpha(getTypeColor(node.typeId), fadeIn(node.bornAt, performance.now(), FADE_MS));
        })
        .onRenderFramePre(() => {
          const w = container.clientWidth;
          const h = container.clientHeight;
          const a = g.screen2GraphCoords(0, 0);
          const b = g.screen2GraphCoords(w, h);
          viewBounds = { x0: a.x, y0: a.y, x1: b.x, y1: b.y };
        })
        .nodeCanvasObjectMode(() => 'after')
        .nodeCanvasObject((node, ctx, globalScale) => {
          const isFocus = node === highlightedNode || highlightedNeighbors.has(node.id);
          if (!isFocus) {
            if (globalScale <= 1.5 && !(node.degree >= 5 && globalScale > 0.8)) return;
            if (highlightedNode) return;
            if (viewBounds && (node.x < viewBounds.x0 || node.x > viewBounds.x1 || node.y < viewBounds.y0 || node.y > viewBounds.y1)) return;
          }
          // 12px on screen at any zoom (the canvas is in graph units, so divide by the scale).
          const fontSize = LABEL_PX / globalScale;
          const r = Math.sqrt(nodeValue(node.degree)) * NODE_REL_SIZE;
          ctx.font = fontSize + 'px Sans-Serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          const color = node === highlightedNode ? theme.labelHighlight : theme.labelDefault;
          ctx.fillStyle = isFocus ? color : withAlpha(color, fadeIn(node.bornAt, performance.now(), FADE_MS));
          ctx.fillText(node.name, node.x, node.y + r + fontSize * 0.8);
        })
        .linkColor(link => {
          if (highlightedNode) {
            const ends = model.linkEnds(link);
            return ends[0] === highlightedNode.id || ends[1] === highlightedNode.id ? theme.linkHighlight : theme.linkDimmed;
          }
          const faint = model.links.length > HAIRLINE_LINKS;
          const fade = fadeIn(link.bornAt, performance.now(), FADE_MS);
          if (fade >= 1) return faint ? linkColorFaint : linkColorDefault;
          return withAlpha(theme.link, (faint ? theme.linkAlphaFaint : theme.linkAlpha) * fade);
        })
        .linkWidth(() => linkWidth)
        .linkDirectionalArrowLength(4)
        .linkDirectionalArrowRelPos(1)
        .backgroundColor(theme.bg)
        // Strong friction and a short cool-down: new neurons glide into place, nothing flies.
        .d3VelocityDecay(0.55)
        .cooldownTime(SETTLE_MS)
        .onNodeHover(node => {
          highlightedNode = node || null;
          highlightedNeighbors = node ? new Set(model.neighboursOf(node.id)) : new Set();
          container.style.cursor = node ? 'pointer' : 'default';
        })
        .onNodeDrag(() => { userMoved = true; })
        .onNodeClick(node => { showNodePopup(node); })
        .onEngineStop(() => fitWhenLoaded());

      // Repulsion is worked out only for neurons that can move, so pinned ones cost little.
      g.d3Force('charge', forceLocalCharge(-200, 0.9, 1, CHARGE_RANGE));
      // Pinned neurons hold the layout in place; a centring force would only drag new ones sideways.
      g.d3Force('center', null);
      g.d3Force('link')?.distance(80);
      return g;
    }

    /**
     * The first view is sized for every neuron that will load, so the camera stays still while
     * the brain grows into it.
     */
    function setInitialView() {
      const target = Math.min(totals ? totals.neurons : model.nodes.length, neuronLimit);
      const view = estimateView(model.nodes, target, container.clientWidth, container.clientHeight);
      if (!view) return;
      graphInstance.centerAt(view.x, view.y);
      graphInstance.zoom(view.k);
    }

    /** One gentle fit once everything has loaded and settled, unless the user has chosen a view. */
    function fitWhenLoaded() {
      if (!graphInstance || userMoved || finalFitDone || !loadFinished || model.pending > 0) return;
      finalFitDone = true;
      graphInstance.zoomToFit(FIT_DURATION_MS, 40);
    }

    function applyLinkStyle() {
      const count = model.links.length;
      linkWidth = count > HAIRLINE_LINKS ? 0.6 : 1.5;
      graphInstance.linkDirectionalArrowLength(count > NO_ARROW_LINKS ? 0 : 4);
    }

    function stepSize() {
      if (!graphInstance) return FIRST_STEP;
      return Math.max(MIN_STEP, Math.ceil(model.pending / STEPS_TO_FINISH));
    }

    /** Adds the next step of neurons, then schedules the one after. */
    function pump() {
      pumpTimer = null;
      const first = !graphInstance;
      const added = model.step(stepSize(), performance.now());
      if (added.nodes.length === 0 && added.links.length === 0) {
        afterQueueDrained();
        return;
      }
      if (first) {
        graphInstance = createGraph();
      }
      // Ticks run before the step is shown, so neurons appear close to where they settle.
      graphInstance
        .warmupTicks(first ? 100 : model.nodes.length > UNPIN_LIMIT ? 25 : 50)
        .graphData({ nodes: model.nodes, links: model.links });
      applyLinkStyle();
      if (currentPopupNode) renderPopupMeta(currentPopupNode); // its shown connections may have grown
      if (first) {
        setInitialView();
        loadingOverlay.style.display = 'none';
      }
      updateStatus();
      if (model.hasWork) {
        pumpTimer = setTimeout(pump, STEP_INTERVAL_MS);
      } else {
        afterQueueDrained();
      }
    }

    function schedulePump() {
      if (!pumpTimer && model.hasWork) {
        pumpTimer = setTimeout(pump, graphInstance ? STEP_INTERVAL_MS : 0);
      }
    }

    function afterQueueDrained() {
      if (!loadFinished) return;
      if (model.nodes.length <= UNPIN_LIMIT) {
        model.unpinAll(); // small graphs keep live physics when dragged
      }
      // Normally the simulation stopping triggers the fit; this covers it having stopped already.
      setTimeout(fitWhenLoaded, SETTLE_MS + 100);
      if (model.nodes.length === 0) {
        loadingSpinner.style.display = 'none';
        loadingText.textContent = 'This brain has no neurons to show.';
        loadingOverlay.style.display = 'flex';
      }
      updateStatus();
    }

    function updateStatus() {
      if (!graphInstance) return;
      const errorMessage = backgroundError;
      const total = finalSummary ? finalSummary.total : totals ? totals.neurons : model.nodes.length;
      const target = Math.min(total, finalSummary ? finalSummary.loaded : neuronLimit);
      const drawing = !loadFinished || model.pending > 0;
      loadingStatusRetry.hidden = !errorMessage;
      loadingStatusClose.hidden = drawing || !!errorMessage;
      loadingStatusSpinner.style.display = drawing && !errorMessage ? '' : 'none';
      loadingProgress.style.display = drawing && !errorMessage ? '' : 'none';
      loadingProgressFill.style.width = (target > 0 ? Math.min(100, (model.nodes.length / target) * 100) : 100) + '%';

      let text;
      if (errorMessage) {
        text = 'Showing ' + formatCount(model.nodes.length) + ' of ' + formatCount(total) + ' neurons. Loading more failed: ' + errorMessage;
      } else if (drawing) {
        text = 'Drawing ' + formatCount(model.nodes.length) + ' of ' + formatCount(total) + ' neurons...';
      } else if (model.nodes.length < total) {
        text = 'Showing ' + formatCount(model.nodes.length) + ' of ' + formatCount(total) + ' neurons, most connected first.' +
          (canExpand ? ' Open a neuron to show its connections.' : '');
      } else if (brainChanged) {
        text = 'The brain changed while it was loading. Reopen the graph to see the latest.';
      } else {
        loadingStatus.style.display = 'none';
        return;
      }
      loadingStatusText.textContent = text;
      loadingStatus.style.display = 'flex';
    }

    function renderLegend(types) {
      legendBody.innerHTML = types.map(t =>
        '<div class="legend-item">' +
          '<span class="legend-swatch" style="background:' + getTypeColor(t.id) + '"></span>' +
          '<span>' + escHtml(t.name) + '</span>' +
        '</div>'
      ).join('');
    }

    /** Whether the popup is showing this neuron. */
    function isOpen(neuronId) {
      return !!currentPopupNode && currentPopupNode.id === neuronId;
    }

    /** Redraws one frame; force-graph pauses drawing while nothing moves. */
    function redraw() {
      if (graphInstance) graphInstance.zoom(graphInstance.zoom());
    }

    // --- Messages from extension ---
    window.addEventListener('message', (event) => {
      const msg = event.data;
      switch (msg.type) {
        case 'graphProgress':
          loadingText.textContent = msg.message;
          break;
        case 'graphMeta':
          totals = msg.totals;
          neuronLimit = msg.limit;
          canExpand = msg.canExpand;
          typeMap = {};
          for (const t of msg.types) {
            typeMap[t.id] = t;
            getTypeColor(t.id);
          }
          renderLegend(msg.types);
          document.getElementById('stat-neurons').textContent = formatCount(msg.totals.neurons);
          document.getElementById('stat-types').textContent = formatCount(msg.totals.neuronTypes);
          document.getElementById('stat-synapses').textContent = formatCount(msg.totals.synapses);
          loadingText.textContent = 'Drawing brain...';
          break;
        case 'graphBatch':
          model.enqueue(msg.nodes, msg.links);
          schedulePump();
          break;
        case 'graphDone':
          loadFinished = true;
          finalSummary = { loaded: msg.loaded, total: msg.total };
          brainChanged = !!msg.changed;
          updateStatus();
          if (!model.hasWork) afterQueueDrained();
          break;
        case 'graphBackgroundError':
          loadFinished = true;
          backgroundError = msg.message;
          updateStatus();
          break;
        case 'error':
          if (graphInstance) {
            backgroundError = msg.message;
            updateStatus();
          } else {
            loadingSpinner.style.display = 'none';
            loadingText.innerHTML = '<span style="color:#f48771">' + escHtml(msg.message) + '</span>';
            loadingRetry.hidden = false;
            loadingOverlay.style.display = 'flex';
          }
          break;
        case 'neuronDetail': {
          if (msg.requestId !== detailRequestId) break; // an older request; a newer one is coming
          const node = model.get(msg.neuronId);
          if (node && (node.name !== msg.name || (msg.typeId && node.typeId !== msg.typeId))) {
            // Changed elsewhere since the graph loaded.
            model.rename(msg.neuronId, msg.name);
            if (msg.typeId) node.typeId = msg.typeId;
            redraw();
          }
          if (msg.typeId && !typeMap[msg.typeId] && msg.typeName) {
            typeMap[msg.typeId] = { id: msg.typeId, name: msg.typeName }; // a type added since loading
          }
          if (isOpen(msg.neuronId)) {
            renderPopupMeta(currentPopupNode);
            showNodeDetail(currentPopupNode, msg.name, msg.content);
          }
          break;
        }
        case 'neuronDetailError':
          if (msg.requestId === detailRequestId && currentPopupNode && currentPopupNode.id === msg.neuronId) {
            showDetailError(currentPopupNode, msg.message);
          }
          break;
        case 'expandResult': {
          const node = model.get(msg.neuronId);
          const open = currentPopupNode && currentPopupNode.id === msg.neuronId;
          if (msg.added === 0) {
            // Asking again would return the same neurons, so the button goes either way.
            const btn = document.getElementById('popup-btn-expand');
            if (open && btn) btn.remove();
            if (open) {
              // Truncated: the server sent only neurons already drawn and held the rest back.
              // Otherwise the degree counted links that are never drawn, such as self-links.
              showPopupNotice(msg.truncated
                ? "This neuron has more connections than can be shown here."
                : "All of this neuron's connections are already shown.");
            }
            break;
          }
          if (open) closePopup();
          if (node && graphInstance) {
            userMoved = true; // keep the view on this neuron while its neighbours arrive
            graphInstance.centerAt(node.x, node.y, 600);
            if (graphInstance.zoom() < 1.5) graphInstance.zoom(1.5, 600);
          }
          break;
        }
        case 'expandError': {
          const btn = document.getElementById('popup-btn-expand');
          if (btn && currentPopupNode && currentPopupNode.id === msg.neuronId) {
            btn.disabled = false;
            btn.textContent = 'Show connected neurons';
            showPopupNotice(msg.message);
          }
          break;
        }
        case 'savingNeuron':
          if (msg.saving && isOpen(msg.neuronId)) showSavingState();
          break;
        case 'neuronSaved':
          model.rename(msg.neuronId, msg.name);
          redraw();
          if (isOpen(msg.neuronId)) closePopup();
          break;
        case 'saveError':
          if (isOpen(msg.neuronId)) showSaveError(msg.message);
          break;
        case 'sessionEnded':
          CAN_WRITE = false;
          sessionBanner.textContent = msg.message;
          sessionBanner.classList.add('visible');
          // An open neuron turns read-only, keeping any unsaved text on screen. One still
          // loading shows read-only when it arrives.
          if (currentPopupNode && shownDetail && shownDetail.neuronId === currentPopupNode.id) {
            const nameInput = document.getElementById('edit-name');
            const contentInput = document.getElementById('edit-content');
            showNodeDetail(
              currentPopupNode,
              nameInput ? nameInput.value : shownDetail.name,
              contentInput ? contentInput.value : shownDetail.content,
            );
          }
          break;
        case 'sessionRestored':
          CAN_WRITE = BRAIN_CAN_WRITE;
          sessionBanner.classList.remove('visible');
          break;
      }
    });

    vscode.postMessage({ type: 'ready' });
  })();
  </script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
