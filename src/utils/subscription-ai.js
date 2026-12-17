const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RESPONSE_TIMEOUT_MS = 180000;

const PROVIDERS = {
    claude: {
        label: 'Claude',
        command: 'claude',
        defaultModel: 'sonnet',
        // Measured: turns 2 and 3 of a fresh claude process start 1-2 s slower than later turns, so burn them before the interview.
        warmupTurns: 3,
        installHint: 'Install Claude Code (https://claude.com/claude-code) and sign in with your Claude account.',
        loginHint: 'Run `claude` in a terminal and sign in with your Claude account.',
    },
    codex: {
        label: 'ChatGPT',
        command: 'codex',
        defaultModel: 'gpt-5.6-terra',
        warmupTurns: 1,
        installHint: 'Install the Codex CLI (npm install -g @openai/codex) and sign in with ChatGPT.',
        loginHint: 'Run `codex login` in a terminal and sign in with ChatGPT.',
    },
};

function getSearchDirectories() {
    const home = os.homedir();
    const directories = (process.env.PATH || '').split(path.delimiter).filter(Boolean);

    // Apps started from Finder or the Start menu get a minimal PATH, so look where the CLIs usually live.
    directories.push(
        path.join(home, '.local', 'bin'),
        path.join(home, '.claude', 'local'),
        path.join(home, '.npm-global', 'bin'),
        path.join(home, '.bun', 'bin'),
        path.join(home, '.volta', 'bin')
    );

    const nvmDirectory = path.join(home, '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmDirectory)) {
        for (const version of fs.readdirSync(nvmDirectory)) {
            directories.push(path.join(nvmDirectory, version, 'bin'));
        }
    }

    if (process.platform === 'darwin') {
        directories.push('/opt/homebrew/bin', '/usr/local/bin');
    } else if (process.platform === 'win32') {
        if (process.env.APPDATA) directories.push(path.join(process.env.APPDATA, 'npm'));
        if (process.env.LOCALAPPDATA) directories.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'claude'));
    } else {
        directories.push('/usr/local/bin', '/usr/bin');
    }

    return [...new Set(directories)];
}

function findCli(command) {
    const override = process.env[`CHEATING_DADDY_${command.toUpperCase()}_PATH`];
    if (override) {
        return fs.existsSync(override) ? override : null;
    }

    const names = process.platform === 'win32' ? [`${command}.exe`, `${command}.cmd`, command] : [command];
    for (const directory of getSearchDirectories()) {
        for (const name of names) {
            const candidate = path.join(directory, name);
            try {
                if (fs.statSync(candidate).isFile()) return candidate;
            } catch {}
        }
    }
    return null;
}

const CODEX_ENVIRONMENT_ALLOWLIST = new Set([
    'HOME',
    'USER',
    'LOGNAME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'TZ',
    'CODEX_HOME',
    'XDG_CONFIG_HOME',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMDATA',
    'HOMEDRIVE',
    'HOMEPATH',
]);

function getChildEnvironment(cliPath, command) {
    let environment = { ...process.env };
    if (command === 'codex') {
        environment = Object.fromEntries(
            Object.entries(environment).filter(([name]) => CODEX_ENVIRONMENT_ALLOWLIST.has(name.toUpperCase()) || name.startsWith('LC_'))
        );
    }
    delete environment.NODE_OPTIONS;
    delete environment.ELECTRON_RUN_AS_NODE;
    delete environment.CLAUDECODE;
    environment.PATH = [path.dirname(cliPath), ...getSearchDirectories()].join(path.delimiter);
    return environment;
}

function spawnCli(cliPath, args, command, extraEnvironment = {}) {
    return spawn(cliPath, args, {
        cwd: os.tmpdir(),
        env: { ...getChildEnvironment(cliPath, command), ...extraEnvironment },
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: process.platform === 'win32' && cliPath.toLowerCase().endsWith('.cmd'),
        windowsHide: true,
    });
}

