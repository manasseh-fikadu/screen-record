const fs = require('fs');
const os = require('os');
const path = require('path');
const { getSystemPrompt } = require('./prompts');
const { sendToRenderer, initializeNewSession, saveConversationTurn } = require('./gemini');
const {
    ensureNativeBinary,
    ensureLlamaModel,
    ensureWhisperModel,
    getAvailablePort,
    getModelsDirectory,
    isNativeRuntimeSupported,
    startNativeServer,
    stopNativeServer,
    waitForServer,
} = require('./native-ai-runtime');
const { createSubscriptionResponder } = require('./subscription-ai');

let responder = null;
let responseQueue = Promise.resolve();
let sessionGeneration = 0;
let transcriptionResponseHandler = null;
let llamaProcess = null;
let llamaBaseUrl = null;
let llamaModel = null;
let whisperProcess = null;
let whisperBaseUrl = null;
let localConversationHistory = [];
let currentSystemPrompt = null;
let isLocalActive = false;
let initializationController = null;
let llamaCacheSnapshot = new Set();

let isSpeaking = false;
let speechBuffers = [];
let silenceFrameCount = 0;
let speechFrameCount = 0;

// Frames are 100 ms. Answering after 0.5 s of silence (not 1.5 s) is what makes replies feel instant; when the speaker
// resumes within CONTINUATION_WINDOW_MS while that answer is still in progress, it is cancelled and the audio re-transcribed whole.
const VAD = { energyThreshold: 0.02, speechFramesRequired: 2, silenceFramesRequired: 5, preRollFrames: 3 };
const CONTINUATION_WINDOW_MS = 1500;

let preRollBuffers = [];
let lastUtterance = null;
let pendingReplaceSlot = false;
let utteranceCounter = 0;
let activeAnswer = null;
let resampleRemainder = Buffer.alloc(0);

function resample24kTo16k(inputBuffer) {
    const combined = Buffer.concat([resampleRemainder, inputBuffer]);
    const inputSamples = Math.floor(combined.length / 2);
    const outputSamples = Math.floor((inputSamples * 2) / 3);
    const outputBuffer = Buffer.alloc(outputSamples * 2);

    for (let i = 0; i < outputSamples; i++) {
        const sourcePosition = (i * 3) / 2;
        const sourceIndex = Math.floor(sourcePosition);
        const fraction = sourcePosition - sourceIndex;
        const firstSample = combined.readInt16LE(sourceIndex * 2);
        const secondSample = sourceIndex + 1 < inputSamples ? combined.readInt16LE((sourceIndex + 1) * 2) : firstSample;
        const interpolated = Math.round(firstSample + fraction * (secondSample - firstSample));
        outputBuffer.writeInt16LE(Math.max(-32768, Math.min(32767, interpolated)), i * 2);
    }

    const consumedInputSamples = Math.ceil((outputSamples * 3) / 2);
    const remainderStart = consumedInputSamples * 2;
    resampleRemainder = remainderStart < combined.length ? combined.slice(remainderStart) : Buffer.alloc(0);

    return outputBuffer;
}

function calculateRms(pcm16Buffer) {
    const samples = pcm16Buffer.length / 2;
    if (samples === 0) return 0;

    let sumSquares = 0;
    for (let i = 0; i < samples; i++) {
        const sample = pcm16Buffer.readInt16LE(i * 2) / 32768;
        sumSquares += sample * sample;
    }

    return Math.sqrt(sumSquares / samples);
}

function processVad(pcm16kBuffer) {
    const frame = Buffer.from(pcm16kBuffer);
    const isVoice = calculateRms(frame) > VAD.energyThreshold;

    if (isSpeaking) {
        speechBuffers.push(frame);
        silenceFrameCount = isVoice ? 0 : silenceFrameCount + 1;
        if (silenceFrameCount >= VAD.silenceFramesRequired) {
            endUtterance();
        }
        return;
    }

    preRollBuffers.push(frame);
    if (preRollBuffers.length > VAD.preRollFrames) {
        preRollBuffers.shift();
    }
    speechFrameCount = isVoice ? speechFrameCount + 1 : 0;
    if (speechFrameCount >= VAD.speechFramesRequired) {
        startUtterance();
    }
}

