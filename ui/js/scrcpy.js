// Cliente del protocolo de scrcpy 5.x en el lado de la interfaz.
//  - VideoStream: recibe paquetes H.264 (ya separados por el backend) y los
//    decodifica con WebCodecs en un <canvas>.
//  - Mensajes de control: serialización binaria idéntica a la de scrcpy.

export const Action = { DOWN: 0, UP: 1, MOVE: 2 };
export const POINTER_FINGER = -2n;

export const Key = {
  HOME: 3,
  BACK: 4,
  DPAD_UP: 19,
  DPAD_DOWN: 20,
  DPAD_LEFT: 21,
  DPAD_RIGHT: 22,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  A: 29,
  C: 31,
  V: 50,
  X: 52,
  Z: 54,
  TAB: 61,
  ENTER: 66,
  DEL: 67,
  PAGE_UP: 92,
  PAGE_DOWN: 93,
  ESCAPE: 111,
  FORWARD_DEL: 112,
  MOVE_HOME: 122,
  MOVE_END: 123,
  APP_SWITCH: 187,
};
export const META_CTRL = 0x1000 | 0x2000;
export const META_SHIFT = 0x1 | 0x40;

const encoder = new TextEncoder();

function message(size, write) {
  const buffer = new ArrayBuffer(size);
  write(new DataView(buffer));
  return buffer;
}

function u16Fixed(value) {
  return Math.max(0, Math.min(0xffff, Math.round(value * 0xffff)));
}

function i16Fixed(value) {
  return Math.max(-0x8000, Math.min(0x7fff, Math.round(value * 0x8000)));
}

export const Control = {
  keycode(action, keycode, repeat = 0, meta = 0) {
    return message(14, (v) => {
      v.setUint8(0, 0);
      v.setUint8(1, action);
      v.setInt32(2, keycode);
      v.setInt32(6, repeat);
      v.setInt32(10, meta);
    });
  },

  text(text) {
    const bytes = encoder.encode(text).slice(0, 300);
    return message(5 + bytes.length, (v) => {
      v.setUint8(0, 1);
      v.setUint32(1, bytes.length);
      new Uint8Array(v.buffer, 5).set(bytes);
    });
  },

  touch(action, pointerId, x, y, width, height, pressure, buttons = 0) {
    return message(32, (v) => {
      v.setUint8(0, 2);
      v.setUint8(1, action);
      v.setBigInt64(2, BigInt(pointerId));
      v.setInt32(10, Math.round(x));
      v.setInt32(14, Math.round(y));
      v.setUint16(18, width);
      v.setUint16(20, height);
      v.setUint16(22, u16Fixed(pressure));
      v.setInt32(24, 0); // actionButton
      v.setInt32(28, buttons);
    });
  },

  scroll(x, y, width, height, hScroll, vScroll) {
    return message(21, (v) => {
      v.setUint8(0, 3);
      v.setInt32(1, Math.round(x));
      v.setInt32(5, Math.round(y));
      v.setUint16(9, width);
      v.setUint16(11, height);
      // El servidor multiplica por 16: el rango útil es [-16, 16].
      v.setInt16(13, i16Fixed(Math.max(-16, Math.min(16, hScroll)) / 16));
      v.setInt16(15, i16Fixed(Math.max(-16, Math.min(16, vScroll)) / 16));
      v.setInt32(17, 0);
    });
  },

  setClipboard(text, paste, sequence = 0) {
    const bytes = encoder.encode(text);
    return message(14 + bytes.length, (v) => {
      v.setUint8(0, 9);
      v.setBigInt64(1, BigInt(sequence));
      v.setUint8(9, paste ? 1 : 0);
      v.setUint32(10, bytes.length);
      new Uint8Array(v.buffer, 14).set(bytes);
    });
  },

  rotateDevice() {
    return message(1, (v) => v.setUint8(0, 11));
  },

  resetVideo() {
    return message(1, (v) => v.setUint8(0, 17));
  },

  resizeDisplay(width, height) {
    return message(5, (v) => {
      v.setUint8(0, 21);
      v.setUint16(1, width);
      v.setUint16(3, height);
    });
  },
};

