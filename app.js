(() => {
  'use strict';

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const RULER_H = 28;
  const TRACK_H = 92;

  const state = {
    ctx: null,
    reverbIR: null,
    buffers: new Map(), // bufferId -> { id, name, buffer, peaks }
    clips: [],          // { id, track, bufferId, name, startTime, offset, sourceDuration }
    selectedClipId: null,

    playhead: 0,
    isPlaying: false,
    playStartCtxTime: 0,
    playStartTimeline: 0,
    activeSources: [],
    liveGraph: null,
    rafId: null,

    pxPerSec: 60,
    scrollSec: 0,

    syncSpeed: true,
    params: {
      beatVol: 0.85,
      beatMuted: false,
      beatSpeed: 1.0,
      beatMidCarve: -2.5,

      vocalVol: 1.0,
      vocalMuted: false,
      vocalSpeed: 1.0,
      vocalLowCut: 90,
      eqLow: 0,
      eqMid: 0,
      eqHigh: 2.0,
      compAmount: 40,
      reverbMix: 0.22,
      delayMix: 0.12,
      delayTime: 0.28,
    },
  };

  const PRESETS = {
    raw: {
      vocalLowCut: 20, eqLow: 0, eqMid: 0, eqHigh: 0,
      compAmount: 0, reverbMix: 0, delayMix: 0, delayTime: 0.25,
    },
    clean: {
      vocalLowCut: 95, eqLow: -1, eqMid: 1, eqHigh: 2.5,
      compAmount: 45, reverbMix: 0.18, delayMix: 0.08, delayTime: 0.26,
    },
    melodic: {
      vocalLowCut: 105, eqLow: -1.5, eqMid: 0.5, eqHigh: 4.0,
      compAmount: 65, reverbMix: 0.38, delayMix: 0.22, delayTime: 0.34,
    },
    lofi: {
      vocalLowCut: 160, eqLow: -4, eqMid: 3.5, eqHigh: -6.0,
      compAmount: 70, reverbMix: 0.3, delayMix: 0.16, delayTime: 0.3,
    },
  };

  // DOM refs
  const canvas = document.getElementById('timelineCanvas');
  const canvasWrap = document.getElementById('canvasContainer');
  const ctx2d = canvas.getContext('2d');
  const timeDisplay = document.getElementById('timeDisplay');
  const zoomLabel = document.getElementById('zoomLabel');
  const playBtn = document.getElementById('playBtn');
  const stopBtn = document.getElementById('stopBtn');
  const exportBtn = document.getElementById('exportBtn');
  const selectedClipName = document.getElementById('selectedClipName');
  const toastEl = document.getElementById('toast');

  let toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
  }

  function uid(prefix = 'id') {
    return `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
  }

  function formatTime(sec) {
    const s = Math.max(0, sec);
    const m = Math.floor(s / 60);
    const rem = s % 60;
    const whole = Math.floor(rem);
    const ms = Math.floor((rem - whole) * 100);
    return `${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(ms).padStart(2, '0')}`;
  }

  function getTrackSpeed(track) {
    return track === 'beat' ? state.params.beatSpeed : state.params.vocalSpeed;
  }

  function getClipVisualDuration(clip) {
    return clip.sourceDuration / getTrackSpeed(clip.track);
  }

  function getTotalTimelineDuration() {
    let maxEnd = 0;
    for (const c of state.clips) {
      const end = c.startTime + getClipVisualDuration(c);
      if (end > maxEnd) maxEnd = end;
    }
    return maxEnd;
  }

  // ===== AUDIO ENGINE =====
  async function ensureAudioContext() {
    if (!state.ctx) {
      state.ctx = new AudioCtx();
      state.reverbIR = createReverbImpulse(state.ctx, 2.2, 2.8);
    }
    if (state.ctx.state === 'suspended') {
      await state.ctx.resume();
    }
    return state.ctx;
  }

  function createReverbImpulse(audioCtx, durationSec, decay) {
    const rate = audioCtx.sampleRate;
    const length = Math.floor(rate * durationSec);
    const impulse = audioCtx.createBuffer(2, length, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const env = Math.pow(1 - i / length, decay);
        data[i] = (Math.random() * 2 - 1) * env;
      }
    }
    return impulse;
  }

  function computePeaks(audioBuffer, samplesCount = 2400) {
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : ch0;
    const blockSize = Math.max(1, Math.floor(ch0.length / samplesCount));
    const count = Math.ceil(ch0.length / blockSize);
    const peaks = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const start = i * blockSize;
      const end = Math.min(start + blockSize, ch0.length);
      let maxVal = 0;
      const step = Math.max(1, Math.floor((end - start) / 64));
      for (let j = start; j < end; j += step) {
        const v = Math.max(Math.abs(ch0[j]), Math.abs(ch1[j]));
        if (v > maxVal) maxVal = v;
      }
      peaks[i] = maxVal;
    }
    return peaks;
  }

  // Dùng chung cho cả Live AudioContext và OfflineAudioContext (Export WAV)
  function buildMixerGraph(audioCtx, params, reverbIR) {
    // Master Limiter
    const masterLimiter = audioCtx.createDynamicsCompressor();
    masterLimiter.threshold.value = -1.0;
    masterLimiter.knee.value = 3;
    masterLimiter.ratio.value = 20;
    masterLimiter.attack.value = 0.002;
    masterLimiter.release.value = 0.06;
    masterLimiter.connect(audioCtx.destination);

    // --- BEAT CHAIN ---
    const beatInput = audioCtx.createGain();
    const beatMidCarve = audioCtx.createBiquadFilter();
    beatMidCarve.type = 'peaking';
    beatMidCarve.frequency.value = 2000;
    beatMidCarve.Q.value = 1.1;
    beatMidCarve.gain.value = params.beatMidCarve;

    const beatGain = audioCtx.createGain();
    beatGain.gain.value = params.beatMuted ? 0 : params.beatVol;

    beatInput.connect(beatMidCarve);
    beatMidCarve.connect(beatGain);
    beatGain.connect(masterLimiter);

    // --- VOCAL CHAIN ---
    const vocalInput = audioCtx.createGain();

    const lowCut = audioCtx.createBiquadFilter();
    lowCut.type = 'highpass';
    lowCut.frequency.value = params.vocalLowCut;
    lowCut.Q.value = 0.7;

    const eqLow = audioCtx.createBiquadFilter();
    eqLow.type = 'lowshelf';
    eqLow.frequency.value = 180;
    eqLow.gain.value = params.eqLow;

    const eqMid = audioCtx.createBiquadFilter();
    eqMid.type = 'peaking';
    eqMid.frequency.value = 1200;
    eqMid.Q.value = 1.0;
    eqMid.gain.value = params.eqMid;

    const eqHigh = audioCtx.createBiquadFilter();
    eqHigh.type = 'highshelf';
    eqHigh.frequency.value = 6500;
    eqHigh.gain.value = params.eqHigh;

    const comp = audioCtx.createDynamicsCompressor();
    applyCompressorValues(comp, params.compAmount, audioCtx.currentTime, true);

    const vocalDry = audioCtx.createGain();
    vocalDry.gain.value = 1.0;

    // Reverb send
    const reverbSend = audioCtx.createGain();
    reverbSend.gain.value = params.reverbMix;
    const convolver = audioCtx.createConvolver();
    convolver.buffer = reverbIR;

    // Delay send
    const delaySend = audioCtx.createGain();
    delaySend.gain.value = params.delayMix;
    const delayNode = audioCtx.createDelay(1.0);
    delayNode.delayTime.value = params.delayTime;
    const delayFeedback = audioCtx.createGain();
    delayFeedback.gain.value = 0.28;
    const delayTone = audioCtx.createBiquadFilter();
    delayTone.type = 'lowpass';
    delayTone.frequency.value = 3200;

    const vocalGain = audioCtx.createGain();
    vocalGain.gain.value = params.vocalMuted ? 0 : params.vocalVol;

    // Connect vocal chain
    vocalInput.connect(lowCut);
    lowCut.connect(eqLow);
    eqLow.connect(eqMid);
    eqMid.connect(eqHigh);
    eqHigh.connect(comp);

    comp.connect(vocalDry);
    vocalDry.connect(vocalGain);

    comp.connect(reverbSend);
    reverbSend.connect(convolver);
    convolver.connect(vocalGain);

    comp.connect(delaySend);
    delaySend.connect(delayNode);
    delayNode.connect(delayTone);
    delayTone.connect(delayFeedback);
    delayFeedback.connect(delayNode);
    delayTone.connect(vocalGain);

    vocalGain.connect(masterLimiter);

    return {
      beatInput,
      vocalInput,
      nodes: {
        beatMidCarve,
        beatGain,
        lowCut,
        eqLow,
        eqMid,
        eqHigh,
        comp,
        reverbSend,
        delaySend,
        delayNode,
        vocalGain,
      },
    };
  }

  function applyCompressorValues(compNode, amount, now, immediate = false) {
    // amount: 0..100 -> threshold -4dB..-30dB, ratio 1..6
    const norm = amount / 100;
    const threshold = -4 - norm * 26;
    const ratio = 1 + norm * 5;
    if (immediate) {
      compNode.threshold.value = threshold;
      compNode.knee.value = 12;
      compNode.ratio.value = ratio;
      compNode.attack.value = 0.005;
      compNode.release.value = 0.15;
    } else {
      compNode.threshold.setTargetAtTime(threshold, now, 0.02);
      compNode.ratio.setTargetAtTime(ratio, now, 0.02);
    }
  }

  function updateLiveParams() {
    if (!state.liveGraph || !state.ctx) return;
    const now = state.ctx.currentTime;
    const n = state.liveGraph.nodes;
    const p = state.params;

    n.beatMidCarve.gain.setTargetAtTime(p.beatMidCarve, now, 0.02);
    n.beatGain.gain.setTargetAtTime(p.beatMuted ? 0 : p.beatVol, now, 0.02);

    n.lowCut.frequency.setTargetAtTime(p.vocalLowCut, now, 0.02);
    n.eqLow.gain.setTargetAtTime(p.eqLow, now, 0.02);
    n.eqMid.gain.setTargetAtTime(p.eqMid, now, 0.02);
    n.eqHigh.gain.setTargetAtTime(p.eqHigh, now, 0.02);
    applyCompressorValues(n.comp, p.compAmount, now, false);
    n.reverbSend.gain.setTargetAtTime(p.reverbMix, now, 0.02);
    n.delaySend.gain.setTargetAtTime(p.delayMix, now, 0.02);
    n.delayNode.delayTime.setTargetAtTime(p.delayTime, now, 0.03);
    n.vocalGain.gain.setTargetAtTime(p.vocalMuted ? 0 : p.vocalVol, now, 0.02);
  }

  function scheduleClips(audioCtx, graph, fromTimelineSec, baseCtxTime) {
    const sources = [];
    for (const clip of state.clips) {
      const entry = state.buffers.get(clip.bufferId);
      if (!entry) continue;

      const speed = getTrackSpeed(clip.track);
      const visualDur = clip.sourceDuration / speed;
      const clipEnd = clip.startTime + visualDur;

      if (clipEnd <= fromTimelineSec) continue;

      let when = baseCtxTime;
      let srcOffset = clip.offset;
      let remainingVisual = visualDur;

      if (clip.startTime >= fromTimelineSec) {
        when = baseCtxTime + (clip.startTime - fromTimelineSec);
      } else {
        const skippedVisual = fromTimelineSec - clip.startTime;
        srcOffset = clip.offset + skippedVisual * speed;
        remainingVisual = visualDur - skippedVisual;
      }

      if (remainingVisual <= 0.005 || srcOffset >= entry.buffer.duration) continue;

      const src = audioCtx.createBufferSource();
      src.buffer = entry.buffer;
      src.playbackRate.value = speed;
      src.connect(clip.track === 'beat' ? graph.beatInput : graph.vocalInput);

      // Dùng start(when, offset) + stop(when + realDuration) để nhất quán 100% giữa Safari & Chrome
      src.start(when, srcOffset);
      src.stop(when + remainingVisual);
      sources.push(src);
    }
    return sources;
  }

  async function startPlayback() {
    if (state.clips.length === 0) {
      showToast('Tải Beat hoặc Vocal trước đã!');
      return;
    }
    const audioCtx = await ensureAudioContext();
    stopPlayback(false);

    const total = getTotalTimelineDuration();
    if (state.playhead >= total) state.playhead = 0;

    state.liveGraph = buildMixerGraph(audioCtx, state.params, state.reverbIR);
    const startAt = audioCtx.currentTime + 0.03;
    state.playStartCtxTime = startAt;
    state.playStartTimeline = state.playhead;
    state.activeSources = scheduleClips(audioCtx, state.liveGraph, state.playhead, startAt);
    state.isPlaying = true;
    playBtn.textContent = '⏸';

    const tick = () => {
      if (!state.isPlaying) return;
      const elapsed = Math.max(0, state.ctx.currentTime - state.playStartCtxTime);
      state.playhead = state.playStartTimeline + elapsed;
      const maxDur = getTotalTimelineDuration();

      if (state.playhead >= maxDur + 0.3) {
        stopPlayback(false);
        state.playhead = 0;
        updateTimeUI();
        drawTimeline();
        return;
      }

      // Auto scroll theo playhead nếu chạy sát mép phải
      const viewSec = canvasWrap.clientWidth / state.pxPerSec;
      if (state.playhead > state.scrollSec + viewSec * 0.9) {
        state.scrollSec = Math.max(0, state.playhead - viewSec * 0.15);
      }

      updateTimeUI();
      drawTimeline();
      state.rafId = requestAnimationFrame(tick);
    };
    state.rafId = requestAnimationFrame(tick);
  }

  function stopPlayback(resetPlayhead = false) {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    for (const src of state.activeSources) {
      try { src.stop(); } catch (_) {}
      try { src.disconnect(); } catch (_) {}
    }
    state.activeSources = [];
    state.liveGraph = null;
    state.isPlaying = false;
    playBtn.textContent = '▶';
    if (resetPlayhead) {
      state.playhead = 0;
      state.scrollSec = 0;
    }
    updateTimeUI();
    drawTimeline();
  }

  function restartIfPlaying() {
    if (state.isPlaying) {
      startPlayback();
    }
  }

  // ===== FILE IMPORT =====
  async function handleFileUpload(file, track) {
    if (!file) return;
    try {
      showToast(`Đang nạp ${file.name}...`);
      const audioCtx = await ensureAudioContext();
      const arrayBuf = await file.arrayBuffer();
      const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
      const peaks = computePeaks(decoded);

      const bufferId = uid('buf');
      state.buffers.set(bufferId, {
        id: bufferId,
        name: file.name,
        buffer: decoded,
        peaks,
      });

      // Đặt clip nối đuôi clip cuối trên cùng track (hoặc tại 0 nếu track trống)
      let startAt = 0;
      const sameTrack = state.clips.filter((c) => c.track === track);
      if (sameTrack.length > 0) {
        startAt = Math.max(...sameTrack.map((c) => c.startTime + getClipVisualDuration(c)));
      }

      const clip = {
        id: uid('clip'),
        track,
        bufferId,
        name: file.name.replace(/\.[^/.]+$/, ''),
        startTime: startAt,
        offset: 0,
        sourceDuration: decoded.duration,
      };
      state.clips.push(clip);
      selectClip(clip.id);
      drawTimeline();
      showToast(`Đã nạp ${track.toUpperCase()}: ${clip.name}`);
    } catch (err) {
      console.error(err);
      showToast('Không giải mã được file audio này!');
    }
  }

  // ===== CLIP EDITING =====
  function getSelectedClip() {
    return state.clips.find((c) => c.id === state.selectedClipId) || null;
  }

  function selectClip(id) {
    state.selectedClipId = id;
    const clip = getSelectedClip();
    selectedClipName.textContent = clip
      ? `[${clip.track.toUpperCase()}] ${clip.name}`
      : 'Chưa chọn clip';
    drawTimeline();
  }

  function splitAtPlayhead() {
    let target = getSelectedClip();
    // Nếu chưa chọn clip hoặc playhead không nằm trong clip đang chọn, tìm clip bất kỳ ngay dưới playhead
    const isUnderPlayhead = (c) => {
      const dur = getClipVisualDuration(c);
      return state.playhead > c.startTime + 0.05 && state.playhead < c.startTime + dur - 0.05;
    };

    if (!target || !isUnderPlayhead(target)) {
      target = state.clips.find(isUnderPlayhead);
    }

    if (!target) {
      showToast('Di kim Playhead vào giữa 1 clip rồi bấm Split!');
      return;
    }

    const speed = getTrackSpeed(target.track);
    const deltaTimeline = state.playhead - target.startTime;
    const deltaSource = deltaTimeline * speed;

    const rightClip = {
      id: uid('clip'),
      track: target.track,
      bufferId: target.bufferId,
      name: target.name,
      startTime: state.playhead,
      offset: target.offset + deltaSource,
      sourceDuration: target.sourceDuration - deltaSource,
    };

    target.sourceDuration = deltaSource;
    state.clips.push(rightClip);
    selectClip(rightClip.id);
    restartIfPlaying();
    showToast('Đã cắt đôi clip');
  }

  function duplicateSelectedClip() {
    const clip = getSelectedClip();
    if (!clip) {
      showToast('Chọn 1 clip trước khi nhân đôi!');
      return;
    }
    const visualDur = getClipVisualDuration(clip);
    const copy = {
      ...clip,
      id: uid('clip'),
      startTime: clip.startTime + visualDur,
    };
    state.clips.push(copy);
    selectClip(copy.id);
    restartIfPlaying();
    showToast('Đã nhân đôi clip');
  }

  function deleteSelectedClip() {
    const clip = getSelectedClip();
    if (!clip) {
      showToast('Chưa chọn clip nào để xóa!');
      return;
    }
    state.clips = state.clips.filter((c) => c.id !== clip.id);
    selectClip(null);
    restartIfPlaying();
    showToast('Đã xóa clip');
  }

  function nudgeSelectedClip(ms) {
    const clip = getSelectedClip();
    if (!clip) {
      showToast('Chọn 1 clip để dịch chuyển!');
      return;
    }
    clip.startTime = Math.max(0, clip.startTime + ms / 1000);
    drawTimeline();
    restartIfPlaying();
  }

  // ===== CANVAS RENDERING =====
  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvasWrap.clientWidth;
    const h = canvasWrap.clientHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawTimeline();
  }

  function secToX(sec) {
    return (sec - state.scrollSec) * state.pxPerSec;
  }

  function xToSec(x) {
    return Math.max(0, state.scrollSec + x / state.pxPerSec);
  }

  function drawTimeline() {
    const w = canvasWrap.clientWidth;
    const h = canvasWrap.clientHeight;
    ctx2d.clearRect(0, 0, w, h);

    // Background tracks
    ctx2d.fillStyle = '#11141b';
    ctx2d.fillRect(0, 0, w, RULER_H);
    ctx2d.fillStyle = '#0c0f14';
    ctx2d.fillRect(0, RULER_H, w, TRACK_H);
    ctx2d.fillStyle = '#0f131a';
    ctx2d.fillRect(0, RULER_H + TRACK_H, w, TRACK_H);

    // Track divider lines
    ctx2d.strokeStyle = '#252b36';
    ctx2d.lineWidth = 1;
    ctx2d.beginPath();
    ctx2d.moveTo(0, RULER_H + 0.5);
    ctx2d.lineTo(w, RULER_H + 0.5);
    ctx2d.moveTo(0, RULER_H + TRACK_H + 0.5);
    ctx2d.lineTo(w, RULER_H + TRACK_H + 0.5);
    ctx2d.stroke();

    // Ruler ticks & grid
    const stepSec = state.pxPerSec < 25 ? 10 : state.pxPerSec < 50 ? 5 : state.pxPerSec < 110 ? 2 : 1;
    const firstTick = Math.floor(state.scrollSec / stepSec) * stepSec;
    const endSec = state.scrollSec + w / state.pxPerSec + stepSec;

    ctx2d.font = '10px ui-monospace, Menlo, monospace';
    ctx2d.textBaseline = 'middle';

    for (let t = firstTick; t <= endSec; t += stepSec) {
      if (t < 0) continue;
      const x = Math.round(secToX(t)) + 0.5;
      // Vertical grid line
      ctx2d.strokeStyle = 'rgba(255,255,255,0.04)';
      ctx2d.beginPath();
      ctx2d.moveTo(x, RULER_H);
      ctx2d.lineTo(x, h);
      ctx2d.stroke();

      // Ruler tick
      ctx2d.strokeStyle = '#475569';
      ctx2d.beginPath();
      ctx2d.moveTo(x, RULER_H - 8);
      ctx2d.lineTo(x, RULER_H);
      ctx2d.stroke();

      const mm = Math.floor(t / 60);
      const ss = String(Math.floor(t % 60)).padStart(2, '0');
      ctx2d.fillStyle = '#8b94a5';
      ctx2d.fillText(`${mm}:${ss}`, x + 4, RULER_H / 2);
    }

    // Empty hint
    if (state.clips.length === 0) {
      ctx2d.fillStyle = '#475569';
      ctx2d.font = '13px sans-serif';
      ctx2d.textAlign = 'center';
      ctx2d.fillText('Bấm "+ Beat" hoặc "+ Vocal" phía trên để nạp file nhạc', w / 2, RULER_H + TRACK_H);
      ctx2d.textAlign = 'left';
    }

    // Clips
    for (const clip of state.clips) {
      drawClip(clip, w);
    }

    // Playhead
    const px = secToX(state.playhead);
    if (px >= -2 && px <= w + 2) {
      ctx2d.strokeStyle = '#f59e0b';
      ctx2d.lineWidth = 2;
      ctx2d.beginPath();
      ctx2d.move