function startUtterance() {
    isSpeaking = true;
    silenceFrameCount = 0;
    speechFrameCount = 0;

    const previous = lastUtterance;
    if (previous && !previous.superseded && !previous.answered && Date.now() - previous.endedAt <= CONTINUATION_WINDOW_MS) {
        previous.superseded = true;
        pendingReplaceSlot = previous.emitted || previous.replaceSlot;
        if (activeAnswer?.utterance === previous) {
            activeAnswer.cancel();
        }
        speechBuffers = [previous.audio, ...preRollBuffers];
        console.log('[LocalAI] Speech resumed, merging with the previous utterance');
    } else {
        pendingReplaceSlot = false;
        speechBuffers = [...preRollBuffers];
        console.log('[LocalAI] Speech started');
    }
    preRollBuffers = [];
    sendToRenderer('update-status', 'Listening... (speech detected)');
}

function endUtterance() {
    isSpeaking = false;
    silenceFrameCount = 0;
    const utterance = {
        id: ++utteranceCounter,
        audio: Buffer.concat(speechBuffers),
        endedAt: Date.now(),
        superseded: false,
        emitted: false,
        answered: false,
        replaceSlot: pendingReplaceSlot,
    };
    speechBuffers = [];
    pendingReplaceSlot = false;
    lastUtterance = utterance;
    console.log('[LocalAI] Speech ended, accumulated', utterance.audio.length, 'bytes');
    sendToRenderer('update-status', 'Transcribing...');
    handleSpeechEnd(utterance);
}

function createWavBuffer(pcm16Buffer) {
    const header = Buffer.alloc(44);
    const byteRate = 16000 * 2;

    header.write('RIFF', 0);
    header.writeUInt32LE(36 + pcm16Buffer.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm16Buffer.length, 40);

    return Buffer.concat([header, pcm16Buffer]);
}

async function transcribeAudio(pcm16kBuffer) {
    if (!whisperBaseUrl) {
        throw new Error('Whisper server is not running');
    }

    const wavBuffer = createWavBuffer(pcm16kBuffer);
    const formData = new FormData();
    formData.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'speech.wav');
    formData.append('response_format', 'json');
    formData.append('temperature', '0.0');
    // No temperature fallback: on unclear audio whisper would otherwise re-decode the clip up to five times.
    formData.append('temperature_inc', '0.0');
    formData.append('language', 'en');

    const response = await fetch(`${whisperBaseUrl}/inference`, {
        method: 'POST',
        body: formData,
    });

    if (!response.ok) {
        throw new Error(`Whisper server returned HTTP ${response.status}`);
    }

    const result = await response.json();
    const text = result.text?.trim() || '';
    console.log('[LocalAI] Transcription:', text);
    return text;
}

async function handleSpeechEnd(utterance) {
    if (!isLocalActive || utterance.superseded) return;

    if (utterance.audio.length < 16000) {
        console.log('[LocalAI] Audio too short, skipping');
        sendToRenderer('update-status', 'Listening...');
        return;
    }

    let transcription;
    try {
        transcription = await transcribeAudio(utterance.audio);
    } catch (error) {
        console.error('[LocalAI] Transcription error:', error);
        if (isLocalActive && !utterance.superseded) sendToRenderer('update-status', 'Transcription error: ' + error.message);
        return;
    }
    utterance.transcribedAt = Date.now();
    if (utterance.superseded) return;

    // Whisper labels non-speech as "[BLANK_AUDIO]", "(music)" and similar.
    if (!transcription || transcription.length < 2 || /^[[(][^\])]*[\])]$/.test(transcription)) {
        console.log('[LocalAI] Empty transcription, skipping');
        if (isLocalActive) sendToRenderer('update-status', 'Listening...');
        return;
    }

    if (transcriptionResponseHandler) {
        sendToRenderer('update-status', 'Generating response...');
        await Promise.resolve(transcriptionResponseHandler(transcription)).catch(error => console.error('[LocalAI] Response error:', error));
        utterance.answered = true;
        return;
    }

    await answer(transcription, null, utterance).catch(() => {});
}

