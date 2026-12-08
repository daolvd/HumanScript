'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { fileURLToPath } = require('url');

const MAP002 = 'MAP002 Sources or build changed. Sync, save and restart HumanScript debug.';
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const REDACT = /password|passwd|secret|token|authorization|api.?key|credential|^env(?:iron(?:ment)?)?$/i;
const UNSAFE_CAPABILITIES = ['supportsEvaluateForHovers', 'supportsSetVariable', 'supportsSetExpression',
  'supportsReadMemoryRequest', 'supportsWriteMemoryRequest', 'supportsCompletionsRequest',
  'supportsFunctionBreakpoints', 'supportsDataBreakpoints', 'supportsInstructionBreakpoints',
  'supportsGotoTargetsRequest', 'supportsRestartRequest', 'supportsRestartFrame', 'supportsTerminateThreadsRequest',
  'supportsBreakpointLocationsRequest', 'supportsConditionalBreakpoints', 'supportsHitConditionalBreakpoints', 'supportsLogPoints'];
const COMMANDS = new Set(['initialize', 'launch', 'attach', 'setBreakpoints', 'setExceptionBreakpoints', 'configurationDone',
  'threads', 'stackTrace', 'scopes', 'variables', 'continue', 'pause', 'next', 'stepIn', 'stepOut', 'exceptionInfo',
  'disconnect', 'terminate', 'source', 'loadedSources', 'modules', 'stepInTargets', 'cancel']);
const RESUME = new Set(['continue', 'next', 'stepIn', 'stepOut', 'disconnect', 'terminate']);

function covers(span, file, line) {
  return span.path === file && span.startLine <= line && (line < span.endLine
    || line === span.endLine && (span.endColumn > 1 || span.startLine === line));
}

function readMessages(stream, receive, fail) {
  let rest = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    try {
      rest = Buffer.concat([rest, chunk]);
      while (rest.length) {
        const headerEnd = rest.indexOf('\r\n\r\n');
        if (headerEnd < 0 && rest.length < 4096) return;
        const header = rest.subarray(0, headerEnd).toString('ascii');
        const size = Number(/^Content-Length:\s*(\d+)\r?$/im.exec(header)?.[1]);
        if (headerEnd < 0 || !size || size > MAX_MESSAGE_BYTES) throw new Error('Invalid debugger frame');
        const end = headerEnd + 4 + size;
        if (rest.length < end) return;
        const message = JSON.parse(rest.toString('utf8', headerEnd + 4, end));
        rest = rest.subarray(end);
        receive(message);
      }
    } catch (error) {
      fail(error.message);
    }
  });
}

function sendMessage(stream, message) {
  const data = JSON.stringify(message);
  stream.write(`Content-Length: ${Buffer.byteLength(data)}\r\n\r\n${data}`);
}

class HumanDebugAdapter {
  constructor(snapshot, transport, { emit, log, dirty = () => false, requestTimeout = 30000 }) {
    this.snapshot = snapshot;
    this.transport = transport;
    this.emit = emit;
    this.log = log;
    this.dirty = dirty;
    this.requestTimeout = requestTimeout;
    this.pending = new Map();
    this.sequence = 0;
    this.clientSequence = 0;
    this.reverse = new Map();
    this.breakpoints = new Map();
    this.mappedIds = new Map();
    this.fileEntries = new Map();
    this.nativeEntries = new Map();
    this.steps = snapshot.steps || [];
    this.stops = new Map();
    this.queue = Promise.resolve();
    for (const { human, native } of snapshot.entries) {
      const entry = { human: path.join(snapshot.root, human[0]), humanLine: human[1],
        native: path.join(snapshot.root, native[0]), nativeLine: native[1] };
      for (const [map, file] of [[this.fileEntries, entry.human], [this.nativeEntries, entry.native]]) {
        if (!map.has(file)) map.set(file, []);
        map.get(file).push(entry);
      }
    }

    readMessages(transport.readable, (message) => this.receive(message), (message) => this.fail(message));
    for (const stream of new Set([transport.readable, transport.writable])) {
      stream.on('error', (error) => this.fail(error.message));
    }
    transport.readable.once('end', () => this.fail('Native debug adapter disconnected.'));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.transport.close();
    for (const resolve of this.pending.values()) resolve({ success: false, message: 'Adapter disconnected' });
    this.pending.clear();
  }

  fail(message) {
    if (this.closed) return;
    this.log(message);
    if (!this.terminated) this.send({ type: 'event', event: 'terminated' });
    this.close();
  }