function runCliCommand(cliPath, args, command, timeout = 15000) {
    return new Promise(resolve => {
        execFile(
            cliPath,
            args,
            {
                cwd: os.tmpdir(),
                env: getChildEnvironment(cliPath, command),
                timeout,
                shell: process.platform === 'win32' && cliPath.toLowerCase().endsWith('.cmd'),
                windowsHide: true,
            },
            (error, stdout, stderr) => resolve({ error, stdout: stdout || '', stderr: stderr || '' })
        );
    });
}

function buildPrompt(history, text) {
    if (!history.length) return text;

    const transcript = history.map(message => `${message.role === 'assistant' ? 'Assistant' : 'User'}: ${message.content}`).join('\n\n');
    return `Earlier in this session:\n\n${transcript}\n\nRespond to this new input:\n\n${text}`;
}

function readJsonLines(stream, onEvent) {
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('data', chunk => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() || '';
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('{')) continue;
            try {
                onEvent(JSON.parse(trimmed));
            } catch {}
        }
    });
}

function makeTempDirectory() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'cheating-daddy-'));
}

const WARMUP_PROMPT = 'Session check. Reply with only the word: ready';

class TurnTracker {
    constructor(label) {
        this.label = label;
        this.current = null;
    }

    begin(onText) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.fail(new Error(`${this.label} did not answer within ${RESPONSE_TIMEOUT_MS / 1000} seconds`));
            }, RESPONSE_TIMEOUT_MS);
            this.current = { onText, resolve, reject, timer, text: '', cancelled: false };
        });
    }

    append(delta) {
        if (!this.current || this.current.cancelled) return;
        this.current.text += delta;
        this.current.onText(this.current.text);
    }

    replace(text) {
        if (!this.current || this.current.cancelled) return;
        this.current.text = text;
        this.current.onText(text);
    }

    finish(cancelled = false) {
        const turn = this.current;
        if (!turn) return;
        this.current = null;
        clearTimeout(turn.timer);
        turn.resolve(cancelled || turn.cancelled ? null : turn.text);
    }

    fail(error) {
        const turn = this.current;
        if (!turn) return;
        this.current = null;
        clearTimeout(turn.timer);
        if (turn.cancelled) turn.resolve(null);
        else turn.reject(error);
    }
}

// One long-lived `claude -p` conversation per app session: later turns skip CLI startup and reuse the prompt cache.
class ClaudeSession {
    constructor(responder, systemPrompt) {
        this.responder = responder;
        this.tempDirectory = makeTempDirectory();
        const systemPromptPath = path.join(this.tempDirectory, 'system-prompt.txt');
        fs.writeFileSync(systemPromptPath, systemPrompt || 'You are a helpful assistant.');

        const args = [
            '-p',
            '--safe-mode',
            '--tools',
            '',
            '--strict-mcp-config',
            '--no-session-persistence',
            '--effort',
            'low',
            '--system-prompt-file',
            systemPromptPath,
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--include-partial-messages',
            '--verbose',
        ];
        if (responder.model) args.push('--model', responder.model);

        this.turns = new TurnTracker(responder.label);
        this.alive = true;
        this.stderr = '';
        this.child = spawnCli(responder.cliPath, args, 'claude', { MAX_THINKING_TOKENS: '0' });
        this.child.stderr.setEncoding('utf8');
        this.child.stderr.on('data', chunk => (this.stderr = (this.stderr + chunk).slice(-4000)));
        this.child.stdin.on('error', () => {});
        readJsonLines(this.child.stdout, event => this._onEvent(event));
        this.child.on('error', error => this._onExit(new Error(`Could not run claude: ${error.message}`)));
        this.child.on('close', code => this._onExit(new Error(this.stderr.trim().split('\n').pop() || `claude exited with code ${code}`)));
    }