function warmUpWhisper() {
    transcribeAudio(Buffer.alloc(16000)).catch(error => console.warn('[LocalAI] Whisper warm-up failed:', error.message));
}

async function readStreamingResponse(response, onText) {
    const decoder = new TextDecoder();
    let pendingText = '';
    let fullText = '';

    for await (const chunk of response.body) {
        pendingText += decoder.decode(chunk, { stream: true });
        const lines = pendingText.split('\n');
        pendingText = lines.pop() || '';

        for (const line of lines) {
            if (!line.startsWith('data: ')) continue;

            const data = line.slice(6).trim();
            if (!data || data === '[DONE]') continue;

            const event = JSON.parse(data);
            const token = event.choices?.[0]?.delta?.content || '';
            if (!token) continue;

            fullText += token;
            onText(fullText);
        }
    }

    return fullText;
}

async function requestLlama(messages, onText, signal) {
    if (!llamaBaseUrl) {
        throw new Error('Llama server is not running');
    }

    const response = await fetch(`${llamaBaseUrl}/v1/chat/completions`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: 'local',
            messages,
            stream: true,
            max_tokens: 2048,
            chat_template_kwargs: {
                enable_thinking: false,
            },
        }),
    });

    if (!response.ok || !response.body) {
        const errorText = await response.text();
        throw new Error(`Llama server returned HTTP ${response.status}: ${errorText}`);
    }

    return readStreamingResponse(response, onText);
}

function getProviderLabel() {
    return responder ? responder.label : 'Local AI';
}