  valid(build = false) {
    const { sources, root, artifacts } = this.snapshot;
    const files = sources.map(([file, hash]) => [path.join(root, file), hash]);
    if (build) files.push(...artifacts);
    try {
      return files.every(([file, hash]) => !this.dirty(file)
        && createHash('sha256').update(fs.readFileSync(file)).digest('hex') === hash);
    } catch {
      return false;
    }
  }

  send(message) {
    this.emit({ ...message, seq: ++this.clientSequence });
  }

  reply(request, response) {
    this.send({ ...response, type: 'response', command: request.command, request_seq: request.seq });
  }

  request(command, args) {
    if (this.closed) return Promise.resolve({ success: false, message: 'Adapter disconnected' });
    const seq = ++this.sequence;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        resolve({ success: false, message: `Native debugger timed out on ${command}.` });
        this.fail(`Native debugger timed out on ${command}.`);
      }, this.requestTimeout);
      this.pending.set(seq, (response) => { clearTimeout(timer); resolve(response); });
      sendMessage(this.transport.writable, { seq, type: 'request', command, arguments: args });
    });
  }

  receive(message) {
    if (message.type === 'response') {
      this.pending.get(message.request_seq)?.(message);
      this.pending.delete(message.request_seq);
      return;
    }
    if (message.type === 'event' && message.event === 'terminated') {
      if (this.terminated) return;
      this.terminated = true;
    }
    if (message.type === 'event' && message.event === 'exited') {
      if (this.exited) return;
      this.exited = true;
    }
    if (message.type === 'event' && message.event === 'stopped' && Number.isInteger(message.body?.threadId)) {
      this.stops.set(message.body.threadId, message.body);
      this.lastStop = message.body;
    }
    if (message.type === 'event' && message.event === 'continued') {
      this.clearStop(message.body?.allThreadsContinued === false ? message.body.threadId : undefined);
    }
    if (message.type === 'event' && ['exited', 'terminated'].includes(message.event)) this.clearStop();
    if (message.type === 'event' && message.event === 'breakpoint' && message.body?.breakpoint) {
      const point = message.body.breakpoint;
      const entry = this.mappedIds.get(point.id);
      if (entry) message.body.breakpoint = this.mappedPoint(point, entry, this.valid());
    }
    if (message.type === 'event' && message.event === 'capabilities' && message.body?.capabilities) {
      for (const key of UNSAFE_CAPABILITIES) message.body.capabilities[key] = false;
    }
    if (message.type === 'request') {
      const seq = this.clientSequence + 1;
      this.reverse.set(seq, message.seq);
      if (message.command === 'startDebugging') {
        const config = message.arguments.configuration;
        message.arguments.configuration = { type: 'humanscript', name: config.name || 'HumanScript worker',
          request: message.arguments.request, __humanChild: config };
      }
    }
    this.send(message);
  }

  sourcePath(file) {
    if (!file) return '';
    if (file.startsWith('file://')) {
      try { return path.normalize(fileURLToPath(file)); } catch { return ''; }
    }
    if (file.startsWith('res://')) return path.resolve(this.snapshot.root, file.slice(6));
    return path.normalize(file);
  }

  mappedPoint(point, entry, current) {
    const { human, humanLine, native, nativeLine } = entry;
    const verified = Boolean(current && point?.verified && (point.line ?? nativeLine) === nativeLine
      && (!point.source?.path || this.sourcePath(point.source.path) === native));
    return { id: point?.id, verified, source: { name: path.basename(human), path: human },
      line: humanLine, message: verified ? entry.label || 'Native function entry'
        : point?.message || 'Native debugger has not resolved this entry line.' };
  }

  clearStop(threadId) {
    if (threadId === undefined) this.stops.clear();
    else this.stops.delete(threadId);
    this.lastStop = [...this.stops.values()].at(-1);
  }

  stepsAt(file, line) {
    return this.steps.filter((step) => covers(step.provenance, file, line)
      || step.locations.some(({ semantic }) => covers(semantic, file, line)));
  }

  mappedEntry(file, line) {
    const relative = path.relative(this.snapshot.root, file).split(path.sep).join('/');
    const steps = this.stepsAt(relative, line);
    for (const step of steps) {
      for (const { semantic, native, quality } of step.locations) {
        if (!covers(semantic, relative, line) && !covers(step.provenance, relative, line)) continue;
        const anchor = native[0];
        if (anchor) return { human: file, humanLine: line, native: path.join(this.snapshot.root, anchor.path),
          nativeLine: anchor.startLine, label: `First mapped Step (${quality})` };
      }
    }
    return steps.length ? null : (this.fileEntries.get(file) || []).find((entry) => entry.humanLine === line);
  }

  async setBreakpoints(args) {
    const file = this.sourcePath(args.source?.path);
    if (!file) return this.request('setBreakpoints', args);
    const human = path.extname(file) === '.hs';
    const old = this.breakpoints.get(file) || [];
    const requested = args.breakpoints || [];
    if (!this.valid() || args.sourceModified) {
      return { success: true, body: { breakpoints: requested.map(({ line }) => ({ line, verified: false, message: MAP002 })) } };
    }
    const group = requested.map((point) => {
      if (point.condition || point.hitCondition || point.logMessage) {
        return { point, result: { line: point.line, verified: false, message: 'Use an unconditional source breakpoint.' } };
      }
      if (!human) return { file, point };
      const entry = this.mappedEntry(file, point.line);
      if (!entry) return { point };
      const { column, ...linePoint } = point;
      return { file: entry.native, point: { ...linePoint, line: entry.nativeLine }, entry };
    });
    this.breakpoints.set(file, group);
    // DAP replaces a whole file's breakpoint list. Keep native and HumanScript breakpoints together.
    const affected = new Set([...old, ...group].map((item) => item.file).filter(Boolean));
    if (!human) affected.add(file);
    for (const native of affected) {
      const combined = [...this.breakpoints.values()].flat().filter((item) => item.file === native);
      const source = { name: path.basename(native), path: native };
      if (this.snapshot.language === 'gdscript' && this.nativeEntries.has(native)) {
        const bytes = fs.readFileSync(native);
        source.checksums = ['md5', 'sha256'].map((algorithm) => ({
          algorithm: algorithm.toUpperCase(), checksum: createHash(algorithm).update(bytes).digest('hex'),
        }));
      }
      const response = await this.request('setBreakpoints', { source, breakpoints: combined.map((item) => item.point) });
      const current = this.valid();
      for (const [id, entry] of this.mappedIds) if (entry.native === native) this.mappedIds.delete(id);
      combined.forEach((item, index) => {
        const point = response.body?.breakpoints?.[index];
        if (point?.id !== undefined && item.entry) this.mappedIds.set(point.id, item.entry);
        item.result = item.entry ? this.mappedPoint(point, item.entry, current)
          : point || { line: item.point.line, verified: false, message: response.message };
      });
    }
    return { success: true, body: { breakpoints: group.map((item) => item.result || {
      line: item.point.line, verified: false, message: 'Place the breakpoint on a mapped Step or function declaration.',
    }) } };
  }

  async inspectSteps(args) {
    if (!this.valid()) return { success: false, message: MAP002 };
    const stop = args.threadId === undefined ? this.lastStop : this.stops.get(args.threadId);
    let frames = [];
    if (stop) {
      const response = await this.request('stackTrace', {
        threadId: stop.threadId, ...(args.frameId === undefined ? { levels: 30 } : {}),
      });
      frames = response.body?.stackFrames || [];
    }
    const relative = (value) => path.relative(this.snapshot.root, this.sourcePath(value)).split(path.sep).join('/');
    const matchesFrame = (step, frame) => step.locations.some(({ native }) =>
      native.some((span) => covers(span, relative(frame.source?.path), frame.line)));
    const requestedFile = args.source?.path ? relative(args.source.path) : undefined;
    const requested = requestedFile ? this.stepsAt(requestedFile, args.line) : this.steps;
    const frameIndex = args.frameId !== undefined ? frames.findIndex(({ id }) => id === args.frameId)
      : requestedFile ? frames.findIndex((frame) => requested.some((step) => matchesFrame(step, frame)))
        : frames.length ? 0 : -1;
    const frame = frames[frameIndex];
    const matched = frame ? this.steps.filter((step) => matchesFrame(step, frame)) : [];
    const file = requestedFile ?? matched[0]?.provenance.path;
    const line = args.line ?? matched[0]?.provenance.startLine;
    const functionIds = new Set(matched.map((step) => step.functionId).filter(Boolean));
    const steps = requestedFile || !functionIds.size ? this.stepsAt(file, line)
      : this.steps.filter((step) => functionIds.has(step.functionId));
    const observed = new Map();
    if (frame && steps.some((step) => matched.includes(step))) {
      const scopes = (await this.request('scopes', { frameId: frame.id })).body?.scopes || [];
      for (const scope of scopes.filter(({ name }) => /local|arg|parameter/i.test(name))) {
        const variables = (await this.forward({ command: 'variables',
          arguments: { variablesReference: scope.variablesReference } })).body?.variables || [];
        for (const { name, value, type } of variables) if (!observed.has(name)) observed.set(name, { name, value, type });
      }
    }
    if (stop && this.stops.get(stop.threadId) !== stop) return { success: false, message: 'The thread resumed. Refresh at the next stop.' };
    if (!this.valid()) return { success: false, message: MAP002 };
    const rows = steps.map((step) => {
      const here = matched.includes(step);
      const locations = here ? step.locations.filter(({ native }) =>
        native.some((span) => covers(span, relative(frame.source?.path), frame.line))) : [];
      const exact = locations.length === 1 && locations[0].quality === 'exact';
      const status = here ? matched.length > 1 || !exact ? 'shared-or-approximate'
        : stop.reason === 'exception' ? frameIndex === 0 ? 'failed' : 'exception-in-callee'
          : 'paused-before-or-at' : step.locations.every(({ quality }) => quality === 'unobservable') ? 'unobservable' : 'unobserved';
      const values = here ? [...new Set([...step.inputs, ...step.outputs])].flatMap((name) =>
        observed.has(name) ? [observed.get(name)] : []) : [];
      return { ...step, status, values };
    });
    const failure = stop?.reason === 'exception' && frames[0]?.source?.path
      ? { path: this.sourcePath(frames[0].source.path), line: frames[0].line } : undefined;
    return { success: true, body: { steps: rows, root: this.snapshot.root, file, line,
      threadId: stop?.threadId, frameId: frame?.id, reason: stop?.reason, failure } };
  }

  handle(message) {
    if (this.closed) return;
    if (message.type === 'response') {
      const seq = this.reverse.get(message.request_seq);
      this.reverse.delete(message.request_seq);
      if (seq !== undefined) sendMessage(this.transport.writable, { ...message, seq: ++this.sequence, request_seq: seq });
      return;
    }
    const work = async () => {
      try {
        const response = await this.forward(message);
        this.reply(message, response);
      } catch (error) {
        this.reply(message, { success: false, message: error.message });
      }
    };
    if (message.command === 'setBreakpoints' || message.command === 'configurationDone') {
      this.queue = this.queue.then(work);
    } else {
      void work();
    }
  }

  async forward({ command, arguments: args = {} }) {
    if (command === 'human/steps') return this.inspectSteps(args);
    if (!COMMANDS.has(command)) {
      return { success: false, message: 'HumanScript debug uses read-only inspection and source breakpoints.' };
    }
    if (command === 'launch' || command === 'attach') {
      if (!this.valid(true)) return { success: false, message: MAP002 };
      args = this.snapshot.launch;
    }
    if (command === 'setBreakpoints') return this.setBreakpoints(args);
    if (RESUME.has(command)) this.clearStop(args.singleThread ? args.threadId : undefined);
    const response = await this.request(command, args);
    if (!response.success || !response.body) return response;
    if (command === 'initialize') {
      for (const key of UNSAFE_CAPABILITIES) response.body[key] = false;
    }
    if (command === 'stackTrace' && !this.valid()) {
      if (!this.reportedStale) this.log(MAP002);
      this.reportedStale = true;
    } else if (command === 'stackTrace') {
      for (const frame of response.body.stackFrames || []) {
        const file = this.sourcePath(frame.source?.path);
        const relative = path.relative(this.snapshot.root, file).split(path.sep).join('/');
        const semantic = this.steps.flatMap((step) => step.locations.filter(({ native }) =>
          native.some((span) => covers(span, relative, frame.line))).map((location) => location.semantic));
        if (semantic.length && semantic.every((span) => span.path === semantic[0].path && span.startLine === semantic[0].startLine)) {
          frame.source = { name: path.basename(semantic[0].path), path: path.join(this.snapshot.root, semantic[0].path) };
          frame.line = semantic[0].startLine;
          frame.column = 1;
          delete frame.endColumn;
          delete frame.endLine;
          continue;
        }
        const entries = this.nativeEntries.get(file);
        const matches = entries?.filter((entry) => entry.nativeLine === frame.line);
        if (matches?.length === 1) {
          const { human, humanLine } = matches[0];
          frame.source = { name: path.basename(human), path: human };
          frame.line = humanLine;
          frame.column = 1;
          delete frame.endColumn;
          delete frame.endLine;
        }
      }
    }
    if (command === 'variables') {
      for (const variable of response.body.variables || []) {
        delete variable.evaluateName;
        delete variable.memoryReference;
        if (REDACT.test(variable.name)) {
          variable.value = '[redacted]';
          variable.variablesReference = 0;
        }
      }
    }
    return response;
  }
}

module.exports = { HumanDebugAdapter, readMessages, sendMessage };