    ask({ text, imageBase64, onText }) {
        if (!this.alive) return Promise.reject(new Error('Claude session ended'));
        const pending = this.turns.begin(onText);
        const content = [];
        if (imageBase64) {
            content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } });
        }
        content.push({ type: 'text', text });
        this.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
        return pending;
    }

    interrupt() {
        if (!this.turns.current || !this.alive) return;
        this.turns.current.cancelled = true;
        this.child.stdin.write(
            JSON.stringify({ type: 'control_request', request_id: `interrupt-${Date.now()}`, request: { subtype: 'interrupt' } }) + '\n'
        );
    }

    close() {
        this.alive = false;
        this.child.stdin.end();
        this.child.kill();
        fs.rmSync(this.tempDirectory, { recursive: true, force: true });
    }

    _onEvent(event) {
        if (event.type === 'stream_event' && event.event?.type === 'content_block_delta' && event.event.delta?.type === 'text_delta') {
            this.turns.append(event.event.delta.text);
        } else if (event.type === 'result') {
            if (event.subtype === 'success' && !event.is_error) {
                if (typeof event.result === 'string' && event.result.trim() && event.result !== this.turns.current?.text) {
                    this.turns.replace(event.result);
                }
                this.turns.finish();
            } else if (this.turns.current?.cancelled) {
                this.turns.finish(true);
            } else {
                const message = (typeof event.result === 'string' && event.result) || (event.errors || []).join(' ') || 'Claude could not answer';
                this.turns.fail(
                    new Error(/log ?in|authenticat|credential/i.test(message) ? `${message} ${this.responder.provider.loginHint}` : message)
                );
            }
        }
    }

    _onExit(error) {
        if (!this.alive && !this.turns.current) return;
        this.alive = false;
        this.turns.fail(
            /log ?in|authenticat|credential/i.test(error.message) ? new Error(`${error.message} ${this.responder.provider.loginHint}`) : error
        );
    }
}

// One long-lived `codex app-server` thread per app session; unlike `codex exec` it streams answer deltas.
class CodexSession {
    constructor(responder, systemPrompt) {
        this.responder = responder;
        this.systemPrompt = systemPrompt || 'You are a helpful assistant.';
        this.tempDirectory = makeTempDirectory();
        this.turns = new TurnTracker(responder.label);
        this.requests = new Map();
        this.nextId = 0;
        this.alive = true;
        this.stderr = '';
        this.threadId = null;
        this.turnId = null;
        this.agentItems = new Map();

        const args = [
            'app-server',
            '--disable',
            'shell_tool',
            '--disable',
            'apps',
            '--disable',
            'hooks',
            '--disable',
            'multi_agent',
            '--disable',
            'remote_plugin',
            '-c',
            'web_search="disabled"',
            '-c',
            'shell_environment_policy.inherit="none"',
            '-c',
            'mcp_servers={}',
        ];
        this.child = spawnCli(responder.cliPath, args, 'codex');
        this.child.stderr.setEncoding('utf8');
        this.child.stderr.on('data', chunk => (this.stderr = (this.stderr + chunk).slice(-4000)));
        this.child.stdin.on('error', () => {});
        readJsonLines(this.child.stdout, message => this._onMessage(message));
        this.child.on('error', error => this._onExit(new Error(`Could not run codex: ${error.message}`)));
        this.child.on('close', code => this._onExit(new Error(`codex app-server exited with code ${code}`)));
        this.ready = this._start();
        this.ready.catch(() => {});
    }

    async _start() {
        await this._request('initialize', { clientInfo: { name: 'cheating-daddy', version: '1' } });
        this._send({ method: 'initialized' });
        const result = await this._request('thread/start', {
            cwd: this.tempDirectory,
            approvalPolicy: 'never',
            sandbox: 'read-only',
            ephemeral: true,
            model: this.responder.model || null,
            developerInstructions: `${this.systemPrompt}\n\nAnswer directly in your reply. Do not run commands, read files or use any tools.`,
        });
        this.threadId = result.thread.id;
    }