function generateResponse(text, imageBase64, onText, signal) {
    const earlierMessages = localConversationHistory.slice(0, -1);

    if (responder) {
        return responder.respond({ systemPrompt: currentSystemPrompt, history: earlierMessages, text, imageBase64, onText });
    }

    const userMessage = imageBase64
        ? {
              role: 'user',
              content: [
                  { type: 'text', text },
                  { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
              ],
          }
        : { role: 'user', content: text };
    const messages = [{ role: 'system', content: currentSystemPrompt || 'You are a helpful assistant.' }, ...earlierMessages, userMessage];
    return requestLlama(messages, onText, signal).catch(error => {
        if (signal.aborted) return null;
        throw error;
    });
}

function logLatency(label, utterance, requestedAt, firstTokenAt, doneAt) {
    const parts = [];
    if (utterance?.transcribedAt) {
        parts.push(`transcription ${utterance.transcribedAt - utterance.endedAt} ms`);
    }
    parts.push(`first token ${firstTokenAt ? `${firstTokenAt - requestedAt} ms` : 'none'}`);
    if (utterance && firstTokenAt) {
        parts.push(`end of speech to first token ${firstTokenAt - utterance.endedAt} ms`);
    }
    parts.push(`full answer ${doneAt - requestedAt} ms`);
    console.log(`[Latency] ${label}: ${parts.join(', ')}`);
}

// Answers run one at a time so two streamed responses never write into the same response slot.
function answer(text, imageBase64 = null, utterance = null) {
    const generation = sessionGeneration;
    const run = responseQueue.then(() => answerNow(text.trim(), imageBase64, generation, utterance));
    responseQueue = run.catch(() => {});
    return run;
}

async function answerNow(text, imageBase64, generation, utterance) {
    if (!isLocalActive || generation !== sessionGeneration) {
        throw new Error('No active session');
    }
    if (utterance?.superseded) {
        return null;
    }
    const isCurrent = () => isLocalActive && generation === sessionGeneration && !utterance?.superseded;

    const userEntry = { role: 'user', content: text };
    localConversationHistory.push(userEntry);
    if (localConversationHistory.length > 20) {
        localConversationHistory = localConversationHistory.slice(-20);
    }

    const label = getProviderLabel();
    const abortController = new AbortController();
    const thisAnswer = {
        utterance,
        cancel: () => {
            abortController.abort();
            responder?.cancelCurrent();
        },
    };
    activeAnswer = thisAnswer;
    const requestedAt = Date.now();
    let firstTokenAt = 0;

    try {
        sendToRenderer('update-status', imageBase64 ? 'Analyzing image...' : 'Generating response...');

        let isFirst = true;
        const fullText = await generateResponse(
            text,
            imageBase64,
            partial => {
                if (!isCurrent()) return;
                if (!firstTokenAt) firstTokenAt = Date.now();
                const replacePrevious = isFirst && utterance?.replaceSlot;
                sendToRenderer(isFirst && !replacePrevious ? 'new-response' : 'update-response', partial);
                if (utterance) utterance.emitted = true;
                isFirst = false;
            },
            abortController.signal
        );

        if (fullText === null || !isCurrent()) {
            localConversationHistory = localConversationHistory.filter(entry => entry !== userEntry);
            console.log(`[LocalAI] ${label} answer cancelled`);
            return null;
        }

        logLatency(label, utterance, requestedAt, firstTokenAt, Date.now());
        if (utterance) utterance.answered = true;

        if (fullText.trim()) {
            localConversationHistory.push({ role: 'assistant', content: fullText.trim() });
            saveConversationTurn(text, fullText);
        }

        sendToRenderer('update-status', 'Listening...');
        return fullText;
    } catch (error) {
        if (!isCurrent()) {
            localConversationHistory = localConversationHistory.filter(entry => entry !== userEntry);
            return null;
        }
        console.error(`[LocalAI] ${label} error:`, error);
        sendToRenderer('update-status', `${label} error: ${error.message}`);
        error.reported = true;
        throw error;
    } finally {
        if (activeAnswer === thisAnswer) activeAnswer = null;
    }
}

function formatDownloadStatus(label, progress) {
    if (!progress.expectedBytes) {
        return `Downloading ${label}...`;
    }

    const percentage = Math.floor((progress.downloadedBytes / progress.expectedBytes) * 100);
    return `Downloading ${label}... ${percentage}%`;
}

function sendDownloadProgress(label, progress = null) {
    const percentage = progress?.expectedBytes ? Math.min(100, Math.floor((progress.downloadedBytes / progress.expectedBytes) * 100)) : null;
    sendToRenderer('local-ai-download-progress', {
        active: true,
        label,
        percentage,
    });
}

function getDirectoryEntries(directoryPath) {
    if (!fs.existsSync(directoryPath)) {
        return new Set();
    }

    const entries = new Set();
    const visit = currentPath => {
        for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
            const entryPath = path.join(currentPath, entry.name);
            entries.add(entryPath);
            if (entry.isDirectory()) {
                visit(entryPath);
            }
        }
    };

    visit(directoryPath);
    return entries;
}

function removeNewLlamaCacheEntries() {
    const cacheDirectory = path.join(getModelsDirectory(), 'llama');
    const currentEntries = Array.from(getDirectoryEntries(cacheDirectory));
    currentEntries.sort((first, second) => second.length - first.length);

    for (const entryPath of currentEntries) {
        if (!llamaCacheSnapshot.has(entryPath)) {
            fs.rmSync(entryPath, { recursive: true, force: true });
        }
    }
}

const binaryProgress = label => progress => {
    sendToRenderer('update-status', formatDownloadStatus(label, progress));
    sendDownloadProgress(label, progress);
};

