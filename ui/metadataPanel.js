// ui/metadataPanel.js
//
// Renders the telemetry/metadata panel in the sidebar:
//   - a "live" column with accel/gyro/exposure values nearest to the current frame
//   - a collapsible "Camera & file metadata" section (with a copy button)
//   - a collapsible "Raw telemetry dump" section (with a copy button)
//
// Sections hide themselves when they have no content. Fed once via
// setMetadata(result), then update(timeSec) per frame.

import { nearestByRel } from '../insv/metadata.js';

export class MetadataPanel {
  /** @param {HTMLElement} root */
  constructor(root) {
    this.root = root;
    this.data = null;
    this._infoText = '';

    this.liveEl = document.createElement('div');
    this.liveEl.className = 'meta-live';

    this.infoDetails = document.createElement('details');
    this.infoDetails.open = true;
    this.infoDetails.hidden = true;
    this.infoBody = document.createElement('div');
    this.infoDetails.append(this._summary('Camera & file metadata', () => this._infoText), this.infoBody);

    this.rawDetails = document.createElement('details');
    this.rawDetails.hidden = true;
    this.rawBody = document.createElement('pre');
    this.rawBody.className = 'meta-raw';
    this.rawDetails.append(this._summary('Raw telemetry dump', () => this.rawBody.textContent), this.rawBody);

    this.root.replaceChildren(this.liveEl, this.infoDetails, this.rawDetails);
  }

