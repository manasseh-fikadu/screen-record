const { getSystemPrompt } = require('./prompts');
const { sendToRenderer, saveConversationTurn, saveScreenAnalysis } = require('./gemini');

const REQUEST_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_TEXT_LENGTH = 50_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_HISTORY_MESSAGES = 12;
// Reasoning models (Kimi, DeepSeek) spend part of this budget thinking before they answer.
const MAX_OUTPUT_TOKENS = 4096;

let isActive = false;
let config = null;
let currentSystemPrompt = null;
let conversationHistory = [];
let requestQueue = Promise.resolve();
let activeController = null;
let sessionGeneration = 0;

function isLoopbackHost(hostname) {
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function normalizeBaseUrl(value) {
    if (typeof value !== 'string' || value.length > 500) return null;
    let url;
    try {
        url = new URL(value.trim());
    } catch {
        return null;
    }
    if (url.username || url.password) return null;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) return null;
    return url.toString().replace(/\/+$/, '');
}

function isValidModel(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 200 && /^[\w.:/@+-]+$/.test(value);
}

function enqueueRequest(task) {
    const queued = requestQueue.then(task, task);
    requestQueue = queued.catch(() => {});
    return queued;
}

async function readErrorDetail(response) {
    const body = await response.text().catch(() => '');
    try {
        const parsed = JSON.parse(body);
        return parsed.error?.message || parsed.message || body.slice(0, 300);
    } catch {
        return body.slice(0, 300);
    }
}

async function streamChatCompletion(messages, generation) {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
        const response = await fetch(`${config.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                model: config.model,
                messages,
                stream: true,
                max_tokens: MAX_OUTPUT_TOKENS,
            }),
            signal: controller.signal,
        });

        if (!response.ok) {
            throw new Error(`${response.status}: ${await readErrorDetail(response)}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullText = '';
        let isFirst = true;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (generation !== sessionGeneration) {
                controller.abort();
                break;
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const data = trimmed.slice(5).trim();
                if (data === '[DONE]') continue;
                let event;
                try {
                    event = JSON.parse(data);
                } catch {
                    continue;
                }
                if (event.error) throw new Error(event.error.message || 'Provider returned an error.');
                const token = event.choices?.[0]?.delta?.content;
                if (token) {
                    fullText += token;
                    sendToRenderer(isFirst ? 'new-response' : 'update-response', fullText);
                    isFirst = false;
                }
            }
        }

        return fullText.trim();
    } catch (error) {
        if (error.name === 'AbortError') {
            throw new Error(generation === sessionGeneration ? 'Request timed out. Please try again.' : 'Session was closed.');
        }
        throw error;
    } finally {
        clearTimeout(timer);
        if (activeController === controller) activeController = null;
    }
}

async function generateResponse(text, imageBase64 = null) {
    if (!isActive) return { success: false, error: 'No active API session.' };
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT_LENGTH) {
        return { success: false, error: 'Invalid text message.' };
    }

    const generation = sessionGeneration;
    return enqueueRequest(async () => {
        if (!isActive || generation !== sessionGeneration) return { success: false, error: 'Session was closed.' };
        const cleanText = text.trim();
        const isImage = Boolean(imageBase64);
        sendToRenderer('update-status', isImage ? `Analyzing screen with ${config.model}...` : `Thinking with ${config.model}...`);

        const userContent = isImage
            ? [
                  { type: 'text', text: cleanText },
                  { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
              ]
            : cleanText;

        const messages = [
            { role: 'system', content: currentSystemPrompt || 'You are a helpful assistant.' },
            ...conversationHistory,
            { role: 'user', content: userContent },
        ];

        try {
            const response = await streamChatCompletion(messages, generation);
            if (!response) throw new Error('The model returned an empty answer.');
            conversationHistory.push({ role: 'user', content: cleanText });
            conversationHistory.push({ role: 'assistant', content: response });
            conversationHistory = conversationHistory.slice(-MAX_HISTORY_MESSAGES);
            if (isImage) saveScreenAnalysis(cleanText, response, config.model);
            else saveConversationTurn(cleanText, response);
            sendToRenderer('update-status', `${config.model} ready - Listening...`);
            return { success: true, text: response, model: config.model };
        } catch (error) {
            console.error('[OpenAICompat] Request failed:', error.message);
            sendToRenderer('update-status', `API error: ${error.message}`);
            return { success: false, error: error.message };
        }
    });
}

async function initializeOpenAICompatSession({ baseUrl, apiKey, model }, whisperModel, profile, customPrompt) {
    isActive = false;
    sessionGeneration++;

    const normalizedUrl = normalizeBaseUrl(baseUrl);
    if (!normalizedUrl || !isValidModel(model) || typeof apiKey !== 'string' || !apiKey.trim()) {
        sendToRenderer('update-status', 'Set a valid base URL, model and API key first.');
        return false;
    }

    config = { baseUrl: normalizedUrl, apiKey: apiKey.trim(), model };
    // Opens the keep-alive connection now so the first question skips the DNS and TLS handshake.
    fetch(`${normalizedUrl}/models`, { headers: { Authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(10000) })
        .then(response => response.body?.cancel())
        .catch(() => {});
    currentSystemPrompt = getSystemPrompt(profile, customPrompt, false);
    conversationHistory = [];

    const localAi = require('./localai');
    const transcriptionReady = await localAi.initializeTranscriptionSession(whisperModel, profile, customPrompt, sendOpenAICompatText, model);
    if (!transcriptionReady) return false;

    isActive = true;
    return true;
}

async function sendOpenAICompatText(text) {
    return generateResponse(text);
}

async function sendOpenAICompatImage(base64Data, prompt) {
    if (typeof base64Data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(base64Data)) {
        return { success: false, error: 'Invalid image data.' };
    }
    const byteLength = Math.floor((base64Data.length * 3) / 4);
    if (byteLength < 1000 || byteLength > MAX_IMAGE_BYTES) {
        return { success: false, error: 'Image size is invalid.' };
    }
    return generateResponse(prompt || 'Analyze this screenshot and provide the most useful concise response.', base64Data);
}

function closeOpenAICompatSession() {
    isActive = false;
    sessionGeneration++;
    config = null;
    currentSystemPrompt = null;
    conversationHistory = [];
    if (activeController) activeController.abort();
    require('./localai').closeLocalSession();
}

module.exports = {
    closeOpenAICompatSession,
    initializeOpenAICompatSession,
    normalizeBaseUrl,
    isValidModel,
    sendOpenAICompatImage,
    sendOpenAICompatText,
};