async function prepareWhisperFiles(whisperModel, signal) {
    sendDownloadProgress('Checking Whisper runner');
    const whisperBinaryPath = await ensureNativeBinary('whisper', binaryProgress('Whisper runner'), signal);

    let whisperModelPath;
    sendToRenderer('whisper-downloading', true);
    try {
        sendDownloadProgress('Checking Whisper model');
        whisperModelPath = await ensureWhisperModel(whisperModel, binaryProgress('Whisper model'), signal);
    } finally {
        sendToRenderer('whisper-downloading', false);
    }

    return { whisperBinaryPath, whisperModelPath };
}

async function prepareNativeFiles(llamaModelReference, whisperModel, signal) {
    sendDownloadProgress('Checking Llama runner');
    const llamaBinaryPath = await ensureNativeBinary('llama', binaryProgress('Llama runner'), signal);

    const { whisperBinaryPath, whisperModelPath } = await prepareWhisperFiles(whisperModel, signal);

    sendDownloadProgress('Checking language model');
    const llamaFiles = await ensureLlamaModel(llamaModelReference, binaryProgress('Language model'), binaryProgress('Vision model'), signal);
    return {
        llamaBinaryPath,
        whisperBinaryPath,
        whisperModelPath,
        llamaModelPath: llamaFiles.modelPath,
        projectorPath: llamaFiles.projectorPath,
    };
}

function validatePreparedNativeFiles(nativeFiles) {
    const requiredFiles = [
        ['Llama runner', nativeFiles.llamaBinaryPath],
        ['Whisper runner', nativeFiles.whisperBinaryPath],
        ['Whisper model', nativeFiles.whisperModelPath],
        ['Language model', nativeFiles.llamaModelPath],
        ['Vision model', nativeFiles.projectorPath],
    ];

    for (const [label, filePath] of requiredFiles) {
        if (!filePath || !fs.existsSync(filePath)) {
            throw new Error(`${label} path is invalid: ${filePath}`);
        }
    }
}

async function startWhisperServer(executablePath, modelPath) {
    const port = await getAvailablePort();
    whisperBaseUrl = `http://127.0.0.1:${port}`;
    whisperProcess = startNativeServer({
        executablePath,
        arguments: ['-m', modelPath, '--host', '127.0.0.1', '--port', String(port), '-t', String(Math.min(8, Math.max(4, os.cpus().length - 2)))],
        name: 'Whisper',
    });

    await waitForServer(`${whisperBaseUrl}/`, whisperProcess, 120000);
    warmUpWhisper();
}

async function startLlamaServer(executablePath, modelPath, projectorPath) {
    if (!modelPath || !fs.existsSync(modelPath)) {
        throw new Error(`Language model path is invalid: ${modelPath}`);
    }
    if (!projectorPath || !fs.existsSync(projectorPath)) {
        throw new Error(`Vision model path is invalid: ${projectorPath}`);
    }

    const port = await getAvailablePort();
    const argumentsList = [
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--alias',
        'local',
        '-c',
        '8192',
        '-m',
        modelPath,
        '--mmproj',
        projectorPath,
    ];

    if (process.platform === 'darwin') {
        argumentsList.push('-ngl', '99');
    }

    llamaBaseUrl = `http://127.0.0.1:${port}`;
    llamaProcess = startNativeServer({
        executablePath,
        arguments: argumentsList,
        name: 'Llama',
    });

    await waitForServer(`${llamaBaseUrl}/health`, llamaProcess, 30 * 60 * 1000);
}