// Lee profile/constraints/level del SPS para armar el códec "avc1.PPCCLL".
function codecFromConfig(config) {
  for (let i = 0; i + 4 < config.length; i++) {
    const startCode = config[i] === 0 && config[i + 1] === 0 && (config[i + 2] === 1 || (config[i + 2] === 0 && config[i + 3] === 1));
    if (!startCode) continue;
    const nal = config[i + 2] === 1 ? i + 3 : i + 4;
    if ((config[nal] & 0x1f) === 7) {
      const hex = (b) => b.toString(16).padStart(2, '0');
      return `avc1.${hex(config[nal + 1])}${hex(config[nal + 2])}${hex(config[nal + 3])}`;
    }
  }
  return 'avc1.42e01f';
}

const KIND_SESSION = 0;
const KIND_CONFIG = 1;
const KIND_FRAME = 2;

export class VideoStream {
  constructor(canvas, { onSession, onFirstFrame, onClose }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.onSession = onSession;
    this.onFirstFrame = onFirstFrame;
    this.onClose = onClose;
    this.width = 0;
    this.height = 0;
    this.decoder = null;
    this.config = null;
    this.needKeyFrame = true;
    this.frames = 0;
    this.socket = null;
  }

  connect(url) {
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    socket.onmessage = (e) => this.handle(new Uint8Array(e.data));
    socket.onclose = () => this.onClose?.();
    this.socket = socket;
    return new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
  }

  send(buffer) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(buffer);
  }

  close() {
    this.socket?.close();
    this.decoder?.close();
  }

  handle(data) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const kind = data[0];
    if (kind === KIND_SESSION) {
      this.width = view.getUint32(1);
      this.height = view.getUint32(5);
      this.canvas.width = this.width;
      this.canvas.height = this.height;
      this.needKeyFrame = true;
      this.onSession?.(this.width, this.height);
    } else if (kind === KIND_CONFIG) {
      this.config = data.slice(1);
      this.configure();
    } else if (kind === KIND_FRAME) {
      const key = data[1] === 1;
      const pts = Number(view.getBigUint64(2));
      let payload = data.subarray(10);
      if (this.needKeyFrame && !key) return;
      if (key && this.config) {
        // Igual que scrcpy: el paquete de configuración va pegado al siguiente keyframe.
        const merged = new Uint8Array(this.config.length + payload.length);
        merged.set(this.config, 0);
        merged.set(payload, this.config.length);
        payload = merged;
      }
      this.decode(key, pts, payload);
    }
  }

  configure() {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = new VideoDecoder({
      output: (frame) => this.draw(frame),
      error: (error) => {
        console.warn('decoder', error);
        this.needKeyFrame = true;
        this.send(Control.resetVideo());
      },
    });
    this.decoder.configure({
      codec: codecFromConfig(this.config),
      optimizeForLatency: true,
      hardwareAcceleration: 'prefer-hardware',
    });
    this.needKeyFrame = true;
  }

  decode(key, pts, payload) {
    if (!this.decoder || this.decoder.state !== 'configured') return;
    // Si el decodificador se atrasa, descartar hasta el próximo keyframe.
    if (this.decoder.decodeQueueSize > 8 && !key) {
      this.needKeyFrame = true;
      this.send(Control.resetVideo());
      return;
    }
    this.decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: pts, data: payload }));
    if (key) this.needKeyFrame = false;
  }

  draw(frame) {
    if (frame.displayWidth !== this.canvas.width || frame.displayHeight !== this.canvas.height) {
      this.canvas.width = frame.displayWidth;
      this.canvas.height = frame.displayHeight;
    }
    this.ctx.drawImage(frame, 0, 0);
    frame.close();
    if (this.frames++ === 0) this.onFirstFrame?.();
  }
}
