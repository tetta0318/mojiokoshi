'use strict';

const $ = (id) => document.getElementById(id);
const els = {
  status: $('status'), transcript: $('transcript'), recBtn: $('recBtn'),
  copyBtn: $('copyBtn'), downloadBtn: $('downloadBtn'), clearBtn: $('clearBtn'),
  fileInput: $('fileInput'), settingsBtn: $('settingsBtn'), settings: $('settings'),
  apiKey: $('apiKey'), model: $('model'), language: $('language'),
  diarize: $('diarize'), timestamps: $('timestamps'),
};

const TARGET_RATE = 16000;
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ---------- settings ----------
const settings = Object.assign(
  { apiKey: '', model: 'nova-3', language: 'ja', diarize: false, timestamps: true },
  store.get('dg-settings', {})
);
function loadSettingsUI() {
  els.apiKey.value = settings.apiKey;
  els.model.value = settings.model;
  els.language.value = settings.language;
  els.diarize.checked = settings.diarize;
  els.timestamps.checked = settings.timestamps;
}
function saveSettingsUI() {
  settings.apiKey = els.apiKey.value.trim();
  settings.model = els.model.value;
  settings.language = els.language.value;
  settings.diarize = els.diarize.checked;
  settings.timestamps = els.timestamps.checked;
  if (settings.language === 'multi' && settings.model !== 'nova-3') settings.model = 'nova-3';
  store.set('dg-settings', settings);
  render();
}
els.settingsBtn.onclick = () => { loadSettingsUI(); els.settings.showModal(); };
els.settings.addEventListener('close', saveSettingsUI);

// ---------- transcript state ----------
// segments: { t: epoch ms, speaker: number|null, text: string }
let segments = store.get('dg-segments', []);
let pending = null; // current utterance being built from is_final results
let interim = '';

