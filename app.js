// app.js
//
// Wires the modules together: file input -> demuxer -> decoder(s) -> player,
// plus scrubber, keyboard navigation, telemetry panel and PNG export.

import { Demuxer } from './insv/demuxer.js';
import { Decoder } from './insv/decoder.js';
import { planLenses } from './insv/fisheye.js';
import { parseMetadata } from './insv/metadata.js';
import { Player } from './ui/player.js';
import { Scrubber } from './ui/scrubber.js';
import { MetadataPanel } from './ui/metadataPanel.js';
import { downloadCanvasPNG } from './ui/download.js';

const els = {
  file: document.getElementById('file'),
  fileName: document.getElementById('fileName'),
  status: document.getElementById('status'),
  lensA: document.getElementById('lensA'),
  lensB: document.getElementById('lensB'),
  labelA: document.getElementById('labelA'),
  labelB: document.getElementById('labelB'),
  saveA: document.getElementById('saveA'),
  saveB: document.getElementById('saveB'),
  prev: document.getElementById('prev'),
  next: document.getElementById('next'),
  playPause: document.getElementById('playPause'),
  scrubber: document.getElementById('scrubber'),
  frameInfo: document.getElementById('frameInfo'),
  speed: document.getElementById('speed'),
  meta: document.getElementById('meta'),
};

/** @type {Player|null} */
let player = null;
let loadToken = 0; // guards against overlapping file loads

const metaPanel = new MetadataPanel(els.meta);
const scrubber = new Scrubber(els.scrubber, (index) => {
  if (player) player.seek(index);
});

setStatus(
  'VideoDecoder' in window
    ? ''
    : 'This browser has no WebCodecs VideoDecoder. Use a recent Chrome or Edge.',
  !('VideoDecoder' in window),
);

els.file.addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  els.fileName.textContent = file.name;
  els.fileName.title = file.name;
  els.fileName.hidden = false;
  load(file);
});

async function load(file) {
  const token = ++loadToken;

  // Tear down any previous session.
  if (player) {
    player.close();
    player = null;
  }
  els.playPause.textContent = 'play_arrow';
  setStatus(`Parsing “${file.name}” …`);

  // 1. Demux the container.
  let demuxer;
  try {
    demuxer = await Demuxer.open(file);
  } catch (err) {
    if (token === loadToken) setStatus('Could not parse the container: ' + err.message, true);
    return;
  }
  if (token !== loadToken) return;

  if (!demuxer.videoTracks.length) {
    setStatus('No video tracks were found in this file.', true);
    return;
  }

  // 2. Plan the two lens views and create a decoder per unique track.
  const plan = planLenses(demuxer.videoTracks);
  setStatus(
    `Initializing decoder (${plan.mode === 'dual-track' ? 'two video tracks' : 'single track, split'}) …`,
  );

  let decoders;
  try {
    decoders = await Promise.all(plan.tracks.map((t) => Decoder.create(t, demuxer)));
  } catch (err) {
    if (token === loadToken) setStatus('Cannot decode this video: ' + err.message, true);
    return;
  }
  if (token !== loadToken) {
    decoders.forEach((d) => d.close());
    return;
  }

  // 3. Wire up the player.
  els.labelA.textContent = plan.lenses[0].label;
  els.labelB.textContent = plan.lenses[1].label;

  player = new Player({
    demuxer,
    plan,
    decoders,
    canvases: [els.lensA, els.lensB],
    onFrame: onFrame,
    onError: (err) => setStatus('Playback error: ' + err.message, true),
  });

  player.setPlaybackRate(parseFloat(els.speed.value) || 1);
  scrubber.setMax(player.total - 1);
  scrubber.setValue(0);
  document.body.classList.add('has-file');
  setStatus('');

  await player.goto(0);

  // 4. Parse telemetry in the background; the viewer already works without it.
  metaPanel.setLoading();
  parseMetadata(file).then((meta) => {
    if (token !== loadToken) return;
    metaPanel.setMetadata(meta);
    if (meta.supported && meta.info && meta.info.frameRate) {
      player.fps = meta.info.frameRate;
    }
    if (player.current >= 0) metaPanel.update(player.frameMeta(player.current).timeSec);
  });
}

function onFrame(meta) {
  els.frameInfo.textContent = `frame ${meta.index + 1} / ${meta.total} · ${meta.timeSec.toFixed(1)} s`;
  scrubber.setValue(meta.index);
  metaPanel.update(meta.timeSec);
}

function setStatus(msg, isError = false) {
  els.status.textContent = msg || '';
  els.status.dataset.error = String(!!isError);
}

// --- transport buttons ------------------------------------------------------

els.prev.addEventListener('click', () => player && player.prev());
els.next.addEventListener('click', () => player && player.next());
els.playPause.addEventListener('click', () => {
  if (!player) return;
  player.toggle();
  els.playPause.textContent = player.playing ? 'pause' : 'play_arrow';
});

els.speed.addEventListener('change', () => {
  if (player) player.setPlaybackRate(parseFloat(els.speed.value) || 1);
});

els.saveA.addEventListener('click', () => savePNG(els.lensA, els.labelA.textContent));
els.saveB.addEventListener('click', () => savePNG(els.lensB, els.labelB.textContent));

function savePNG(canvas, label) {
  if (!player) return;
  const frame = player.current + 1;
  const safe = (label || 'lens').replace(/\s+/g, '_');
  downloadCanvasPNG(canvas, `${safe}_frame_${frame}.png`).catch((err) =>
    setStatus('Export failed: ' + err.message, true),
  );
}

// --- keyboard navigation ----------------------------------------------------

window.addEventListener('keydown', (e) => {
  if (!player) return;
  // Don't hijack typing in form fields (except the range scrubber, where arrow
  // keys should still step frames via our handler).
  const tag = e.target && e.target.tagName;
  const inField = tag === 'INPUT' && e.target.type !== 'range';
  if (inField) return;

  switch (e.key) {
    case 'ArrowRight':
    case '.':
      player.next();
      e.preventDefault();
      break;
    case 'ArrowLeft':
    case ',':
      player.prev();
      e.preventDefault();
      break;
    case ' ':
      player.toggle();
      els.playPause.textContent = player.playing ? 'pause' : 'play_arrow';
      e.preventDefault();
      break;
    case 'Home':
      player.seek(0);
      e.preventDefault();
      break;
    case 'End':
      player.seek(player.total - 1);
      e.preventDefault();
      break;
    default:
      break;
  }
});