    async ask({ text, imageBase64, onText }) {
        await this.ready;
        if (!this.alive) throw new Error('Codex session ended');
        const input = [{ type: 'text', text }];
        if (imageBase64) {
            const imagePath = path.join(this.tempDirectory, `screen-${Date.now()}.jpg`);
            fs.writeFileSync(imagePath, Buffer.from(imageBase64, 'base64'), { mode: 0o600 });
            input.push({ type: 'localImage', path: imagePath });
        }
        this.agentItems = new Map();
        const pending = this.turns.begin(onText);
        try {
            const result = await this._request('turn/start', { threadId: this.threadId, input, effort: 'low' });
            this.turnId = result.turn?.id || this.turnId;
            if (this.turns.current?.cancelled) this.interrupt();
        } catch (error) {
            this.turns.fail(error);
        }
        return pending;
    }

    interrupt() {
        if (!this.turns.current || !this.alive) return;
        this.turns.current.cancelled = true;
        if (this.turnId) {
            this._request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
        }
    }

    close() {
        this.alive = false;
        this.child.stdin.end();
        this.child.kill();
        fs.rmSync(this.tempDirectory, { recursive: true, force: true });
    }

    _send(message) {
        this.child.stdin.write(JSON.stringify(message) + '\n');
    }

    _request(method, params) {
        if (!this.alive) return Promise.reject(new Error('Codex session ended'));
        const id = ++this.nextId;
        return new Promise((resolve, reject) => {
            this.requests.set(id, { resolve, reject });
            this._send({ method, id, params });
        });
    }

    _agentText() {
        return [...this.agentItems.values()].filter(Boolean).join('\n\n');
    }

    _onMessage(message) {
        if (message.id !== undefined && this.requests.has(message.id) && !message.method) {
            const { resolve, reject } = this.requests.get(message.id);
            this.requests.delete(message.id);
            if (message.error) reject(new Error(message.error.message || 'Codex request failed'));
            else resolve(message.result);
            return;
        }

        const params = message.params || {};
        switch (message.method) {
            case 'turn/started':
                this.turnId = params.turn?.id || this.turnId;
                break;
            case 'item/agentMessage/delta':
                this.agentItems.set(params.itemId, (this.agentItems.get(params.itemId) || '') + params.delta);
                this.turns.replace(this._agentText());
                break;
            case 'item/completed':
                if (params.item?.type === 'agentMessage' && typeof params.item.text === 'string') {
                    this.agentItems.set(params.item.id, params.item.text);
                    this.turns.replace(this._agentText());
                }
                break;
            case 'error':
                if (!params.willRetry) this.lastError = params.error?.message;
                break;
            case 'turn/completed': {
                const turn = params.turn || {};
                if (turn.status === 'completed') this.turns.finish();
                else if (turn.status === 'interrupted') this.turns.finish(true);
                else {
                    const errorMessage = turn.error?.message || this.lastError || 'Codex could not answer';
                    this.turns.fail(
                        new Error(
                            /log ?in|sign in|refresh|auth/i.test(errorMessage) ? `${errorMessage} ${this.responder.provider.loginHint}` : errorMessage
                        )
                    );
                }
                this.lastError = null;
                break;
            }
            default:
                if (message.method && message.id !== undefined) {
                    // The server asked us something (approvals); with tools disabled the safe answer is always no.
                    this._send({ id: message.id, result: { decision: 'decline' } });
                }
        }
    }

    _onExit(error) {
        if (!this.alive && !this.turns.current && !this.requests.size) return;
        this.alive = false;
        const lastLine = this.stderr.trim().split('\n').filter(Boolean).pop();
        const exitError = lastLine ? new Error(lastLine.replace(/\x1b\[[0-9;]*m/g, '')) : error;
        for (const { reject } of this.requests.values()) reject(exitError);
        this.requests.clear();
        this.turns.fail(exitError);
    }
}

class SubscriptionResponder {
    constructor(providerId, cliPath, model) {
        this.providerId = providerId;
        this.provider = PROVIDERS[providerId];
        this.cliPath = cliPath;
        this.model = model || this.provider.defaultModel;
        this.label = this.provider.label;
        this.systemPrompt = null;
        this.session = null;
        this.sessionHasContext = false;
        this.closed = false;
        this.backgroundWarmup = null;
        this.waitingForWarmup = null;
    }