  _summary(title, getText) {
    const summary = document.createElement('summary');

    const marker = document.createElement('span');
    marker.className = 'marker material-symbols-outlined';
    marker.setAttribute('aria-hidden', 'true');
    marker.textContent = 'chevron_right';

    const label = document.createElement('span');
    label.className = 'title';
    label.textContent = title;

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'copy-btn material-symbols-outlined';
    copy.textContent = 'content_copy';
    copy.title = 'Copy to clipboard';
    copy.setAttribute('aria-label', 'Copy to clipboard');
    copy.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation(); // don't toggle the <details>
      const text = getText();
      if (!text || !navigator.clipboard) return;
      navigator.clipboard
        .writeText(text)
        .then(() => {
          copy.textContent = 'check';
          setTimeout(() => {
            copy.textContent = 'content_copy';
          }, 1200);
        })
        .catch(() => {});
    });

    summary.append(marker, label, copy);
    return summary;
  }

  setLoading() {
    this.data = null;
    this.liveEl.replaceChildren(kv('Telemetry', 'parsing…'));
    this.infoDetails.hidden = true;
    this.rawDetails.hidden = true;
  }

  /** @param {object} result the object returned by parseMetadata() */
  setMetadata(result) {
    this.data = result;

    if (!result || !result.supported) {
      const reason = (result && result.reason) || 'unknown reason';
      this.liveEl.replaceChildren(kv('Telemetry', 'unsupported'), note(reason));
      this.infoDetails.hidden = true;
      this.rawDetails.hidden = true;
      return;
    }

    this._renderInfo(result);
    this._renderRaw(result);
    this.update(0);
  }

  _renderInfo(result) {
    const info = result.info || {};
    const counts = result.recordSizes || {};
    const rows = [
      ['Camera', info.cameraType],
      ['Serial', info.serialNumber],
      ['Firmware', info.fwVersion],
      ['Source resolution', dim(info.width, info.height)],
      ['Frame rate', info.frameRate ? `${info.frameRate} fps` : undefined],
      ['Total frames', info.totalFrames],
      ['Gyro samples', result.imu ? result.imu.count : 0],
      ['Exposure samples', result.exposure ? result.exposure.count : 0],
      ['Frame PTS entries', result.frameTimestamps ? result.frameTimestamps.count : 0],
      ['GPS points', result.gps ? result.gps.count : 0],
      ['Gyro units', result.units ? result.units.gyro : undefined],
      ['Raw gyro', result.units ? String(result.units.rawGyro) : undefined],
      ['Record ids present', Object.keys(counts).join(', ')],
      ['Telemetry source', result.via === 'directory' ? 'offsets directory' : 'linear walk'],
    ];

    const dl = document.createElement('dl');
    dl.className = 'meta-info';
    const textLines = [];
    for (const [k, v] of rows) {
      if (v === undefined || v === null || v === '') continue;
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = String(v);
      dl.append(dt, dd);
      textLines.push(`${k}: ${v}`);
    }
    this._infoText = textLines.join('\n');
    this.infoBody.replaceChildren(dl);
    this.infoDetails.hidden = textLines.length === 0;
  }

  _renderRaw(result) {
    const dump = {
      trailerBytes: result.extraSize,
      telemetrySource: result.via,
      recordSizes: result.recordSizes,
      units: result.units,
      info: result.info,
      imu: result.imu
        ? { count: result.imu.count, first: result.imu.samples[0], last: last(result.imu.samples) }
        : null,
      exposure: result.exposure
        ? {
            count: result.exposure.count,
            first: result.exposure.samples[0],
            last: last(result.exposure.samples),
          }
        : null,
      frameTimestamps: result.frameTimestamps
        ? {
            count: result.frameTimestamps.count,
            first: result.frameTimestamps.samples[0],
            last: last(result.frameTimestamps.samples),
          }
        : null,
      gps: result.gps
        ? { count: result.gps.count, first: result.gps.samples[0], last: last(result.gps.samples) }
        : null,
    };
    this.rawBody.textContent = JSON.stringify(dump, null, 2);
    this.rawDetails.hidden = false;
  }

  /** Update the live column to the telemetry nearest the given video time. */
  update(timeSec) {
    if (!this.data || !this.data.supported) return;
    const cells = [kv('Time', `${timeSec.toFixed(1)} s`)];

    const imu = this.data.imu;
    if (imu && imu.count) {
      const s = nearestByRel(imu.samples, timeSec);
      const gu = this.data.units.gyro;
      cells.push(kv('Accel (g)', vec3(s.ax, s.ay, s.az)));
      cells.push(kv(`Gyro (${gu})`, vec3(s.gx, s.gy, s.gz)));
      cells.push(kv('IMU sample t', `${s.rel.toFixed(1)} s`));
    }

    const exp = this.data.exposure;
    if (exp && exp.count) {
      const s = nearestByRel(exp.samples, timeSec);
      cells.push(kv('Shutter', formatShutter(s.shutter)));
    }

    const gps = this.data.gps;
    if (gps && gps.count) {
      const s = gps.samples[Math.min(gps.count - 1, Math.max(0, Math.round(timeSec)))];
      cells.push(kv('GPS', `${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}`));
      cells.push(kv('Speed', `${s.speedKmh.toFixed(1)} km/h`));
    }

    this.liveEl.replaceChildren(...cells);
  }
}

// --- small DOM/format helpers ----------------------------------------------

function kv(label, value) {
  const div = document.createElement('div');
  div.className = 'kv';
  const b = document.createElement('b');
  b.textContent = label;
  const span = document.createElement('span');
  span.textContent = value;
  div.append(b, span);
  return div;
}

function note(text) {
  const p = document.createElement('p');
  p.textContent = text;
  p.style.fontSize = '0.8rem';
  p.style.opacity = '0.7';
  return p;
}

function vec3(x, y, z) {
  return `${fmt(x)}, ${fmt(y)}, ${fmt(z)}`;
}

function fmt(n) {
  if (n === undefined || n === null || Number.isNaN(n)) return '—';
  return n.toFixed(3);
}

function dim(w, h) {
  return w && h ? `${w} × ${h}` : undefined;
}

function formatShutter(sec) {
  if (!sec || sec <= 0) return '—';
  if (sec >= 1) return `${sec.toFixed(2)} s`;
  return `1/${Math.round(1 / sec)} s`;
}

function last(arr) {
  return arr && arr.length ? arr[arr.length - 1] : null;
}