async function initializeLocalSession(model, whisperModel, profile, customPrompt) {
    console.log('[LocalAI] Initializing native local session:', { model, whisperModel, profile });
    sendToRenderer('session-initializing', true);

    try {
        closeLocalSession();
        initializationController = new AbortController();
        llamaCacheSnapshot = getDirectoryEntries(path.join(getModelsDirectory(), 'llama'));
        currentSystemPrompt = getSystemPrompt(profile, customPrompt, false);
        llamaModel = model;

        const nativeFiles = await prepareNativeFiles(model, whisperModel, initializationController.signal);
        validatePreparedNativeFiles(nativeFiles);

        sendToRenderer('update-status', 'Starting Whisper...');
        sendDownloadProgress('Starting Whisper');
        await startWhisperServer(nativeFiles.whisperBinaryPath, nativeFiles.whisperModelPath);

        sendToRenderer('update-status', 'Loading local language model...');
        sendDownloadProgress('Loading language model');
        await startLlamaServer(nativeFiles.llamaBinaryPath, nativeFiles.llamaModelPath, nativeFiles.projectorPath);

        resetSpeechState();
        localConversationHistory = [];

        initializeNewSession(profile, customPrompt);
        isLocalActive = true;
        initializationController = null;
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', 'Local AI ready - Listening...');
        console.log('[LocalAI] Native session initialized successfully');
        return { success: true };
    } catch (error) {
        const wasCancelled = error.name === 'AbortError' || initializationController?.signal.aborted;
        if (wasCancelled) {
            console.log('[LocalAI] Initialization cancelled');
        } else {
            console.error('[LocalAI] Initialization error:', error);
        }
        closeLocalSession();
        if (wasCancelled) {
            removeNewLlamaCacheEntries();
        }
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', wasCancelled ? 'Local AI download cancelled' : 'Local AI error: ' + error.message);
        return { success: false, cancelled: wasCancelled, error: wasCancelled ? 'Local AI download cancelled' : error.message };
    }
}

async function initializeSubscriptionSession(provider, model, whisperModel, profile, customPrompt) {
    console.log('[LocalAI] Initializing subscription session:', { provider, model, whisperModel, profile });
    sendToRenderer('session-initializing', true);

    try {
        closeLocalSession();
        initializationController = new AbortController();
        llamaCacheSnapshot = getDirectoryEntries(path.join(getModelsDirectory(), 'llama'));
        const subscriptionResponder = await createSubscriptionResponder(provider, model);
        responder = subscriptionResponder;
        currentSystemPrompt = getSystemPrompt(profile, customPrompt, false);
        sendToRenderer('update-status', `Warming up ${subscriptionResponder.label}...`);
        const warmUp = subscriptionResponder.prepare(currentSystemPrompt);
        warmUp.catch(() => {});

        let transcriptionAvailable = false;
        if (isNativeRuntimeSupported()) {
            const whisperFiles = await prepareWhisperFiles(whisperModel, initializationController.signal);
            sendToRenderer('update-status', 'Starting Whisper...');
            sendDownloadProgress('Starting Whisper');
            await startWhisperServer(whisperFiles.whisperBinaryPath, whisperFiles.whisperModelPath);
            transcriptionAvailable = true;
        } else {
            console.log(`[LocalAI] No Whisper runner for ${process.platform}/${process.arch}; speech will not be transcribed`);
        }

        const warmUpStartedAt = Date.now();
        await warmUp;
        console.log(`[LocalAI] ${subscriptionResponder.label} warmed up (${Date.now() - warmUpStartedAt} ms after Whisper was ready)`);

        resetSpeechState();
        localConversationHistory = [];

        initializeNewSession(profile, customPrompt);
        isLocalActive = true;
        initializationController = null;
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer(
            'update-status',
            transcriptionAvailable
                ? `${responder.label} ready - Listening...`
                : `${responder.label} ready - speech transcription is not available on this platform, type or use Analyze Screen`
        );
        return { success: true, transcription: transcriptionAvailable, label: responder.label };
    } catch (error) {
        const wasCancelled = error.name === 'AbortError' || initializationController?.signal.aborted;
        console.error('[LocalAI] Subscription initialization error:', error);
        closeLocalSession();
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        const message = wasCancelled ? 'Download cancelled' : error.message;
        sendToRenderer('update-status', 'Error: ' + message);
        return { success: false, cancelled: wasCancelled, error: message };
    }
}

