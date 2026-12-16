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
        installHint: 'Install Claude Code (https://claude.com/claude-code) and sign in with your Claude account.',
        loginHint: 'Run `claude` in a terminal and sign in with your Claude account.',
    },
    codex: {
        label: 'ChatGPT',
        command: 'codex',
        defaultModel: 'gpt-5.6-terra',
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

function spawnCli(cliPath, args, command) {
    return spawn(cliPath, args, {
        cwd: os.tmpdir(),
        env: getChildEnvironment(cliPath, command),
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

class SubscriptionResponder {
    constructor(providerId, cliPath, model) {
        this.providerId = providerId;
        this.provider = PROVIDERS[providerId];
        this.cliPath = cliPath;
        this.model = model || this.provider.defaultModel;
        this.label = this.provider.label;
        this.children = new Set();
        this.closed = false;
    }

    respond({ systemPrompt, history, text, imageBase64, onText }) {
        if (this.closed) return Promise.reject(new Error('Session closed'));
        const tempDirectory = makeTempDirectory();
        const run = this.providerId === 'claude' ? this._runClaude : this._runCodex;
        return run.call(this, { systemPrompt, history, text, imageBase64, onText, tempDirectory }).finally(() => {
            fs.rmSync(tempDirectory, { recursive: true, force: true });
        });
    }

    cancelAll() {
        this.closed = true;
        for (const child of this.children) {
            child.kill();
        }
        this.children.clear();
    }

    _track(child, reject) {
        this.children.add(child);
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`${this.label} did not answer within ${RESPONSE_TIMEOUT_MS / 1000} seconds`));
        }, RESPONSE_TIMEOUT_MS);
        child.on('close', () => {
            clearTimeout(timer);
            this.children.delete(child);
        });
        child.on('error', error => {
            clearTimeout(timer);
            this.children.delete(child);
            reject(new Error(`Could not run ${this.provider.command}: ${error.message}`));
        });
    }

    _runClaude({ systemPrompt, history, text, imageBase64, onText, tempDirectory }) {
        return new Promise((resolve, reject) => {
            const systemPromptPath = path.join(tempDirectory, 'system-prompt.txt');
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
            if (this.model) args.push('--model', this.model);

            const child = spawnCli(this.cliPath, args, this.provider.command);
            this._track(child, reject);

            let fullText = '';
            let result = null;
            let stderr = '';
            child.stderr.setEncoding('utf8');
            child.stderr.on('data', chunk => (stderr += chunk));

            readJsonLines(child.stdout, event => {
                if (event.type === 'stream_event' && event.event?.type === 'content_block_delta' && event.event.delta?.type === 'text_delta') {
                    fullText += event.event.delta.text;
                    onText(fullText);
                } else if (event.type === 'result') {
                    result = event;
                }
            });

            child.on('close', code => {
                if (result && !result.is_error && result.subtype === 'success') {
                    const finalText = typeof result.result === 'string' && result.result.trim() ? result.result : fullText;
                    if (finalText !== fullText) onText(finalText);
                    resolve(finalText);
                    return;
                }
                const message = (result && typeof result.result === 'string' && result.result) || stderr.trim() || `claude exited with code ${code}`;
                reject(new Error(/log ?in|authenticat|credential/i.test(message) ? `${message} ${this.provider.loginHint}` : message));
            });

            const content = [];
            if (imageBase64) {
                content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } });
            }
            content.push({ type: 'text', text: buildPrompt(history, text) });
            child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
        });
    }

    _runCodex({ systemPrompt, history, text, imageBase64, onText, tempDirectory }) {
        return new Promise((resolve, reject) => {
            const args = [
                'exec',
                '--json',
                '--ephemeral',
                '--skip-git-repo-check',
                '--ignore-user-config',
                '--ignore-rules',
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
                '--sandbox',
                'read-only',
                '-C',
                tempDirectory,
                '-c',
                'model_reasoning_effort="low"',
            ];
            if (this.model) args.push('-m', this.model);
            if (imageBase64) {
                const imagePath = path.join(tempDirectory, 'screen.jpg');
                fs.writeFileSync(imagePath, Buffer.from(imageBase64, 'base64'));
                args.push(`--image=${imagePath}`);
            }
            args.push('-');

            const child = spawnCli(this.cliPath, args, this.provider.command);
            this._track(child, reject);

            let fullText = '';
            let failure = '';
            let stderr = '';
            child.stderr.setEncoding('utf8');
            child.stderr.on('data', chunk => (stderr += chunk));

            readJsonLines(child.stdout, event => {
                if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text) {
                    fullText = event.item.text;
                    onText(fullText);
                } else if (event.type === 'turn.failed') {
                    failure = event.error?.message || 'Codex turn failed';
                } else if (event.type === 'error' && !failure) {
                    failure = event.message || '';
                }
            });

            child.on('close', code => {
                if (!failure && code === 0 && fullText.trim()) {
                    resolve(fullText);
                    return;
                }
                const lastStderrLine = stderr.trim().split('\n').filter(Boolean).pop() || '';
                const message = failure || lastStderrLine || `codex exited with code ${code}`;
                reject(new Error(/log ?in|sign in|refresh|auth/i.test(message) ? `${message} ${this.provider.loginHint}` : message));
            });

            const instructions = [
                systemPrompt || 'You are a helpful assistant.',
                'Answer directly in your reply. Do not run commands, read files or use any tools.',
            ].join('\n\n');
            child.stdin.end(`<instructions>\n${instructions}\n</instructions>\n\n${buildPrompt(history, text)}\n`);
        });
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