function cleanText(s) {
  // Remove spaces Deepgram inserts between Japanese characters.
  return s.replace(/(?<=[　-ヿ㐀-鿿＀-￯])\s+(?=[　-ヿ㐀-鿿＀-￯])/g, '');
}
function fmtTime(t) {
  const d = new Date(t);
  return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function segLine(seg, withTs = settings.timestamps) {
  let s = '';
  if (withTs) s += `[${fmtTime(seg.t)}] `;
  if (seg.speaker != null) s += `話者${seg.speaker + 1}: `;
  return s + seg.text;
}

function render() {
  const frag = document.createDocumentFragment();
  const all = pending ? [...segments, pending] : segments;
  if (!all.length && !interim) {
    const p = document.createElement('p');
    p.className = 'placeholder';
    p.textContent = '「録音開始」を押すとリアルタイムで文字起こしします。音声ファイルの文字起こしも可能です。';
    frag.appendChild(p);
  }
  all.forEach((seg, i) => {
    const p = document.createElement('p');
    if (settings.timestamps) {
      const ts = document.createElement('span'); ts.className = 'ts'; ts.textContent = fmtTime(seg.t); p.appendChild(ts);
    }
    if (seg.speaker != null) {
      const sp = document.createElement('span'); sp.className = 'spk'; sp.textContent = `話者${seg.speaker + 1}`; p.appendChild(sp);
    }
    p.appendChild(document.createTextNode(seg.text));
    if (i === all.length - 1 && interim) {
      const it = document.createElement('span'); it.className = 'interim'; it.textContent = interim; p.appendChild(it);
    }
    frag.appendChild(p);
  });
  if (!all.length && interim) {
    const p = document.createElement('p');
    const it = document.createElement('span'); it.className = 'interim'; it.textContent = interim; p.appendChild(it);
    frag.appendChild(p);
  }
  const main = els.transcript.parentElement;
  const nearBottom = main.scrollHeight - main.scrollTop - main.clientHeight < 80;
  els.transcript.replaceChildren(frag);
  if (nearBottom) main.scrollTop = main.scrollHeight;
}

function commitPending() {
  if (pending && pending.text.trim()) {
    segments.push(pending);
    store.set('dg-segments', segments);
  }
  pending = null;
}

function handleResult(msg) {
  if (msg.type === 'UtteranceEnd') { commitPending(); interim = ''; render(); return; }
  if (msg.type !== 'Results') return;
  const alt = msg.channel?.alternatives?.[0];
  if (!alt) return;
  const text = cleanText(alt.transcript || '');
  if (msg.is_final) {
    interim = '';
    if (text) {
      if (!pending) {
        const spk = settings.diarize && alt.words?.length ? (alt.words[0].speaker ?? null) : null;
        pending = { t: Date.now(), speaker: spk, text: '' };
      }
      pending.text += (pending.text && settings.language !== 'ja' ? ' ' : '') + text;
    }
    if (msg.speech_final) commitPending();
  } else {
    interim = text;
  }
  render();
}

// ---------- status ----------
function setStatus(text, cls = 'idle') {
  els.status.textContent = text;
  els.status.className = 'status ' + cls;
}

function requireKey() {
  if (settings.apiKey) return true;
  alert('先に設定(⚙︎)からDeepgramのAPIキーを入力してください。');
  loadSettingsUI(); els.settings.showModal();
  return false;
}

function queryParams(extra = {}) {
  const p = new URLSearchParams({
    model: settings.model,
    language: settings.language,
    smart_format: 'true',
    punctuate: 'true',
    ...extra,
  });
  if (settings.diarize) p.set('diarize', 'true');
  return p;
}

// ---------- live recording ----------
const WORKLET_SRC = `
class PcmDownsampler extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    this.ratio = sampleRate / ${TARGET_RATE};
    this.t = 0;
    this.out = new Int16Array(${TARGET_RATE / 10}); // 100ms chunks
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const L = ch.length, r = this.ratio;
    while (this.t < L) {
      const a = Math.floor(this.t), b = Math.min(L, Math.max(a + 1, Math.floor(this.t + r)));
      let sum = 0;
      for (let i = a; i < b; i++) sum += ch[i];
      let s = sum / (b - a);
      s = s < -1 ? -1 : s > 1 ? 1 : s;
      this.out[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === this.out.length) {
        this.port.postMessage(this.out.buffer, [this.out.buffer]);
        this.out = new Int16Array(${TARGET_RATE / 10});
        this.n = 0;
      }
      this.t += r;
    }
    this.t -= L;
    return true;
  }
}
registerProcessor('pcm-downsampler', PcmDownsampler);
`;

let rec = null; // { ctx, stream, node, ws, keepAlive, wakeLock, stopping }

async function startRecording() {
  if (!requireKey()) return;
  // Create AudioContext synchronously inside the tap handler (required on iOS).
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  rec = { ctx, stopping: false };
  els.recBtn.disabled = true;
  setStatus('接続中…', 'busy');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    rec.stream = stream;
    await ctx.resume();
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);

    const params = queryParams({
      encoding: 'linear16', sample_rate: String(TARGET_RATE), channels: '1',
      interim_results: 'true', endpointing: '300', utterance_end_ms: '1000', vad_events: 'true',
    });
    const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, ['token', settings.apiKey]);
    ws.binaryType = 'arraybuffer';
    rec.ws = ws;

    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('Deepgramに接続できませんでした。APIキーとネットワークを確認してください。'));
      ws.onclose = (e) => reject(new Error(`接続が閉じられました (code ${e.code}) ${e.reason || ''}`));
    });

    ws.onmessage = (e) => { try { handleResult(JSON.parse(e.data)); } catch (err) { console.error(err); } };
    ws.onerror = null;
    ws.onclose = (e) => {
      if (rec && !rec.stopping) {
        setStatus('切断されました', 'error');
        console.warn('ws closed', e.code, e.reason);
        stopRecording(true);
      }
    };

    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'pcm-downsampler');
    node.port.onmessage = (e) => { if (ws.readyState === WebSocket.OPEN) ws.send(e.data); };
    const mute = ctx.createGain(); mute.gain.value = 0;
    src.connect(node).connect(mute).connect(ctx.destination);
    rec.node = node;

    rec.keepAlive = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
    }, 8000);

    try { rec.wakeLock = await navigator.wakeLock?.request('screen'); } catch {}

    els.recBtn.textContent = '■ 停止';
    els.recBtn.classList.add('recording');
    els.recBtn.disabled = false;
    setStatus('録音中', 'live');
  } catch (err) {
    console.error(err);
    await stopRecording(true);
    setStatus('エラー', 'error');
    alert(err.name === 'NotAllowedError' ? 'マイクの使用が許可されていません。' : err.message);
  }
}