async function initializeTranscriptionSession(whisperModel, profile, customPrompt, responseHandler, providerLabel = 'AI') {
    if (typeof responseHandler !== 'function') {
        throw new TypeError('A transcription response handler is required.');
    }

    sendToRenderer('session-initializing', true);

    try {
        closeLocalSession();
        initializationController = new AbortController();
        llamaCacheSnapshot = getDirectoryEntries(path.join(getModelsDirectory(), 'llama'));
        const whisperFiles = await prepareWhisperFiles(whisperModel, initializationController.signal);
        sendToRenderer('update-status', 'Starting Whisper...');
        sendDownloadProgress('Starting Whisper');
        await startWhisperServer(whisperFiles.whisperBinaryPath, whisperFiles.whisperModelPath);

        resetSpeechState();
        transcriptionResponseHandler = responseHandler;
        initializeNewSession(profile, customPrompt);
        isLocalActive = true;
        initializationController = null;
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', `${providerLabel} ready - Listening...`);
        return true;
    } catch (error) {
        const wasCancelled = error.name === 'AbortError' || initializationController?.signal.aborted;
        if (!wasCancelled) console.error(`[${providerLabel}] Transcription initialization error:`, error);
        closeLocalSession();
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', wasCancelled ? 'Whisper download cancelled' : `${providerLabel} error: ${error.message}`);
        return false;
    }
}

function resetSpeechState() {
    isSpeaking = false;
    speechBuffers = [];
    silenceFrameCount = 0;
    speechFrameCount = 0;
    resampleRemainder = Buffer.alloc(0);
    preRollBuffers = [];
    lastUtterance = null;
    pendingReplaceSlot = false;
    activeAnswer = null;
}

function processLocalAudio(monoChunk24k) {
    if (!isLocalActive || !whisperBaseUrl) return;

    const pcm16k = resample24kTo16k(monoChunk24k);
    if (pcm16k.length > 0) {
        processVad(pcm16k);
    }
}

function closeLocalSession() {
    isLocalActive = false;
    sessionGeneration += 1;
    initializationController?.abort();
    initializationController = null;
    responder?.cancelAll();
    responder = null;
    transcriptionResponseHandler = null;
    stopNativeServer(llamaProcess);
    stopNativeServer(whisperProcess);
    llamaProcess = null;
    whisperProcess = null;
    llamaBaseUrl = null;
    whisperBaseUrl = null;
    llamaModel = null;
    resetSpeechState();
    localConversationHistory = [];
    currentSystemPrompt = null;
}

async function cancelLocalInitialization() {
    if (!initializationController) {
        return false;
    }

    initializationController.abort();
    stopNativeServer(llamaProcess);
    stopNativeServer(whisperProcess);
    await new Promise(resolve => setTimeout(resolve, 300));
    removeNewLlamaCacheEntries();
    sendToRenderer('local-ai-download-progress', { active: false });
    sendToRenderer('session-initializing', false);
    return true;
}

function isLocalSessionActive() {
    return isLocalActive;
}

function hasResponder() {
    return isLocalActive && Boolean(responder || llamaProcess);
}

async function sendLocalText(text) {
    if (!hasResponder()) {
        return { success: false, error: 'No active local session' };
    }

    try {
        await answer(text);
        return { success: true, answered: true };
    } catch (error) {
        return { success: false, error: error.message, reported: Boolean(error.reported) };
    }
}

async function sendLocalImage(base64Data, prompt) {
    if (!hasResponder()) {
        return { success: false, error: 'No active local session' };
    }

    const model = responder ? `${responder.label} ${responder.model || 'default'}` : llamaModel;
    try {
        const text = await answer(prompt, base64Data);
        return { success: true, text, model };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

module.exports = {
    initializeSubscriptionSession,
    initializeTranscriptionSession,
    initializeLocalSession,
    cancelLocalInitialization,
    processLocalAudio,
    closeLocalSession,
    isLocalSessionActive,
    sendLocalText,
    sendLocalImage,
};