    _openSession() {
        const Session = this.providerId === 'claude' ? ClaudeSession : CodexSession;
        this.session = new Session(this, this.systemPrompt);
        this.sessionHasContext = false;
        return this.session;
    }

    // Starts the CLI and runs one tiny turn so the first real question skips startup, connection setup and a cold cache.
    async prepare(systemPrompt) {
        this.systemPrompt = systemPrompt;
        const session = this._openSession();
        await session.ask({ text: WARMUP_PROMPT, onText: () => {} });
        const run = { stopped: false };
        const keepWarming = () => !run.stopped && !this.closed && this.session === session && session.alive;
        run.done = (async () => {
            for (let turn = 1; turn < this.provider.warmupTurns && keepWarming(); turn++) {
                await session.ask({ text: WARMUP_PROMPT, onText: () => {} });
            }
        })().catch(() => {});
        this.backgroundWarmup = run;
    }

    async respond({ systemPrompt, history, text, imageBase64, onText }) {
        if (this.closed) throw new Error('Session closed');
        if (this.backgroundWarmup) {
            const run = this.backgroundWarmup;
            this.backgroundWarmup = null;
            run.stopped = true;
            this.session?.interrupt();
            const waiting = { cancelled: false };
            this.waitingForWarmup = waiting;
            await run.done;
            this.waitingForWarmup = null;
            if (waiting.cancelled) return null;
        }
        if (!this.systemPrompt) this.systemPrompt = systemPrompt;
        if (!this.session || !this.session.alive) this._openSession();
        const prompt = this.sessionHasContext ? text : buildPrompt(history, text);
        const answer = await this.session.ask({ text: prompt, imageBase64, onText });
        this.sessionHasContext = true;
        return answer;
    }

    cancelCurrent() {
        if (this.waitingForWarmup) this.waitingForWarmup.cancelled = true;
        this.session?.interrupt();
    }

    cancelAll() {
        this.closed = true;
        this.session?.close();
        this.session = null;
    }
}

async function checkLogin(providerId, cliPath) {
    if (providerId === 'claude') {
        const { stdout } = await runCliCommand(cliPath, ['auth', 'status'], 'claude');
        try {
            if (JSON.parse(stdout).loggedIn) return;
        } catch {}
    } else {
        const { error, stdout, stderr } = await runCliCommand(cliPath, ['login', 'status'], 'codex');
        if (!error && /logged in/i.test(stdout + stderr)) return;
    }
    throw new Error(`${PROVIDERS[providerId].label} is not signed in. ${PROVIDERS[providerId].loginHint}`);
}

async function createSubscriptionResponder(providerId, model) {
    const provider = Object.hasOwn(PROVIDERS, providerId) ? PROVIDERS[providerId] : null;
    if (!provider) {
        throw new Error(`Unknown subscription provider: ${providerId}`);
    }

    const modelName = typeof model === 'string' ? model.trim() : '';
    if (!/^[\w.:/\[\]-]*$/.test(modelName)) {
        throw new Error(`Invalid model name: ${modelName}`);
    }

    const cliPath = findCli(provider.command);
    if (!cliPath) {
        throw new Error(`Could not find the ${provider.command} command. ${provider.installHint}`);
    }

    await checkLogin(providerId, cliPath);
    return new SubscriptionResponder(providerId, cliPath, modelName);
}

module.exports = {
    SUBSCRIPTION_PROVIDERS: PROVIDERS,
    createSubscriptionResponder,
};
