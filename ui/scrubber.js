// ui/scrubber.js
//
// Thin wrapper around an <input type="range"> used as a YouTube-style frame
// scrubber. While dragging, `input` fires continuously so onSeek runs live
// (the player renders frames as you drag). We also track the drag so that
// programmatic setValue() (driven by rendered frames) doesn't fight the thumb
// the user is holding.

export class Scrubber {
  /**
   * @param {HTMLInputElement} el
   * @param {(index:number)=>void} onSeek
   */
  constructor(el, onSeek) {
    this.el = el;
    this.onSeek = onSeek;
    this._dragging = false;

    el.min = '0';
    el.step = '1';
    el.value = '0';

    el.addEventListener('input', () => {
      this._dragging = true;
      this.onSeek(Number(el.value)); // live: render while dragging
    });
    const endDrag = () => {
      this._dragging = false;
    };
    el.addEventListener('change', endDrag);
    el.addEventListener('pointerup', endDrag);
    el.addEventListener('pointercancel', endDrag);
    el.addEventListener('blur', endDrag);
  }

  /** @param {number} maxIndex inclusive max frame index */
  setMax(maxIndex) {
    this.el.max = String(Math.max(0, maxIndex));
  }

  /** Reflect a frame index without firing onSeek (ignored mid-drag). */
  setValue(index) {
    if (this._dragging) return;
    this.el.value = String(index);
  }
}
