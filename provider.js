import { gzipSync, gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';

const ENDPOINTS = {
  streaming: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
  streamingWithContext: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async',
  nostream: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream',
};
const RESOURCE = 'volc.seedasr.sauc.duration';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const FINAL_TIMEOUT_MS = 14000;
const NOSTREAM_SEGMENT_SILENCE_MS = 4500;
const MAX_CONTEXT_MESSAGES = 4;
const MAX_CONTEXT_CHARS = 600;
const MAX_CONTEXT_CHARS_PER_MESSAGE = 240;

function cleanDictation(text) {
  // Preserve explicitly quoted text, where a repetition may be intentional.
  return text.split(/(「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|`[^`]*`)/u)
    .map((part, index) => index % 2 ? part : part
      .replace(/(^|[，,、。！？；：\s])[嗯呃额唔啊]+(?:[，,、\t ]+[嗯呃额唔啊]+)*[，,、\t ]+/gu, '$1')
      .replace(/(^|[，,、。！？；：\s])(这个|那个)(?:[，,、\t ]*\2)+[，,、\t ]+/gu, '$1')
      .replace(/(这个|那个|就是|然后|所以|今天|明天|昨天)(?:[，,、\t ]*\1)+/gu, '$1')
      .replace(/(^|[，,、\t ])[嗯呃额唔啊]+(?=[。！？.!?]?(?:\s|$))/gu, '$1'))
    .join('').replace(/^[，,、\s]+|[，,、\s]+$/gu, '').replace(/[，,、]+(?=[。！？.!?]$)/u, '');
}

export function buildDialogContext(messages) {
  if (!Array.isArray(messages)) return;
  const contextData = [];
  let remaining = MAX_CONTEXT_CHARS;
  for (const message of messages.slice(-MAX_CONTEXT_MESSAGES).reverse()) {
    if (message?.role !== 'user' && message?.role !== 'assistant') continue;
    const content = Array.isArray(message.content)
      ? message.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
        .map(part => part.text).join(' ')
      : message.content;
    if (typeof content !== 'string') continue;
    const text = content.replace(/\s+/gu, ' ').trim().slice(0, Math.min(remaining, MAX_CONTEXT_CHARS_PER_MESSAGE)).trimEnd();
    if (!text) continue;
    contextData.push({ text });
    remaining -= text.length;
    if (!remaining) break;
  }
  if (contextData.length) return JSON.stringify({ context_type: 'dialog_ctx', context_data: contextData });
}

export function frame(type, payload) {
  const body = gzipSync(payload);
  const header = Buffer.alloc(8);
  header.set([0x11, type, type === 0x10 ? 0x11 : 0x01, 0]);
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

export function parseFrame(raw) {
  const bytes = Buffer.from(raw);
  if (bytes.length < 8 || bytes[0] >> 4 !== 1) {
    throw new Error('Invalid Doubao response header');
  }
  const type = bytes[1] >> 4;
  const flags = bytes[1] & 15;
  let offset = (bytes[0] & 15) * 4;
  if (offset < 4 || offset + 4 > bytes.length) {
    throw new Error('Truncated Doubao response header');
  }
  if (type === 15) {
    // Report the numeric code only; remote bodies may contain sensitive data.
    throw new Error(`Doubao ASR error ${bytes.readUInt32BE(offset)}`);
  }
  if (type !== 9) throw new Error('Unexpected Doubao response type');
  if (flags & 1) offset += 4;
  if (offset + 4 > bytes.length) throw new Error('Truncated Doubao response header');
  const size = bytes.readUInt32BE(offset);
  offset += 4;
  if (size > MAX_RESPONSE_BYTES || offset + size > bytes.length) {
    throw new Error('Invalid Doubao response size');
  }
  let body = bytes.subarray(offset, offset + size);
  if ((bytes[2] & 15) === 1) {
    body = gunzipSync(body, { maxOutputLength: MAX_RESPONSE_BYTES });
  }
  return { body: JSON.parse(body.toString()), final: Boolean(flags & 2) };
}

// Gateway relay supplies G.711 mu-law at 8 kHz. Decode and duplicate each sample
// to produce the PCM16/16 kHz input required by the ASR endpoint.
export function decodeAudio(audio) {
  const output = Buffer.alloc(audio.length * 4);
  for (let i = 0; i < audio.length; i++) {
    const u = (~audio[i]) & 255;
    let sample = (((u & 15) << 3) + 132) << ((u >> 4) & 7);
    sample = u & 128 ? 132 - sample : sample - 132;
    output.writeInt16LE(sample, i * 4);
    output.writeInt16LE(sample, i * 4 + 2);
  }
  return output;
}

export function buildProvider({ createRealtimeTranscriptionWebSocketSession }) {
  const isConfigured = () => Boolean(process.env.DOUBAO_ASR_API_KEY?.trim());
  return {
    id: 'doubao-dictation',
    label: 'Doubao Streaming Dictation',
    defaultModel: 'bigmodel',
    autoSelectOrder: 10,
    resolveConfig: ({ cfg }) => {
      const settings = cfg?.plugins?.entries?.['doubao-dictation']?.config;
      const mode = settings?.mode === 'nostream' ? 'nostream' : 'streaming';
      return { mode, useDialogContext: settings?.useDialogContext === true };
    },
    isConfigured,
    isConfiguredAsync: async () => isConfigured(),
    createSession(request) {
      const key = process.env.DOUBAO_ASR_API_KEY?.trim();
      if (!key) throw new Error('DOUBAO_ASR_API_KEY is missing');
      const isNostream = request.providerConfig?.mode === 'nostream';
      const dialogContext = request.providerConfig?.useDialogContext
        ? buildDialogContext(request.providerConfig.dialogMessages)
        : undefined;
      const useSecondPass = !isNostream && Boolean(dialogContext);
      const endpoint = isNostream ? ENDPOINTS.nostream
        : useSecondPass ? ENDPOINTS.streamingWithContext : ENDPOINTS.streaming;
      let connection;
      let transport;
      let finished = false;
      let cancelled = false;
      let finishing = false;
      let latest = '';
      let timer;
      let resolveFinal;
      let rejectFinal;
      const final = new Promise((resolve, reject) => {
        resolveFinal = resolve;
        rejectFinal = reject;
      });
      // Errors may arrive before the caller requests finish().
      final.catch(() => {});
      const fail = (error) => {
        if (finished || cancelled) return;
        finished = true;
        clearTimeout(timer);
        rejectFinal(error);
        transport?.closeNow();
        request.onError?.(error);
      };
      const session = createRealtimeTranscriptionWebSocketSession({
        providerId: 'doubao-dictation',
        callbacks: { onError: fail },
        url: endpoint,
        headers: {
          'X-Api-Key': key,
          'X-Api-Resource-Id': RESOURCE,
          'X-Api-Request-Id': randomUUID(),
        },
        readyOnOpen: true,
        maxReconnectAttempts: 0,
        closeTimeoutMs: FINAL_TIMEOUT_MS + 1000,
        parseMessage: parseFrame,
        onOpen(currentTransport) {
          transport = currentTransport;
          transport.sendBinary(frame(0x10, Buffer.from(JSON.stringify({
            user: { uid: 'openclaw-dictation' },
            audio: { format: 'pcm', rate: 16000, bits: 16, channel: 1 },
            request: {
              model_name: 'bigmodel',
              enable_punc: true,
              enable_ddc: true,
              result_type: 'full',
              ...(isNostream ? { vad_segment_duration: NOSTREAM_SEGMENT_SILENCE_MS } : {}),
              ...(useSecondPass ? { enable_nonstream: true } : {}),
              ...(dialogContext ? { corpus: { context: dialogContext } } : {}),
            },
          }))));
        },
        sendAudio(audio, currentTransport) {
          const pcm = decodeAudio(audio);
          for (let i = 0; i < pcm.length; i += 6400) {
            currentTransport.sendBinary(frame(0x20, pcm.subarray(i, i + 6400)));
          }
        },
        onMessage(event, currentTransport) {
          if (cancelled || finished) return;
          const result = event.body?.result;
          const text = (Array.isArray(result)
            ? result.map((entry) => typeof entry?.text === 'string' ? entry.text : '').join('')
            : typeof result?.text === 'string' ? result.text : '');
          if (text && text !== latest) {
            if (!latest) request.onSpeechStart?.();
            latest = text;
            if (!isNostream) request.onPartial?.(text);
          }
          if (event.final) {
            clearTimeout(timer);
            finished = true;
            try {
              if (latest) request.onTranscript?.(cleanDictation(latest) || latest);
            } finally {
              resolveFinal();
              currentTransport.closeNow();
            }
          }
        },
        onClose(currentTransport) {
          if (!cancelled && !finished) {
            currentTransport.sendBinary(frame(0x22, Buffer.alloc(0)));
          }
        },
      });
      return {
        connect: () => (connection ??= session.connect()),
        sendAudio: (audio) => session.sendAudio(audio),
        isConnected: () => session.isConnected(),
        async finish() {
          if (cancelled) return;
          // An early Stop must not clear queued audio before connection opens.
          await connection;
          if (cancelled) return;
          if (!finished && !finishing) {
            finishing = true;
            timer = setTimeout(() => fail(new Error('Doubao ASR final response timed out')), FINAL_TIMEOUT_MS);
            session.close();
          }
          await final;
        },
        close() {
          cancelled = true;
          clearTimeout(timer);
          resolveFinal();
          session.close();
          transport?.closeNow();
        },
      };
    },
  };
}