async function stopRecording(silent = false) {
  if (!rec) return;
  const r = rec; rec = null;
  r.stopping = true;
  clearInterval(r.keepAlive);
  try { r.node?.disconnect(); } catch {}
  r.stream?.getTracks().forEach((t) => t.stop());
  try { await r.ctx?.close(); } catch {}
  try { await r.wakeLock?.release(); } catch {}
  if (r.ws && r.ws.readyState === WebSocket.OPEN) {
    // Ask Deepgram to flush remaining audio, then close.
    r.ws.send(JSON.stringify({ type: 'CloseStream' }));
    await new Promise((res) => { r.ws.onclose = res; setTimeout(res, 3000); });
    try { r.ws.close(); } catch {}
  } else {
    try { r.ws?.close(); } catch {}
  }
  commitPending(); interim = ''; render();
  els.recBtn.textContent = '● 録音開始';
  els.recBtn.classList.remove('recording');
  els.recBtn.disabled = false;
  if (!silent) setStatus('待機中');
}

els.recBtn.onclick = () => (rec ? stopRecording() : startRecording());

// Re-acquire the wake lock when the page becomes visible again.
document.addEventListener('visibilitychange', async () => {
  if (rec && document.visibilityState === 'visible') {
    try { rec.wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  }
});

// ---------- file transcription ----------
els.fileInput.onchange = async () => {
  const file = els.fileInput.files[0];
  els.fileInput.value = '';
  if (!file || !requireKey()) return;
  if (rec) { alert('録音中はファイルを文字起こしできません。'); return; }
  setStatus(`処理中: ${file.name}`, 'busy');
  els.recBtn.disabled = true;
  try {
    const params = queryParams(settings.diarize ? {} : { paragraphs: 'true' });
    if (settings.diarize) params.set('utterances', 'true');
    const res = await fetch(`https://api.deepgram.com/v1/listen?${params}`, {
      method: 'POST',
      headers: { Authorization: `Token ${settings.apiKey}`, 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.err_msg || data.message || `HTTP ${res.status}`);

    const base = Date.now();
    segments.push({ t: base, speaker: null, text: `— ${file.name} —` });
    if (settings.diarize && data.results?.utterances?.length) {
      for (const u of data.results.utterances) {
        segments.push({ t: base + u.start * 1000, speaker: u.speaker ?? null, text: cleanText(u.transcript) });
      }
    } else {
      const alt = data.results?.channels?.[0]?.alternatives?.[0];
      const paras = alt?.paragraphs?.paragraphs;
      if (paras?.length) {
        for (const p of paras) {
          const text = p.sentences.map((s) => s.text).join(settings.language === 'ja' ? '' : ' ');
          segments.push({ t: base + p.start * 1000, speaker: null, text: cleanText(text) });
        }
      } else {
        segments.push({ t: base, speaker: null, text: cleanText(alt?.transcript || '(音声を認識できませんでした)') });
      }
    }
    store.set('dg-segments', segments);
    render();
    setStatus('完了');
  } catch (err) {
    console.error(err);
    setStatus('エラー', 'error');
    alert('ファイルの文字起こしに失敗しました: ' + err.message);
  } finally {
    els.recBtn.disabled = false;
  }
};

// ---------- tools ----------
function fullText() {
  return segments.map((s) => segLine(s)).join('\n');
}
els.copyBtn.onclick = async () => {
  try { await navigator.clipboard.writeText(fullText()); setStatus('コピーしました'); }
  catch { alert('コピーできませんでした'); }
};
els.downloadBtn.onclick = () => {
  const blob = new Blob([fullText()], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  a.download = `transcript-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.txt`;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
els.clearBtn.onclick = () => {
  if (!segments.length || !confirm('文字起こし結果をすべて削除しますか?')) return;
  segments = []; pending = null; interim = '';
  store.set('dg-segments', segments);
  render();
};

render();
if (!settings.apiKey) { loadSettingsUI(); els.settings.showModal(); }
